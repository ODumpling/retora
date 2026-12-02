import { resolve } from 'node:path'
import { foundBySummary } from '../shared/locators'
import { generatedSummary } from '../shared/generated'
import { findPlace, placePath, type FoundPlace } from '../shared/places'
import { passedOnRetry, stepList } from '../shared/steps'
import { suiteRunResult, suiteTests } from '../shared/suiteRun'
import { typedSteps } from '../shared/sharedSteps'
import type { ReplayResult, RowResult, SharedSteps, SuiteRunDone, TestCase, TestEnvironment, TestSuite } from '../shared/types'
import { rowList, rowsOutcome, rowSummary, valuesOf } from '../shared/data'
import { maskTypedPasswords } from './controller'

/** Options of `run`, each given as `--name value` or `--name=value`. */
export interface RunOptions {
  /** Run every test in this suite (name or id) instead of one test. */
  suite?: string
  /** With `suite`: only this group's tests. */
  group?: string
  /** An environment of the suite to run against. */
  env?: string
  /** Files to write the results to, as JUnit XML and as JSON. */
  junit?: string
  json?: string
}

/**
 * What the command line asked for: replay one saved test by its name or id, or a suite or group of them;
 * or a command or option that doesn't exist.
 */
export type CliCommand =
  | {
      command: 'run'
      /** The test's name or id, as typed. Empty if none was given. */
      test: string
      options: RunOptions
    }
  | { command: 'help' }
  | { command: 'unknown'; word: string }
  | { command: 'invalid'; message: string }

export const USAGE = [
  'Usage: retora run <test name or id> [--env <name>] [--junit <file>] [--json <file>]',
  '       retora run --suite <name> [--group <name>] [--env <name>] [--junit <file>] [--json <file>]'
].join('\n')

const VALUE_OPTIONS: Record<string, keyof RunOptions> = { '--suite': 'suite', '--group': 'group', '--env': 'env', '--junit': 'junit', '--json': 'json' }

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
  const isOption = (a: string): boolean => /^--?[^-\s]/.test(a)
  const words: string[] = []
  const options: RunOptions = {}
  // Help wins over a wrong option, as it does before the command; the first wrong option is reported otherwise.
  let help = false
  let error: string | undefined
  const fail = (message: string): void => void (error ??= message)
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j]
    if (a === '--') {
      words.push(...rest.slice(j + 1))
      break
    }
    if (isHelp(a)) help = true
    else if (!isOption(a)) words.push(a)
    else {
      const eq = a.indexOf('=')
      const flag = eq < 0 ? a : a.slice(0, eq)
      const key = VALUE_OPTIONS[flag]
      if (!key) {
        fail(`Unknown option ${flag}.`)
        continue
      }
      // A value that starts with `-` must be given as `--suite=-x`, so a forgotten value doesn't swallow the next option.
      // A help flag where the value goes is a missing value, not a request for help: `--env "$ENV"` with ENV=--help
      // must not exit 0 without running anything.
      const next = rest[j + 1]
      const value = eq < 0 ? (next === undefined || next === '--' || (isOption(next) && !isHelp(next)) ? undefined : rest[++j]) : a.slice(eq + 1)
      if (value === undefined || !value.trim() || isHelp(value)) fail(`${flag} needs a value.`)
      else if (options[key] !== undefined) fail(`${flag} is given twice.`)
      else options[key] = value
    }
  }
  if (help) return { command: 'help' }
  if (error) return { command: 'invalid', message: error }
  return { command: 'run', test: words.join(' ').trim(), options }
}

/** Words for `findNamed`'s errors: “No saved test is named…”, “2 tests are named… Run one by its id”. */
interface Noun {
  one: string
  many: string
  pick: string
}

/** The item named `query` (exactly, else in any case), or with it as id. A name shared by several must be given as an id. */
function findNamed<T extends { id: string; name: string }>(items: T[], query: string, noun: Noun, where = ''): T {
  const byId = items.find((t) => t.id === query)
  if (byId) return byId
  const lower = query.toLowerCase()
  const exact = items.filter((t) => t.name === query)
  const named = exact.length ? exact : items.filter((t) => t.name.toLowerCase() === lower)
  if (named.length === 1) return named[0]
  if (named.length > 1) {
    const ids = named.map((t) => `  ${t.id}`).join('\n')
    throw new Error(`${named.length} ${noun.many}${where} are named “${query}”. ${noun.pick} by its id:\n${ids}`)
  }
  throw new Error(`No ${noun.one}${where} is named “${query}” or has that id.`)
}

