import type { ReplayResult, RowResult, RunnableTest, SharedSteps, Step, TestCase, TestStep, UseSharedStep } from './types'

/** Where a step of a test with its shared steps in place comes from: the test's own step, or one in shared steps it uses. */
export interface StepOrigin {
  /** The test's step: the step itself, or the use of the shared steps it's in. */
  index: number
  /** For a step from shared steps: their name, and its place in them (0-based). */
  shared?: { name: string; index: number }
}

/** The shared steps a test's step uses, by id. Throws, naming the step, when they no longer exist. */
export function findShared(shared: SharedSteps[], sharedId: string, index: number): SharedSteps {
  const found = shared.find((s) => s.id === sharedId)
  if (!found) throw new Error(`Step ${index + 1} uses shared steps that no longer exist. Remove it from the test, or add steps in its place.`)
  return found
}

/**
 * A test's steps with each use of shared steps replaced by those steps, as replays and exports run them, and where
 * each one comes from. The shared steps' own step objects are used as they are.
 */
export function expandSteps(steps: TestStep[], shared: SharedSteps[]): { steps: Step[]; from: StepOrigin[] } {
  const out: Step[] = []
  const from: StepOrigin[] = []
  steps.forEach((step, index) => {
    if (step.type !== 'shared') {
      out.push(step)
      from.push({ index })
      return
    }
    const s = findShared(shared, step.sharedId, index)
    s.steps.forEach((inner, i) => {
      out.push(inner)
      from.push({ index, shared: { name: s.name, index: i } })
    })
  })
  return { steps: out, from }
}

/** The test with the shared steps it uses in place, and where each of its steps comes from. */
export function runnableTest(test: TestCase, shared: SharedSteps[]): { test: RunnableTest; from: StepOrigin[] } {
  const { steps, from } = expandSteps(test.steps, shared)
  return { test: { ...test, steps }, from }
}

/** Whether a test uses the shared steps. */
export const usesShared = (steps: { type: string }[], sharedId: string): boolean =>
  steps.some((s) => s.type === 'shared' && (s as UseSharedStep).sharedId === sharedId)

/** Whether the steps use any shared steps. */
export const usesAnyShared = (steps: { type: string }[]): boolean => steps.some((s) => s.type === 'shared')

/**
 * A replay's result, run with shared steps in place, told in the test's own steps: a failed or retried step in shared
 * steps is the step that uses them, and the error says which of their steps failed. Backup locators that found an
 * element in shared steps are left out, as the selector to update is in the shared steps, not the test.
 * For one run: a test with data maps each row's result before they're put together.
 */
export function resultForTest<R extends ReplayResult | RowResult>(result: R, from: StepOrigin[]): R {
  if (from.every((o, i) => o.index === i && !o.shared)) return result
  const { failedStepIndex, retried, foundBy, error, ...rest } = result
  const failedAt = failedStepIndex !== undefined ? from[failedStepIndex] : undefined
  const mapped = retried ? [...new Set(retried.map((i) => from[i]?.index ?? i))].sort((a, b) => a - b) : undefined
  const found = foundBy?.flatMap((f) => (from[f.stepIndex] && !from[f.stepIndex].shared ? [{ ...f, stepIndex: from[f.stepIndex].index }] : []))
  const where = failedAt?.shared ? ` (step ${failedAt.shared.index + 1} of the shared steps “${failedAt.shared.name}”)` : ''
  return {
    ...rest,
    ...(error !== undefined ? { error: `${error}${where}` } : {}),
    ...(failedAt ? { failedStepIndex: failedAt.index } : failedStepIndex !== undefined ? { failedStepIndex } : {}),
    ...(mapped?.length ? { retried: mapped } : {}),
    ...(found?.length ? { foundBy: found } : {})
  } as R
}

/**
 * A test's steps with the shared steps it uses in place, leaving out any that no longer exist: for reading them,
 * such as to mask their passwords, not to run them.
 */
export function typedSteps(steps: TestStep[], shared: SharedSteps[]): Step[] {
  return steps.flatMap((s) => (s.type === 'shared' ? (shared.find((x) => x.id === s.sharedId)?.steps ?? []) : [s]))
}

/** How a use of shared steps reads in a step list. */
export const describeShared = (name: string): string => `Run the shared steps “${name}”`

/** The ids of the shared steps the steps use. */
export const sharedIds = (steps: TestStep[]): string[] => [...new Set(steps.flatMap((s) => (s.type === 'shared' ? [s.sharedId] : [])))]
