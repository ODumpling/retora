import { findPlace, type FoundPlace } from '../../../shared/places'
import { isCriterion } from '../../../shared/requests'
import { typedSteps } from '../../../shared/sharedSteps'
import type { BrowserKind, ScriptLanguage, SharedSteps, TestCase, TestPlace, TestSuite } from '../../../shared/types'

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
/** The test's checks, counting those in shared steps it runs. */
export const checkCount = (t: TestCase, shared: SharedSteps[] = []): number => typedSteps(t.steps, shared).filter(isCriterion).length
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export { findPlace, placePath, type FoundPlace } from '../../../shared/places'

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
