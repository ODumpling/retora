import type { BrowserKind, ScriptLanguage, TestCase, TestPlace, TestSuite } from '../../../shared/types'

export const api = window.retora

export const BROWSERS: { value: BrowserKind; label: string }[] = [
  { value: 'chrome', label: 'Google Chrome' },
  { value: 'msedge', label: 'Microsoft Edge' },
  { value: 'inapp', label: 'In-app browser' }
]
export const SCRIPT_LANGUAGES: { value: ScriptLanguage; label: string }[] = [
  { value: 'node', label: 'Node.js' },
  { value: 'python', label: 'Python' },
  { value: 'dotnet', label: '.NET (C#)' }
]
export const browserLabel =(b: BrowserKind): string => BROWSERS.find((x) => x.value === b)!.label
export const errorText = (err: unknown): string =>
  String((err as Error).message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
export const formatDate = (t: number): string => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export const checkCount = (t: TestCase): number => t.steps.filter((s) => s.type === 'check').length
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export interface FoundPlace {
  suite: TestSuite
  group?: TestSuite['groups'][number]
}

/** The suite, and group if any, of a place that still exists. */
export function findPlace(suites: TestSuite[], place: Partial<TestPlace>): FoundPlace | undefined {
  // A test saved before suite-only tests existed has a group id only.
  for (const suite of suites) {
    if (place.suiteId !== undefined && suite.id !== place.suiteId) continue
    const group = suite.groups.find((g) => g.id === place.groupId)
    if (group) return { suite, group }
  }
  const suite = suites.find((s) => s.id === place.suiteId)
  return suite && { suite }
}

export const placePath = ({ suite, group }: FoundPlace): string => (group ? `${suite.name} › ${group.name}` : suite.name)

/** The select value meaning no suite. */
export const NO_SUITE = 'none'

/** A place as a select value: `suiteId` or `suiteId/groupId`, or NO_SUITE. */
export const placeValueOf = (found: FoundPlace | undefined): string =>
  found ? (found.group ? `${found.suite.id}/${found.group.id}` : found.suite.id) : NO_SUITE

export function placeFromValue(suites: TestSuite[], value: string): TestPlace | null {
  if (value === NO_SUITE) return null
  const [suiteId, groupId] = value.split('/')
  const found = suiteId ? findPlace(suites, { suiteId, groupId }) : undefined
  if (!found || (groupId && !found.group)) return null
  return found.group ? { suiteId: found.suite.id, groupId: found.group.id } : { suiteId: found.suite.id }
}

/** Every place a test can go, in order: each suite, then its groups. */
export const allPlaces = (suites: TestSuite[]): FoundPlace[] => suites.flatMap((suite) => [{ suite }, ...suite.groups.map((group) => ({ suite, group }))])
