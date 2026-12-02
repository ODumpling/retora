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
/** Secrets shorter than this aren't masked in other steps' text, which would mask most of it. */
const MIN_MASKED = 3

/** A case-insensitive pattern for the query's text, or null for a blank query. */
function pattern(query: string): RegExp | null {
  const q = query.trim()
  return q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null
}

/**
 * Masks the test's secrets (passwords typed in masked fills) wherever else they appear, such as in a URL a login
 * form sent them in, so search neither finds nor shows them.
 */
function masker(test: TestCase): (text: string) => string {
  const secrets = new Set<string>()
  for (const s of test.steps) {
    if (s.type !== 'fill' || !s.secret || s.value.length < MIN_MASKED) continue
    secrets.add(s.value)
    for (const encoded of [encodeURIComponent(s.value), encodeURIComponent(s.value).replace(/%20/g, '+')]) secrets.add(encoded)
  }
  if (!secrets.size) return (text) => text
  // Longest first, so a secret containing another is masked whole.
  const re = new RegExp([...secrets].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
  return (text) => text.replace(re, MASK)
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
      out.push(step.query, step.expected)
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
  const steps = test.steps.flatMap((step, index): StepMatch[] => {
    const content = stepContent(step).map(mask).filter((s) => re.test(s))
    if (!content.length) return []
    const text = mask(describeStep(step, tabs))
    // A match the step's text doesn't show, such as in a backup locator, is shown beside it.
    return [re.test(text) ? { index, text } : { index, text, also: content[0] }]
  })
  const match = { name: re.test(test.name), url: re.test(mask(test.startUrl)), steps }
  return match.name || match.url || steps.length ? match : null
}

/** The start URL as search shows it, with the test's secrets masked. */
export function searchedUrl(test: TestCase): string {
  return masker(test)(test.startUrl)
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
