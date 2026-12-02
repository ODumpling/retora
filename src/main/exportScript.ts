import { isStateMatch, PAGE_URL, referencedNames, STATE_PROBE, templatePieces, TEXT_OF_SOURCE, URL_ORIGIN, variableEnvName } from '../shared/checks'
import { isCriterion } from '../shared/requests'
import { cleanBoxPoint, DEFAULT_CHECK_WAIT_MS, DEFAULT_WAIT_MS, describeStep, oneLine, readsOnly, stepList, usesTabs } from '../shared/steps'
import { formatBytes, MAX_UPLOAD_BYTES } from '../shared/uploads'
import { generatedKind, isUnknownRandom, type GeneratedKind } from '../shared/generated'
import { rowValues } from '../shared/data'
import { startsWithOrigin } from './urls'
import type { BoxPoint, BrowserKind, RunnableTest, ScreenSize, ScriptLanguage, Step, SuiteVariable, TestEnvironment, UploadFile } from '../shared/types'
import { SCROLL_GROWTH_WAIT_MS, SCROLL_TO_SOURCE, scrollOffset } from '../shared/scroll'
import { POPUP_FULL_SCREEN, screenLabel } from '../shared/screens'

export type { ScriptLanguage }

/**
 * Turns a saved test into a self-contained Playwright script a developer can run from the command line,
 * in Node.js, Python or C# (.NET). The script replays the steps the way Retora does: it waits for
 * elements, settles after each action, reads captured values again and checks what the page shows.
 * Typed passwords stay out of the file; the script reads them from environment variables.
 * Suite variables the test uses default to their value on the recorded site; an environment variable
 * or --var replaces them. Generated values, such as {{random.email}}, are made as the script starts, as Retora
 * makes them for a replay, and printed.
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
  /** The suite the test is in, to list its environments in the script's header and give its variables their values. */
  suite?: { name: string; environments: TestEnvironment[]; variables?: SuiteVariable[] }
  /** The content of each file the test uploads, by SHA-256. The script carries them. */
  files?: Map<string, Buffer>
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

/** A part of typed text or a check's expected text: literal text, a variable or value captured earlier, or the site's address. */
type Part = { text: string } | { value: string } | { site: string }

type Op =
  | { kind: 'goto'; url: string; onSite: boolean }
  | { kind: 'click' | 'press'; selector: string }
  | { kind: 'hover'; selector: string; at?: BoxPoint }
  | { kind: 'fill'; selector: string; value: Part[]; secret?: string }
  | { kind: 'select'; selector: string; value: string }
  /** Indexes into the plan's files. */
  | { kind: 'upload'; selector: string; files: number[] }
  /** `from` and `to`: where in each element the mouse is pressed and let go; the centre if missing. */
  | { kind: 'drag'; selector: string; target: string; from?: BoxPoint; to?: BoxPoint }
  | { kind: 'scroll'; selector: string; x: number; y: number }
  | { kind: 'capture'; selector: string; name: string }
  | { kind: 'check'; selector: string; match: string; expected: Part[] }
  /** A check on an element's state: visible, hidden, enabled, disabled, an attribute's value, or a count. */
  | { kind: 'check_state'; selector: string; match: string; attribute: string; expected: Part[] }
  /** `onSite`: `url` is a path on the site under test, so --base-url moves it. */
  | { kind: 'request'; method: string; url: string; onSite: boolean; status: number }
  /**
   * A check the script leaves out: a database check, as the script doesn't connect to the database, or a screenshot
   * check, whose baseline picture is kept in Retora.
   */
  | { kind: 'skip'; what: 'database' | 'screenshot' }
  | { kind: 'dialog'; n: number }

interface Plan {
  name: string
  file: string
  /** Origin of the site the test was recorded on; null when it opens a file. */
  site: string | null
  browser: 'chrome' | 'msedge'
  /** Screen size or device the page runs at; missing for the window's own size (headless: 1280 × 800). */
  screen?: ScreenSize
  /** `wait`: the step's own wait time in ms, if it has one. */
  steps: { n: number; title: string; op: Op; wait?: number }[]
  /** How to answer each dialog the page shows, by the number of its step. */
  dialogs: PlanDialog[]
  /** Steps that only read the page (captures and checks), which a dialog step may come after. */
  readsOnly: number[]
  /** Environment variables holding typed passwords, with what each is typed into. */
  secrets: { env: string; field: string }[]
  /** Checks the script runs; database and screenshot checks are left out. */
  checks: number
  /** Numbers of the database and screenshot checks left out. */
  skipped: { n: number; what: 'database' | 'screenshot' }[]
  suite?: ExportContext['suite']
  /**
   * `{{name}}`s the steps use other than values the test captures: the suite's variables, with their value on
   * the recorded site and in each environment that has its own, and names the suite doesn't have (no value).
   */
  /** `column`: a column of the test's data, whose `value` is its first row's. */
  vars: { name: string; env: string; value?: string; byEnv: { env: string; value: string }[]; column?: boolean }[]
  /** The test's data, which Retora replays once per row of; the script runs once, with the first row's values. */
  data?: { file: string; rows: number }
  /** The saved state the test starts from in Retora, which the script doesn't load. */
  startState?: string
  /** How many responses Retora mocks on replay, which the script doesn't. */
  mocks?: number
  /** Values the script makes up as it starts, such as `{{random.email}}`, in the order the steps first use them. */
  generated: { name: string; kind: GeneratedKind }[]
  /** Files the test uploads, base64-encoded; the script carries them. */
  files: { name: string; mimeType: string; data: string }[]
}

interface PlanDialog {
  n: number
  kind: string
  message: string
  accept: boolean
  /** Typed into a prompt; null when nothing is typed. */
  text: string | null
}

/** Typed text or a check's expected text as literal text and values, read as Retora reads it (templatePieces). */
function parts(template: string): Part[] {
  const out = templatePieces(template).map((p): Part => ('text' in p ? p : { value: p.name }))
  return out.length ? out : [{ text: '' }]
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

function plan(test: RunnableTest, lang: ScriptLanguage, ctx: ExportContext): Plan {
  if (usesTabs(test.steps)) throw new Error('This test uses more than one tab, which exported scripts can’t follow yet.')
  const origin = new URL(test.startUrl).origin
  const site = origin === 'null' ? null : origin
  const secrets: Plan['secrets'] = []
  /** Env var by typed value, so a password typed twice (say, to confirm it) is set once. */
  const byValue = new Map<string, string>()
  const secretFor = (selector: string, value: string, n: number): string => {
    const known = byValue.get(value)
    if (known) return known
    // RETORA_VAR_* hold suite variables, so a password field named var-email doesn't share {{email}}'s.
    const base = secretName(selector).replace(/^RETORA_VAR_/, 'RETORA_SECRET_VAR_')
    let env = base
    for (let i = 2; secrets.some((s) => s.env === env); i++) env = `${base}_${i}`
    byValue.set(value, env)
    secrets.push({ env, field: `typed into ${selector} at step ${n}` })
    return env
  }
  const files: Plan['files'] = []
  const fileIndex = new Map<string, number>()
  const fileFor = (f: UploadFile, n: number): number => {
    const key = JSON.stringify([f.sha256, f.name, f.type])
    const known = fileIndex.get(key)
    if (known !== undefined) return known
    const content = f.sha256 ? ctx.files?.get(f.sha256) : undefined
    if (!content) throw new Error(`Step ${n}: no copy of “${f.name}” is kept with the test.`)
    files.push({ name: f.name, mimeType: f.type, data: content.toString('base64') })
    fileIndex.set(key, files.length - 1)
    return files.length - 1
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
      case 'hover':
        return { kind: 'hover', selector: step.selector, at: cleanBoxPoint(step.point) }
      case 'press':
        return { kind: 'press', selector: step.selector }
      case 'drag':
        return { kind: 'drag', selector: step.selector, target: step.target, from: cleanBoxPoint(step.sourceAt), to: cleanBoxPoint(step.targetAt) }
      case 'fill':
        return step.secret
          ? { kind: 'fill', selector: step.selector, value: [], secret: secretFor(step.selector, step.value, n) }
          : { kind: 'fill', selector: step.selector, value: parts(step.value) }
      case 'select':
        return { kind: 'select', selector: step.selector, value: step.value }
      case 'upload': {
        const indexes = step.files.map((f) => fileFor(f, n))
        // Playwright takes at most 50 MB of file contents in one call, as a recording keeps each file up to that size.
        const total = step.files.reduce((sum, f) => sum + (ctx.files?.get(f.sha256!)?.length ?? 0), 0)
        if (total > MAX_UPLOAD_BYTES) {
          throw new Error(`Step ${n} uploads ${formatBytes(total)} in all, more than the ${formatBytes(MAX_UPLOAD_BYTES)} an exported script can upload in one step.`)
        }
        return { kind: 'upload', selector: step.selector, files: indexes }
      }
      case 'scroll':
        // Numbers go into the script's code as they are, so only numbers do.
        return { kind: 'scroll', selector: step.selector, x: scrollOffset(step.x) ?? 0, y: scrollOffset(step.y) ?? 0 }
      case 'capture':
        return { kind: 'capture', selector: step.selector, name: step.name }
      case 'check': {
        if (isStateMatch(step.match)) {
          return { kind: 'check_state', selector: step.selector, match: step.match, attribute: step.attribute ?? '', expected: parts(step.expected) }
        }
        // A URL check expecting a page of the recorded site follows --base-url, like navigation does.
        const expected =
          step.selector === PAGE_URL && site !== null && startsWithOrigin(step.expected, site)
            ? [{ site: '' }, ...parts(step.expected.slice(site.length))]
            : parts(step.expected)
        return { kind: 'check', selector: step.selector, match: step.match, expected }
      }
      case 'request': {
        const onSite = site !== null && startsWithOrigin(step.url, site)
        return { kind: 'request', method: step.method, url: onSite ? step.url.slice(site.length) : step.url, onSite, status: step.status }
      }
      case 'query':
        return { kind: 'skip', what: 'database' }
      case 'screenshot':
        return { kind: 'skip', what: 'screenshot' }
      case 'dialog':
        return { kind: 'dialog', n }
    }
  }
  const steps = test.steps.map((s, i) => ({ n: i + 1, title: describeStep(s), op: op(s, i + 1), wait: s.waitMs }))
  const dialogs: PlanDialog[] = []
  test.steps.forEach((s, i) => {
    if (s.type !== 'dialog') return
    dialogs.push({ n: i + 1, kind: s.dialog, message: oneLine(s.message), accept: s.accept, text: s.accept && s.dialog === 'prompt' ? (s.text ?? '') : null })
  })
  const suiteVars = ctx.suite?.variables ?? []
  const envs = ctx.suite?.environments ?? []
  // Names a step uses before any capture gives them a value. Database checks aren't exported, so only typed text and page checks count.
  // A generated value is made unless a suite variable has its name (`now`) or a capture gave it a value first.
  const captured = new Set<string>()
  const used = new Set<string>()
  const generated = new Map<string, GeneratedKind>()
  const columns = test.data?.columns ?? []
  for (const s of test.steps) {
    const names = s.type === 'check' ? referencedNames(s.expected) : s.type === 'fill' && !s.secret ? referencedNames(s.value) : []
    for (const name of names) {
      const kind = generatedKind(name)
      if (captured.has(name) || isUnknownRandom(name)) continue // an unknown {{random.…}} fails at its step, as in Retora
      if (kind && !suiteVars.some((v) => v.name === name) && !columns.includes(name)) generated.set(name, kind)
      else used.add(name)
    }
    if (s.type === 'capture') captured.add(s.name)
  }
  const vars = [...used].map((name): Plan['vars'][number] => {
    // A row's value wins over a suite variable's, as in Retora.
    if (columns.includes(name)) return { name, env: variableEnvName(name), value: rowValues(test.data!, 0)[name], byEnv: [], column: true }
    const v = suiteVars.find((x) => x.name === name)
    const byEnv = v ? envs.flatMap((e) => (v.byEnv[e.id] ? [{ env: e.name, value: v.byEnv[e.id] }] : [])) : []
    return { name, env: variableEnvName(name), ...(v ? { value: v.value } : {}), byEnv }
  })
  return {
    name: test.name,
    file: scriptFileName(test.name, lang),
    site,
    browser: test.browser === 'msedge' ? 'msedge' : 'chrome',
    ...(test.screen ? { screen: test.screen } : {}),
    steps,
    dialogs,
    readsOnly: test.steps.flatMap((s, i) => (readsOnly(s) ? [i + 1] : [])),
    secrets,
    checks: test.steps.filter((s) => isCriterion(s) && s.type !== 'query' && s.type !== 'screenshot').length,
    skipped: steps.flatMap((s) => (s.op.kind === 'skip' ? [{ n: s.n, what: s.op.what }] : [])),
    suite: ctx.suite,
    vars,
    ...(test.startState ? { startState: test.startState } : {}),
    ...(test.mocks?.length ? { mocks: test.mocks.length } : {}),
    generated: [...generated].map(([name, kind]) => ({ name, kind })),
    ...(test.data ? { data: { file: test.data.file, rows: test.data.rows.length } } : {}),
    files
  }
}

