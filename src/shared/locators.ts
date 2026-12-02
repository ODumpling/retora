import type { Locator } from './types'

export const TESTID_ATTRS = ['data-testid', 'data-test', 'data-qa'] as const

/** How a backup locator finds its element, for reports and results: say `button “Buy now”`. */
export function describeLocator(loc: Locator): string {
  switch (loc.kind) {
    case 'testid':
      return `${loc.attr}="${loc.value}"`
    case 'role':
      return `${loc.role} “${loc.name}”`
    case 'text':
      return `text “${loc.text}”`
  }
}

/** Keeps only well-formed locators, e.g. from an edited test. Returns undefined when none are left. */
export function cleanLocators(raw: unknown): Locator[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const str = (v: unknown): v is string => typeof v === 'string' && v !== ''
  const out: Locator[] = []
  for (const l of raw) {
    if (!l || typeof l !== 'object') continue
    if (l.kind === 'testid' && TESTID_ATTRS.includes(l.attr) && str(l.value)) out.push({ kind: 'testid', attr: l.attr, value: l.value })
    else if (l.kind === 'role' && str(l.role) && str(l.name)) out.push({ kind: 'role', role: l.role, name: l.name })
    else if (l.kind === 'text' && str(l.tag) && str(l.text)) out.push({ kind: 'text', tag: l.tag, text: l.text })
  }
  return out.length ? out : undefined
}

/** Says which steps' selectors missed and what found their elements instead, e.g. for a replay's result. */
export function foundBySummary(found: { stepIndex: number; locator: Locator }[]): string {
  return found.map((f) => `Step ${f.stepIndex + 1}’s selector matched nothing; found by ${describeLocator(f.locator)}`).join('. ')
}
