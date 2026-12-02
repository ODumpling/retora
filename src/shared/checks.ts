/**
 * Acceptance checks: a `capture` step remembers what an element shows as a named value,
 * and a `check` step requires an element to show text that may refer to those values as
 * `{{name}}`. On replay the values are read again, so checks follow the data the run sees.
 */

import { GENERATED_NAMES, generatedKind, isUnknownRandom } from './generated'
import type { CheckMatch, StateMatch, SuiteVariable, TextMatch } from './types'

export type Vars = Record<string, string>

/** A suite's variables as values for a run against the environment, or the recorded site without one. */
export function suiteValues(variables: SuiteVariable[] | undefined, envId?: string): Vars {
  const vars: Vars = {}
  for (const v of variables ?? []) vars[v.name] = (envId !== undefined ? v.byEnv[envId] : undefined) || v.value
  return vars
}

/** Collapses whitespace so layout differences don't fail a check. */
export const normalizeText = (v: string): string => v.replace(/\s+/g, ' ').trim()

/**
 * A name in a template: a suite variable or captured value, or a generated value such as `random.email`. Only the
 * `random.` namespace has dots, so text like `{{user.name}}`, meant for a page's own templates, stays text.
 */
const NAME = String.raw`random(?:\.[\w-]+)+|[A-Za-z_][\w-]*`

/**
 * A suite variable, captured or generated value in a template: `{{name}}`, unless escaped as `\{{name}}`, that is,
 * after an odd number of backslashes. See templatePieces.
 */
export const TOKEN = new RegExp(String.raw`(?<=(?:^|[^\\])(?:\\\\)*)\{\{\s*(${NAME})\s*\}\}`, 'g')

/** `{{name}}` with the backslashes right before it (group 1) and its name (group 2). */
const TOKEN_AFTER_BACKSLASHES = new RegExp(String.raw`(\\*)\{\{\s*(${NAME})\s*\}\}`, 'g')

/** A string literal in SQL that is just one name, '{{name}}' (group 1). */
export const WHOLE_LITERAL = new RegExp(String.raw`^'\{\{\s*(${NAME})\s*\}\}'$`)

/** A piece of a template: literal text, or a `{{name}}` to fill in. */
export type TemplatePiece = { text: string } | { name: string }

/**
 * Typed text or a check's expected text in pieces. Backslashes right before a `{{name}}` pair up, each pair one
 * literal backslash; one left over escapes it, so `\{{name}}` is the text `{{name}}` and `\\{{name}}` a backslash
 * and the value. Backslashes anywhere else are text as they are. Adjacent text is joined.
 */
export function templatePieces(template: string): TemplatePiece[] {
  const out: TemplatePiece[] = []
  const text = (t: string): void => {
    if (!t) return
    const last = out.at(-1)
    if (last && 'text' in last) last.text += t
    else out.push({ text: t })
  }
  let pos = 0
  for (const m of template.matchAll(TOKEN_AFTER_BACKSLASHES)) {
    const slashes = m[1].length
    text(template.slice(pos, m.index) + '\\'.repeat(Math.floor(slashes / 2)))
    if (slashes % 2) text(m[0].slice(slashes))
    else out.push({ name: m[2] })
    pos = m.index + m[0].length
  }
  text(template.slice(pos))
  return out
}

/** A name for a value or variable. `__proto__` can't be a key of a plain object, so it isn't one. */
export const isValidName = (name: string): boolean => /^[A-Za-z_][\w-]*$/.test(name) && name !== '__proto__'

/** The environment variable an exported script reads a suite variable from, such as RETORA_VAR_LOGIN_EMAIL for login-email. */
export const variableEnvName = (name: string): string => `RETORA_VAR_${name.replace(/-/g, '_').toUpperCase()}`

/**
 * Why `{{name}}`s have no value: each is neither one of the suite's variables nor a value captured before the
 * step, such as "{{email}} isn’t a suite variable or a value captured before this step."
 */
export function unknownNamesText(names: string[]): string {
  const unique = [...new Set(names)]
  const list = (ns: string[]): string => ns.map((n) => `{{${n}}}`).join(', ')
  // Only a replay generates values; while recording, nothing typed was one.
  const generated = unique.filter((n) => generatedKind(n))
  const others = unique.filter((n) => !isUnknownRandom(n) && !generatedKind(n))
  const what = others.length === 1 ? 'isn’t a suite variable or a value' : 'aren’t suite variables or values'
  return [
    others.length ? `${list(others)} ${what} captured before this step.` : '',
    generated.length
      ? `${list(generated)} ${generated.length === 1 ? 'is' : 'are'} generated when the test replays: check the text the page shows now, then change it to ${generated.length === 1 ? 'that name' : 'those names'} in the test editor.`
      : '',
    unknownRandomText(unique.filter(isUnknownRandom))
  ]
    .filter(Boolean)
    .join(' ')
}

