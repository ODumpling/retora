import { PAGE_URL, TEXT_OF_SOURCE, URL_ORIGIN } from '../shared/checks'
import { DEFAULT_CHECK_WAIT_MS, DEFAULT_WAIT_MS, describeStep } from '../shared/steps'
import { startsWithOrigin } from './urls'
import type { BrowserKind, ScriptLanguage, Step, TestCase, TestEnvironment } from '../shared/types'

export type { ScriptLanguage }

/**
 * Turns a saved test into a self-contained Playwright script a developer can run from the command line,
 * in Node.js, Python or C# (.NET). The script replays the steps the way Retora does: it waits for
 * elements, settles after each action, reads captured values again and checks what the page shows.
 * Typed passwords stay out of the file; the script reads them from environment variables.
 */

export const SCRIPT_LANGUAGES: Record<ScriptLanguage, { label: string; ext: string }> = {
  node: { label: 'Node.js', ext: 'mjs' },
  python: { label: 'Python', ext: 'py' },
  dotnet: { label: '.NET (C#)', ext: 'cs' }
}

export const isScriptLanguage = (v: unknown): v is ScriptLanguage => typeof v === 'string' && v in SCRIPT_LANGUAGES

const RECORDED_IN: Record<BrowserKind, string> = {
  chrome: 'Google Chrome',
  msedge: 'Microsoft Edge',
  inapp: 'Retora’s in-app browser'
}

/** Playwright versions the scripts install. */
export const PLAYWRIGHT = { node: '1.65.1', python: '1.65', dotnet: '1.65.1' }

export interface ExportContext {
  /** The suite the test is in, to list its environments in the script's header. */
  suite?: { name: string; environments: TestEnvironment[] }
}

/** A file name for the test's script, such as `place-order.mjs`. */
export function scriptFileName(testName: string, lang: ScriptLanguage): string {
  const slug =
    testName
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/, '') || 'retora-test'
  // A C# file-based app is named after its file, so it must not start with a digit.
  return `${lang === 'dotnet' && /^\d/.test(slug) ? `test-${slug}` : slug}.${SCRIPT_LANGUAGES[lang].ext}`
}

/** A part of a check's expected text: literal text, or a value captured earlier. */
type Part = { text: string } | { value: string } | { site: string }

type Op =
  | { kind: 'goto'; url: string; onSite: boolean }
  | { kind: 'click' | 'press'; selector: string }
  | { kind: 'fill'; selector: string; value: string; secret?: string }
  | { kind: 'select'; selector: string; value: string }
  | { kind: 'capture'; selector: string; name: string }
  | { kind: 'check'; selector: string; match: string; expected: Part[] }

interface Plan {
  name: string
  file: string
  /** Origin of the site the test was recorded on; null when it opens a file. */
  site: string | null
  browser: 'chrome' | 'msedge'
  /** `wait`: the step's own wait time in ms, if it has one. */
  steps: { n: number; title: string; op: Op; wait?: number }[]
  /** Environment variables holding typed passwords, with what each is typed into. */
  secrets: { env: string; field: string }[]
  checks: number
  suite?: ExportContext['suite']
}

const TOKEN = /\{\{\s*([A-Za-z_][\w-]*)\s*\}\}/g

function parts(template: string): Part[] {
  const out: Part[] = []
  let pos = 0
  for (const m of template.matchAll(TOKEN)) {
    if (m.index > pos) out.push({ text: template.slice(pos, m.index) })
    out.push({ value: m[1] })
    pos = m.index + m[0].length
  }
  if (pos < template.length || out.length === 0) out.push({ text: template.slice(pos) })
  return out
}

