import { describe, expect, it } from 'vitest'
import { findTest, junitXml, parseCliArgs, planRun, runCli, samePath, USAGE, type CliDeps, type RunOptions } from '../src/main/cli'
import type { ReplayResult, SuiteRunDone, TestCase, TestSuite } from '../src/shared/types'

const test = (id: string, name: string): TestCase => ({
  id,
  name,
  startUrl: 'https://farm.example/',
  browser: 'chrome',
  steps: [{ type: 'navigate', url: 'https://farm.example/', at: 0 }],
  capture: { network: false, database: null },
  createdAt: 0
})

describe('parseCliArgs', () => {
  it('opens the window without run', () => {
    expect(parseCliArgs([])).toBeNull()
    expect(parseCliArgs(['-psn_0_12345'])).toBeNull()
    expect(parseCliArgs(['.'], true)).toBeNull()
  })
  it('reads run and the test, skipping switches and the app path', () => {
    expect(parseCliArgs(['run', 'Buy a mug'])).toEqual({ command: 'run', test: 'Buy a mug', options: {} })
    expect(parseCliArgs(['--inspect=0', '.', 'run', 'Buy a mug'], true)).toEqual({ command: 'run', test: 'Buy a mug', options: {} })
    expect(parseCliArgs(['run', 'Buy', 'a', 'mug'])).toEqual({ command: 'run', test: 'Buy a mug', options: {} })
    expect(parseCliArgs(['run'])).toEqual({ command: 'run', test: '', options: {} })
  })
  it('asks for help with -h or --help', () => {
    expect(parseCliArgs(['--help'])).toEqual({ command: 'help' })
    expect(parseCliArgs(['.', '-h'], true)).toEqual({ command: 'help' })
    expect(parseCliArgs(['run', '-h'])).toEqual({ command: 'help' })
    expect(parseCliArgs(['run', '--', '-h'])).toEqual({ command: 'run', test: '-h', options: {} })
  })
  it('reads any other first word as a command, not the app path', () => {
    expect(parseCliArgs(['rnu', 'Buy a mug'])).toEqual({ command: 'unknown', word: 'rnu' })
    expect(parseCliArgs(['.', 'rnu'], true)).toEqual({ command: 'unknown', word: 'rnu' })
    expect(parseCliArgs(['run'], true)).toBeNull()
  })
  it('reads options and their values after run, up to --', () => {
    expect(parseCliArgs(['run', '--suite', 'Farm House', '--group=Eggs', '--env', 'Staging', '--junit', 'out/junit.xml', '--json=r.json'])).toEqual({
      command: 'run',
      test: '',
      options: { suite: 'Farm House', group: 'Eggs', env: 'Staging', junit: 'out/junit.xml', json: 'r.json' }
    })
    expect(parseCliArgs(['run', 'Buy - a mug', '--env', 'Local'])).toEqual({ command: 'run', test: 'Buy - a mug', options: { env: 'Local' } })
    expect(parseCliArgs(['run', '--suite=-x'])).toEqual({ command: 'run', test: '', options: { suite: '-x' } })
    expect(parseCliArgs(['run', '--', '--Buy', '-', 'a mug'])).toEqual({ command: 'run', test: '--Buy - a mug', options: {} })
  })
  it('rejects an unknown, repeated or empty option', () => {
    expect(parseCliArgs(['run', '-x', 'Buy a mug'])).toEqual({ command: 'invalid', message: 'Unknown option -x.' })
    expect(parseCliArgs(['run', '--suite', 'A', '--suite', 'B'])).toEqual({ command: 'invalid', message: '--suite is given twice.' })
    expect(parseCliArgs(['run', '--suite'])).toEqual({ command: 'invalid', message: '--suite needs a value.' })
    expect(parseCliArgs(['run', '--suite', '--env', 'Staging'])).toEqual({ command: 'invalid', message: '--suite needs a value.' })
    expect(parseCliArgs(['run', '--suite', '--', 'Farm'])).toEqual({ command: 'invalid', message: '--suite needs a value.' })
    expect(parseCliArgs(['run', '--junit='])).toEqual({ command: 'invalid', message: '--junit needs a value.' })
    expect(parseCliArgs(['run', '--env', '  '])).toEqual({ command: 'invalid', message: '--env needs a value.' })
    // A help flag where a value goes doesn't turn a CI run into a silent exit 0.
    expect(parseCliArgs(['run', '--suite', 'Shop', '--env', '--help'])).toEqual({ command: 'invalid', message: '--env needs a value.' })
    expect(parseCliArgs(['run', '--suite', 'Shop', '--junit=-h'])).toEqual({ command: 'invalid', message: '--junit needs a value.' })
    expect(parseCliArgs(['run', '-x', '-h'])).toEqual({ command: 'help' })
  })
})

