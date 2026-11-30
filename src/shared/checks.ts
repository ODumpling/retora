/**
 * Acceptance checks: a `capture` step remembers what an element shows as a named value,
 * and a `check` step requires an element to show text that may refer to those values as
 * `{{name}}`. On replay the values are read again, so checks follow the data the run sees.
 */

export type Vars = Record<string, string>

/** Collapses whitespace so layout differences don't fail a check. */
export const normalizeText = (v: string): string => v.replace(/\s+/g, ' ').trim()

const TOKEN = /\{\{\s*([A-Za-z_][\w-]*)\s*\}\}/g

export const isValidName = (name: string): boolean => /^[A-Za-z_][\w-]*$/.test(name)

/** Names referenced by a check's expected text. */
export function referencedNames(template: string): string[] {
  return [...new Set([...template.matchAll(TOKEN)].map((m) => m[1]))]
}

/** Replaces `{{name}}` with captured values. Unknown names are listed in `missing`. */
export function fillTemplate(template: string, vars: Vars): { text: string; missing: string[] } {
  const missing: string[] = []
  const text = template.replace(TOKEN, (whole, name: string) => {
    if (name in vars) return vars[name]
    missing.push(name)
    return whole
  })
  return { text, missing }
}

/** Selector of a check on the whole page rather than one element. */
export const PAGE = 'body'

export type Match = 'contains' | 'equals' | 'excludes'

export function textMatches(actual: string, expected: string, match: Match): boolean {
  const a = normalizeText(actual)
  const e = normalizeText(expected)
  if (match === 'equals') return a === e
  return match === 'excludes' ? !a.includes(e) : a.includes(e)
}

/** What a check is about, for people: "the page" or the element's selector. */
export const targetName = (selector: string): string => (selector === PAGE ? 'the page' : selector)

/** "shows", "is exactly" or "doesn't show". */
export const matchVerb = (match: Match): string =>
  ({ contains: 'shows', equals: 'is exactly', excludes: 'doesn’t show' })[match]

/** One line on how a check went. */
export function resultText(match: Match, r: { ok: boolean; expected: string; actual: string }): string {
  if (match === 'excludes') {
    return r.ok ? `Doesn’t show “${r.expected}”` : `Must not show “${r.expected}”, but the page showed “${r.actual}”`
  }
  return r.ok ? `Shows “${r.expected}”` : `Expected “${r.expected}”, the page showed “${r.actual || 'nothing'}”`
}

const EXCERPT = 120

/**
 * The part of what the page showed worth keeping in a result: around the unwanted text for
 * `excludes`, otherwise the text itself, cut short so a whole page doesn't fill a report.
 */
export function excerpt(actual: string, expected: string, match: Match): string {
  const a = normalizeText(actual)
  if (a.length <= EXCERPT) return a
  const at = match === 'excludes' ? a.indexOf(normalizeText(expected)) : -1
  if (at === -1) return a.slice(0, EXCERPT) + '…'
  const from = Math.max(0, at - 40)
  const to = Math.min(a.length, from + Math.max(EXCERPT, normalizeText(expected).length + 80))
  return (from > 0 ? '…' : '') + a.slice(from, to) + (to < a.length ? '…' : '')
}

/**
 * Turns page text into a check template, swapping in `{{name}}` wherever a captured value
 * appears, so the check follows that value on replay. Longer values win over values they contain.
 */
export function linkValues(text: string, vars: Vars): string {
  const entries = Object.entries(vars)
    .map(([name, value]) => [name, normalizeText(value)] as const)
    .filter(([, value]) => value)
    .sort((a, b) => b[1].length - a[1].length)
  if (entries.length === 0) return normalizeText(text)
  const byValue = new Map<string, string>()
  for (const [name, value] of entries) if (!byValue.has(value)) byValue.set(value, name)
  const pattern = new RegExp([...byValue.keys()].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
  return normalizeText(text).replace(pattern, (v) => `{{${byValue.get(v)}}}`)
}

/** A name for a captured value that isn't taken yet: `value`, `value2`, … */
export function nextName(taken: Iterable<string>, base = 'value'): string {
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let i = 2; ; i++) if (!used.has(`${base}${i}`)) return `${base}${i}`
}
