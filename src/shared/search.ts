import { describeStep } from './steps'
import type { TestCase } from './types'

/** Where a search found a test: its name, its start URL, and the steps whose text matched, by index. */
export interface TestMatch {
  name: boolean
  url: boolean
  steps: { index: number; text: string }[]
}

/** A case-insensitive pattern for the query's text, or null for a blank query. */
function pattern(query: string): RegExp | null {
  const q = query.trim()
  return q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null
}

/**
 * Finds the query in a test's name, start URL or steps (selectors, typed text, captures and checks),
 * as each step reads in the step list, so a password the list masks isn't found. Null if nothing matched.
 */
export function searchTest(test: TestCase, query: string): TestMatch | null {
  const re = pattern(query)
  if (!re) return null
  const steps = test.steps.flatMap((step, index) => {
    const text = describeStep(step)
    return re.test(text) ? [{ index, text }] : []
  })
  const match = { name: re.test(test.name), url: re.test(test.startUrl), steps }
  return match.name || match.url || steps.length ? match : null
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