/** An environment variable name for a password field, such as RETORA_PASSWORD for input[name=password]. */
function secretName(selector: string): string {
  const named = /\[name=["']?([^"'\]]+)/.exec(selector)?.[1] ?? /#([\w-]+)/.exec(selector)?.[1] ?? selector.match(/[A-Za-z][\w-]*/g)?.at(-1)
  const word = (named ?? '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return `RETORA_${word || 'SECRET'}`
}

function plan(test: TestCase, lang: ScriptLanguage, ctx: ExportContext): Plan {
  const origin = new URL(test.startUrl).origin
  const site = origin === 'null' ? null : origin
  const secrets: Plan['secrets'] = []
  /** Env var by typed value, so a password typed twice (say, to confirm it) is set once. */
  const byValue = new Map<string, string>()
  const secretFor = (selector: string, value: string, n: number): string => {
    const known = byValue.get(value)
    if (known) return known
    const base = secretName(selector)
    let env = base
    for (let i = 2; secrets.some((s) => s.env === env); i++) env = `${base}_${i}`
    byValue.set(value, env)
    secrets.push({ env, field: `typed into ${selector} at step ${n}` })
    return env
  }
  const op = (step: Step, n: number): Op => {
    switch (step.type) {
      case 'navigate': {
        const onSite = site !== null && new URL(step.url).origin === site
        const url = new URL(step.url)
        return { kind: 'goto', url: onSite ? url.pathname + url.search + url.hash : step.url, onSite }
      }
      case 'click':
        return { kind: 'click', selector: step.selector }
      case 'press':
        return { kind: 'press', selector: step.selector }
      case 'fill':
        return step.secret
          ? { kind: 'fill', selector: step.selector, value: '', secret: secretFor(step.selector, step.value, n) }
          : { kind: 'fill', selector: step.selector, value: step.value }
      case 'select':
        return { kind: 'select', selector: step.selector, value: step.value }
      case 'capture':
        return { kind: 'capture', selector: step.selector, name: step.name }
      case 'check': {
        // A URL check expecting a page of the recorded site follows --base-url, like navigation does.
        const expected =
          step.selector === PAGE_URL && site !== null && startsWithOrigin(step.expected, site)
            ? [{ site: '' }, ...parts(step.expected.slice(site.length))]
            : parts(step.expected)
        return { kind: 'check', selector: step.selector, match: step.match, expected }
      }
    }
  }
  return {
    name: test.name,
    file: scriptFileName(test.name, lang),
    site,
    browser: test.browser === 'msedge' ? 'msedge' : 'chrome',
    steps: test.steps.map((s, i) => ({ n: i + 1, title: describeStep(s), op: op(s, i + 1), wait: s.waitMs })),
    secrets,
    checks: test.steps.filter((s) => s.type === 'check').length,
    suite: ctx.suite
  }
}

/**
 * A string literal. JSON's escapes (\" \\ \n \t \uXXXX …) mean the same in JavaScript, Python and C#.
 * U+2028/9 are escaped too, since some tools treat them as line breaks.
 */
const lit = (s: string): string =>
  JSON.stringify(s).replace(/[\u{2028}\u{2029}]/gu, (c) => '\\u' + c.charCodeAt(0).toString(16))

/** How the script runs, per language. */
const RUN: Record<ScriptLanguage, (file: string) => { how: string[]; usage: string }> = {
  node: (file) => ({
    how: [
      'Run it with Node.js 18 or later:',
      `  node ${file}`,
      `On first run it installs playwright-core ${PLAYWRIGHT.node} into ~/.cache/retora,`,
      'unless playwright or playwright-core is already installed where the script is.'
    ],
    usage: `node ${file} [options]`
  }),
  python: (file) => ({
    how: [
      'Run it with uv (https://docs.astral.sh/uv/), which installs Playwright for it:',
      `  uv run ${file}`,
      'or install Playwright yourself (Python 3.9 or later):',
      '  pip install playwright',
      `  python ${file}`
    ],
    usage: `python ${file} [options]`
  }),
  dotnet: (file) => ({
    how: ['Run it with the .NET 10 SDK or later:', `  dotnet run ${file}`, `Pass options after --, as in: dotnet run ${file} -- --headed`],
    usage: `dotnet run ${file} -- [options]`
  })
}

function optionLines(p: Plan): string[] {
  const lines = [
    '  --headed          Show the browser while the test runs.',
    `  --browser NAME    chrome, msedge or chromium (downloaded on first use). Defaults to ${p.browser}.`
  ]
  if (p.site) {
    lines.push('  --base-url URL    Run against another copy of the site, such as a staging server.')
    lines.push(`                    Pages of ${p.site} open there instead, keeping their path.`)
  }
  return lines
}

function headerLines(p: Plan, lang: ScriptLanguage, recordedIn: string): string[] {
  const run = RUN[lang](p.file)
  const lines = [
    `${p.name}`,
    `Exported from Retora. Recorded in ${recordedIn}${p.site ? ` on ${p.site}` : ''}.`,
    `${p.steps.length} step${p.steps.length === 1 ? '' : 's'}${p.checks ? `, ${p.checks} check${p.checks === 1 ? '' : 's'}` : ''}.`,
    '',
    ...run.how,
    '',
    'Options:',
    ...optionLines(p)
  ]
  const envs = p.site ? (p.suite?.environments ?? []) : []
  if (envs.length) {
    const width = Math.max(...envs.map((e) => e.name.length))
    lines.push('', `Environments of the ${p.suite!.name} suite:`, ...envs.map((e) => `  ${e.name.padEnd(width)}  --base-url ${e.baseUrl}`))
  }
  if (p.secrets.length) {
    const width = Math.max(...p.secrets.map((s) => s.env.length))
    lines.push(
      '',
      'Passwords aren’t saved in this file. Set these environment variables first:',
      ...p.secrets.map((s) => `  ${s.env.padEnd(width)}  ${s.field}`)
    )
  }
  lines.push(
    '',
    'Exits with 0 when every step passes. At the first failing step it prints why,',
    `saves a screenshot to ${p.file.replace(/\.\w+$/, '')}-failure.png and exits with 1.`
  )
  return lines
}

function usage(p: Plan, lang: ScriptLanguage): string {
  return [`Usage: ${RUN[lang](p.file).usage}`, '', 'Options:', ...optionLines(p)].join('\n')
}

/** Comment lines; user text such as a test name can't end the comment early. */
const comment = (lines: string[], prefix: string): string =>
  lines
    .map((l) => l.replace(/[\r\n\u2028\u2029]+/g, ' '))
    .map((l) => (l ? `${prefix} ${l}` : prefix))
    .join('\n')

/** Reads what a check or capture sees: the URL for @url, a field's value, a select's chosen option, or text. Same as Retora's replay. */
const TEXT_OF = TEXT_OF_SOURCE

export function exportScript(test: TestCase, lang: ScriptLanguage, ctx: ExportContext = {}): string {
  const p = plan(test, lang, ctx)
  const recordedIn = RECORDED_IN[test.browser]
  if (lang === 'node') return nodeScript(p, recordedIn)
  if (lang === 'python') return pythonScript(p, recordedIn)
  return dotnetScript(p, recordedIn)
}

const indent = (code: string, by: string): string =>
  code
    .split('\n')
    .map((l) => (l ? by + l : l))
    .join('\n')

/** The test's steps as calls to the script's helpers. */
function body(
  p: Plan,
  l: {
    await: string
    end: string
    fn: (name: string) => string
    values: (name: string) => string
    secret: (env: string) => string
    /** A step's own wait time, given in ms, as the script's step helper takes it. */
    wait: (ms: number) => string
  }
): string {
  const expr = (ps: Part[]): string =>
    ps.map((x) => ('text' in x ? lit(x.text) : 'site' in x ? `${l.fn('site')}(${lit(x.site)})` : l.values(x.value))).join(' + ')
  const call = (op: Op): string => {
    switch (op.kind) {
      case 'goto':
        return `${l.await}${l.fn('goto')}(${op.onSite ? `${l.fn('site')}(${lit(op.url)})` : lit(op.url)})`
      case 'click':
        return `${l.await}${l.fn('click')}(${lit(op.selector)})`
      case 'press':
        return `${l.await}${l.fn('press_enter')}(${lit(op.selector)})`
      case 'fill':
        return `${l.await}${l.fn('fill')}(${lit(op.selector)}, ${op.secret ? l.secret(op.secret) : lit(op.value)})`
      case 'select':
        return `${l.await}${l.fn('select_option')}(${lit(op.selector)}, ${lit(op.value)})`
      case 'capture':
        return `${l.values(op.name)} = ${l.await}${l.fn('capture')}(${lit(op.selector)}, ${lit(op.name)})`
      case 'check':
        return `${l.await}${l.fn('check')}(${lit(op.selector)}, ${lit(op.match)}, ${expr(op.expected)})`
    }
  }
  return p.steps
    .map((s) => `${l.fn('step')}(${s.n}, ${lit(s.title)}${s.wait === undefined ? '' : `, ${l.wait(s.wait)}`})${l.end}\n${call(s.op)}${l.end}`)
    .join('\n\n')
}

/** Milliseconds as a JavaScript or C# literal, such as 10_000. */
const ms = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, '_')

const camel = (name: string): string => name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())
const pascal = (name: string): string => camel(name).replace(/^[a-z]/, (c) => c.toUpperCase())

function nodeScript(p: Plan, recordedIn: string): string {
  const steps = body(p, {
    await: 'await ',
    end: '',
    fn: camel,
    values: (n) => `values[${lit(n)}]`,
    secret: (e) => `secrets[${lit(e)}]`,
    wait: String
  })
  return `#!/usr/bin/env node
${comment(headerLines(p, 'node', recordedIn), '//')}

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const TEST_NAME = ${lit(p.name)}
/** The site the test was recorded on. --base-url replaces it. */
const RECORDED_SITE = ${p.site ? lit(p.site) : 'null'}
const DEFAULT_BROWSER = ${lit(p.browser)}
/** Environment variables holding typed passwords. */
const SECRETS = {${p.secrets.map((s) => `\n  ${lit(s.env)}: ${lit(s.field)}`).join(',')}${p.secrets.length ? '\n' : ''}}
const PLAYWRIGHT_VERSION = ${lit(PLAYWRIGHT.node)}
const FAILURE_SCREENSHOT = ${lit(p.file.replace(/\.\w+$/, '') + '-failure.png')}
const USAGE = ${lit(usage(p, 'node'))}

const ACTION_TIMEOUT = ${ms(DEFAULT_WAIT_MS)} // how long to wait for an element, unless the step sets its own
const CHECK_TIMEOUT = ${ms(DEFAULT_CHECK_WAIT_MS)} // how long a check waits for the page to show the expected text, unless it sets its own
const EXCLUDES_QUIET = 1_500 // how long unwanted text must stay away
/** Reads what an element shows: a field's value, a select's chosen option, or its text; for '@url', the page's URL. */
const TEXT_OF = ${TEXT_OF}
const URL_ORIGIN = new RegExp(${lit(URL_ORIGIN)}, 'i')

const options = parseArgs(process.argv.slice(2))
const secrets = readSecrets()
const playwright = loadPlaywright()
const browser = await launch()
const page = await browser.newPage({ viewport: options.headed ? null : { width: 1280, height: 800 } })
page.setDefaultTimeout(ACTION_TIMEOUT)
/** Values captured so far, by name. */
const values = {}
let currentStep = 0
/** How long the current step waits for its element, and a check for its text. */
let actionTimeout = ACTION_TIMEOUT
let checkTimeout = CHECK_TIMEOUT
let checksMet = 0
let exitCode = 0

try {
${indent(steps, '  ')}

  console.log(\`\\nPassed: \${TEST_NAME}\${checksMet ? \` (\${checksMet} of ${p.checks} checks met)\` : ''}\`)
} catch (err) {
  exitCode = 1
  console.error(\`\\nFailed at step \${currentStep}: \${firstLine(err)}\`)
  if (await page.screenshot({ path: FAILURE_SCREENSHOT }).then(() => true, () => false)) {
    console.error(\`Screenshot: \${resolve(FAILURE_SCREENSHOT)}\`)
  }
} finally {
  await browser.close()
}
process.exit(exitCode)

// Helpers ------------------------------------------------------------------

/** Starts step n. \`wait\`: how long it waits, in ms, if not the default. */
function step(n, title, wait) {
  currentStep = n
  actionTimeout = wait ?? ACTION_TIMEOUT
  checkTimeout = wait ?? CHECK_TIMEOUT
  page.setDefaultTimeout(actionTimeout)
  console.log(\`\${String(n).padStart(3)}. \${title}\`)
}

/** An address on the site under test: the recorded site, or --base-url. */
function site(path) {
  return (options.baseUrl ?? RECORDED_SITE) + path
}

async function goto(url) {
  try {
    await page.goto(url)
  } catch (err) {
    throw new Error(\`Navigation to \${url} failed: \${firstLine(err)}\`)
  }
  await settle()
}

function find(selector) {
  return page.locator('css=' + selector).first()
}

/** Runs an action on an element once it's ready, then lets the page settle. */
async function act(selector, action) {
  try {
    await action(find(selector))
  } catch (err) {
    if (err?.name === 'TimeoutError') throw new Error(\`Element not found or not clickable: \${selector}\`)
    throw err
  }
  await settle()
}

function click(selector) {
  return act(selector, (el) => el.click())
}

function pressEnter(selector) {
  return act(selector, (el) => el.press('Enter'))
}

function selectOption(selector, value) {
  return act(selector, (el) => el.selectOption({ value }))
}

function fill(selector, value) {
  return act(selector, async (el) => {
    await el.fill(value)
    await el.dispatchEvent('change')
  })
}

/** Gives any navigation started by the last step time to begin, then waits for it to load. */
async function settle() {
  await page.waitForTimeout(300)
  await page.waitForLoadState('load', { timeout: actionTimeout }).catch(() => {})
}

/** Waits for the element to show text, and returns it. */
async function capture(selector, name) {
  const deadline = Date.now() + actionTimeout
  let last
  for (;;) {
    const text = await readText(selector)
    if (typeof text === 'string') {
      last = text
      if (text !== '') return text
    }
    if (Date.now() >= deadline) {
      throw new Error(\`Nothing to capture as {{\${name}}}: \${selector} was \${last === undefined ? 'not found' : 'empty'}.\`)
    }
    await page.waitForTimeout(100)
  }
}

/**
 * Waits for the element to show the expected text ('contains' or 'equals'). An 'excludes' check passes
 * once the text has stayed away for EXCLUDES_QUIET; a missing element counts as not showing it.
 */
async function check(selector, match, expected) {
  const deadline = Date.now() + checkTimeout
  let last
  let quietSince
  for (;;) {
    let text = await readText(selector)
    // A URL check on a path ignores the origin, so it holds on any copy of the site.
    if (selector === '@url' && text && expected.startsWith('/')) text = text.replace(URL_ORIGIN, '')
    if (text !== undefined) {
      if (match === 'excludes') {
        if (matches(text ?? '', expected, match)) {
          quietSince ??= Date.now()
          if (Date.now() - quietSince >= EXCLUDES_QUIET) return void checksMet++
        } else {
          quietSince = undefined
          last = text ?? ''
        }
      } else if (text !== null) {
        last = text
        if (matches(text, expected, match)) return void checksMet++
      }
    }
    if (Date.now() >= deadline) throw new Error(checkFailure(selector, match, expected, excerpt(last ?? '', expected, match)))
    await page.waitForTimeout(100)
  }
}

/** What the element shows, null if it's missing, undefined if the page is between documents. */
async function readText(selector) {
  try {
    const text = await page.evaluate(TEXT_OF, selector)
    return text === null ? null : normalize(text)
  } catch {
    return undefined
  }
}

function normalize(text) {
  return text.replace(/\\s+/g, ' ').trim()
}

function matches(actual, expected, match) {
  const a = normalize(actual)
  const e = normalize(expected)
  if (match === 'equals') return a === e
  return match === 'excludes' ? !a.includes(e) : a.includes(e)
}

function checkFailure(selector, match, expected, actual) {
  if (selector === '@url') {
    const how = { contains: 'to contain', equals: 'to be', excludes: 'not to contain' }[match]
    return \`Expected the URL \${how} “\${expected}”, but it was “\${actual}”.\`
  }
  const target = selector === 'body' ? 'the page' : selector
  if (match === 'excludes') return \`Expected \${target} not to show “\${expected}”, but it showed “\${actual}”.\`
  const how = match === 'equals' ? 'to be exactly' : 'to show'
  return actual === ''
    ? \`Expected \${target} \${how} “\${expected}”, but it was empty or missing.\`
    : \`Expected \${target} \${how} “\${expected}”, but it showed “\${actual}”.\`
}

/** The part of what the page showed worth printing: around unwanted text, or the start. */
function excerpt(actual, expected, match) {
  const a = normalize(actual)
  if (a.length <= 120) return a
  const at = match === 'excludes' ? a.indexOf(normalize(expected)) : -1
  if (at === -1) return a.slice(0, 120) + '…'
  const from = Math.max(0, at - 40)
  const to = Math.min(a.length, from + Math.max(120, normalize(expected).length + 80))
  return (from > 0 ? '…' : '') + a.slice(from, to) + (to < a.length ? '…' : '')
}

function firstLine(err) {
  return String(err?.message ?? err).split('\\n')[0]
}

function parseArgs(argv) {
  const o = { headed: false, browser: DEFAULT_BROWSER, baseUrl: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--headed') o.headed = true
    else if (a === '--browser' && argv[i + 1]) o.browser = argv[++i]
    else if (a === '--base-url' && argv[i + 1]) o.baseUrl = argv[++i].replace(/\\/+$/, '')
    else if (a === '--help' || a === '-h') {
      console.log(USAGE)
      process.exit(0)
    } else {
      console.error(\`Unknown option: \${a}\\n\\n\${USAGE}\`)
      process.exit(2)
    }
  }
  if (!['chrome', 'msedge', 'chromium'].includes(o.browser)) {
    console.error(\`--browser must be chrome, msedge or chromium.\\n\\n\${USAGE}\`)
    process.exit(2)
  }
  if (o.baseUrl !== null && !/^https?:\\/\\/[^/]/i.test(o.baseUrl)) {
    console.error('--base-url must be an http or https address, such as https://staging.example.com.')
    process.exit(2)
  }
  if (o.baseUrl !== null && RECORDED_SITE === null) console.error('--base-url has no effect: this test opens a file.')
  return o
}

function readSecrets() {
  const missing = Object.keys(SECRETS).filter((name) => process.env[name] === undefined)
  if (missing.length) {
    console.error('Set these environment variables first:\\n' + missing.map((name) => \`  \${name}  \${SECRETS[name]}\`).join('\\n'))
    process.exit(2)
  }
  return Object.fromEntries(Object.keys(SECRETS).map((name) => [name, process.env[name]]))
}

/** Playwright from where the script is, or from ~/.cache/retora, installing it there on first run. */
function loadPlaywright() {
  const local = createRequire(import.meta.url)
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return { ...local(name), cli: join(dirname(local.resolve(name)), 'cli.js') }
    } catch {}
  }
  const dir = join(homedir(), '.cache', 'retora', \`playwright-core-\${PLAYWRIGHT_VERSION}\`)
  const cached = createRequire(join(dir, 'package.json'))
  const load = () => ({ ...cached('playwright-core'), cli: join(dirname(cached.resolve('playwright-core')), 'cli.js') })
  try {
    return load()
  } catch {}
  console.log(\`Installing playwright-core \${PLAYWRIGHT_VERSION} into \${dir} (first run only)…\`)
  const npm = spawnSync(\`npm install --prefix "\${dir}" playwright-core@\${PLAYWRIGHT_VERSION} --no-audit --no-fund --loglevel=error\`, {
    shell: true,
    stdio: 'inherit'
  })
  if (npm.status !== 0) {
    console.error('Could not install playwright-core. Install it next to this script with: npm install playwright-core')
    process.exit(2)
  }
  return load()
}

async function launch() {
  if (options.browser === 'chromium') {
    const install = spawnSync(process.execPath, [playwright.cli, 'install', 'chromium'], { stdio: 'inherit' })
    if (install.status !== 0) {
      console.error('Could not download Chromium.')
      process.exit(2)
    }
  }
  try {
    return await playwright.chromium.launch({
      headless: !options.headed,
      ...(options.browser === 'chromium' ? {} : { channel: options.browser })
    })
  } catch (err) {
    const name = { chrome: 'Google Chrome', msedge: 'Microsoft Edge' }[options.browser] ?? 'Chromium'
    console.error(\`Could not start \${name}. Is it installed? Try --browser chromium. (\${firstLine(err)})\`)
    process.exit(2)
  }
}
`
}

function pythonScript(p: Plan, recordedIn: string): string {
  const steps = body(p, {
    await: '',
    end: '',
    fn: (n) => n,
    values: (n) => `values[${lit(n)}]`,
    secret: (e) => `secrets[${lit(e)}]`,
    wait: (w) => String(w / 1000)
  })
  return `#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["playwright>=${PLAYWRIGHT.python},<2"]
# ///
${comment(headerLines(p, 'python', recordedIn), '#')}

import argparse
import os
import re
import subprocess
import sys
import time

try:
    from playwright.sync_api import Error as PlaywrightError
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    from playwright.sync_api import sync_playwright
except ImportError:
    print("Playwright isn't installed. Run this script with: uv run ${p.file}\\nor install Playwright first: pip install playwright", file=sys.stderr)
    sys.exit(2)

TEST_NAME = ${lit(p.name)}
# The site the test was recorded on. --base-url replaces it.
RECORDED_SITE = ${p.site ? lit(p.site) : 'None'}
DEFAULT_BROWSER = ${lit(p.browser)}
# Environment variables holding typed passwords.
SECRETS = {${p.secrets.map((s) => `\n    ${lit(s.env)}: ${lit(s.field)},`).join('')}${p.secrets.length ? '\n' : ''}}
FAILURE_SCREENSHOT = ${lit(p.file.replace(/\.\w+$/, '') + '-failure.png')}
CHECKS = ${p.checks}

ACTION_TIMEOUT = ${DEFAULT_WAIT_MS / 1000}.0  # seconds to wait for an element, unless the step sets its own
CHECK_TIMEOUT = ${DEFAULT_CHECK_WAIT_MS / 1000}.0  # seconds a check waits for the page to show the expected text, unless it sets its own
EXCLUDES_QUIET = 1.5  # seconds unwanted text must stay away

page = None
options = None
values = {}  # values captured so far, by name
current_step = 0
# How long the current step waits for its element, and a check for its text, in seconds.
action_timeout = ACTION_TIMEOUT
check_timeout = CHECK_TIMEOUT
checks_met = 0


def run_steps(secrets):
${indent(steps || 'pass', '    ')}


def main():
    global page, options
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")  # print any text, whatever the console's encoding
    options = parse_args()
    secrets = read_secrets()
    with sync_playwright() as pw:
        if options.browser == "chromium":
            if subprocess.run([sys.executable, "-m", "playwright", "install", "chromium"]).returncode != 0:
                print("Could not download Chromium.", file=sys.stderr)
                return 2
        try:
            browser = pw.chromium.launch(
                headless=not options.headed,
                channel=None if options.browser == "chromium" else options.browser,
            )
        except PlaywrightError as err:
            name = {"chrome": "Google Chrome", "msedge": "Microsoft Edge"}.get(options.browser, "Chromium")
            print(f"Could not start {name}. Is it installed? Try --browser chromium. ({first_line(err)})", file=sys.stderr)
            return 2
        if options.headed:
            page = browser.new_page(no_viewport=True)
        else:
            page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.set_default_timeout(ACTION_TIMEOUT * 1000)
        try:
            run_steps(secrets)
            met = f" ({checks_met} of {CHECKS} checks met)" if checks_met else ""
            print(f"\\nPassed: {TEST_NAME}{met}")
            return 0
        except Exception as err:
            print(f"\\nFailed at step {current_step}: {first_line(err)}", file=sys.stderr)
            try:
                page.screenshot(path=FAILURE_SCREENSHOT)
                print(f"Screenshot: {os.path.abspath(FAILURE_SCREENSHOT)}", file=sys.stderr)
            except PlaywrightError:
                pass
            return 1
        finally:
            browser.close()


# Helpers ---------------------------------------------------------------------


def step(n, title, wait=None):
    """Starts step n. wait: how long it waits, in seconds, if not the default."""
    global current_step, action_timeout, check_timeout
    current_step = n
    action_timeout = ACTION_TIMEOUT if wait is None else wait
    check_timeout = CHECK_TIMEOUT if wait is None else wait
    page.set_default_timeout(action_timeout * 1000)
    print(f"{n:>3}. {title}", flush=True)


def site(path):
    """An address on the site under test: the recorded site, or --base-url."""
    return (options.base_url or RECORDED_SITE) + path


def goto(url):
    try:
        page.goto(url)
    except PlaywrightError as err:
        raise RuntimeError(f"Navigation to {url} failed: {first_line(err)}") from None
    settle()


def find(selector):
    return page.locator("css=" + selector).first


def act(selector, action):
    """Runs an action on an element once it's ready, then lets the page settle."""
    try:
        action(find(selector))
    except PlaywrightTimeoutError:
        raise RuntimeError(f"Element not found or not clickable: {selector}") from None
    settle()


def click(selector):
    act(selector, lambda el: el.click())


def press_enter(selector):
    act(selector, lambda el: el.press("Enter"))


def select_option(selector, value):
    act(selector, lambda el: el.select_option(value=value))


def fill(selector, value):
    def action(el):
        el.fill(value)
        el.dispatch_event("change")

    act(selector, action)


def settle():
    """Gives any navigation started by the last step time to begin, then waits for it to load."""
    page.wait_for_timeout(300)
    try:
        page.wait_for_load_state("load", timeout=action_timeout * 1000)
    except PlaywrightError:
        pass


def capture(selector, name):
    """Waits for the element to show text, and returns it."""
    deadline = time.monotonic() + action_timeout
    last = None
    while True:
        text = read_text(selector)
        if isinstance(text, str):
            last = text
            if text:
                return text
        if time.monotonic() >= deadline:
            state = "not found" if last is None else "empty"
            raise RuntimeError(f"Nothing to capture as {{{{{name}}}}}: {selector} was {state}.")
        page.wait_for_timeout(100)


def check(selector, match, expected):
    """
    Waits for the element to show the expected text ('contains' or 'equals'). An 'excludes' check passes
    once the text has stayed away for EXCLUDES_QUIET; a missing element counts as not showing it.
    """
    global checks_met
    deadline = time.monotonic() + check_timeout
    last = None
    quiet_since = None
    while True:
        text = read_text(selector)
        # A URL check on a path ignores the origin, so it holds on any copy of the site.
        if selector == "@url" and isinstance(text, str) and expected.startswith("/"):
            text = re.sub(URL_ORIGIN, "", text, flags=re.I)
        if text is not BETWEEN_PAGES:
            if match == "excludes":
                if matches(text or "", expected, match):
                    if quiet_since is None:
                        quiet_since = time.monotonic()
                    if time.monotonic() - quiet_since >= EXCLUDES_QUIET:
                        checks_met += 1
                        return
                else:
                    quiet_since = None
                    last = text or ""
            elif text is not None:
                last = text
                if matches(text, expected, match):
                    checks_met += 1
                    return
        if time.monotonic() >= deadline:
            raise RuntimeError(check_failure(selector, match, expected, excerpt(last or "", expected, match)))
        page.wait_for_timeout(100)


TEXT_OF = """${TEXT_OF}"""
URL_ORIGIN = ${lit(URL_ORIGIN)}

BETWEEN_PAGES = object()


def read_text(selector):
    """What the element shows, None if it's missing, BETWEEN_PAGES if the page is between documents."""
    try:
        text = page.evaluate(TEXT_OF, selector)
    except PlaywrightError:
        return BETWEEN_PAGES
    return None if text is None else normalize(text)


def normalize(text):
    return re.sub(r"\\s+", " ", text).strip()


def matches(actual, expected, match):
    a = normalize(actual)
    e = normalize(expected)
    if match == "equals":
        return a == e
    return (e not in a) if match == "excludes" else (e in a)


def check_failure(selector, match, expected, actual):
    if selector == "@url":
        how = {"contains": "to contain", "equals": "to be", "excludes": "not to contain"}[match]
        return f"Expected the URL {how} “{expected}”, but it was “{actual}”."
    target = "the page" if selector == "body" else selector
    if match == "excludes":
        return f"Expected {target} not to show “{expected}”, but it showed “{actual}”."
    how = "to be exactly" if match == "equals" else "to show"
    if actual == "":
        return f"Expected {target} {how} “{expected}”, but it was empty or missing."
    return f"Expected {target} {how} “{expected}”, but it showed “{actual}”."


def excerpt(actual, expected, match):
    """The part of what the page showed worth printing: around unwanted text, or the start."""
    a = normalize(actual)
    if len(a) <= 120:
        return a
    at = a.find(normalize(expected)) if match == "excludes" else -1
    if at == -1:
        return a[:120] + "…"
    start = max(0, at - 40)
    end = min(len(a), start + max(120, len(normalize(expected)) + 80))
    return ("…" if start > 0 else "") + a[start:end] + ("…" if end < len(a) else "")


def first_line(err):
    return (str(err).splitlines() or [""])[0]


def parse_args():
    parser = argparse.ArgumentParser(description=TEST_NAME)
    parser.add_argument("--headed", action="store_true", help="Show the browser while the test runs.")
    parser.add_argument(
        "--browser",
        choices=["chrome", "msedge", "chromium"],
        default=DEFAULT_BROWSER,
        help=f"Defaults to {DEFAULT_BROWSER}. Chromium is downloaded on first use.",
    )
    parser.add_argument("--base-url", help="Run against another copy of the site, such as a staging server.")
    args = parser.parse_args()
    if args.base_url is not None:
        if not re.match(r"^https?://[^/]", args.base_url, re.I):
            parser.error("--base-url must be an http or https address, such as https://staging.example.com.")
        args.base_url = args.base_url.rstrip("/")
        if RECORDED_SITE is None:
            print("--base-url has no effect: this test opens a file.", file=sys.stderr)
    return args


def read_secrets():
    missing = [name for name in SECRETS if name not in os.environ]
    if missing:
        lines = "\\n".join(f"  {name}  {SECRETS[name]}" for name in missing)
        print(f"Set these environment variables first:\\n{lines}", file=sys.stderr)
        sys.exit(2)
    return {name: os.environ[name] for name in SECRETS}


if __name__ == "__main__":
    sys.exit(main())
`
}

function dotnetScript(p: Plan, recordedIn: string): string {
  const steps = body(p, {
    await: 'await ',
    end: ';',
    fn: pascal,
    values: (n) => `values[${lit(n)}]`,
    secret: (e) => `secrets[${lit(e)}]`,
    wait: String
  })
  return `#:package Microsoft.Playwright@${PLAYWRIGHT.dotnet}

${comment(headerLines(p, 'dotnet', recordedIn), '//')}

using System.Diagnostics;
using System.Text.RegularExpressions;
using Microsoft.Playwright;

const string TestName = ${lit(p.name)};
// The site the test was recorded on. --base-url replaces it.
string? recordedSite = ${p.site ? lit(p.site) : 'null'};
const string DefaultBrowser = ${lit(p.browser)};
const string FailureScreenshot = ${lit(p.file.replace(/\.\w+$/, '') + '-failure.png')};
const int Checks = ${p.checks};
const string Usage = ${lit(usage(p, 'dotnet'))};
// Reads what an element shows: a field's value, a select's chosen option, or its text; for "@url", the page's URL.
const string TextOf = """
    ${TEXT_OF.split('\n').join('\n    ')}
    """;
const string UrlOrigin = ${lit(URL_ORIGIN)};
// Environment variables holding typed passwords.
var secretFields = new Dictionary<string, string>
{${p.secrets.map((s) => `\n    [${lit(s.env)}] = ${lit(s.field)},`).join('')}${p.secrets.length ? '\n' : ''}};

const int ActionTimeout = ${ms(DEFAULT_WAIT_MS)}; // ms to wait for an element, unless the step sets its own
const int CheckTimeout = ${ms(DEFAULT_CHECK_WAIT_MS)}; // ms a check waits for the page to show the expected text, unless it sets its own
const int ExcludesQuiet = 1_500; // ms unwanted text must stay away

Console.OutputEncoding = System.Text.Encoding.UTF8;

var headed = false;
var browserName = DefaultBrowser;
string? baseUrl = null;
for (var i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--headed":
            headed = true;
            break;
        case "--browser" when i + 1 < args.Length:
            browserName = args[++i];
            break;
        case "--base-url" when i + 1 < args.Length:
            baseUrl = args[++i].TrimEnd('/');
            break;
        case "--help":
        case "-h":
            Console.WriteLine(Usage);
            return 0;
        default:
            Console.Error.WriteLine($"Unknown option: {args[i]}\\n\\n{Usage}");
            return 2;
    }
}
if (browserName is not ("chrome" or "msedge" or "chromium"))
{
    Console.Error.WriteLine($"--browser must be chrome, msedge or chromium.\\n\\n{Usage}");
    return 2;
}
if (baseUrl is not null && !Regex.IsMatch(baseUrl, "^https?://[^/]", RegexOptions.IgnoreCase))
{
    Console.Error.WriteLine("--base-url must be an http or https address, such as https://staging.example.com.");
    return 2;
}
if (baseUrl is not null && recordedSite is null) Console.Error.WriteLine("--base-url has no effect: this test opens a file.");

var secrets = new Dictionary<string, string>();
var missing = new List<string>();
foreach (var (name, field) in secretFields)
{
    var value = Environment.GetEnvironmentVariable(name);
    if (value is null) missing.Add($"  {name}  {field}");
    else secrets[name] = value;
}
if (missing.Count > 0)
{
    Console.Error.WriteLine("Set these environment variables first:\\n" + string.Join("\\n", missing));
    return 2;
}

if (browserName == "chromium" && Microsoft.Playwright.Program.Main(["install", "chromium"]) != 0)
{
    Console.Error.WriteLine("Could not download Chromium.");
    return 2;
}
using var playwright = await Playwright.CreateAsync();
IBrowser browser;
try
{
    browser = await playwright.Chromium.LaunchAsync(new BrowserTypeLaunchOptions
    {
        Headless = !headed,
        Channel = browserName == "chromium" ? null : browserName,
    });
}
catch (PlaywrightException e)
{
    var label = browserName switch { "chrome" => "Google Chrome", "msedge" => "Microsoft Edge", _ => "Chromium" };
    Console.Error.WriteLine($"Could not start {label}. Is it installed? Try --browser chromium. ({FirstLine(e)})");
    return 2;
}
var page = await browser.NewPageAsync(headed
    ? new BrowserNewPageOptions { ViewportSize = ViewportSize.NoViewport }
    : new BrowserNewPageOptions { ViewportSize = new ViewportSize { Width = 1280, Height = 800 } });
page.SetDefaultTimeout(ActionTimeout);
var values = new Dictionary<string, string>(); // values captured so far, by name
var currentStep = 0;
// How long the current step waits for its element, and a check for its text.
var actionTimeout = ActionTimeout;
var checkTimeout = CheckTimeout;
var checksMet = 0;
var exitCode = 0;

try
{
${indent(steps, '    ')}

    Console.WriteLine($"\\nPassed: {TestName}{(checksMet > 0 ? $" ({checksMet} of {Checks} checks met)" : "")}");
}
catch (Exception e)
{
    exitCode = 1;
    Console.Error.WriteLine($"\\nFailed at step {currentStep}: {FirstLine(e)}");
    try
    {
        await page.ScreenshotAsync(new PageScreenshotOptions { Path = FailureScreenshot });
        Console.Error.WriteLine($"Screenshot: {Path.GetFullPath(FailureScreenshot)}");
    }
    catch (PlaywrightException) { }
}
finally
{
    await browser.CloseAsync();
}
return exitCode;

// Helpers ----------------------------------------------------------------------

// Starts step n. wait: how long it waits, in ms, if not the default.
void Step(int n, string title, int? wait = null)
{
    currentStep = n;
    actionTimeout = wait ?? ActionTimeout;
    checkTimeout = wait ?? CheckTimeout;
    page.SetDefaultTimeout(actionTimeout);
    Console.WriteLine($"{n,3}. {title}");
}

// An address on the site under test: the recorded site, or --base-url.
string Site(string path) => (baseUrl ?? recordedSite) + path;

async Task Goto(string url)
{
    try
    {
        await page.GotoAsync(url);
    }
    catch (PlaywrightException e)
    {
        throw new Exception($"Navigation to {url} failed: {FirstLine(e)}");
    }
    await Settle();
}

ILocator Find(string selector) => page.Locator("css=" + selector).First;

// Runs an action on an element once it's ready, then lets the page settle.
async Task Act(string selector, Func<ILocator, Task> action)
{
    try
    {
        await action(Find(selector));
    }
    catch (PlaywrightException e) when (e.GetType().Name == "TimeoutException")
    {
        throw new Exception($"Element not found or not clickable: {selector}");
    }
    await Settle();
}

Task Click(string selector) => Act(selector, el => el.ClickAsync());
Task PressEnter(string selector) => Act(selector, el => el.PressAsync("Enter"));
Task SelectOption(string selector, string value) => Act(selector, el => el.SelectOptionAsync(new SelectOptionValue { Value = value }));
Task Fill(string selector, string value) => Act(selector, async el =>
{
    await el.FillAsync(value);
    await el.DispatchEventAsync("change");
});

// Gives any navigation started by the last step time to begin, then waits for it to load.
async Task Settle()
{
    await page.WaitForTimeoutAsync(300);
    try
    {
        await page.WaitForLoadStateAsync(LoadState.Load, new PageWaitForLoadStateOptions { Timeout = actionTimeout });
    }
    catch (PlaywrightException) { }
}

// Waits for the element to show text, and returns it.
async Task<string> Capture(string selector, string name)
{
    var clock = Stopwatch.StartNew();
    string? last = null;
    while (true)
    {
        var (betweenPages, text) = await ReadText(selector);
        if (!betweenPages && text is not null)
        {
            last = text;
            if (text != "") return text;
        }
        if (clock.ElapsedMilliseconds >= actionTimeout)
        {
            throw new Exception($"Nothing to capture as {{{{{name}}}}}: {selector} was {(last is null ? "not found" : "empty")}.");
        }
        await page.WaitForTimeoutAsync(100);
    }
}

// Waits for the element to show the expected text ("contains" or "equals"). An "excludes" check passes
// once the text has stayed away for ExcludesQuiet; a missing element counts as not showing it.
async Task Check(string selector, string match, string expected)
{
    var clock = Stopwatch.StartNew();
    string? last = null;
    long? quietSince = null;
    while (true)
    {
        var (betweenPages, text) = await ReadText(selector);
        // A URL check on a path ignores the origin, so it holds on any copy of the site.
        if (selector == "@url" && text is not null && expected.StartsWith('/')) text = Regex.Replace(text, UrlOrigin, "", RegexOptions.IgnoreCase);
        if (!betweenPages)
        {
            if (match == "excludes")
            {
                if (Matches(text ?? "", expected, match))
                {
                    quietSince ??= clock.ElapsedMilliseconds;
                    if (clock.ElapsedMilliseconds - quietSince.Value >= ExcludesQuiet)
                    {
                        checksMet++;
                        return;
                    }
                }
                else
                {
                    quietSince = null;
                    last = text ?? "";
                }
            }
            else if (text is not null)
            {
                last = text;
                if (Matches(text, expected, match))
                {
                    checksMet++;
                    return;
                }
            }
        }
        if (clock.ElapsedMilliseconds >= checkTimeout)
        {
            throw new Exception(CheckFailure(selector, match, expected, Excerpt(last ?? "", expected, match)));
        }
        await page.WaitForTimeoutAsync(100);
    }
}

// What the element shows, null if it's missing; BetweenPages when the page is between documents.
async Task<(bool BetweenPages, string? Text)> ReadText(string selector)
{
    try
    {
        var text = await page.EvaluateAsync<string?>(TextOf, selector);
        return (false, text is null ? null : Normalize(text));
    }
    catch (PlaywrightException)
    {
        return (true, null);
    }
}

static string Normalize(string text) => Regex.Replace(text, @"\\s+", " ").Trim();

static bool Matches(string actual, string expected, string match)
{
    var a = Normalize(actual);
    var e = Normalize(expected);
    if (match == "equals") return a == e;
    return match == "excludes" ? !a.Contains(e) : a.Contains(e);
}

static string CheckFailure(string selector, string match, string expected, string actual)
{
    if (selector == "@url")
    {
        var urlHow = match == "equals" ? "to be" : match == "excludes" ? "not to contain" : "to contain";
        return $"Expected the URL {urlHow} “{expected}”, but it was “{actual}”.";
    }
    var target = selector == "body" ? "the page" : selector;
    if (match == "excludes") return $"Expected {target} not to show “{expected}”, but it showed “{actual}”.";
    var how = match == "equals" ? "to be exactly" : "to show";
    return actual == ""
        ? $"Expected {target} {how} “{expected}”, but it was empty or missing."
        : $"Expected {target} {how} “{expected}”, but it showed “{actual}”.";
}

// The part of what the page showed worth printing: around unwanted text, or the start.
static string Excerpt(string actual, string expected, string match)
{
    var a = Normalize(actual);
    if (a.Length <= 120) return a;
    var at = match == "excludes" ? a.IndexOf(Normalize(expected), StringComparison.Ordinal) : -1;
    if (at == -1) return a[..120] + "…";
    var start = Math.Max(0, at - 40);
    var end = Math.Min(a.Length, start + Math.Max(120, Normalize(expected).Length + 80));
    return (start > 0 ? "…" : "") + a[start..end] + (end < a.Length ? "…" : "");
}

static string FirstLine(Exception e) => e.Message.Split('\\n')[0].TrimEnd('\\r');

`
}