/**
 * A string literal. JSON's escapes (\" \\ \n \t \uXXXX …) mean the same in JavaScript, Python and C#.
 * U+2028/9 are escaped too, since some tools treat them as line breaks, and U+0085, which ends a line in C#.
 */
const lit = (s: string): string =>
  JSON.stringify(s).replace(/[\u{0085}\u{2028}\u{2029}]/gu, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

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
  if (p.vars.length) lines.push(`  --var NAME=VALUE  Set a variable used as {{NAME}}, such as --var ${p.vars[0].name}=… Repeatable.`)
  return lines
}

function headerLines(p: Plan, lang: ScriptLanguage, recordedIn: string): string[] {
  const run = RUN[lang](p.file)
  const lines = [
    `${p.name}`,
    `Exported from Retora. Recorded in ${recordedIn}${p.site ? ` on ${p.site}` : ''}.`,
    `${p.steps.length} step${p.steps.length === 1 ? '' : 's'}${p.checks ? `, ${p.checks} check${p.checks === 1 ? '' : 's'}` : ''}.`,
    ...(p.screen ? [screenLine(p.screen)] : []),
    '',
    ...run.how,
    '',
    'Options:',
    ...optionLines(p)
  ]
  const envs = p.site ? (p.suite?.environments ?? []) : []
  if (envs.length) {
    const width = Math.max(...envs.map((e) => e.name.length))
    const values = (env: string) => p.vars.flatMap((v) => v.byEnv.filter((b) => b.env === env).map((b) => ({ v, flag: `${v.name}=${b.value}` })))
    /** A value with a line break can't be shown on a comment line; its environment variable is named instead. */
    const breaks = /[\r\n\u0085\u2028\u2029]/
    const flag = ({ v, flag }: ReturnType<typeof values>[number]): string => (breaks.test(flag) ? ` (and set ${v.env})` : ` --var ${shellWord(flag)}`)
    lines.push(
      '',
      `Environments of the ${p.suite!.name} suite:`,
      ...envs.map((e) => `  ${e.name.padEnd(width)}  --base-url ${e.baseUrl}${values(e.name).map(flag).join('')}`)
    )
    if (envs.some((e) => values(e.name).some((x) => !breaks.test(x.flag) && shellWord(x.flag) !== x.flag))) {
      lines.push('Values are quoted for a POSIX shell. In PowerShell or cmd, set the RETORA_VAR_ environment variable instead.')
    }
  }
  if (p.vars.length) {
    const width = Math.max(...p.vars.map((v) => v.env.length))
    lines.push(
      '',
      'Variables the steps use as {{name}}. Set the environment variable or pass --var to change one:',
      ...p.vars.map(
        (v) =>
          `  ${v.env.padEnd(width)}  {{${v.name}}}, ${
            v.column ? `“${v.value}” in row 1 of ${p.data!.file}` : v.value !== undefined ? `“${v.value}” on the recorded site` : 'not a suite variable: no value'
          }`
      )
    )
  }
  if (p.data) {
    lines.push(
      '',
      `In Retora the test replays once per row of ${p.data.file} (${p.data.rows} ${p.data.rows === 1 ? 'row' : 'rows'}). The script runs once,`,
      'with the first row’s values; set its columns’ variables to run another row’s.'
    )
  }
  if (p.generated.length) {
    const width = Math.max(...p.generated.map((g) => g.name.length + 4))
    lines.push(
      '',
      'Values made up for each run, as Retora makes them; the script prints them as it starts:',
      ...p.generated.map((g) => `  ${`{{${g.name}}}`.padEnd(width)}  ${GENERATED_ABOUT[g.kind]}`)
    )
  }
  if (p.files.length) {
    lines.push('', `The ${p.files.length === 1 ? 'file' : `${p.files.length} files`} it uploads ${p.files.length === 1 ? 'is' : 'are'} kept at the end of this script.`)
  }
  if (p.startState) {
    lines.push(
      '',
      `In Retora the test starts from the saved state “${oneLine(p.startState)}”. Saved states hold sign-in cookies,`,
      'so they aren’t exported: the script starts in an empty browser, signed out.'
    )
  }
  if (p.mocks) {
    const them = p.mocks === 1 ? 'its mocked response isn’t' : `its ${p.mocks} mocked responses aren’t`
    lines.push('', `In Retora the test replays with mocked responses; ${them} exported: the script gets the site’s own.`)
  }
  const skipped = (what: 'database' | 'screenshot'): string => stepList(p.skipped.filter((s) => s.what === what).map((s) => s.n - 1))
  if (p.skipped.some((s) => s.what === 'database')) {
    lines.push('', `Database checks aren’t exported: the script doesn’t connect to the database, so it skips ${skipped('database')}.`)
  }
  if (p.skipped.some((s) => s.what === 'screenshot')) {
    lines.push('', `Screenshot checks aren’t exported: their baseline pictures are kept in Retora, so the script skips ${skipped('screenshot')}.`)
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

/** What each kind of generated value is, for the script's header. */
const GENERATED_ABOUT: Record<GeneratedKind, string> = {
  email: 'a new email address at example.com',
  number: 'a new number of 8 digits',
  now: 'the time the run starts, in UTC (ISO 8601)'
}

/** The GENERATED table's comment, the same in each language. */
const GENERATED_DOC = 'Values made up as the run starts, used as {{name}}, and their kind: an email address, a number or the time'

/** A word for a POSIX shell, quoted when it needs to be. */
const shellWord = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)
/** Above the script that opens popups full screen, as Retora does on a phone or tablet. */
const POPUP_COMMENT = {
  '//': '// On a phone or tablet a popup opens full screen, whatever size it asks for, as in Retora.',
  '#': '# On a phone or tablet a popup opens full screen, whatever size it asks for, as in Retora.'
}

/** The header's note of the screen the test runs at. */
function screenLine(s: ScreenSize): string {
  if (!s.device) return `Runs at ${screenLabel(s)}${s.scale ? `, scale ${s.scale}` : ''}.`
  return `Runs as ${s.device}: ${s.width} × ${s.height}${s.scale ? `, scale ${s.scale}` : ''}${s.mobile ? ', touch' : ''}${s.userAgent ? ', its user agent' : ''}.`
}

function usage(p: Plan, lang: ScriptLanguage): string {
  return [`Usage: ${RUN[lang](p.file).usage}`, '', 'Options:', ...optionLines(p)].join('\n')
}

/** Comment lines; user text such as a test name can't end the comment early. */
const comment = (lines: string[], prefix: string): string =>
  lines
    // C# also ends a // comment at U+0085 (NEL).
    .map((l) => l.replace(/[\r\n\u0085\u2028\u2029]+/g, ' '))
    .map((l) => (l ? `${prefix} ${l}` : prefix))
    .join('\n')

/** Reads what a check or capture sees: the URL for @url, a field's value, a select's chosen option, or text. Same as Retora's replay. */
const TEXT_OF = TEXT_OF_SOURCE

export function exportScript(test: RunnableTest, lang: ScriptLanguage, ctx: ExportContext = {}): string {
  // A screenshot check is skipped wherever it is, so its iframe doesn't matter.
  const framed = test.steps.findIndex((s) => s.frame?.length && s.type !== 'screenshot')
  if (framed !== -1) throw new Error(`Step ${framed + 1} is inside an iframe, and steps in iframes can’t be exported as a script yet.`)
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
    /** Starts a comment line. */
    comment: string
    fn: (name: string) => string
    values: (name: string) => string
    secret: (env: string) => string
    /** A point in an element's box, or the language's null for its centre. */
    point: (p: BoxPoint | undefined) => string
    /** A step's own wait time, given in ms, as the script's step helper takes it. */
    wait: (ms: number) => string
  }
): string {
  const expr = (ps: Part[]): string =>
    ps.map((x) => ('text' in x ? lit(x.text) : 'site' in x ? `${l.fn('site')}(${lit(x.site)})` : `${l.fn('value')}(${lit(x.value)})`)).join(' + ')
  const call = (op: Exclude<Op, { kind: 'skip' }>): string => {
    switch (op.kind) {
      case 'goto':
        return `${l.await}${l.fn('goto')}(${op.onSite ? `${l.fn('site')}(${lit(op.url)})` : lit(op.url)})`
      case 'click':
        return `${l.await}${l.fn('click')}(${lit(op.selector)})`
      case 'hover':
        return `${l.await}${l.fn('hover')}(${lit(op.selector)}${op.at ? `, ${l.point(op.at)}` : ''})`
      case 'press':
        return `${l.await}${l.fn('press_enter')}(${lit(op.selector)})`
      case 'drag':
        return `${l.await}${l.fn('drag')}(${lit(op.selector)}, ${lit(op.target)}${op.from || op.to ? `, ${l.point(op.from)}, ${l.point(op.to)}` : ''})`
      case 'fill':
        return `${l.await}${l.fn('fill')}(${lit(op.selector)}, ${op.secret ? l.secret(op.secret) : expr(op.value)})`
      case 'select':
        return `${l.await}${l.fn('select_option')}(${lit(op.selector)}, ${lit(op.value)})`
      case 'upload':
        return `${l.await}${l.fn('upload')}(${lit(op.selector)}, [${op.files.join(', ')}])`
      case 'scroll':
        return `${l.await}${l.fn('scroll')}(${lit(op.selector)}, ${op.x}, ${op.y})`
      case 'capture':
        return `${l.values(op.name)} = ${l.await}${l.fn('capture')}(${lit(op.selector)}, ${lit(op.name)})`
      case 'check':
        return `${l.await}${l.fn('check')}(${lit(op.selector)}, ${lit(op.match)}, ${expr(op.expected)})`
      case 'check_state':
        return `${l.await}${l.fn('check_state')}(${lit(op.selector)}, ${lit(op.match)}, ${lit(op.attribute)}, ${expr(op.expected)})`
      case 'request':
        return `${l.await}${l.fn('check_request')}(${lit(op.method)}, ${op.onSite ? `${l.fn('site')}(${lit(op.url)})` : lit(op.url)}, ${op.status})`
      case 'dialog':
        return `${l.await}${l.fn('dialog')}(${op.n})`
    }
  }
  return p.steps
    .map((s) =>
      s.op.kind === 'skip'
        ? comment([`Step ${s.n} is a ${s.op.what} check, which isn’t exported: ${s.title}`], l.comment)
        : `${l.fn('step')}(${s.n}, ${lit(s.title)}${s.wait === undefined ? '' : `, ${l.wait(s.wait)}`})${l.end}\n${call(s.op)}${l.end}`
    )
    .join('\n\n')
}