/** Why `{{random.…}}` names aren't generated values, naming the ones that are; empty for none. */
export function unknownRandomText(names: string[]): string {
  if (!names.length) return ''
  const list = names.map((n) => `{{${n}}}`).join(', ')
  const known = GENERATED_NAMES.map((n) => `{{${n}}}`).join(', ')
  return `${list} ${names.length === 1 ? 'isn’t a value' : 'aren’t values'} Retora generates: use ${known}. One label can follow random ones, as in {{random.email.seller}}.`
}

/** Names referenced by typed text or a check's expected text. */
export function referencedNames(template: string): string[] {
  return [...new Set(templatePieces(template).flatMap((p) => ('name' in p ? [p.name] : [])))]
}

/**
 * Fills in each `{{name}}` with suite variables and captured values; an escaped one is text (see templatePieces).
 * Unknown names are listed in `missing`, and stay as `{{name}}`.
 */
export function fillTemplate(template: string, vars: Vars): { text: string; missing: string[] } {
  const missing: string[] = []
  const text = templatePieces(template)
    .map((p) => {
      if ('text' in p) return p.text
      if (Object.hasOwn(vars, p.name)) return vars[p.name]
      missing.push(p.name)
      return `{{${p.name}}}`
    })
    .join('')
  return { text, missing }
}

/**
 * Text as a template that fills in to exactly that text: the backslashes before each `{{name}}` doubled and one
 * added. For what the user typed while recording, and page text a check is made from.
 */
export const escapeTemplate = (text: string): string => text.replace(TOKEN_AFTER_BACKSLASHES, (whole, slashes: string) => `${slashes}\\${whole}`)

/**
 * Escapes only `{{random.…}}` as escapeTemplate does: for steps saved before generated values, when such text wasn't
 * a name and backslashes before it were text.
 */
export const escapeRandomNames = (text: string): string =>
  text.replace(/(\\*)\{\{\s*random(?:\.[\w-]+)+\s*\}\}/g, (whole, slashes: string) => `${slashes}\\${whole}`)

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

export type Match = TextMatch

export const TEXT_MATCHES: readonly TextMatch[] = ['contains', 'equals', 'excludes']
export const STATE_MATCHES: readonly StateMatch[] = ['visible', 'hidden', 'enabled', 'disabled', 'attribute', 'count']

export const isStateMatch = (m: CheckMatch): m is StateMatch => (STATE_MATCHES as readonly string[]).includes(m)

/** A state check's `actual` when the element isn't on the page. */
export const NOT_FOUND = '(not found)'
/** An attribute check's `actual` when the element has no such attribute. */
export const NO_ATTRIBUTE = '(none)'

/** What a state check is about, the parts its wording needs. */
export interface CheckSpec {
  selector: string
  match: CheckMatch
  expected: string
  attribute?: string
}

const plural = (n: string, word: string): string => `${n} ${word}${n === '1' ? '' : 's'}`

/**
 * The check as a sentence about the page: "the page shows “x”", "#save is disabled", "a.next has href “/2”",
 * ".item matches 3 elements". `expected` may be the template or the filled-in text.
 */
export function checkSummary(c: CheckSpec): string {
  const t = targetName(c.selector)
  switch (c.match) {
    case 'visible':
    case 'hidden':
    case 'enabled':
    case 'disabled':
      return `${t} is ${c.match}`
    case 'attribute':
      return `${t} has ${c.attribute ?? ''} “${c.expected}”`
    case 'count':
      return `${c.selector} matches ${plural(c.expected, 'element')}`
    default:
      return `${t} ${matchVerb(c.match, c.selector)} “${c.expected}”`
  }
}

/** Whether a state check is met by what the element showed (`actual`, as STATE_PROBE reads it). */
export function stateMatches(match: StateMatch, actual: string, expected: string): boolean {
  if (match === 'hidden') return actual === 'hidden' || actual === NOT_FOUND
  if (match === 'count' || match === 'attribute') return actual !== NO_ATTRIBUTE && actual !== NOT_FOUND && actual === normalizeText(expected)
  return actual === match
}

/**
 * Runs in the page (as a string, so exported scripts run the very same code): how a state check on an element
 * stands now, `el` being the element found (null if none). Takes { match, attribute, expected, target }, `target`
 * naming the element for people, and returns { ok, actual, failure }, where `failure` says what went wrong in a
 * sentence. A missing element counts as hidden. Not for `count`, which STATE_PROBE judges.
 */