/** The saved test named `query`, or with it as id. A name shared by several tests must be given as an id. */
export const findTest = (tests: TestCase[], query: string): TestCase => findNamed(tests, query, { one: 'saved test', many: 'tests', pick: 'Run one' })

/** What to run: the tests, in order, the suite or group they were picked by, and the environment if any. */
export interface RunPlan {
  tests: TestCase[]
  /** The suite or group given with `--suite`; missing for a single test. */
  scope?: FoundPlace
  env?: TestEnvironment
}

/** The tests the command asks for, in the order the app lists them: the suite's own tests, then each group's. */
export function planRun(test: string, options: RunOptions, tests: TestCase[], suites: TestSuite[]): RunPlan {
  const pickEnv = (suite: TestSuite): TestEnvironment | undefined =>
    options.env === undefined
      ? undefined
      : findNamed(suite.environments ?? [], options.env.trim(), { one: 'environment', many: 'environments', pick: 'Give one' }, ` in “${suite.name}”`)
  if (test) {
    const found = findTest(tests, test)
    const place = findPlace(suites, found)
    if (options.env !== undefined && !place) throw new Error(`“${found.name}” isn’t in a suite, so it has no environments.`)
    return { tests: [found], ...(place ? { env: pickEnv(place.suite) } : {}) }
  }
  const suite = findNamed(suites, options.suite!.trim(), { one: 'suite', many: 'suites', pick: 'Give one' })
  const group =
    options.group === undefined ? undefined : findNamed(suite.groups, options.group.trim(), { one: 'group', many: 'groups', pick: 'Give one' }, ` in “${suite.name}”`)
  const scope: FoundPlace = group ? { suite, group } : { suite }
  const picked = suiteTests(suites, tests, suite, group)
  if (!picked.length) throw new Error(`“${placePath(scope)}” has no tests.`)
  return { tests: picked, scope, env: pickEnv(suite) }
}

export interface CliDeps {
  listTests(): Promise<TestCase[]>
  /** Shared steps tests use, to mask the passwords typed in them. */
  listShared?(): Promise<SharedSteps[]>
  listSuites(): Promise<TestSuite[]>
  replayTest(id: string, environmentId?: string): Promise<ReplayResult>
  /** Posts a suite run to the suite's Slack webhook, if it has one; resolves with whether it posted. */
  alertSuiteRun?(run: SuiteRunDone): Promise<boolean>
  reportPath(reportId: string): string
  /** Writes a results file and returns its full path. */
  writeFile(path: string, content: string): Promise<string>
  out(line: string): void
  err(line: string): void
  now?(): number
}

/** One test's run: its result, or why it couldn't be replayed. */
export interface TestRun {
  test: TestCase
  place?: FoundPlace
  ms: number
  /** Missing when the test couldn't be replayed, such as a test file that can't be read. */
  result?: ReplayResult
  /** The line printed for it: how it passed or failed, or why it couldn't be replayed. Typed passwords are masked. */
  message: string
  /** The full path of its report, if it has one. */
  report?: string
  /** For a test with data, each row's run, as printed. */
  rows?: RowRun[]
}

/** One row of a test's data: its result, the line printed for it and its report's full path, if it has one. */
export interface RowRun {
  result: RowResult
  message: string
  report?: string
}

export interface RunResults {
  scope?: FoundPlace
  env?: TestEnvironment
  startedAt: number
  ms: number
  runs: TestRun[]
}

const status = (r: TestRun): 'passed' | 'failed' | 'error' => (!r.result ? 'error' : r.result.ok ? 'passed' : 'failed')
const count = (runs: TestRun[], s: ReturnType<typeof status>): number => runs.filter((r) => status(r) === s).length