/** Milliseconds as a JavaScript or C# literal, such as 10_000. */
const ms = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, '_')

const camel = (name: string): string => name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())

/** The VARIABLES table's comment, the same in each language. */
const VARIABLES_DOC = 'Variables the steps use as {{name}}: the environment variable that sets each, and its value on the recorded site'
const pascal = (name: string): string => camel(name).replace(/^[a-z]/, (c) => c.toUpperCase())

function nodePageOptions(s: ScreenSize | undefined): string {
  if (!s) return '{ viewport: options.headed ? null : { width: 1280, height: 800 } }'
  const o = [`viewport: { width: ${s.width}, height: ${s.height} }`]
  if (s.scale) o.push(`deviceScaleFactor: ${s.scale}`)
  if (s.mobile) o.push('isMobile: true', 'hasTouch: true')
  if (s.userAgent) o.push(`userAgent: ${lit(s.userAgent)}`)
  return `{ ${o.join(', ')} }`
}

function pythonPageOptions(s: ScreenSize): string {
  const o = [`viewport={"width": ${s.width}, "height": ${s.height}}`]
  if (s.scale) o.push(`device_scale_factor=${s.scale}`)
  if (s.mobile) o.push('is_mobile=True', 'has_touch=True')
  if (s.userAgent) o.push(`user_agent=${lit(s.userAgent)}`)
  return o.join(', ')
}

function dotnetPageOptions(s: ScreenSize): string {
  const o = [`ViewportSize = new ViewportSize { Width = ${s.width}, Height = ${s.height} }`]
  if (s.scale) o.push(`DeviceScaleFactor = ${s.scale}f`)
  if (s.mobile) o.push('IsMobile = true', 'HasTouch = true')
  if (s.userAgent) o.push(`UserAgent = ${lit(s.userAgent)}`)
  return `new BrowserNewPageOptions { ${o.join(', ')} }`
}

