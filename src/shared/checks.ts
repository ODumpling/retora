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

/** Selector of a check on the page's URL. `@` can't start a CSS selector, so it never names an element. */
export const PAGE_URL = '@url'

/** In-page script reading what an element shows: a field's value, a select's chosen option, or its text. */
export const ELEMENT_TEXT_SOURCE = `(el) => {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
  if (el instanceof HTMLSelectElement) return el.selectedOptions[0]?.textContent ?? el.value;
  return (el instanceof HTMLElement ? el.innerText : el.textContent) ?? '';
}`

/**
 * In-page script reading what a check or capture sees: the page's URL for PAGE_URL (decoded, so captured
 * values match it, even ones with / or & in them), a field's value, a select's chosen option, or an element's text; null if it's missing.
 */
export const TEXT_OF_SOURCE = `(selector) => {
  if (selector === ${JSON.stringify(PAGE_URL)}) {
    try { return decodeURIComponent(location.href); } catch { return location.href; }
  }
  const el = document.querySelector(selector);
  return el ? (${ELEMENT_TEXT_SOURCE})(el) : null;
}`

/** A URL's scheme and host, as a regex source the exported scripts share. */
export const URL_ORIGIN = '^[a-z][a-z0-9+.-]*://[^/?#]*'

/**
 * What a URL check compares its expected text with: an expected path (starting with /) ignores the origin,
 * so it holds on any environment and a host name can't match it; anything else sees the whole URL.
 */
export function comparedUrl(url: string, expected: string): string {
  return normalizeText(expected).startsWith('/') ? url.replace(new RegExp(URL_ORIGIN, 'i'), '') : url
}

export type Match = 'contains' | 'equals' | 'excludes'

export function textMatches(actual: string, expected: string, match: Match): boolean {
  const a = normalizeText(actual)
  const e = normalizeText(expected)
  if (match === 'equals') return a === e
  return match === 'excludes' ? !a.includes(e) : a.includes(e)
}

/** What a check is about, for people: "the page", "the URL" or the element's selector. */
export const targetName = (selector: string): string => (selector === PAGE ? 'the page' : selector === PAGE_URL ? 'the URL' : selector)

/** "shows", "is exactly" or "doesn't show"; for the URL, "contains", "is" or "doesn't contain". */
export const matchVerb = (match: Match, selector?: string): string =>
  selector === PAGE_URL
    ? { contains: 'contains', equals: 'is', excludes: 'doesn’t contain' }[match]
    : { contains: 'shows', equals: 'is exactly', excludes: 'doesn’t show' }[match]

/** One line on how a check went. */
export function resultText(match: Match, r: { ok: boolean; expected: string; actual: string }, selector?: string): string {
  if (selector === PAGE_URL) {
    const verb = matchVerb(match, selector)
    return r.ok
      ? `The URL ${verb} “${r.expected}”`
      : `Expected the URL ${match === 'excludes' ? 'not to contain' : match === 'equals' ? 'to be' : 'to contain'} “${r.expected}”, it was “${r.actual}”`
  }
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