describe('findTest', () => {
  const tests = [test('a1', 'Buy a mug'), test('b2', 'Log in'), test('c3', 'Log in'), test('d4', 'log out')]
  it('finds by id, then exact name, then name in any case', () => {
    expect(findTest(tests, 'b2').id).toBe('b2')
    expect(findTest(tests, 'Buy a mug').id).toBe('a1')
    expect(findTest(tests, 'LOG OUT').id).toBe('d4')
  })
  it('asks for an id when a name is shared', () => {
    expect(() => findTest(tests, 'Log in')).toThrow(/2 tests are named “Log in”[\s\S]*b2[\s\S]*c3/)
  })
  it('says when nothing matches', () => {
    expect(() => findTest(tests, 'Nope')).toThrow('No saved test is named “Nope” or has that id.')
  })
})

describe('runCli', () => {
  const run = async (query: string, result: ReplayResult | Error, options: RunOptions = {}, saved = test('a1', 'Buy a mug')) => {
    const out: string[] = []
    const err: string[] = []
    const replayed: string[] = []
    const deps: CliDeps = {
      listTests: async () => [saved],
      listSuites: async () => [],
      writeFile: async (f) => f,
      replayTest: async (id) => {
        replayed.push(id)
        if (result instanceof Error) throw result
        return result
      },
      reportPath: (id) => `/data/reports/${id}/report.html`,
      out: (l) => out.push(l),
      err: (l) => err.push(l)
    }
    const code = await runCli({ command: 'run', test: query, options }, deps)
    return { code, out, err, replayed }
  }

  it('exits 0 when the test passes', async () => {
    const r = await run('Buy a mug', { ok: true, checks: { passed: 2, total: 2 } })
    expect(r).toEqual({ code: 0, out: ['Replaying “Buy a mug”…', 'Passed (2 of 2 checks passed).'], err: [], replayed: ['a1'] })
  })
  it('exits 1 and prints the report when it fails', async () => {
    const r = await run('a1', { ok: false, error: 'Expected “£100” but saw “£120”', failedStepIndex: 3, reportId: 'r9', checks: { passed: 0, total: 1 } })
    expect(r.code).toBe(1)
    expect(r.out).toEqual([
      'Replaying “Buy a mug”…',
      'Failed at step 4 (0 of 1 checks passed): Expected “£100” but saw “£120”',
      'Report: /data/reports/r9/report.html'
    ])
  })
  it('prints the report of a pass that needed a retry', async () => {
    const r = await run('Buy a mug', { ok: true, retried: [1], reportId: 'r7', checks: { passed: 1, total: 1 } })
    expect(r.code).toBe(0)
    expect(r.out.slice(1)).toEqual(['Passed after retrying step 2 (1 of 1 checks passed).', 'Report: /data/reports/r7/report.html'])
  })
  it('says which steps a backup locator found', async () => {
    const locator = { kind: 'role' as const, role: 'button', name: 'Buy' }
    const passed = await run('Buy a mug', { ok: true, foundBy: [{ stepIndex: 1, locator }] })
    expect(passed.out.slice(1)).toEqual(['Passed.', 'Step 2’s selector matched nothing; found by button “Buy”.'])
    const two = await run('Buy a mug', { ok: true, foundBy: [{ stepIndex: 1, locator }, { stepIndex: 2, locator: { kind: 'text', tag: 'a', text: 'Done' } }] })
    expect(two.out.at(-1)).toBe('Step 2’s selector matched nothing; found by button “Buy”. Step 3’s selector matched nothing; found by text “Done”.')
    const failed = await run('Buy a mug', { ok: false, error: 'Gone', failedStepIndex: 3, foundBy: [{ stepIndex: 1, locator }], reportId: 'r8' })
    expect(failed.out.slice(1)).toEqual([
      'Failed at step 4: Gone',
      'Step 2’s selector matched nothing; found by button “Buy”.',
      'Report: /data/reports/r8/report.html'
    ])
  })
  it('prints the values a replay generated, after its result', async () => {
    const generated = [
      { name: 'random.email', value: 'retora-abc@example.com' },
      { name: 'now', value: '2026-12-02T09:30:00Z' }
    ]
    const r = await run('Buy a mug', { ok: false, error: 'Gone', failedStepIndex: 3, reportId: 'r8', generated })
    expect(r.out.slice(1)).toEqual([
      'Failed at step 4: Gone',
      'Generated {{random.email}} = “retora-abc@example.com”, {{now}} = “2026-12-02T09:30:00Z”.',
      'Report: /data/reports/r8/report.html'
    ])
  })
  it('says which steps were retried when it fails', async () => {
    const r = await run('Buy a mug', { ok: false, error: 'Gone', failedStepIndex: 3, retried: [1, 3], reportId: 'r8' })
    expect(r.code).toBe(1)
    expect(r.out[1]).toBe('Failed at step 4 after a retry: Gone · step 2 passed on a retry')
  })
  it('exits 1 and says so when the browser cannot start', async () => {
    const r = await run('Buy a mug', { ok: false, error: 'Microsoft Edge is not installed.', reportId: 'r1', checks: { passed: 0, total: 1 } })
    expect(r.code).toBe(1)
    expect(r.out.slice(1)).toEqual(['Could not run: Microsoft Edge is not installed.', 'Report: /data/reports/r1/report.html'])
  })
  it('masks a typed password quoted in the error', async () => {
    const saved: TestCase = { ...test('a1', 'Log in'), steps: [{ type: 'fill', selector: '#pw', value: 'hunter  2', secret: true, at: 0 }] }
    const r = await run('a1', { ok: false, error: 'Expected #pw to be empty, but it showed “hunter 2”.', failedStepIndex: 1 }, {}, saved)
    expect(r.out[1]).toBe('Failed at step 2: Expected #pw to be empty, but it showed “••••••”.')
  })
  it('prints the usage for help and exits 0', async () => {
    const out: string[] = []
    const deps = { listTests: async () => [], listSuites: async () => [], writeFile: async (f: string) => f, replayTest: async () => ({ ok: true }), reportPath: (id: string) => id, out: (l: string) => out.push(l), err: () => undefined }
    expect(await runCli({ command: 'help' }, deps)).toBe(0)
    expect(out).toEqual([USAGE])
  })
  it('exits 2 for an unknown command', async () => {
    const out: string[] = []
    const err: string[] = []
    const deps = { listTests: async () => [], listSuites: async () => [], writeFile: async (f: string) => f, replayTest: async () => ({ ok: true }), reportPath: (id: string) => id, out: (l: string) => out.push(l), err: (l: string) => err.push(l) }
    expect(await runCli({ command: 'unknown', word: 'rnu' }, deps)).toBe(2)
    expect(err).toEqual([`Unknown command “rnu”.\n${USAGE}`])
  })
  it('exits 2 for an invalid option', async () => {
    const err: string[] = []
    const deps = { listTests: async () => [], listSuites: async () => [], writeFile: async (f: string) => f, replayTest: async () => ({ ok: true }), reportPath: (id: string) => id, out: () => undefined, err: (l: string) => err.push(l) }
    expect(await runCli({ command: 'invalid', message: 'Unknown option -x.' }, deps)).toBe(2)
    expect(err).toEqual([`Unknown option -x.\n${USAGE}`])
  })
  it('exits 2 without replaying when the test is missing or not given', async () => {
    expect(await run('Nope', { ok: true })).toMatchObject({ code: 2, err: ['No saved test is named “Nope” or has that id.'], replayed: [] })
    expect(await run('', { ok: true })).toMatchObject({ code: 2, err: [USAGE], replayed: [] })
  })
  it('exits 1 and says so when a failed run has no report', async () => {
    expect(await run('Buy a mug', { ok: false, error: 'Gone', failedStepIndex: 0 })).toMatchObject({
      code: 1,
      err: ['Its report could not be saved.']
    })
  })
  it('exits 2 when the test cannot be read', async () => {
    expect(await run('Buy a mug', new Error('EACCES: permission denied'))).toMatchObject({
      code: 2,
      err: ['Could not replay “Buy a mug”: EACCES: permission denied']
    })
  })
})