function nodeScript(p: Plan, recordedIn: string): string {
  const steps = body(p, {
    await: 'await ',
    end: '',
    comment: '//',
    fn: camel,
    values: (n) => `values[${lit(n)}]`,
    secret: (e) => `secrets[${lit(e)}]`,
    point: (p) => (p ? `[${p.x}, ${p.y}]` : 'undefined'),
    wait: String
  })
  return `#!/usr/bin/env node
${comment(headerLines(p, 'node', recordedIn), '//')}

import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const TEST_NAME = ${lit(p.name)}
/** The site the test was recorded on. --base-url replaces it. */
const RECORDED_SITE = ${p.site ? lit(p.site) : 'null'}
const DEFAULT_BROWSER = ${lit(p.browser)}
/** Environment variables holding typed passwords. */
const SECRETS = {${p.secrets.map((s) => `\n  ${lit(s.env)}: ${lit(s.field)}`).join(',')}${p.secrets.length ? '\n' : ''}}
/** ${GENERATED_DOC}. */
const GENERATED = {${p.generated.map((g) => `\n  ${lit(g.name)}: ${lit(g.kind)}`).join(',')}${p.generated.length ? '\n' : ''}}
/** ${VARIABLES_DOC} (null: none). --var replaces both. */
const VARIABLES = {${p.vars.map((v) => `\n  ${lit(v.name)}: { env: ${lit(v.env)}, value: ${v.value !== undefined ? lit(v.value) : 'null'} }`).join(',')}${p.vars.length ? '\n' : ''}}
const PLAYWRIGHT_VERSION = ${lit(PLAYWRIGHT.node)}
const FAILURE_SCREENSHOT = ${lit(p.file.replace(/\.\w+$/, '') + '-failure.png')}
const USAGE = ${lit(usage(p, 'node'))}
const STEPS = ${p.steps.length}
/** Steps that only read the page, so a dialog that opens can't be theirs. */
const READS_ONLY = new Set([${p.readsOnly.join(', ')}])
/** How to answer each dialog the page shows, by the number of its step. */
const DIALOGS = {${p.dialogs.map((d) => `\n  ${d.n}: { kind: ${lit(d.kind)}, message: ${lit(d.message)}, accept: ${d.accept}, text: ${d.text === null ? 'null' : lit(d.text)} }`).join(',')}${p.dialogs.length ? '\n' : ''}}

const ACTION_TIMEOUT = ${ms(DEFAULT_WAIT_MS)} // how long to wait for an element, unless the step sets its own
const CHECK_TIMEOUT = ${ms(DEFAULT_CHECK_WAIT_MS)} // how long a check waits for the page to show the expected text, unless it sets its own
const EXCLUDES_QUIET = 1_500 // how long unwanted text must stay away
/** Reads what an element shows: a field's value, a select's chosen option, or its text; for '@url', the page's URL. */
const TEXT_OF = ${TEXT_OF}
/** How a check on an element's state stands now: { ok, actual, failure }. The same code Retora's replay runs. */
const STATE_PROBE = ${STATE_PROBE}
const URL_ORIGIN = new RegExp(${lit(URL_ORIGIN)}, 'i')
const SCROLL_GROWTH_WAIT = ${SCROLL_GROWTH_WAIT_MS} // how long a scroll waits for a list that's too short to load more
/** Scrolls an element to a position, letting a list load more on the way: 'ok', or 'missing', 'hidden' or 'fixed' if it never appears, shows or lets itself scroll there. */
const SCROLL_TO = ${SCROLL_TO_SOURCE}

const options = parseArgs(process.argv.slice(2))
const secrets = readSecrets()
const playwright = loadPlaywright()
const browser = await launch()
const page = await browser.newPage(${nodePageOptions(p.screen)})${p.screen?.mobile ? `
${POPUP_COMMENT['//']}
await page.context().addInitScript(${lit(POPUP_FULL_SCREEN)})` : ''}
page.setDefaultTimeout(ACTION_TIMEOUT)${p.files.length ? "\npage.on('filechooser', () => {}) // upload steps choose the files, so no file chooser opens" : ''}
/** Requests the page made, for network checks, and when the last action began. */
const requests = []
let actionStartedAt = Date.now()
page.on('request', (request) => requests.push({ request, at: Date.now() }))
page.on('response', (response) => {
  const e = requests.findLast((r) => r.request === response.request())
  if (e) e.status = response.status()
})
page.on('requestfailed', (request) => {
  const e = requests.findLast((r) => r.request === request)
  if (e && e.status === undefined) e.failed = request.failure()?.errorText ?? 'failed'
})
/** Variables, generated values, and values captured so far, by name. */
const values = { ...readVariables(), ...generateValues() }
let currentStep = 0
/** How long the current step waits for its element, and a check for its text. */
let actionTimeout = ACTION_TIMEOUT
let checkTimeout = CHECK_TIMEOUT
let checksMet = 0
let exitCode = 0
/** Dialog steps a dialog has opened for, and how each went: null once answered, or why it failed. */
const claimed = new Set()
const answered = new Map()
page.on('dialog', answerDialog)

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

/** A variable, or a value captured earlier. */
function value(name) {
  if (!Object.hasOwn(values, name)) {
    throw new Error(\`{{\${name}}} has no value: it isn’t a suite variable or captured before this step. Set it with --var \${name}=…\`)
  }
  return values[name]
}

/** An address on the site under test: the recorded site, or --base-url. */
function site(path) {
  return (options.baseUrl ?? RECORDED_SITE) + path
}

async function goto(url) {
  actionStartedAt = Date.now()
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
  actionStartedAt = Date.now()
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

/** Rests the pointer on an element: at "at", [x, y] as fractions of its width and height, or its middle. */
function hover(selector, at) {
  return act(selector, async (el) => {
    const box = at && (await el.waitFor(), await el.boundingBox())
    // Playwright measures the position from inside the element's border.
    const border = box ? await el.evaluate((e) => [e.clientLeft, e.clientTop]) : [0, 0]
    await el.hover(box ? { position: { x: box.width * at[0] - border[0], y: box.height * at[1] - border[1] } } : {})
  })
}

function pressEnter(selector) {
  return act(selector, (el) => el.press('Enter'))
}

/**
 * Holds the mouse down on one element and moves it onto another in steps, for HTML5 and pointer-event drags.
 * from and to say where in each element, as [x, y] fractions of its width and height; the middle if missing.
 * The source must be ready to press. The target need only be in the page when it's pressed, and is measured after:
 * the page may show it, move it or lay something over it once the drag begins.
 */
function drag(selector, target, from, to) {
  return act(selector, async (el) => {
    await el.hover({ trial: true })
    const start = await pointOn(await el.elementHandle(), from)
    const onto = await find(target).elementHandle()
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    const end = await pointOn(onto, to)
    await page.mouse.move(end.x, end.y, { steps: 10 })
    await page.mouse.up()
  })
}

/** A point given as fractions of the element's box (its middle if missing), on the page, once the element is shown. */
async function pointOn(el, at) {
  await el.waitForElementState('visible')
  await el.scrollIntoViewIfNeeded()
  const box = await el.boundingBox()
  const [x, y] = at ?? [0.5, 0.5]
  return { x: box.x + box.width * x, y: box.y + box.height * y }
}

function selectOption(selector, value) {
  return act(selector, (el) => el.selectOption({ value }))
}

async function scroll(selector, x, y) {
  actionStartedAt = Date.now()
  const deadline = Date.now() + actionTimeout
  let result
  // A page that moves on mid-scroll (say, a redirect) is scrolled again once the next one is there, while there's time.
  for (;;) {
    try {
      result = await page.evaluate(SCROLL_TO, [selector, x, y, Math.max(0, deadline - Date.now()), SCROLL_GROWTH_WAIT])
      break
    } catch (err) {
      if (Date.now() >= deadline) throw new Error(\`Couldn’t scroll \${selector}: \${firstLine(err)}\`)
      await page.waitForTimeout(100)
    }
  }
  if (result === 'hidden') throw new Error(\`Element not shown, so it can’t scroll: \${selector}\`)
  if (result === 'fixed') throw new Error(\`Element doesn’t scroll that way (its overflow is visible or clipped): \${selector}\`)
  if (result !== 'ok') throw new Error(\`Element not found: \${selector}\`)
  await settle()
}

function fill(selector, value) {
  return act(selector, async (el) => {
    await el.fill(value)
    await el.dispatchEvent('change')
  })
}
${
  p.files.length
    ? `
/** Chooses files kept in this script (see uploadFiles) in a file input. */
function upload(selector, indexes) {
  const files = uploadFiles()
  return act(selector, (el) =>
    el.setInputFiles(indexes.map((i) => ({ name: files[i].name, mimeType: files[i].mimeType, buffer: Buffer.from(files[i].data, 'base64') })))
  )
}
`
    : ''
}

/**
 * Answers a dialog the moment it opens, as the test's dialog steps say: the step that opens it (say, a click)
 * can't finish until it's answered. A beforeunload prompt is accepted; another dialog the test doesn't expect is dismissed.
 */
function answerDialog(d) {
  const n = d.type() === 'beforeunload' ? undefined : nextDialogStep()
  if (n === undefined) return void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {})
  claimed.add(n)
  const want = DIALOGS[n]
  if (d.type() !== want.kind) {
    answered.set(n, \`Expected the page to show the \${want.kind} “\${want.message}”, but it showed the \${d.type()} “\${normalize(d.message())}”.\`)
    return void d.dismiss().catch(() => {})
  }
  ;(want.accept ? d.accept(want.text ?? undefined) : d.dismiss()).then(
    () => answered.set(n, null),
    (err) => answered.set(n, \`Couldn’t answer the \${want.kind} “\${want.message}”: \${firstLine(err)}\`)
  )
}

/** The dialog step that answers a dialog opening now: the next unclaimed one after the current step, before the next action. */
function nextDialogStep() {
  for (let n = Math.max(1, currentStep); n <= STEPS; n++) {
    if (!(n in DIALOGS)) {
      if (n === currentStep || READS_ONLY.has(n)) continue
      return undefined
    }
    if (!claimed.has(n)) return n
  }
  return undefined
}

/** Waits for the page to have shown the step's dialog, which is answered as it opens. */
async function dialog(n) {
  const deadline = Date.now() + actionTimeout
  while (!answered.has(n)) {
    if (Date.now() >= deadline) {
      const expected = \`\${DIALOGS[n].kind} “\${DIALOGS[n].message}”\`
      throw new Error(claimed.has(n) ? \`Couldn’t answer the \${expected} in time.\` : \`Expected the page to show the \${expected}, but it showed no dialog.\`)
    }
    await page.waitForTimeout(50)
  }
  if (answered.get(n)) throw new Error(answered.get(n))
  await settle()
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

/**
 * Waits for a request matching the method and URL, made since the last action began, to return the status.
 * \`*\` matches anything; a URL starting with / is matched against the path. The query counts only if the URL has one.
 */
async function checkRequest(method, url, status) {
  const deadline = Date.now() + checkTimeout
  for (;;) {
    const matching = requests.filter((r) => r.at >= actionStartedAt && r.request.method().toUpperCase() === method && urlMatches(url, r.request.url()))
    if (matching.some((r) => r.status === status)) return void checksMet++
    if (Date.now() >= deadline) {
      const last = matching.findLast((r) => r.status !== undefined || r.failed !== undefined) ?? matching.at(-1)
      if (!last) throw new Error(\`No \${method} request to \${url} was made.\`)
      const what = \`\${method} \${last.request.url()}\`
      if (last.failed !== undefined) throw new Error(\`Expected \${status}, but \${what} failed (\${last.failed}).\`)
      if (last.status === undefined) throw new Error(\`Expected \${status}, but \${what} hadn’t returned yet.\`)
      throw new Error(\`Expected \${status}, but \${what} returned \${last.status}.\`)
    }
    await page.waitForTimeout(100)
  }
}

function urlMatches(pattern, url) {
  let target = url.replace(/#.*$/, '')
  if (!pattern.includes('?')) target = target.replace(/\\?.*$/, '')
  if (pattern.startsWith('/')) target = target.replace(/^[a-z][a-z\\d+.-]*:\\/\\/[^/?]*/i, '') || '/'
  const glob = pattern.split('*').map((s) => s.replace(/[.*+?^{}$()|[\\]\\\\]/g, '\\\\$&')).join('.*')
  return new RegExp('^' + glob + '$').test(target)
}

/**
 * Waits for a check on an element's state to be met: visible, hidden, enabled, disabled, an attribute's value,
 * or a number of elements. A 'hidden' check passes once the element has stayed hidden or gone for EXCLUDES_QUIET.
 */
async function checkState(selector, match, attribute, expected) {
  const deadline = Date.now() + checkTimeout
  let last
  let quietSince
  for (;;) {
    const now = await page.evaluate(STATE_PROBE, { selector, match, attribute, expected }).catch(() => undefined)
    if (now?.ok) {
      if (match !== 'hidden') return void checksMet++
      quietSince ??= Date.now()
      if (Date.now() - quietSince >= EXCLUDES_QUIET) return void checksMet++
    } else if (now) {
      quietSince = undefined
      last = now
    }
    if (Date.now() >= deadline) throw new Error(last?.failure ?? \`Couldn’t check \${selector}: the page didn’t settle, or the selector isn’t valid CSS.\`)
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
  const o = { headed: false, browser: DEFAULT_BROWSER, baseUrl: null, vars: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--headed') o.headed = true
    else if (a === '--browser' && argv[i + 1]) o.browser = argv[++i]
    else if (a === '--base-url' && argv[i + 1]) o.baseUrl = argv[++i].replace(/\\/+$/, '')
    else if (a === '--var' && i + 1 < argv.length) {
      const [name, ...rest] = argv[++i].split('=')
      if (!name || !rest.length) {
        console.error(\`--var takes NAME=VALUE, such as --var email=ada@example.com.\\n\\n\${USAGE}\`)
        process.exit(2)
      }
      o.vars[name] = rest.join('=')
    } else if (a === '--help' || a === '-h') {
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

/** Each variable's value: from --var, its environment variable, or the recorded site. */
function readVariables() {
  const v = {}
  for (const [name, { env, value }] of Object.entries(VARIABLES)) {
    const set = process.env[env] ?? value
    if (set !== null) v[name] = set
  }
  for (const name of Object.keys(options.vars)) {
    if (Object.hasOwn(GENERATED, name)) console.error(\`--var \${name} has no effect: {{\${name}}} is made up for each run.\`)
    else if (!Object.hasOwn(VARIABLES, name)) console.error(\`--var \${name} has no effect: no step uses {{\${name}}} before a capture gives it a value.\`)
  }
  return Object.assign(v, options.vars)
}

/** A new value for each generated name, made as Retora makes them, and printed so the run can be followed up. */
function generateValues() {
  const now = new Date().toISOString().replace(/\\.\\d+Z$/, 'Z')
  const pick = (chars, n) => Array.from({ length: n }, () => chars[randomInt(chars.length)]).join('')
  const made = {}
  for (const [name, kind] of Object.entries(GENERATED)) {
    made[name] =
      kind === 'now' ? now : kind === 'number' ? pick('123456789', 1) + pick('0123456789', 7) : \`retora-\${pick('abcdefghijklmnopqrstuvwxyz0123456789', 10)}@example.com\`
    console.log(\`Generated {{\${name}}} = \${made[name]}\`)
  }
  return made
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
${
  p.files.length
    ? `
/** The files the test uploads, base64-encoded. */
function uploadFiles() {
  return [${p.files.map((f) => `\n    { name: ${lit(f.name)}, mimeType: ${lit(f.mimeType)}, data: ${lit(f.data)} }`).join(',')}
  ]
}
`
    : ''
}`
}