/** What a replay's result says, as printed: passed, failed at a step, or couldn't run; for a test with data, in how many rows. */
function describeResult(result: ReplayResult, test: TestCase, shared: SharedSteps[]): string {
  if (result.rows) {
    const failed = result.rows.filter((r) => !r.ok).map((r) => r.row)
    return `${failed.length ? 'Failed' : 'Passed'}${rowsOutcome(result.rows)}${failed.length ? `: ${rowList(failed)}` : ''}.`
  }
  const checks = result.checks ? ` (${result.checks.passed} of ${result.checks.total} checks passed)` : ''
  // A pass that needed retries also gets a report, as in the app.
  if (result.ok) return `Passed${result.retried?.length ? ` after retrying ${stepList(result.retried)}` : ''}${checks}.`
  const failed = result.failedStepIndex
  // An error can quote a typed password, e.g. a check that read the password field; CI logs keep output.
  const error = maskTypedPasswords(result.error ?? 'unknown error', typedSteps(test.steps, shared))
  if (failed === undefined) return `Could not run: ${error}`
  const afterRetry = result.retried?.includes(failed) ? ' after a retry' : ''
  return `Failed at step ${failed + 1}${afterRetry}${checks}: ${error}${passedOnRetry(result.retried, failed)}`
}

/**
 * Runs the command and returns the exit code: 0 when every test passes; 1 when one fails or its browser can't start,
 * as the app counts it (a report is saved and its path printed, or the command says it couldn't be); 2 for a wrong
 * command, option, test, suite, group or environment, or, when no test failed, a test that can't be read or a results file
 * that can't be written.
 * The results files are written once every test has run.
 */
export async function runCli(cmd: CliCommand, deps: CliDeps): Promise<number> {
  const now = deps.now ?? Date.now
  if (cmd.command === 'help') {
    deps.out(USAGE)
    return 0
  }
  if (cmd.command === 'unknown') {
    deps.err(`Unknown command “${cmd.word}”.\n${USAGE}`)
    return 2
  }
  if (cmd.command === 'invalid') {
    deps.err(`${cmd.message}\n${USAGE}`)
    return 2
  }
  const { test: query, options } = cmd
  const misuse =
    query && options.suite !== undefined
      ? 'Give a test or --suite, not both. (Put a name with spaces in quotes.)'
      : options.group !== undefined && options.suite === undefined
        ? '--group needs --suite.'
        : options.junit !== undefined && options.json !== undefined && samePath(options.junit, options.json)
          ? '--junit and --json name the same file.'
          : ''
  if (misuse || (!query && options.suite === undefined)) {
    deps.err(misuse ? `${misuse}\n${USAGE}` : USAGE)
    return 2
  }
  let plan: RunPlan
  let suites: TestSuite[]
  let shared: SharedSteps[] = []
  try {
    const tests = await deps.listTests()
    suites = await deps.listSuites()
    shared = (await deps.listShared?.().catch(() => [])) ?? []
    plan = planRun(query, options, tests, suites)
  } catch (err) {
    deps.err((err as Error).message)
    return 2
  }
  const { scope, env } = plan
  const against = env ? ` against ${env.name}` : ''
  if (scope) deps.out(`Running ${plan.tests.length === 1 ? '1 test' : `${plan.tests.length} tests`} in “${placePath(scope)}”${against}.`)
  const startedAt = now()
  const runs: TestRun[] = []
  /** Why each test that couldn't be replayed couldn't be, by test id. */
  const notRun = new Map<string, string>()
  for (const test of plan.tests) {
    deps.out(`Replaying “${test.name}”${scope ? '' : against}…`)
    const start = now()
    const run = (r: Omit<TestRun, 'test' | 'place' | 'ms'>): number => runs.push({ test, place: findPlace(suites, test), ms: Math.max(0, now() - start), ...r })
    let result: ReplayResult
    try {
      result = await deps.replayTest(test.id, env?.id)
    } catch (err) {
      const message = `Could not replay “${test.name}”: ${(err as Error).message}`
      deps.err(message)
      notRun.set(test.id, (err as Error).message)
      run({ message })
      continue
    }
    // Each row of the test's data, with its values, then how the rows went.
    const rows = result.rows?.map((row): RowRun => {
      const message = `Row ${row.row} of ${result.rows!.length} (${rowSummary(valuesOf(row, test.data))}): ${describeResult(row, test, shared)}`
      const report = row.reportId ? deps.reportPath(row.reportId) : undefined
      deps.out(message)
      if (row.generated?.length) deps.out(`  Generated ${generatedSummary(row.generated)}.`)
      if (report) deps.out(`  Report: ${report}`)
      else if (!row.ok) deps.err(`  Row ${row.row}’s report could not be saved.`)
      return { result: row, message, ...(report ? { report } : {}) }
    })
    const message = describeResult(result, test, shared)
    const report = result.reportId ? deps.reportPath(result.reportId) : undefined
    deps.out(message)
    // Which steps' selectors missed, so they can be updated.
    if (result.foundBy?.length) deps.out(`${foundBySummary(result.foundBy)}.`)
    // So a run's account can be found, or a failure followed up.
    if (result.generated?.length) deps.out(`Generated ${generatedSummary(result.generated)}.`)
    if (report) deps.out(`Report: ${report}`)
    else if (!result.ok && !rows) deps.err('Its report could not be saved.')
    run({ result, message, ...(report ? { report } : {}), ...(rows ? { rows } : {}) })
  }
  const results: RunResults = { scope, env, startedAt, ms: Math.max(0, now() - startedAt), runs }
  if (scope) {
    const errors = count(runs, 'error')
    deps.out(`${count(runs, 'passed')} of ${runs.length} passed${errors ? `; ${errors} could not be replayed` : ''}.`)
  }
  // A suite or group run posts to the suite's Slack webhook, as one in the app does. Its exit code doesn't depend on it.
  if (scope && deps.alertSuiteRun) {
    const results = runs.map((r) => suiteRunResult(r.test.id, r.result ?? { ok: false, error: notRun.get(r.test.id) }))
    try {
      const posted = await deps.alertSuiteRun({ suiteId: scope.suite.id, groupId: scope.group?.id, environmentId: env?.id, total: plan.tests.length, results })
      if (posted) deps.out('Posted the results to Slack.')
    } catch (err) {
      deps.err(`The Slack alert wasn’t sent. ${(err as Error).message}`)
    }
  }
  // Any failed test makes it 1, as CI expects; 2 only when nothing failed but something couldn't be done.
  const failed = count(runs, 'failed') > 0
  let code = failed ? 1 : count(runs, 'error') ? 2 : 0
  const files: [string | undefined, string, () => string][] = [
    [options.junit, 'JUnit', () => junitXml(results)],
    [options.json, 'JSON', () => JSON.stringify(jsonResults(results), null, 2) + '\n']
  ]
  for (const [file, label, content] of files) {
    if (file === undefined) continue
    try {
      deps.out(`${label} results: ${await deps.writeFile(file, content())}`)
    } catch (err) {
      deps.err(`Could not write the ${label} results to ${file}: ${(err as Error).message}`)
      if (!failed) code = 2
    }
  }
  return code
}