const farm: TestSuite = {
  id: 's1',
  name: 'Farm House',
  groups: [
    { id: 'g1', name: 'Eggs' },
    { id: 'g2', name: 'Milk' }
  ],
  environments: [{ id: 'e1', name: 'Staging', baseUrl: 'https://staging.farm.example' }]
}
const placed = (id: string, name: string, place: Partial<TestCase>): TestCase => ({ ...test(id, name), ...place })
const saved = [
  placed('t1', 'Buy milk', { suiteId: 's1', groupId: 'g2' }),
  placed('t2', 'Buy eggs', { suiteId: 's1', groupId: 'g1' }),
  placed('t3', 'Open the shop', { suiteId: 's1' }),
  placed('t4', 'Old egg test', { groupId: 'g1' }), // saved before suite-only tests existed
  test('t5', 'Loose test')
]

describe('planRun', () => {
  it('runs a suite’s own tests, then each group’s', () => {
    expect(planRun('', { suite: 'farm house' }, saved, [farm]).tests.map((t) => t.id)).toEqual(['t3', 't2', 't4', 't1'])
  })
  it('runs one group, against an environment', () => {
    const plan = planRun('', { suite: 's1', group: 'Eggs', env: 'staging' }, saved, [farm])
    expect(plan.tests.map((t) => t.id)).toEqual(['t2', 't4'])
    expect(plan.scope?.group?.id).toBe('g1')
    expect(plan.env?.id).toBe('e1')
  })
  it('runs one test against its suite’s environment', () => {
    expect(planRun('Buy milk', { env: 'Staging' }, saved, [farm])).toEqual({ tests: [saved[0]], env: farm.environments![0] })
    expect(() => planRun('Loose test', { env: 'Staging' }, saved, [farm])).toThrow('“Loose test” isn’t in a suite, so it has no environments.')
  })
  it('says what it can’t find', () => {
    expect(() => planRun('', { suite: 'Barn' }, saved, [farm])).toThrow('No suite is named “Barn” or has that id.')
    expect(() => planRun('', { suite: 'Farm House', group: 'Hay' }, saved, [farm])).toThrow('No group in “Farm House” is named “Hay” or has that id.')
    expect(() => planRun('', { suite: 'Farm House', env: 'Prod' }, saved, [farm])).toThrow('No environment in “Farm House” is named “Prod” or has that id.')
    const twin = { ...farm, id: 's2', groups: [], environments: [] }
    expect(() => planRun('', { suite: 'Farm House' }, saved, [farm, twin])).toThrow(/2 suites are named “Farm House”\. Give one by its id:\n {2}s1\n {2}s2/)
  })
  it('takes a group’s tests from the suite asked for only', () => {
    const other: TestSuite = { id: 's9', name: 'Barn', groups: [{ id: 'g1', name: 'Eggs' }] } // a hand-edited file reusing an id
    const tests = [...saved, placed('t9', 'Barn eggs', { suiteId: 's9', groupId: 'g1' })]
    expect(planRun('', { suite: 'Farm House' }, tests, [farm, other]).tests.map((t) => t.id)).toEqual(['t3', 't2', 't4', 't1'])
    expect(planRun('', { suite: 'Barn', group: 'Eggs' }, tests, [farm, other]).tests.map((t) => t.id)).toEqual(['t9'])
  })
  it('refuses a suite or group with no tests', () => {
    const empty: TestSuite = { id: 's3', name: 'Barn', groups: [{ id: 'g3', name: 'Hay' }] }
    expect(() => planRun('', { suite: 'Barn' }, saved, [farm, empty])).toThrow('“Barn” has no tests.')
    expect(() => planRun('', { suite: 'Barn', group: 'Hay' }, saved, [farm, empty])).toThrow('“Barn › Hay” has no tests.')
  })
})

