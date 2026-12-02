import { PAGE, PAGE_URL } from './checks'
import { describeStep, dialogMessage, oneLine, usesTabs } from './steps'
import { describeShared, typedSteps } from './sharedSteps'
import type { Locator, SharedSteps, Step, TestCase } from './types'

/** A step that matched a search: its index, how it reads in the step list, and, when the match isn't in that text, what matched. */
export interface StepMatch {
  index: number
  text: string
  /** The matching part of the step the step list doesn't show, such as a backup locator or the end of a long dialog message. */
  also?: string
}

/** Where a search found a test: its name, its start URL, and the steps that matched. */
export interface TestMatch {
  name: boolean
  url: boolean
  steps: StepMatch[]
}

/** How a masked password reads, as the step list shows it. */
const MASK = '••••••'
/** Fields naming a kind of step, check or locator rather than holding the page's text, which masking mustn't change. */
const KINDS = new Set(['type', 'match', 'dialog', 'kind', 'attr', 'key'])

/** Checks on an element's state, which their step reads as "is visible" and so on. */
const STATES: ReadonlySet<string> = new Set(['visible', 'hidden', 'enabled', 'disabled'])

const escapeRe =(text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A pattern for the text in which any run of whitespace matches any other, as text may read with its spaces collapsed or wrapped. */
const loose = (text: string): string => escapeRe(text).replace(/\s+/g, '\\s+')

/** A case-insensitive pattern for the query's text, or null for a blank query. */
function pattern(query: string): RegExp | null {
  const q = query.trim()
  return q ? new RegExp(loose(q), 'iu') : null
}

/** A run of whitespace as text or a URL may carry it: spaces and line breaks, as themselves, + or percent-encoded. */
const ANY_SPACE = '(?:\\s|\\+|%20|%09|%0A|%0D)+'

/**
 * A pattern for a secret as it may read anywhere: each character as itself or percent-encoded, as a URL or form may
 * encode all, some or none of it; and any run of whitespace as any other. Used ignoring case, as a page may show it in capitals.
 */
function secretPattern(secret: string): string {
  let out = ''
  let inSpace = false
  for (const c of secret) {
    if (/\s/.test(c)) {
      if (!inSpace) out += ANY_SPACE
      inSpace = true
      continue
    }
    inSpace = false
    // UTF-8, as URLs encode it. A lone surrogate encodes as U+FFFD rather than failing.
    const encoded = [...new TextEncoder().encode(c)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('')
    out += `(?:${escapeRe(c)}|${encoded})`
  }
  return out
}

/**
 * Masks the test's secrets (passwords typed in masked fills) wherever else they appear, such as in a URL a login
 * form sent them in, so search neither finds nor shows them. Null if the test has none.
 */
function masker(steps: Step[]): ((text: string) => string) | null {
  const secrets = new Set<string>()
  for (const s of steps) {
    // However short: a PIN is a secret too. One of only spaces can't be told from the spaces around it.
    const value = s.type === 'fill' && s.secret ? s.value.trim() : ''
    if (value) secrets.add(value)
  }
  if (!secrets.size) return null
  // Longest first, so a secret containing another is masked whole.
  const re = new RegExp(
    [...secrets]
      .sort((a, b) => b.length - a.length)
      .map(secretPattern)
      .join('|'),
    'giu'
  )
  return (text) => text.replace(re, MASK)
}

/** The step with the test's secrets masked in all its text, before it's described, as a description may cut text short. */
function maskStep<T>(value: T, mask: (text: string) => string, key = ''): T {
  if (typeof value === 'string') return (KINDS.has(key) ? value : mask(value)) as T
  if (Array.isArray(value)) return value.map((v) => maskStep(v, mask)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskStep(v, mask, k)])) as T
  return value
}

function locatorText(l: Locator): string {
  switch (l.kind) {
    case 'testid':
      return `${l.attr}="${l.value}"`
    case 'role':
      return `${l.role} “${l.name}”`
    case 'text':
      return `${l.tag} “${l.text}”`
  }
}

/**
 * What a step holds that people would look for: its selectors (backups and iframes too), typed and chosen text,
 * URLs, captured names and values, and what its checks expect. Not the app's own wording, such as "Go to" or "Check".
 * A masked fill's value isn't included.
 */
