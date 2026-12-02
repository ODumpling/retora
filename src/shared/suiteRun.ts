import { findPlace } from './places'
import { MAX_PARALLEL, type BrowserKind, type ReplayResult, type SuiteRunTestResult, type TestCase, type TestSuite } from './types'

/**
 * The suite's tests in the order the app lists them: its own, then each group's; or only `group`'s.
 * Run suite, `retora run --suite` and a scheduled run all run them in this order.
 */
export function suiteTests(suites: TestSuite[], tests: TestCase[], suite: TestSuite, group?: TestSuite['groups'][number]): TestCase[] {
  const placed = tests.map((t) => ({ t, place: findPlace(suites, t) }))
  const inGroup = (groupId: string): TestCase[] => placed.filter(({ place }) => place?.suite.id === suite.id && place.group?.id === groupId).map(({ t }) => t)
  if (group) return inGroup(group.id)
  return [...placed.filter(({ place }) => place?.suite.id === suite.id && !place.group).map(({ t }) => t), ...suite.groups.flatMap((g) => inGroup(g.id))]
}

/**
 * A test's result in a finished suite run, as the Slack alert gets it: whether it passed, and where and why it failed.
 * Run suite, `retora run --suite` and a scheduled run all report their tests this way.
 */
export function suiteRunResult(testId: string, r: ReplayResult): SuiteRunTestResult {
  // A test with data failed in its rows: the first failed row (one with a report first) says where and why.
  const failedRows = r.rows?.filter((row) => !row.ok) ?? []
  const row = failedRows.find((x) => x.reportId) ?? failedRows[0]
  if (row) {
    const at = row.failedStepIndex !== undefined ? ` at step ${row.failedStepIndex + 1}` : ''
    const more = failedRows.length > 1 ? ` (${failedRows.length - 1} more ${failedRows.length === 2 ? 'row' : 'rows'} failed)` : ''
    return { testId, ok: false, error: `row ${row.row} of ${r.rows!.length}${at}: ${row.error ?? 'it didn’t finish'}${more}`, ...(row.reportId ? { reportId: row.reportId } : {}) }
  }
  return {
    testId,
    ok: r.ok,
    ...(r.error !== undefined ? { error: r.error } : {}),
    ...(r.failedStepIndex !== undefined ? { failedStepIndex: r.failedStepIndex } : {}),
    ...(r.reportId ? { reportId: r.reportId } : {})
  }
}

/** Why a replay, or a suite run in the window, can't start: a scheduled run is under way. */
export const SCHEDULED_RUN_BUSY = 'A scheduled suite run is under way. Try again when it ends.'

/** How many of the suite's tests run at once. */
export const parallelOf = ({ parallel }: TestSuite): number => (Number.isInteger(parallel) ? Math.max(1, Math.min(MAX_PARALLEL, parallel!)) : 1)

/** A suite run's progress: tests begun, finished, and in the run, and how many run at once. */
export interface PoolProgress {
  started: number
  done: number
  total: number
  atOnce: number
}

/**
 * Replays `items` with up to `atOnce` at a time, each by `run`. In-app browser tests run one at a time, as Run suite
 * has run them since tests could run at once; other tests run alongside them. Takes no more tests once `stopped()` says so.
 * `progress` hears when a test begins, and when one ends while others still run. Resolves with how many finished.
 */
export async function runPool<T extends { browser: BrowserKind }>(
  items: T[],
  atOnce: number,
  run: (t: T) => Promise<void>,
  { stopped = () => false, progress }: { stopped?: () => boolean; progress?: (p: PoolProgress) => void } = {}
): Promise<number> {
  const queue = [...items]
  const width = Math.max(1, Math.min(atOnce, items.length))
  let inAppRunning = false
  let done = 0
  const show = (): void => progress?.({ started: items.length - queue.length, done, total: items.length, atOnce: width })
  // Takes the next test until none are left or the run is stopped. Skips in-app tests while one runs;
  // if only those are left, the worker running one takes them.
  const worker = async (): Promise<void> => {
    while (!stopped()) {
      const i = queue.findIndex((t) => t.browser !== 'inapp' || !inAppRunning)
      if (i === -1) return
      const [t] = queue.splice(i, 1)
      const inApp = t.browser === 'inapp'
      if (inApp) inAppRunning = true
      show()
      try {
        await run(t)
      } finally {
        if (inApp) inAppRunning = false
        done++
      }
      if (items.length - queue.length > done) show() // others still running
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  return done
}