describe('runCli with a suite', () => {
  const runSuite = async (options: RunOptions, results: Record<string, ReplayResult | Error>, query = '', alertSuiteRun?: CliDeps['alertSuiteRun']) => {
    const out: string[] = []
    const err: string[] = []
    const replayed: [string, string | undefined][] = []
    const files: Record<string, string> = {}
    let clock = 1_800_000_000_000
    const deps: CliDeps = {
      listTests: async () => saved,
      listSuites: async () => [farm],
      replayTest: async (id, env) => {
        replayed.push([id, env])
        clock += 1500
        const r = results[id] ?? { ok: true }
        if (r instanceof Error) throw r
        return r
      },
      reportPath: (id) => `/data/reports/${id}/report.html`,
      writeFile: async (f, content) => {
        if (f.startsWith('/locked/')) throw new Error('EACCES: permission denied')
        files[f] = content
        return `/work/${f}`
      },
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      now: () => clock,
      ...(alertSuiteRun ? { alertSuiteRun } : {})
    }
    const code = await runCli({ command: 'run', test: query, options }, deps)
    return { code, out, err, replayed, files }
  }

  it('runs every test against the environment and exits 0 when all pass', async () => {
    const r = await runSuite({ suite: 'Farm House', group: 'Eggs', env: 'Staging' }, {})
    expect(r.code).toBe(0)
    expect(r.replayed).toEqual([
      ['t2', 'e1'],
      ['t4', 'e1']
    ])
    expect(r.out).toEqual([
      'Running 2 tests in “Farm House › Eggs” against Staging.',
      'Replaying “Buy eggs”…',
      'Passed.',
      'Replaying “Old egg test”…',
      'Passed.',
      '2 of 2 passed.'
    ])
  })
  it('runs on after a failure, exits 1 and writes JUnit and JSON results', async () => {
    const failed: ReplayResult = {
      ok: false,
      error: 'Expected “£1” but saw “£2”',
      failedStepIndex: 2,
      reportId: 'r1',
      checks: { passed: 0, total: 1 },
      generated: [{ name: 'random.email', value: 'retora-abc@example.com' }]
    }
    const signedUp: ReplayResult = { ok: true, generated: [{ name: 'now', value: '2027-01-15T08:00:00Z' }] }
    const r = await runSuite({ suite: 's1', junit: 'out/junit.xml', json: 'out/results.json' }, { t2: failed, t4: signedUp })
    expect(r.code).toBe(1)
    expect(r.replayed.map(([id]) => id)).toEqual(['t3', 't2', 't4', 't1'])
    expect(r.out.slice(-3)).toEqual(['3 of 4 passed.', 'JUnit results: /work/out/junit.xml', 'JSON results: /work/out/results.json'])
    const junit = r.files['out/junit.xml']
    expect(junit).toContain('<testsuites name="Retora" tests="4" failures="1" errors="0" skipped="0" time="6.000">')
    expect(junit).toContain(`<testsuite name="Farm House" tests="4" failures="1" errors="0" skipped="0" time="6.000" timestamp="2027-01-15T08:00:00Z">`)
    expect(junit).toContain('<testcase name="Open the shop" classname="Farm House" time="1.500"/>')
    expect(junit).toContain(
      [
        '    <testcase name="Buy eggs" classname="Farm House.Eggs" time="1.500">',
        '      <failure message="Failed at step 3 (0 of 1 checks passed): Expected “£1” but saw “£2”" type="failure">Failed at step 3 (0 of 1 checks passed): Expected “£1” but saw “£2”',
        'Generated {{random.email}} = “retora-abc@example.com”.',
        'Report: /data/reports/r1/report.html</failure>',
        '    </testcase>'
      ].join('\n')
    )
    // a pass shows the values it made up too
    expect(junit).toContain(
      [
        '    <testcase name="Old egg test" classname="Farm House.Eggs" time="1.500">',
        '      <system-out>Passed.',
        'Generated {{now}} = “2027-01-15T08:00:00Z”.</system-out>',
        '    </testcase>'
      ].join('\n')
    )
    const json = JSON.parse(r.files['out/results.json'])
    expect(json).toMatchObject({ suite: 'Farm House', group: null, environment: null, total: 4, passed: 3, failed: 1, errors: 0, durationMs: 6000 })
    expect(json.tests[1]).toEqual({
      id: 't2',
      name: 'Buy eggs',
      suite: 'Farm House',
      group: 'Eggs',
      status: 'failed',
      durationMs: 1500,
      message: 'Failed at step 3 (0 of 1 checks passed): Expected “£1” but saw “£2”',
      checks: { passed: 0, total: 1 },
      failedStep: 3,
      generated: { 'random.email': 'retora-abc@example.com' },
      report: '/data/reports/r1/report.html'
    })
    expect(json.tests[0]).not.toHaveProperty('generated')
  })
  it('records a test that can’t be replayed as an error, and exits 2', async () => {
    const r = await runSuite({ suite: 'Farm House', group: 'Milk', junit: 'j.xml', json: 'r.json' }, { t1: new Error('EACCES: permission denied') })
    expect(r.code).toBe(2)
    expect(r.err).toEqual(['Could not replay “Buy milk”: EACCES: permission denied'])
    expect(r.out).toContain('0 of 1 passed; 1 could not be replayed.')
    expect(r.files['j.xml']).toContain('<error message="Could not replay “Buy milk”: EACCES: permission denied" type="error">')
    expect(JSON.parse(r.files['r.json'])).toMatchObject({ total: 1, errors: 1, tests: [{ id: 't1', status: 'error', report: null }] })
  })
  it('exits 2 when a results file can’t be written, after writing the others', async () => {
    const r = await runSuite({ suite: 'Farm House', junit: '/locked/j.xml', json: 'r.json' }, {})
    expect(r.code).toBe(2)
    expect(r.err).toEqual(['Could not write the JUnit results to /locked/j.xml: EACCES: permission denied'])
    expect(r.files['r.json']).toBeDefined()
  })
  it('writes results for a single test, against an environment', async () => {
    const r = await runSuite({ env: 'Staging', json: 'r.json' }, {}, 'Buy milk')
    expect(r.code).toBe(0)
    expect(r.out).toEqual(['Replaying “Buy milk” against Staging…', 'Passed.', 'JSON results: /work/r.json'])
    expect(JSON.parse(r.files['r.json'])).toMatchObject({ suite: null, environment: { name: 'Staging', baseUrl: 'https://staging.farm.example' }, total: 1 })
  })
  it('exits 2 without replaying for a wrong combination or name', async () => {
    expect(await runSuite({ suite: 'Farm House' }, {}, 'Buy milk')).toMatchObject({ code: 2, err: [`Give a test or --suite, not both. (Put a name with spaces in quotes.)\n${USAGE}`], replayed: [] })
    expect(await runSuite({ group: 'Eggs' }, {})).toMatchObject({ code: 2, err: [`--group needs --suite.\n${USAGE}`], replayed: [] })
    expect(await runSuite({ suite: 'Barn', junit: 'j.xml' }, {})).toMatchObject({ code: 2, err: ['No suite is named “Barn” or has that id.'], replayed: [], files: {} })
    expect(await runSuite({ suite: 'Farm House', junit: 'r.out', json: './r.out' }, {})).toMatchObject({
      code: 2,
      err: [`--junit and --json name the same file.\n${USAGE}`],
      replayed: []
    })
  })
  it('exits 1 when a test fails, even if another can’t be replayed or a results file can’t be written', async () => {
    const failed: ReplayResult = { ok: false, error: 'Gone', failedStepIndex: 0, reportId: 'r1' }
    expect((await runSuite({ suite: 'Farm House' }, { t3: failed, t1: new Error('EACCES') })).code).toBe(1)
    expect((await runSuite({ suite: 'Farm House', junit: '/locked/j.xml' }, { t3: failed })).code).toBe(1)
  })
})