/**
 * Whether two paths name the same file, on macOS and Windows ignoring case and Unicode composition (é as one
 * character or two) as their file systems do by default.
 */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string): string => (platform === 'darwin' || platform === 'win32' ? resolve(p).normalize('NFC').toLowerCase() : resolve(p))
  return fold(a) === fold(b)
}

const placeName = (place: FoundPlace | undefined): { suite: string | null; group: string | null } => ({
  suite: place?.suite.name ?? null,
  group: place?.group?.name ?? null
})

/** How a replay's result reads in the JSON results: its checks, failed and retried steps (from 1) and generated values. */
function resultFields(r: ReplayResult | undefined): Record<string, unknown> {
  return {
    ...(r?.checks ? { checks: r.checks } : {}),
    ...(r?.failedStepIndex !== undefined ? { failedStep: r.failedStepIndex + 1 } : {}),
    ...(r?.retried?.length ? { retriedSteps: r.retried.map((i) => i + 1) } : {}),
    ...(r?.generated?.length ? { generated: Object.fromEntries(r.generated.map((g) => [g.name, g.value])) } : {})
  }
}

/**
 * The results as JSON: totals, then each test with its status, message and report; a test with data lists each
 * row's too. Step and row numbers count from 1.
 */
export function jsonResults({ scope, env, startedAt, ms, runs }: RunResults): unknown {
  return {
    ...placeName(scope),
    environment: env ? { name: env.name, baseUrl: env.baseUrl } : null,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: ms,
    total: runs.length,
    passed: count(runs, 'passed'),
    failed: count(runs, 'failed'),
    errors: count(runs, 'error'),
    tests: runs.map((r) => ({
      id: r.test.id,
      name: r.test.name,
      ...placeName(r.place),
      status: status(r),
      durationMs: r.ms,
      message: r.message,
      ...resultFields(r.result),
      report: r.report ?? null,
      ...(r.rows
        ? {
            rows: r.rows.map((row) => ({
              row: row.result.row,
              values: valuesOf(row.result, r.test.data),
              status: row.result.ok ? 'passed' : 'failed',
              durationMs: row.result.ms,
              message: row.message,
              ...resultFields(row.result),
              report: row.report ?? null
            }))
          }
        : {})
    }))
  }
}