export function stepContent(step: Step): string[] {
  const out: (string | undefined)[] = [...(step.frame ?? []), ...(step.fallbacks ?? []).map(locatorText)]
  switch (step.type) {
    case 'navigate':
      out.push(step.url)
      break
    case 'click':
    case 'hover':
      out.push(step.selector, step.text)
      break
    case 'fill':
      out.push(step.selector, step.secret ? undefined : step.value)
      break
    case 'select':
      out.push(step.selector, step.value)
      break
    case 'press':
      out.push(step.selector, step.key)
      break
    case 'upload':
      out.push(step.selector, ...step.files.map((f) => f.name))
      break
    case 'drag':
      out.push(step.selector, step.text, step.target, step.targetText, ...(step.targetFallbacks ?? []).map(locatorText))
      break
    case 'scroll':
      out.push(step.selector)
      break
    case 'capture':
      out.push(step.selector, `{{${step.name}}}`, step.value)
      break
    case 'check':
      // Not the whole-page or URL check's stand-in selector, which the step list shows as "the page" or "the URL".
      out.push(step.selector === PAGE || step.selector === PAGE_URL ? undefined : step.selector, step.attribute, step.expected)
      // A state check holds its state, as in "#submit is disabled".
      if (STATES.has(step.match)) out.push(step.match)
      break
    case 'request':
      out.push(`${step.method} ${step.url}`, String(step.status))
      break
    case 'query':
      // On one line, as the step list shows it.
      out.push(oneLine(step.query), step.expected)
      break
    case 'dialog':
      out.push(oneLine(step.message), step.text)
      break
    case 'screenshot':
      // The whole page's stand-in selector reads as "the page", as for a check; "screenshot" finds every one.
      out.push(step.selector === PAGE ? undefined : step.selector, 'screenshot')
      break
    default:
      // A new kind of step needs its content listed here.
      step satisfies never
  }
  return out.filter((s): s is string => !!s)
}

/**
 * Finds the query in a test's name, start URL or steps' content (see stepContent), ignoring case. Matching steps
 * read as they do in the step list. A use of `shared` steps matches by their name or their steps' content. Null if
 * nothing matched.
 */
export function searchTest(test: TestCase, query: string, shared: SharedSteps[] = []): TestMatch | null {
  const re = pattern(query)
  if (!re) return null
  const typed = typedSteps(test.steps, shared)
  const mask = masker(typed)
  const tabs = usesTabs(typed)
  const steps = test.steps.flatMap((original, index): StepMatch[] => {
    if (original.type === 'shared') {
      const used = shared.find((s) => s.id === original.sharedId)
      if (!used) return []
      const content = [used.name, ...used.steps.flatMap((s) => stepContent(mask ? maskStep(s, mask) : s))].filter((c) => re.test(c))
      if (!content.length) return []
      const text = describeShared(used.name)
      return [re.test(used.name) ? { index, text } : { index, text, also: content[0] }]
    }
    const step = mask ? maskStep(original, mask) : original
    const content = stepContent(step).filter((s) => re.test(s))
    if (!content.length) return []
    const text = describeStep(step, tabs)
    // What matched goes beside the step's text when that doesn't show it, as for a backup locator. Not judged by the
    // query matching the text, which may only hit the step list's own wording, such as "Type".
    const shown = text.toLowerCase()
    // A long dialog message shows cut short: a match in the part shown needs nothing more.
    const visible = content.some((c) => shown.includes(c.toLowerCase())) || (step.type === 'dialog' && re.test(dialogMessage(step.message)))
    return [visible ? { index, text } : { index, text, also: content[0] }]
  })
  const url = mask ? mask(test.startUrl) : test.startUrl
  const match = { name: re.test(test.name), url: re.test(url), steps }
  return match.name || match.url || steps.length ? match : null
}

/** The start URL as search shows it, with the test's secrets masked. */
export function searchedUrl(test: TestCase, shared: SharedSteps[] = []): string {
  return masker(typedSteps(test.steps, shared))?.(test.startUrl) ?? test.startUrl
}

/** Splits text into the parts that match the query and those that don't, to highlight the matches. */
export function highlightParts(text: string, query: string): { text: string; match: boolean }[] {
  const re = pattern(query)
  if (!re) return [{ text, match: false }]
  const parts: { text: string; match: boolean }[] = []
  const all = new RegExp(re.source, 'giu')
  let last = 0
  for (const m of text.matchAll(all)) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), match: false })
    parts.push({ text: m[0], match: true })
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push({ text: text.slice(last), match: false })
  return parts
}
