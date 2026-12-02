import { PAGE_URL } from './checks'
import { describeStep, oneLine, usesTabs } from './steps'
import type { Locator, Step, TestCase } from './types'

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

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A case-insensitive pattern for the query's text, or null for a blank query. */
function pattern(query: string): RegExp | null {
  const q = query.trim()
  return q ? new RegExp(escapeRe(q), 'iu') : null
}

/** How a URL may carry the text: as encodeURIComponent encodes it, or as a form sends it (which also encodes !'()~), with spaces as %20 or +. */
function urlEncodings(text: string): string[] {
  try {
    const uri = encodeURIComponent(text)
    const form = uri.replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    return [uri, form].flatMap((e) => [e, e.replace(/%20/g, '+')])
  } catch {
    // Text that isn't well-formed UTF-16 (a lone surrogate) has no URL encoding.
    return []
  }
}

/**
 * Masks the test's secrets (passwords typed in masked fills) wherever else they appear, such as in a URL a login
 * form sent them in, so search neither finds nor shows them. Null if the test has none.
 */
function masker(test: TestCase): ((text: string) => string) | null {
  const secrets = new Set<string>()
  for (const s of test.steps) {
    // However short: a PIN is a secret too. One of only spaces can't be told from the spaces around it.
    const value = s.type === 'fill' && s.secret ? s.value.trim() : ''
    if (!value) continue
    secrets.add(value)
    for (const encoded of urlEncodings(value)) secrets.add(encoded)
  }
  if (!secrets.size) return null
  // Longest first, so a secret containing another is masked whole. A run of spaces matches any other, as a check or
  // dialog may show the text with its spaces collapsed, and any case matches, as a page may show it in capitals.
  const re = new RegExp(
    [...secrets]
      .sort((a, b) => b.length - a.length)
      .map((x) => escapeRe(x).replace(/\s+/g, '\\s+'))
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
      // Not the URL check's stand-in selector, which people don't see.
      out.push(step.selector === PAGE_URL ? undefined : step.selector, step.attribute, step.expected)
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
    default:
      // A new kind of step needs its content listed here.
      step satisfies never
  }
  return out.filter((s): s is string => !!s)
}

/**
 * Finds the query in a test's name, start URL or steps' content (see stepContent), ignoring case. Matching steps
 * read as they do in the step list. Null if nothing matched.
 */
export function searchTest(test: TestCase, query: string): TestMatch | null {
  const re = pattern(query)
  if (!re) return null
  const mask = masker(test)
  const tabs = usesTabs(test.steps)
  const steps = test.steps.flatMap((original, index): StepMatch[] => {
    const step = mask ? maskStep(original, mask) : original
    const content = stepContent(step).filter((s) => re.test(s))
    if (!content.length) return []
    const text = describeStep(step, tabs)
    // What matched goes beside the step's text when that doesn't show it, as for a backup locator. Not judged by the
    // query matching the text, which may only hit the step list's own wording, such as "Type".
    const shown = text.toLowerCase()
    return [content.some((c) => shown.includes(c.toLowerCase())) ? { index, text } : { index, text, also: content[0] }]
  })
  const url = mask ? mask(test.startUrl) : test.startUrl
  const match = { name: re.test(test.name), url: re.test(url), steps }
  return match.name || match.url || steps.length ? match : null
}

/** The start URL as search shows it, with the test's secrets masked. */
export function searchedUrl(test: TestCase): string {
  return masker(test)?.(test.startUrl) ?? test.startUrl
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
