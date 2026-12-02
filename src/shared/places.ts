import type { TestPlace, TestSuite } from './types'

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
