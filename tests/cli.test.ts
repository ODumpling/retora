import { describe, expect, it } from 'vitest'
import { findTest, parseCliArgs, runCli, USAGE, type CliDeps } from '../src/main/cli'
import type { ReplayResult, TestCase } from '../src/shared/types'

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
    expect(parseCliArgs(['run', 'Buy a mug'])).toEqual({ command: 'run', test: 'Buy a mug', options: [] })
    expect(parseCliArgs(['--inspect=0', '.', 'run', 'Buy a mug'], true)).toEqual({ command: 'run', test: 'Buy a mug', options: [] })
    expect(parseCliArgs(['run', 'Buy', 'a', 'mug'])).toEqual({ command: 'run', test: 'Buy a mug', options: [] })
    expect(parseCliArgs(['run'])).toEqual({ command: 'run', test: '', options: [] })
  })
  it('asks for help with -h or --help', () => {
    expect(parseCliArgs(['--help'])).toEqual({ command: 'help' })
    expect(parseCliArgs(['.', '-h'], true)).toEqual({ command: 'help' })
    expect(parseCliArgs(['run', '-h'])).toEqual({ command: 'help' })
    expect(parseCliArgs(['run', '--', '-h'])).toEqual({ command: 'run', test: '-h', options: [] })
  })
  it('reads any other first word as a command, not the app path', () => {
    expect(parseCliArgs(['rnu', 'Buy a mug'])).toEqual({ command: 'unknown', word: 'rnu' })
    expect(parseCliArgs(['.', 'rnu'], true)).toEqual({ command: 'unknown', word: 'rnu' })
    expect(parseCliArgs(['run'], true)).toBeNull()
  })
  it('keeps options after run apart from the test, up to --', () => {
    expect(parseCliArgs(['run', '--suite', 'Farm', 'Buy - a mug'])).toEqual({ command: 'run', test: 'Farm Buy - a mug', options: ['--suite'] })
    expect(parseCliArgs(['run', '-x', 'Buy a mug'])).toEqual({ command: 'run', test: 'Buy a mug', options: ['-x'] })
    expect(parseCliArgs(['run', '--', '--Buy', '-', 'a mug'])).toEqual({ command: 'run', test: '--Buy - a mug', options: [] })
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
  const run = async (query: string, result: ReplayResult | Error, options: string[] = [], saved = test('a1', 'Buy a mug')) => {
    const out: string[] = []
    const err: string[] = []
    const replayed: string[] = []
    const deps: CliDeps = {
      listTests: async () => [saved],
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
    const r = await run('a1', { ok: false, error: 'Expected #pw to be empty, but it showed “hunter 2”.', failedStepIndex: 1 }, [], saved)
    expect(r.out[1]).toBe('Failed at step 2: Expected #pw to be empty, but it showed “••••••”.')
  })
  it('prints the usage for help and exits 0', async () => {
    const out: string[] = []
    const deps = { listTests: async () => [], replayTest: async () => ({ ok: true }), reportPath: (id: string) => id, out: (l: string) => out.push(l), err: () => undefined }
    expect(await runCli({ command: 'help' }, deps)).toBe(0)
    expect(out).toEqual([USAGE])
  })
  it('exits 2 for an unknown command', async () => {
    const out: string[] = []
    const err: string[] = []
    const deps = { listTests: async () => [], replayTest: async () => ({ ok: true }), reportPath: (id: string) => id, out: (l: string) => out.push(l), err: (l: string) => err.push(l) }
    expect(await runCli({ command: 'unknown', word: 'rnu' }, deps)).toBe(2)
    expect(err).toEqual([`Unknown command “rnu”.\n${USAGE}`])
  })
  it('exits 2 without replaying for an unknown option', async () => {
    expect(await run('Buy a mug', { ok: true }, ['--suite'])).toMatchObject({ code: 2, err: [`Unknown option --suite.\n${USAGE}`], replayed: [] })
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
