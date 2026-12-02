import { foundBySummary } from '../shared/locators'
import { passedOnRetry, stepList } from '../shared/steps'
import type { ReplayResult, TestCase } from '../shared/types'
import { maskTypedPasswords } from './controller'

/**
 * What the command line asked for: replay one saved test by its name or id, or a command that doesn't exist.
 * New commands join this union; new options for `run` are read from `options`.
 */
export type CliCommand =
  | {
      command: 'run'
      /** The test's name or id, as typed. Empty if none was given. */
      test: string
      /** Options typed after `run`, such as `--suite`. None are known yet, so any given is an error. */
      options: string[]
    }
  | { command: 'help' }
  | { command: 'unknown'; word: string }

export const USAGE = 'Usage: retora run <test name or id>'

/**
 * The command in the app's arguments, if any. `args` are the arguments after the executable;
 * `defaultApp` is true when run as `electron <app path>`, so the first word is the app path.
 * Switches before the command, such as Chromium's `--inspect=0` or macOS's `-psn_…`, are skipped.
 * With no command, the app opens its window as usual. After `run`, `--` ends the options, for a name that starts with `-`.
 */
export function parseCliArgs(args: string[], defaultApp = false): CliCommand | null {
  const isHelp = (a: string): boolean => a === '-h' || a === '--help'
  let i = 0
  const skipSwitches = (): void => {
    while (args[i]?.startsWith('-')) i++
  }
  skipSwitches()
  if (defaultApp) {
    i++
    skipSwitches()
  }
  if (args.slice(0, i).some(isHelp)) return { command: 'help' }
  if (i >= args.length) return null
  if (args[i] !== 'run') return { command: 'unknown', word: args[i] }
  const rest = args.slice(i + 1)
  const end = rest.indexOf('--')
  const before = end < 0 ? rest : rest.slice(0, end)
  const isOption = (a: string): boolean => /^--?[^-\s]/.test(a)
  if (before.some(isHelp)) return { command: 'help' }
  const words = [...before.filter((a) => !isOption(a)), ...(end < 0 ? [] : rest.slice(end + 1))]
  return { command: 'run', test: words.join(' ').trim(), options: before.filter(isOption) }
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
 * Runs the command and returns the exit code: 0 when the test passes; 1 when it fails or its browser can't start,
 * as the app counts it (a report is saved and its path printed, or the command says it couldn't be); 2 for a wrong
 * command, option or test, or a test that can't be read.
 */
export async function runCli(cmd: CliCommand, deps: CliDeps): Promise<number> {
  if (cmd.command === 'help') {
    deps.out(USAGE)
    return 0
  }
  if (cmd.command === 'unknown') {
    deps.err(`Unknown command “${cmd.word}”.\n${USAGE}`)
    return 2
  }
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
  // Which steps' selectors missed, so they can be updated.
  const foundBy = (): void => {
    const s = result.foundBy?.length ? foundBySummary(result.foundBy) : ''
    if (s) deps.out(`${s[0].toUpperCase()}${s.slice(1)}.`)
  }
  if (result.ok) {
    // A pass that needed retries also gets a report, as in the app.
    deps.out(`Passed${result.retried?.length ? ` after retrying ${stepList(result.retried)}` : ''}${checks}.`)
    foundBy()
    report()
    return 0
  }
  const failed = result.failedStepIndex
  // An error can quote a typed password, e.g. a check that read the password field; CI logs keep output.
  const error = maskTypedPasswords(result.error ?? 'unknown error', test.steps)
  if (failed === undefined) deps.out(`Could not run: ${error}`)
  else {
    const afterRetry = result.retried?.includes(failed) ? ' after a retry' : ''
    deps.out(`Failed at step ${failed + 1}${afterRetry}${checks}: ${error}${passedOnRetry(result.retried, failed)}`)
  }
  foundBy()
  if (result.reportId) report()
  else deps.err('Its report could not be saved.')
  return 1
}