export const STATE_OF_SOURCE = `(el, { match, attribute, expected, target }) => {
  const norm = (v) => v.replace(/\\s+/g, ' ').trim();
  const want = match === 'attribute' ? \`to have \${attribute} “\${norm(expected)}”\` : 'to be ' + match;
  if (!el) return { ok: match === 'hidden', actual: ${JSON.stringify(NOT_FOUND)}, failure: \`Expected \${target} \${want}, but it was not found.\` };
  if (match === 'attribute') {
    const v = el.getAttribute(attribute);
    if (v === null) return { ok: false, actual: ${JSON.stringify(NO_ATTRIBUTE)}, failure: \`Expected \${target} \${want}, but it had no \${attribute} attribute.\` };
    const actual = norm(v);
    return { ok: actual === norm(expected), actual, failure: \`Expected \${target} \${want}, but it was “\${actual}”.\` };
  }
  let actual;
  if (match === 'visible' || match === 'hidden') {
    const r = el.getBoundingClientRect();
    actual = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' ? 'visible' : 'hidden';
  } else {
    actual = el.matches(':disabled') || el.closest('[aria-disabled="true"]') ? 'disabled' : 'enabled';
  }
  return { ok: actual === match, actual, failure: \`Expected \${target} \${want}, but it was \${actual}.\` };
}`

/**
 * Runs in the page: how a state check stands now, finding the element by its selector alone. Takes
 * { selector, match, attribute, expected } and returns { ok, actual, failure } as STATE_OF_SOURCE does; a `count`
 * check counts the elements the selector matches. Throws on an invalid selector. Exported scripts use it as is.
 */
export const STATE_PROBE = `({ selector, match, attribute, expected }) => {
  const els = document.querySelectorAll(selector);
  if (match === 'count') {
    const n = String(els.length);
    const want = expected.replace(/\\s+/g, ' ').trim();
    return { ok: n === want, actual: n, failure: \`Expected \${selector} to match \${want} element\${want === '1' ? '' : 's'}, but it matched \${n}.\` };
  }
  return (${STATE_OF_SOURCE})(els[0] ?? null, { match, attribute, expected, target: selector === ${JSON.stringify(PAGE)} ? 'the page' : selector });
}`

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

/**
 * One line on how a check went. `on`: the check's selector, to tell a URL check from an element's, and the
 * attribute an `attribute` check reads.
 */
export function resultText(
  match: CheckMatch,
  r: { ok: boolean; expected: string; actual: string },
  on: { selector?: string; attribute?: string } = {}
): string {
  if (isStateMatch(match)) return stateResultText(match, r, on.attribute ?? '')
  const { selector } = on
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

function stateResultText(match: StateMatch, r: { ok: boolean; expected: string; actual: string }, attribute: string): string {
  const seen = r.actual === NOT_FOUND ? 'not found' : r.actual || 'unreadable'
  if (match === 'count') {
    return r.ok ? `Matches ${plural(r.expected, 'element')}` : `Expected ${plural(r.expected, 'element')}, the page had ${r.actual || 'none readable'}`
  }
  if (match === 'attribute') {
    if (r.ok) return `${attribute} is “${r.expected}”`
    const had = r.actual === NOT_FOUND ? 'the element was not found' : r.actual === NO_ATTRIBUTE ? `it had no ${attribute}` : `it was “${r.actual}”`
    return `Expected ${attribute} “${r.expected}”, ${had}`
  }
  return r.ok ? `Is ${match}` : `Expected ${match}, the element was ${seen}`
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
  if (entries.length === 0) return escapeTemplate(normalizeText(text))
  const byValue = new Map<string, string>()
  for (const [name, value] of entries) if (!byValue.has(value)) byValue.set(value, name)
  const pattern = new RegExp([...byValue.keys()].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
  // The page's own text stays as it is: escaped where it looks like {{name}}, and its backslashes before a value doubled.
  const t = normalizeText(text)
  let out = ''
  let pos = 0
  for (const m of t.matchAll(pattern)) {
    out += escapeTemplate(t.slice(pos, m.index)).replace(/\\+$/, (s) => s + s) + `{{${byValue.get(m[0])}}}`
    pos = m.index + m[0].length
  }
  return out + escapeTemplate(t.slice(pos))
}

/** A name for a captured value that isn't taken yet: `value`, `value2`, … */
export function nextName(taken: Iterable<string>, base = 'value'): string {
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let i = 2; ; i++) if (!used.has(`${base}${i}`)) return `${base}${i}`
}
