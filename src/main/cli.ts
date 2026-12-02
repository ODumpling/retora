import { passedOnRetry, stepList } from '../shared/steps'
import type { ReplayResult, TestCase } from '../shared/types'

/** What the command line asked for: replay one saved test by its name or id. */
export interface CliCommand {
  command: 'run'
  /** The test's name or id, as typed. Empty if none was given. */
  test: string
  /** Options typed after `run`, such as `--suite`. None are known yet, so any given is an error. */
  options: string[]
}

export const USAGE = 'Usage: retora run <test name or id>'

/**
 * The command in the app's arguments, if any. `args` are the arguments after the executable;
 * `defaultApp` is true when run as `electron <app path>`, so the first word is the app path.
 * Switches before `run`, such as Chromium's `--inspect=0` or macOS's `-psn_…`, are skipped.
 * Without `run` first, the app opens its window as usual.
 */
export function parseCliArgs(args: string[], defaultApp = false): CliCommand | null {
  let i = 0
  const skipSwitches = (): void => {
    while (args[i]?.startsWith('-')) i++
  }
  skipSwitches()
  if (defaultApp) {
    i++
    skipSwitches()
  }
  if (args[i] !== 'run') return null
  const rest = args.slice(i + 1)
  const isOption = (a: string): boolean => a.startsWith('--')
  return { command: 'run', test: rest.filter((a) => !isOption(a)).join(' ').trim(), options: rest.filter(isOption) }
}

/** The saved test named `query`, or with it as id. A name shared by several tests must be given as an id. */
export function findTest(tests: TestCase[], query: string): TestCase {
  const byId = tests.find((t) => t.id === query)
  if (byId) return byId
  const lower = query.toLowerCase()
  const exact = tests.filter((t) => t.name === query)
  const named = exact.length ? exact : tests.filter((t) => t.name.toLowerCase() === lower)
  if (named.length === 1) return named[0]
  if (named.length > 1) {
    const ids = named.map((t) => `  ${t.id}`).join('\n')
    throw new Error(`${named.length} tests are named “${query}”. Run one by its id:\n${ids}`)
  }
  throw new Error(`No saved test is named “${query}” or has that id.`)
}

export interface CliDeps {
  listTests(): Promise<TestCase[]>
  replayTest(id: string): Promise<ReplayResult>
  reportPath(reportId: string): string
  out(line: string): void
  err(line: string): void
}

/**
 * Runs the command and returns the exit code: 0 when the test passes, 1 when it fails
 * (a report is saved and its path printed), 2 when it couldn't be found or run.
 */
export async function runCli(cmd: CliCommand, deps: CliDeps): Promise<number> {
  if (cmd.options.length) {
    deps.err(`Unknown option ${cmd.options[0]}.\n${USAGE}`)
    return 2
  }
  if (!cmd.test) {
    deps.err(USAGE)
    return 2
  }
  let test: TestCase
  try {
    test = findTest(await deps.listTests(), cmd.test)
  } catch (err) {
    deps.err((err as Error).message)
    return 2
  }
  deps.out(`Replaying “${test.name}”…`)
  let result: ReplayResult
  try {
    result = await deps.replayTest(test.id)
  } catch (err) {
    deps.err(`Could not replay “${test.name}”: ${(err as Error).message}`)
    return 2
  }
  const checks = result.checks ? ` (${result.checks.passed} of ${result.checks.total} checks passed)` : ''
  const report = (): void => void (result.reportId && deps.out(`Report: ${deps.reportPath(result.reportId)}`))
  if (result.ok) {
    // A pass that needed retries also gets a report, as in the app.
    deps.out(`Passed${result.retried?.length ? ` after retrying ${stepList(result.retried)}` : ''}${checks}.`)
    report()
    return 0
  }
  const failed = result.failedStepIndex
  const at = failed !== undefined ? ` at step ${failed + 1}${result.retried?.includes(failed) ? ' after a retry' : ''}` : ''
  deps.out(`Failed${at}${checks}: ${result.error ?? 'unknown error'}${passedOnRetry(result.retried, failed)}`)
  report()
  return 1
}