describe('runCli Slack alerts', () => {
  const failed: ReplayResult = { ok: false, error: 'Expected “£1” but saw “£2”', failedStepIndex: 2, reportId: 'r1', checks: { passed: 0, total: 1 } }
  const run = async (options: RunOptions, results: Record<string, ReplayResult | Error>, alert: (run: SuiteRunDone) => Promise<boolean>, query = '') => {
    const out: string[] = []
    const err: string[] = []
    const deps: CliDeps = {
      listTests: async () => saved,
      listSuites: async () => [farm],
      replayTest: async (id) => {
        const r = results[id] ?? { ok: true }
        if (r instanceof Error) throw r
        return r
      },
      alertSuiteRun: alert,
      reportPath: (id) => `/data/reports/${id}/report.html`,
      writeFile: async (f) => f,
      out: (l) => out.push(l),
      err: (l) => err.push(l)
    }
    return { code: await runCli({ command: 'run', test: query, options }, deps), out, err }
  }

  it('sends a suite run’s results, in order, with the group and environment, and says it posted', async () => {
    const sent: SuiteRunDone[] = []
    const r = await run({ suite: 'Farm House', group: 'Eggs', env: 'Staging' }, { t2: failed, t4: new Error('EACCES: permission denied') }, async (s) => {
      sent.push(s)
      return true
    })
    expect(r.code).toBe(1)
    expect(sent).toEqual([
      {
        suiteId: 's1',
        groupId: 'g1',
        environmentId: 'e1',
        total: 2,
        results: [
          { testId: 't2', ok: false, error: 'Expected “£1” but saw “£2”', failedStepIndex: 2, reportId: 'r1' },
          { testId: 't4', ok: false, error: 'EACCES: permission denied' }
        ]
      }
    ])
    expect(r.out.at(-1)).toBe('Posted the results to Slack.')
  })

  it('says nothing when the suite has no alerts or the run passed', async () => {
    const r = await run({ suite: 'Farm House' }, {}, async () => false)
    expect(r.code).toBe(0)
    expect(r.out.at(-1)).toBe('4 of 4 passed.')
  })

  it('reports a Slack error on stderr without changing the exit code', async () => {
    const pass = await run({ suite: 'Farm House' }, {}, async () => {
      throw new Error('Slack refused the alert (HTTP 404: no_service).')
    })
    expect(pass.code).toBe(0)
    expect(pass.err).toEqual(['The Slack alert wasn’t sent. Slack refused the alert (HTTP 404: no_service).'])
    const fail = await run({ suite: 'Farm House' }, { t3: failed }, async () => {
      throw new Error('Couldn’t reach Slack (ENOTFOUND).')
    })
    expect(fail.code).toBe(1)
  })

  it('doesn’t alert for a single test', async () => {
    let calls = 0
    const r = await run({}, { t1: failed }, async () => ++calls > 0, 'Buy milk')
    expect(r.code).toBe(1)
    expect(calls).toBe(0)
  })
})