function pythonScript(p: Plan, recordedIn: string): string {
  const steps = body(p, {
    await: '',
    end: '',
    comment: '#',
    fn: (n) => n,
    values: (n) => `values[${lit(n)}]`,
    secret: (e) => `secrets[${lit(e)}]`,
    point: (p) => (p ? `(${p.x}, ${p.y})` : 'None'),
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
from datetime import datetime, timezone
from random import SystemRandom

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
# ${GENERATED_DOC}.
GENERATED = {${p.generated.map((g) => `\n    ${lit(g.name)}: ${lit(g.kind)},`).join('')}${p.generated.length ? '\n' : ''}}
# ${VARIABLES_DOC} (None: none). --var replaces both.
VARIABLES = {${p.vars.map((v) => `\n    ${lit(v.name)}: (${lit(v.env)}, ${v.value !== undefined ? lit(v.value) : 'None'}),`).join('')}${p.vars.length ? '\n' : ''}}
FAILURE_SCREENSHOT = ${lit(p.file.replace(/\.\w+$/, '') + '-failure.png')}
CHECKS = ${p.checks}
STEPS = ${p.steps.length}
READS_ONLY = set([${p.readsOnly.join(', ')}])  # steps that only read the page, so a dialog that opens can't be theirs
# How to answer each dialog the page shows, by the number of its step.
DIALOGS = {${p.dialogs.map((d) => `\n    ${d.n}: {"kind": ${lit(d.kind)}, "message": ${lit(d.message)}, "accept": ${d.accept ? 'True' : 'False'}, "text": ${d.text === null ? 'None' : lit(d.text)}},`).join('')}${p.dialogs.length ? '\n' : ''}}

ACTION_TIMEOUT = ${DEFAULT_WAIT_MS / 1000}.0  # seconds to wait for an element, unless the step sets its own
CHECK_TIMEOUT = ${DEFAULT_CHECK_WAIT_MS / 1000}.0  # seconds a check waits for the page to show the expected text, unless it sets its own
EXCLUDES_QUIET = 1.5  # seconds unwanted text must stay away

page = None
options = None
values = {}  # variables, generated values, and values captured so far, by name
current_step = 0
# How long the current step waits for its element, and a check for its text, in seconds.
action_timeout = ACTION_TIMEOUT
check_timeout = CHECK_TIMEOUT
checks_met = 0
requests_seen = []  # requests the page made, for network checks
action_started_at = 0.0  # when the last action began
claimed = set()  # dialog steps a dialog has opened for
answered = {}  # how each went: None once answered, or why it failed


def run_steps(secrets):
${indent(steps || 'pass', '    ')}


def main():
    global page, options
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")  # print any text, whatever the console's encoding
    options = parse_args()
    secrets = read_secrets()
    values.update(read_variables())
    values.update(generate_values())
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
${indent(
          p.screen
            ? `page = browser.new_page(${pythonPageOptions(p.screen)})`
            : 'if options.headed:\n    page = browser.new_page(no_viewport=True)\nelse:\n    page = browser.new_page(viewport={"width": 1280, "height": 800})',
          '        '
        )}
${p.screen?.mobile ? `        ${POPUP_COMMENT['#']}
        page.context.add_init_script(script=${lit(POPUP_FULL_SCREEN)})
` : ''}        page.set_default_timeout(ACTION_TIMEOUT * 1000)${p.files.length ? '\n        page.on("filechooser", lambda chooser: None)  # upload steps choose the files, so no file chooser opens' : ''}
        watch_requests()
        page.on("dialog", answer_dialog)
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


def value(name):
    """A variable, or a value captured earlier."""
    if name not in values:
        raise RuntimeError(
            f"{{{{{name}}}}} has no value: it isn’t a suite variable or captured before this step. Set it with --var {name}=…"
        )
    return values[name]


def site(path):
    """An address on the site under test: the recorded site, or --base-url."""
    return (options.base_url or RECORDED_SITE) + path


def goto(url):
    global action_started_at
    action_started_at = time.monotonic()
    try:
        page.goto(url)
    except PlaywrightError as err:
        raise RuntimeError(f"Navigation to {url} failed: {first_line(err)}") from None
    settle()


def find(selector):
    return page.locator("css=" + selector).first


def act(selector, action):
    """Runs an action on an element once it's ready, then lets the page settle."""
    global action_started_at
    action_started_at = time.monotonic()
    try:
        action(find(selector))
    except PlaywrightTimeoutError:
        raise RuntimeError(f"Element not found or not clickable: {selector}") from None
    settle()


def click(selector):
    act(selector, lambda el: el.click())


def hover(selector, at=None):
    """Rests the pointer on an element: at "at", (x, y) as fractions of its width and height, or its middle."""
    def go(el):
        box = None
        if at:
            el.wait_for()
            box = el.bounding_box()
        if box:
            # Playwright measures the position from inside the element's border.
            border = el.evaluate("e => [e.clientLeft, e.clientTop]")
            el.hover(position={"x": box["width"] * at[0] - border[0], "y": box["height"] * at[1] - border[1]})
        else:
            el.hover()

    act(selector, go)


def press_enter(selector):
    act(selector, lambda el: el.press("Enter"))


def drag(selector, target, start=None, end=None):
    """Holds the mouse down on one element and moves it onto another in steps, for HTML5 and pointer-event drags.
    start and end say where in each element, as (x, y) fractions of its width and height; the middle if None.
    The source must be ready to press. The target need only be in the page when it's pressed, and is measured after:
    the page may show it, move it or lay something over it once the drag begins."""

    def run(el):
        el.hover(trial=True)
        begin = point_on(el.element_handle(), start)
        onto = find(target).element_handle()
        page.mouse.move(begin["x"], begin["y"])
        page.mouse.down()
        finish = point_on(onto, end)
        page.mouse.move(finish["x"], finish["y"], steps=10)
        page.mouse.up()

    act(selector, run)


def point_on(el, at):
    """A point given as fractions of the element's box (its middle if None), on the page, once the element is shown."""
    el.wait_for_element_state("visible")
    el.scroll_into_view_if_needed()
    box = el.bounding_box()
    x, y = at if at is not None else (0.5, 0.5)
    return {"x": box["x"] + box["width"] * x, "y": box["y"] + box["height"] * y}


def select_option(selector, value):
    act(selector, lambda el: el.select_option(value=value))


def scroll(selector, x, y):
    global action_started_at
    action_started_at = time.monotonic()
    deadline = time.monotonic() + action_timeout
    # A page that moves on mid-scroll (say, a redirect) is scrolled again once the next one is there, while there's time.
    while True:
        try:
            result = page.evaluate(SCROLL_TO, [selector, x, y, max(0, deadline - time.monotonic()) * 1000, SCROLL_GROWTH_WAIT * 1000])
            break
        except PlaywrightError as err:
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Couldn’t scroll {selector}: {first_line(err)}") from None
            page.wait_for_timeout(100)
    if result == "hidden":
        raise RuntimeError(f"Element not shown, so it can’t scroll: {selector}")
    if result == "fixed":
        raise RuntimeError(f"Element doesn’t scroll that way (its overflow is visible or clipped): {selector}")
    if result != "ok":
        raise RuntimeError(f"Element not found: {selector}")
    settle()


def fill(selector, value):
    def action(el):
        el.fill(value)
        el.dispatch_event("change")

    act(selector, action)

${
  p.files.length
    ? `
def upload(selector, indexes):
    """Chooses files kept in this script (see UPLOAD_FILES) in a file input."""
    import base64

    files = [
        {"name": UPLOAD_FILES[i]["name"], "mimeType": UPLOAD_FILES[i]["mimeType"], "buffer": base64.b64decode(UPLOAD_FILES[i]["data"])}
        for i in indexes
    ]
    act(selector, lambda el: el.set_input_files(files))

`
    : ''
}
def answer_dialog(d):
    """
    Answers a dialog the moment it opens, as the test's dialog steps say: the step that opens it (say, a click)
    can't finish until it's answered. A beforeunload prompt is accepted; another dialog the test doesn't expect is dismissed.
    """
    n = None if d.type == "beforeunload" else next_dialog_step()
    want = None if n is None else DIALOGS[n]
    if n is not None:
        claimed.add(n)
        if d.type != want["kind"]:
            answered[n] = f"Expected the page to show the {want['kind']} “{want['message']}”, but it showed the {d.type} “{normalize(d.message)}”."
            want = None
    try:
        if want is None:
            if d.type == "beforeunload":
                d.accept()
            else:
                d.dismiss()
        elif not want["accept"]:
            d.dismiss()
        elif want["text"] is None:
            d.accept()
        else:
            d.accept(want["text"])
        if want is not None:
            answered[n] = None
    except PlaywrightError as err:
        if want is not None:
            answered[n] = f"Couldn’t answer the {want['kind']} “{want['message']}”: {first_line(err)}"


def next_dialog_step():
    """The dialog step that answers a dialog opening now: the next unclaimed one after the current step, before the next action."""
    for n in range(max(1, current_step), STEPS + 1):
        if n not in DIALOGS:
            if n == current_step or n in READS_ONLY:
                continue
            return None
        if n not in claimed:
            return n
    return None


def dialog(n):
    """Waits for the page to have shown the step's dialog, which is answered as it opens."""
    deadline = time.monotonic() + action_timeout
    while n not in answered:
        if time.monotonic() >= deadline:
            expected = f"{DIALOGS[n]['kind']} “{DIALOGS[n]['message']}”"
            if n in claimed:
                raise RuntimeError(f"Couldn’t answer the {expected} in time.")
            raise RuntimeError(f"Expected the page to show the {expected}, but it showed no dialog.")
        page.wait_for_timeout(50)
    if answered[n]:
        raise RuntimeError(answered[n])
    settle()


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


def watch_requests():
    """Keeps each request the page makes, with its status, for network checks."""

    def entry(request):
        return next((r for r in reversed(requests_seen) if r["request"] is request), None)

    def on_response(response):
        e = entry(response.request)
        if e is not None:
            e["status"] = response.status

    def on_failed(request):
        e = entry(request)
        if e is not None and e["status"] is None:
            e["failed"] = request.failure or "failed"

    page.on("request", lambda r: requests_seen.append({"request": r, "at": time.monotonic(), "status": None, "failed": None}))
    page.on("response", on_response)
    page.on("requestfailed", on_failed)


def check_request(method, url, status):
    """
    Waits for a request matching the method and URL, made since the last action began, to return the status.
    * matches anything; a URL starting with / is matched against the path. The query counts only if the URL has one.
    """
    global checks_met
    deadline = time.monotonic() + check_timeout
    while True:
        matching = [
            r for r in requests_seen if r["at"] >= action_started_at and r["request"].method.upper() == method and url_matches(url, r["request"].url)
        ]
        if any(r["status"] == status for r in matching):
            checks_met += 1
            return
        if time.monotonic() >= deadline:
            done = [r for r in matching if r["status"] is not None or r["failed"] is not None]
            last = done[-1] if done else (matching[-1] if matching else None)
            if last is None:
                raise RuntimeError(f"No {method} request to {url} was made.")
            what = f"{method} {last['request'].url}"
            if last["failed"] is not None:
                raise RuntimeError(f"Expected {status}, but {what} failed ({last['failed']}).")
            if last["status"] is None:
                raise RuntimeError(f"Expected {status}, but {what} hadn’t returned yet.")
            raise RuntimeError(f"Expected {status}, but {what} returned {last['status']}.")
        page.wait_for_timeout(100)


def url_matches(pattern, url):
    target = re.sub(r"#.*$", "", url)
    if "?" not in pattern:
        target = re.sub(r"\\?.*$", "", target)
    if pattern.startswith("/"):
        target = re.sub(r"^[a-z][a-z\\d+.-]*://[^/?]*", "", target, flags=re.I) or "/"
    return re.fullmatch(".*".join(re.escape(part) for part in pattern.split("*")), target) is not None


TEXT_OF = """${TEXT_OF}"""
URL_ORIGIN = ${lit(URL_ORIGIN)}
# How a check on an element's state stands now: { ok, actual, failure }. The same code Retora's replay runs.
STATE_PROBE = r"""${STATE_PROBE}"""


def check_state(selector, match, attribute, expected):
    """
    Waits for a check on an element's state to be met: visible, hidden, enabled, disabled, an attribute's value,
    or a number of elements. A 'hidden' check passes once the element has stayed hidden or gone for EXCLUDES_QUIET.
    """
    global checks_met
    deadline = time.monotonic() + check_timeout
    last = None
    quiet_since = None
    while True:
        try:
            now = page.evaluate(STATE_PROBE, {"selector": selector, "match": match, "attribute": attribute, "expected": expected})
        except PlaywrightError:
            now = None
        if now and now["ok"]:
            if match != "hidden":
                checks_met += 1
                return
            if quiet_since is None:
                quiet_since = time.monotonic()
            if time.monotonic() - quiet_since >= EXCLUDES_QUIET:
                checks_met += 1
                return
        elif now:
            quiet_since = None
            last = now
        if time.monotonic() >= deadline:
            raise RuntimeError(last["failure"] if last else f"Couldn’t check {selector}: the page didn’t settle, or the selector isn’t valid CSS.")
        page.wait_for_timeout(100)

SCROLL_GROWTH_WAIT = ${SCROLL_GROWTH_WAIT_MS / 1000}  # seconds a scroll waits for a list that's too short to load more
# Scrolls an element to a position, letting a list load more on the way: "ok", or "missing", "hidden" or "fixed" if it never appears, shows or lets itself scroll there.
SCROLL_TO = """${SCROLL_TO_SOURCE}"""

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
    parser.add_argument("--var", action="append", default=[], metavar="NAME=VALUE", help="Set a variable used as {{NAME}}. Repeatable.")
    args = parser.parse_args()
    args.vars = {}
    for pair in args.var:
        name, sep, val = pair.partition("=")
        if not name or not sep:
            parser.error("--var takes NAME=VALUE, such as --var email=ada@example.com.")
        args.vars[name] = val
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


def read_variables():
    """Each variable's value: from --var, its environment variable, or the recorded site."""
    found = {}
    for name, (env, default) in VARIABLES.items():
        val = os.environ.get(env, default)
        if val is not None:
            found[name] = val
    for name in options.vars:
        if name in GENERATED:
            print(f"--var {name} has no effect: {{{{{name}}}}} is made up for each run.", file=sys.stderr)
        elif name not in VARIABLES:
            print(f"--var {name} has no effect: no step uses {{{{{name}}}}} before a capture gives it a value.", file=sys.stderr)
    found.update(options.vars)
    return found


def generate_values():
    """A new value for each generated name, made as Retora makes them, and printed so the run can be followed up."""
    rng = SystemRandom()
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def pick(chars, n):
        return "".join(rng.choice(chars) for _ in range(n))

    made = {}
    for name, kind in GENERATED.items():
        if kind == "now":
            made[name] = now
        elif kind == "number":
            made[name] = pick("123456789", 1) + pick("0123456789", 7)
        else:
            made[name] = "retora-" + pick("abcdefghijklmnopqrstuvwxyz0123456789", 10) + "@example.com"
        print(f"Generated {{{{{name}}}}} = {made[name]}", flush=True)
    return made

${
  p.files.length
    ? `
# The files the test uploads, base64-encoded.
UPLOAD_FILES = [${p.files.map((f) => `\n    {"name": ${lit(f.name)}, "mimeType": ${lit(f.mimeType)}, "data": ${lit(f.data)}},`).join('')}
]

`
    : ''
}
if __name__ == "__main__":
    sys.exit(main())
`
}

function dotnetScript(p: Plan, recordedIn: string): string {
  const steps = body(p, {
    await: 'await ',
    end: ';',
    comment: '//',
    fn: pascal,
    values: (n) => `values[${lit(n)}]`,
    secret: (e) => `secrets[${lit(e)}]`,
    point: (p) => (p ? `new[] { ${p.x}f, ${p.y}f }` : 'null'),
    wait: String
  })
  return `#:package Microsoft.Playwright@${PLAYWRIGHT.dotnet}

${comment(headerLines(p, 'dotnet', recordedIn), '//')}

using System.Diagnostics;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Playwright;

const string TestName = ${lit(p.name)};
// The site the test was recorded on. --base-url replaces it.
string? recordedSite = ${p.site ? lit(p.site) : 'null'};
const string DefaultBrowser = ${lit(p.browser)};
const string FailureScreenshot = ${lit(p.file.replace(/\.\w+$/, '') + '-failure.png')};
const int Checks = ${p.checks};
const int Steps = ${p.steps.length};
// Steps that only read the page, so a dialog that opens can't be theirs.
var readsOnly = new HashSet<int> {${p.readsOnly.length ? ` ${p.readsOnly.join(', ')} ` : ''}};
// How to answer each dialog the page shows, by the number of its step.
var dialogs = new Dictionary<int, (string Kind, string Message, bool Accept, string? Text)>
{${p.dialogs.map((d) => `\n    [${d.n}] = (${lit(d.kind)}, ${lit(d.message)}, ${d.accept}, ${d.text === null ? 'null' : lit(d.text)}),`).join('')}${p.dialogs.length ? '\n' : ''}};
const string Usage = ${lit(usage(p, 'dotnet'))};
// Reads what an element shows: a field's value, a select's chosen option, or its text; for "@url", the page's URL.
const string TextOf = """
    ${TEXT_OF.split('\n').join('\n    ')}
    """;
const string UrlOrigin = ${lit(URL_ORIGIN)};
// How a check on an element's state stands now: { ok, actual, failure }. The same code Retora's replay runs.
const string StateProbe = """
    ${STATE_PROBE.split('\n').join('\n    ')}
    """;
// Scrolls an element to a position, letting a list load more on the way: "ok", or "missing", "hidden" or "fixed" if it never appears, shows or lets itself scroll there.
const string ScrollTo = """
    ${SCROLL_TO_SOURCE.split('\n').join('\n    ')}
    """;
// Environment variables holding typed passwords.
var secretFields = new Dictionary<string, string>
{${p.secrets.map((s) => `\n    [${lit(s.env)}] = ${lit(s.field)},`).join('')}${p.secrets.length ? '\n' : ''}};
// ${GENERATED_DOC}.
var generated = new Dictionary<string, string>
{${p.generated.map((g) => `\n    [${lit(g.name)}] = ${lit(g.kind)},`).join('')}${p.generated.length ? '\n' : ''}};
// ${VARIABLES_DOC} (null: none). --var replaces both.
var variables = new Dictionary<string, (string Env, string? Value)>
{${p.vars.map((v) => `\n    [${lit(v.name)}] = (${lit(v.env)}, ${v.value !== undefined ? lit(v.value) : 'null'}),`).join('')}${p.vars.length ? '\n' : ''}};

const int ActionTimeout = ${ms(DEFAULT_WAIT_MS)}; // ms to wait for an element, unless the step sets its own
const int CheckTimeout = ${ms(DEFAULT_CHECK_WAIT_MS)}; // ms a check waits for the page to show the expected text, unless it sets its own
const int ExcludesQuiet = 1_500; // ms unwanted text must stay away
const int ScrollGrowthWait = ${SCROLL_GROWTH_WAIT_MS}; // ms a scroll waits for a list that's too short to load more

Console.OutputEncoding = System.Text.Encoding.UTF8;

var headed = false;
var browserName = DefaultBrowser;
string? baseUrl = null;
var varFlags = new Dictionary<string, string>();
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
        case "--var" when i + 1 < args.Length:
            var pair = args[++i];
            var eq = pair.IndexOf('=');
            if (eq < 1)
            {
                Console.Error.WriteLine($"--var takes NAME=VALUE, such as --var email=ada@example.com.\\n\\n{Usage}");
                return 2;
            }
            varFlags[pair[..eq]] = pair[(eq + 1)..];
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
var page = await browser.NewPageAsync(${
  p.screen
    ? dotnetPageOptions(p.screen)
    : `headed
    ? new BrowserNewPageOptions { ViewportSize = ViewportSize.NoViewport }
    : new BrowserNewPageOptions { ViewportSize = new ViewportSize { Width = 1280, Height = 800 } }`
});
${p.screen?.mobile ? `${POPUP_COMMENT['//']}
await page.Context.AddInitScriptAsync(${lit(POPUP_FULL_SCREEN)});
` : ''}page.SetDefaultTimeout(ActionTimeout);${p.files.length ? '\npage.FileChooser += (_, _) => { }; // upload steps choose the files, so no file chooser opens' : ''}
// Requests the page made, for network checks, and when the last action began (ms on runClock).
var requests = new List<SeenRequest>();
var runClock = Stopwatch.StartNew();
long actionStartedAt = 0;
page.Request += (_, request) =>
{
    lock (requests) requests.Add(new SeenRequest(request, runClock.ElapsedMilliseconds));
};
page.Response += (_, response) =>
{
    lock (requests)
    {
        var e = requests.FindLast(r => r.Request == response.Request);
        if (e is not null) e.Status = response.Status;
    }
};
page.RequestFailed += (_, request) =>
{
    lock (requests)
    {
        var e = requests.FindLast(r => r.Request == request);
        if (e is not null && e.Status is null) e.Failed = request.Failure ?? "failed";
    }
};
// Variables, generated values, and values captured so far, by name. A variable comes from --var, its environment variable, or the recorded site.
var values = new Dictionary<string, string>();
foreach (var (varName, (envName, recorded)) in variables)
{
    var set = Environment.GetEnvironmentVariable(envName) ?? recorded;
    if (set is not null) values[varName] = set;
}
foreach (var (varName, flagValue) in varFlags)
{
    if (generated.ContainsKey(varName)) Console.Error.WriteLine($"--var {varName} has no effect: {{{{{varName}}}}} is made up for each run.");
    else if (!variables.ContainsKey(varName)) Console.Error.WriteLine($"--var {varName} has no effect: no step uses {{{{{varName}}}}} before a capture gives it a value.");
    values[varName] = flagValue;
}
// A new value for each generated name, made as Retora makes them, and printed so the run can be followed up.
var startedUtc = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", System.Globalization.CultureInfo.InvariantCulture);
foreach (var (genName, genKind) in generated)
{
    values[genName] = genKind switch
    {
        "now" => startedUtc,
        "number" => PickRandom("123456789", 1) + PickRandom("0123456789", 7),
        _ => $"retora-{PickRandom("abcdefghijklmnopqrstuvwxyz0123456789", 10)}@example.com",
    };
    Console.WriteLine($"Generated {{{{{genName}}}}} = {values[genName]}");
}
var currentStep = 0;
// How long the current step waits for its element, and a check for its text.
var actionTimeout = ActionTimeout;
var checkTimeout = CheckTimeout;
var checksMet = 0;
var exitCode = 0;
// Dialog steps a dialog has opened for, and how each went: null once answered, or why it failed.
var claimed = new System.Collections.Concurrent.ConcurrentDictionary<int, bool>();
var answered = new System.Collections.Concurrent.ConcurrentDictionary<int, string?>();
page.Dialog += async (_, d) =>
{
    try { await AnswerDialog(d); }
    catch (Exception) { } // the browser may be closing; a dialog step that waits for this answer fails instead
};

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

// A variable, or a value captured earlier.
string Value(string name) => values.TryGetValue(name, out var v)
    ? v
    : throw new Exception($"{{{{{name}}}}} has no value: it isn’t a suite variable or captured before this step. Set it with --var {name}=…");

// n characters picked at random from chars, for a generated value.
static string PickRandom(string chars, int n)
{
    var picked = new char[n];
    for (var k = 0; k < n; k++) picked[k] = chars[System.Security.Cryptography.RandomNumberGenerator.GetInt32(chars.Length)];
    return new string(picked);
}

// An address on the site under test: the recorded site, or --base-url.
string Site(string path) => (baseUrl ?? recordedSite) + path;

async Task Goto(string url)
{
    actionStartedAt = runClock.ElapsedMilliseconds;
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
    actionStartedAt = runClock.ElapsedMilliseconds;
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
// Rests the pointer on an element: at "at", { x, y } as fractions of its width and height, or its middle.
Task Hover(string selector, float[]? at = null) => Act(selector, async el =>
{
    LocatorBoundingBoxResult? box = null;
    if (at != null)
    {
        await el.WaitForAsync();
        box = await el.BoundingBoxAsync();
    }
    // Playwright measures the position from inside the element's border.
    if (box != null)
    {
        var border = await el.EvaluateAsync<float[]>("e => [e.clientLeft, e.clientTop]");
        await el.HoverAsync(new() { Position = new() { X = box.Width * at![0] - border[0], Y = box.Height * at[1] - border[1] } });
    }
    else await el.HoverAsync();
});
Task PressEnter(string selector) => Act(selector, el => el.PressAsync("Enter"));
// Holds the mouse down on one element and moves it onto another in steps, for HTML5 and pointer-event drags.
// from and to say where in each element, as [x, y] fractions of its width and height; the middle if null.
// The source must be ready to press. The target need only be in the page when it's pressed, and is measured after:
// the page may show it, move it or lay something over it once the drag begins.
Task Drag(string selector, string target, float[]? from = null, float[]? to = null) => Act(selector, async el =>
{
    await el.HoverAsync(new LocatorHoverOptions { Trial = true });
    var start = await PointOn(await el.ElementHandleAsync(), from);
    var onto = await Find(target).ElementHandleAsync();
    await page.Mouse.MoveAsync(start.X, start.Y);
    await page.Mouse.DownAsync();
    var end = await PointOn(onto, to);
    await page.Mouse.MoveAsync(end.X, end.Y, new MouseMoveOptions { Steps = 10 });
    await page.Mouse.UpAsync();
});

// A point given as fractions of the element's box (its middle if null), on the page, once the element is shown.
async Task<(float X, float Y)> PointOn(IElementHandle el, float[]? at)
{
    await el.WaitForElementStateAsync(ElementState.Visible);
    await el.ScrollIntoViewIfNeededAsync();
    var box = (await el.BoundingBoxAsync())!;
    var p = at ?? new[] { 0.5f, 0.5f };
    return (box.X + box.Width * p[0], box.Y + box.Height * p[1]);
}
Task SelectOption(string selector, string value) => Act(selector, el => el.SelectOptionAsync(new SelectOptionValue { Value = value }));
async Task Scroll(string selector, int x, int y)
{
    actionStartedAt = runClock.ElapsedMilliseconds;
    var clock = System.Diagnostics.Stopwatch.StartNew();
    string result;
    // A page that moves on mid-scroll (say, a redirect) is scrolled again once the next one is there, while there's time.
    while (true)
    {
        try
        {
            result = await page.EvaluateAsync<string>(ScrollTo, new object[] { selector, x, y, Math.Max(0, actionTimeout - clock.ElapsedMilliseconds), ScrollGrowthWait });
            break;
        }
        catch (PlaywrightException e)
        {
            if (clock.ElapsedMilliseconds >= actionTimeout) throw new Exception($"Couldn’t scroll {selector}: {FirstLine(e)}");
            await page.WaitForTimeoutAsync(100);
        }
    }
    if (result == "hidden")
    {
        throw new Exception($"Element not shown, so it can’t scroll: {selector}");
    }
    if (result == "fixed")
    {
        throw new Exception($"Element doesn’t scroll that way (its overflow is visible or clipped): {selector}");
    }
    if (result != "ok")
    {
        throw new Exception($"Element not found: {selector}");
    }
    await Settle();
}
Task Fill(string selector, string value) => Act(selector, async el =>
{
    await el.FillAsync(value);
    await el.DispatchEventAsync("change");
});${
  p.files.length
    ? `
// Chooses files kept in this script (see UploadFile) in a file input.
Task Upload(string selector, int[] indexes) => Act(selector, el => el.SetInputFilesAsync(indexes.Select(i =>
{
    var (name, mimeType, buffer) = UploadFile(i);
    return new FilePayload { Name = name, MimeType = mimeType, Buffer = buffer };
})));`
    : ''
}

// Answers a dialog the moment it opens, as the test's dialog steps say: the step that opens it (say, a click)
// can't finish until it's answered. A beforeunload prompt is accepted; another dialog the test doesn't expect is dismissed.
async Task AnswerDialog(IDialog d)
{
    if (d.Type == "beforeunload" || NextDialogStep() is not int n)
    {
        try
        {
            if (d.Type == "beforeunload") await d.AcceptAsync();
            else await d.DismissAsync();
        }
        catch (PlaywrightException) { }
        return;
    }
    claimed[n] = true;
    var want = dialogs[n];
    if (d.Type != want.Kind)
    {
        answered[n] = $"Expected the page to show the {want.Kind} “{want.Message}”, but it showed the {d.Type} “{Normalize(d.Message)}”.";
        try { await d.DismissAsync(); } catch (PlaywrightException) { }
        return;
    }
    try
    {
        if (want.Accept) await d.AcceptAsync(want.Text);
        else await d.DismissAsync();
        answered[n] = null;
    }
    catch (PlaywrightException e)
    {
        answered[n] = $"Couldn’t answer the {want.Kind} “{want.Message}”: {FirstLine(e)}";
    }
}

// The dialog step that answers a dialog opening now: the next unclaimed one after the current step, before the next action.
int? NextDialogStep()
{
    var current = currentStep;
    for (var n = Math.Max(1, current); n <= Steps; n++)
    {
        if (!dialogs.ContainsKey(n))
        {
            if (n == current || readsOnly.Contains(n)) continue;
            return null;
        }
        if (!claimed.ContainsKey(n)) return n;
    }
    return null;
}

// Waits for the page to have shown the step's dialog, which is answered as it opens.
async Task Dialog(int n)
{
    var clock = Stopwatch.StartNew();
    string? failure;
    while (!answered.TryGetValue(n, out failure))
    {
        if (clock.ElapsedMilliseconds >= actionTimeout)
        {
            var expected = $"{dialogs[n].Kind} “{dialogs[n].Message}”";
            throw new Exception(claimed.ContainsKey(n)
                ? $"Couldn’t answer the {expected} in time."
                : $"Expected the page to show the {expected}, but it showed no dialog.");
        }
        await page.WaitForTimeoutAsync(50);
    }
    if (failure is not null) throw new Exception(failure);
    await Settle();
}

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

// Waits for a check on an element's state to be met: visible, hidden, enabled, disabled, an attribute's value,
// or a number of elements. A "hidden" check passes once the element has stayed hidden or gone for ExcludesQuiet.
async Task CheckState(string selector, string match, string attribute, string expected)
{
    var clock = Stopwatch.StartNew();
    string? failure = null;
    long? quietSince = null;
    while (true)
    {
        JsonElement? now = null;
        try
        {
            now = await page.EvaluateAsync<JsonElement>(StateProbe, new { selector, match, attribute, expected });
        }
        catch (PlaywrightException)
        {
            // the page is between documents
        }
        if (now is JsonElement met && met.GetProperty("ok").GetBoolean())
        {
            if (match != "hidden")
            {
                checksMet++;
                return;
            }
            quietSince ??= clock.ElapsedMilliseconds;
            if (clock.ElapsedMilliseconds - quietSince.Value >= ExcludesQuiet)
            {
                checksMet++;
                return;
            }
        }
        else if (now is JsonElement unmet)
        {
            quietSince = null;
            failure = unmet.GetProperty("failure").GetString();
        }
        if (clock.ElapsedMilliseconds >= checkTimeout)
        {
            throw new Exception(failure ?? $"Couldn’t check {selector}: the page didn’t settle, or the selector isn’t valid CSS.");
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

// Waits for a request matching the method and URL, made since the last action began, to return the status.
// * matches anything; a URL starting with / is matched against the path. The query counts only if the URL has one.
async Task CheckRequest(string method, string url, int status)
{
    var clock = Stopwatch.StartNew();
    while (true)
    {
        List<SeenRequest> matching;
        lock (requests) // copies, as the page's events update them on another thread
        {
            matching = requests.Where(r => r.At >= actionStartedAt && string.Equals(r.Request.Method, method, StringComparison.OrdinalIgnoreCase) && UrlMatches(url, r.Request.Url)).Select(r => r.Copy()).ToList();
        }
        if (matching.Any(r => r.Status == status))
        {
            checksMet++;
            return;
        }
        if (clock.ElapsedMilliseconds >= checkTimeout)
        {
            var last = matching.LastOrDefault(r => r.Status is not null || r.Failed is not null) ?? matching.LastOrDefault();
            if (last is null) throw new Exception($"No {method} request to {url} was made.");
            var what = $"{method} {last.Request.Url}";
            if (last.Failed is not null) throw new Exception($"Expected {status}, but {what} failed ({last.Failed}).");
            if (last.Status is null) throw new Exception($"Expected {status}, but {what} hadn’t returned yet.");
            throw new Exception($"Expected {status}, but {what} returned {last.Status}.");
        }
        await page.WaitForTimeoutAsync(100);
    }
}

static bool UrlMatches(string pattern, string url)
{
    var target = Regex.Replace(url, "#.*$", "");
    if (!pattern.Contains('?')) target = Regex.Replace(target, @"\\?.*$", "");
    if (pattern.StartsWith('/'))
    {
        target = Regex.Replace(target, @"^[a-z][a-z\\d+.-]*://[^/?]*", "", RegexOptions.IgnoreCase);
        if (target == "") target = "/";
    }
    return Regex.IsMatch(target, "^" + string.Join(".*", pattern.Split('*').Select(Regex.Escape)) + "$");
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
${
  p.files.length
    ? `
// The files the test uploads, base64-encoded. UTF-8 literals (u8), as C# limits ordinary string literals to about 16 MB in all.
static (string Name, string MimeType, byte[] Buffer) UploadFile(int i) => i switch
{${p.files.map((f, i) => `\n    ${i} => (${lit(f.name)}, ${lit(f.mimeType)}, FromBase64(${lit(f.data)}u8)),`).join('')}
    _ => throw new ArgumentOutOfRangeException(nameof(i)),
};

static byte[] FromBase64(ReadOnlySpan<byte> base64) => Convert.FromBase64String(System.Text.Encoding.ASCII.GetString(base64));
`
    : ''
}

// A request the page made, with its status once it returns, for network checks.
sealed class SeenRequest(IRequest request, long at)
{
    public IRequest Request { get; } = request;
    public long At { get; } = at;
    public int? Status { get; set; }
    public string? Failed { get; set; }
    public SeenRequest Copy() => new(Request, At) { Status = Status, Failed = Failed };
}

`
}