/** Text for XML: characters XML can't hold are dropped; markup characters, and in attributes line breaks, are escaped. */
function xml(text: string, attribute = false): string {
  const escaped = text
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|\p{Cs}/gu, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
  return attribute ? escaped.replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;') : escaped
}

/**
 * The results as JUnit XML, as CI servers read it: one <testsuite> named after the suite or group run (or the test),
 * a <testcase> per test with its suite and group as class name, <failure> for a failed test and <error> for one that
 * couldn't be replayed. Report paths are in the failure text, or in <system-out> for a pass that needed a retry;
 * generated values are listed there too, for a pass as well. A test with data has a <testcase> per row, named
 * “Sign up [row 2]”, with the row's values in its text.
 */
export function junitXml({ scope, env, startedAt, ms, runs }: RunResults): string {
  const seconds = (n: number): string => (n / 1000).toFixed(3)
  // Each row is a case of its own, so CI shows which rows fail.
  const cases = runs.flatMap((r): (TestRun & { rowName?: string })[] =>
    r.rows
      ? r.rows.map((row) => ({
          ...r,
          ms: row.result.ms,
          result: row.result,
          message: row.message,
          report: row.report,
          rowName: `[row ${row.result.row}]`
        }))
      : [r]
  )
  const totals = `tests="${cases.length}" failures="${count(cases, 'failed')}" errors="${count(cases, 'error')}" skipped="0" time="${seconds(ms)}"`
  const name = scope ? placePath(scope) : (runs[0]?.test.name ?? 'Retora')
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="Retora" ${totals}>`,
    `  <testsuite name="${xml(name, true)}" ${totals} timestamp="${new Date(startedAt).toISOString().replace(/\.\d+Z$/, 'Z')}">`
  ]
  if (env) {
    lines.push(
      '    <properties>',
      `      <property name="environment" value="${xml(env.name, true)}"/>`,
      `      <property name="baseUrl" value="${xml(env.baseUrl, true)}"/>`,
      '    </properties>'
    )
  }
  const classname = (r: TestRun): string => (r.place ? [r.place.suite.name, r.place.group?.name].filter(Boolean).join('.') : 'No suite')
  // CI servers key a test by class and name, so tests that share both are told apart by id.
  const key = (r: TestRun): string => `${classname(r)}\n${r.test.name}`
  const shared = new Set(runs.map(key).filter((k, i, all) => all.indexOf(k) !== i))
  for (const r of cases) {
    const base = shared.has(key(r)) ? `${r.test.name} (${r.test.id})` : r.test.name
    const name = r.rowName ? `${base} ${r.rowName}` : base
    const open = `    <testcase name="${xml(name, true)}" classname="${xml(classname(r), true)}" time="${seconds(r.ms)}"`
    // The values a run made up, so CI that keeps only this file can find, say, the account a signup test made.
    const generated = r.result?.generated?.length ? `Generated ${generatedSummary(r.result.generated)}.` : ''
    const body = [r.message, generated, r.report ? `Report: ${r.report}` : ''].filter(Boolean).join('\n')
    const s = status(r)
    if (s === 'passed' && !r.report && !generated) lines.push(`${open}/>`)
    else if (s === 'passed') lines.push(`${open}>`, `      <system-out>${xml(body)}</system-out>`, '    </testcase>')
    else {
      const tag = s === 'failed' ? 'failure' : 'error'
      lines.push(`${open}>`, `      <${tag} message="${xml(r.message, true)}" type="${tag}">${xml(body)}</${tag}>`, '    </testcase>')
    }
  }
  lines.push('  </testsuite>', '</testsuites>', '')
  return lines.join('\n')
}