describe('samePath', () => {
  it('ignores case where the file system does', () => {
    expect(samePath('r.out', './r.out', 'linux')).toBe(true)
    expect(samePath('Results.out', 'results.out', 'darwin')).toBe(true)
    expect(samePath('Results.out', 'results.out', 'win32')).toBe(true)
    expect(samePath('Results.out', 'results.out', 'linux')).toBe(false)
    expect(samePath('r\u00e9sultat.xml', 're\u0301sultat.xml', 'darwin')).toBe(true)
  })
})

describe('junitXml', () => {
  it('escapes markup and drops characters XML can’t hold', () => {
    const run = { test: test('x', 'A <b> & "c"\u0007'), ms: 0, result: { ok: false, error: 'x' }, message: "Failed: 'a'\nb" }
    const xml = junitXml({ startedAt: 0, ms: 0, runs: [run] })
    expect(xml).toContain('<testsuite name="A &lt;b&gt; &amp; &quot;c&quot;" ')
    expect(xml).toContain('<failure message="Failed: &apos;a&apos;&#10;b" type="failure">Failed: &apos;a&apos;\nb</failure>')
    expect(xml).toContain('classname="No suite"')
  })
  it('tells apart tests that share a name in the same group by id', () => {
    const runs = [test('a1', 'Checkout'), test('b2', 'Checkout'), test('c3', 'Basket')].map((t) => ({ test: t, ms: 0, result: { ok: true }, message: 'Passed.' }))
    const xml = junitXml({ startedAt: 0, ms: 0, runs })
    expect(xml).toContain('<testcase name="Checkout (a1)" classname="No suite"')
    expect(xml).toContain('<testcase name="Checkout (b2)" classname="No suite"')
    expect(xml).toContain('<testcase name="Basket" classname="No suite"')
  })
  it('escapes the environment and keeps characters outside the BMP', () => {
    const run = { test: test('x', 'Mug 🫖\uD800'), ms: 0, result: { ok: true }, message: 'Passed.' }
    const xml = junitXml({ startedAt: 0, ms: 0, runs: [run], env: { id: 'e', name: 'A&B', baseUrl: 'https://a.example/?x="1"' } })
    expect(xml).toContain('<property name="environment" value="A&amp;B"/>')
    expect(xml).toContain('<property name="baseUrl" value="https://a.example/?x=&quot;1&quot;"/>')
    expect(xml).toContain('<testcase name="Mug 🫖" ')
  })
  it('puts the report of a pass that needed a retry in its output', () => {
    const run = { test: test('x', 'Mug'), ms: 0, result: { ok: true, retried: [0], reportId: 'r' }, message: 'Passed after retrying step 1.', report: '/r.html' }
    expect(junitXml({ startedAt: 0, ms: 0, runs: [run] })).toContain('<system-out>Passed after retrying step 1.\nReport: /r.html</system-out>')
  })
})
