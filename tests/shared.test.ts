import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { launchExternal } from '../src/main/browsers'
import { runCli } from '../src/main/cli'
import { Controller, validateEdit, validateSharedSteps } from '../src/main/controller'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import { PAGE_URL } from '../src/shared/checks'
import { searchTest } from '../src/shared/search'
import { expandSteps, resultForTest, typedSteps } from '../src/shared/sharedSteps'
import type { SharedSteps, Step, TestCase, TestEdit, TestStep } from '../src/shared/types'
import { startFixture } from './fixture'

const logIn: SharedSteps = {
  id: 'log-in',
  name: 'Log in',
  steps: [
    { type: 'fill', selector: '#email', value: 'ada@example.com', at: 0 },
    { type: 'capture', selector: '#user', name: 'user', value: 'Ada', at: 0 }
  ],
  createdAt: 1
}
const open: Step = { type: 'navigate', url: 'https://example.com/', at: 0 }
const use: TestStep = { type: 'shared', sharedId: logIn.id, at: 0 }
const greet: Step = { type: 'check', selector: '#hello', expected: 'Hello {{user}}', match: 'contains', at: 0 }
const edit = (steps: TestStep[]): TestEdit => ({ name: 'Buy mug', startUrl: 'https://example.com', browser: 'chrome', steps })

describe('running shared steps in place', () => {
  it('expands them and says where each step comes from', () => {
    expect(expandSteps([open, use, greet], [logIn])).toEqual({
      steps: [open, ...logIn.steps, greet],
      from: [{ index: 0 }, { index: 1, shared: { name: 'Log in', index: 0 } }, { index: 1, shared: { name: 'Log in', index: 1 } }, { index: 2 }]
    })
  })

  it('fails for shared steps that no longer exist', () => {
    expect(() => expandSteps([open, use], [])).toThrow('Step 2 uses shared steps that no longer exist.')
    // Reading a test's steps, such as to mask its passwords, leaves them out.
    expect(typedSteps([open, use, greet], [])).toEqual([open, greet])
  })

  it('tells a result in the test’s own steps', () => {
    const { from } = expandSteps([open, use, greet], [logIn])
    const locator = { kind: 'testid', attr: 'data-testid', value: 'x' } as const
    expect(
      resultForTest(
        {
          ok: false,
          error: 'No element matches #user',
          failedStepIndex: 2,
          retried: [1, 2, 3],
          foundBy: [
            { stepIndex: 1, locator, selector: '#e' },
            { stepIndex: 3, locator, selector: '#h' }
          ]
        },
        from
      )
    ).toEqual({
      ok: false,
      error: 'No element matches #user (step 2 of the shared steps “Log in”)',
      failedStepIndex: 1,
      retried: [1, 2],
      // A backup locator in shared steps isn't offered as an update to the test.
      foundBy: [{ stepIndex: 2, locator, selector: '#h' }]
    })
    expect(resultForTest({ ok: false, error: 'boom', failedStepIndex: 3 }, from)).toEqual({ ok: false, error: 'boom', failedStepIndex: 2 })
    // Without shared steps, as it was.
    const plain = { ok: false, error: 'boom', failedStepIndex: 1, retried: [1] }
    expect(resultForTest(plain, expandSteps([open, greet], []).from)).toBe(plain)
  })
})

describe('checking a test that uses shared steps', () => {
  it('lets a later check use what the shared steps capture, keeping only the use’s fields', () => {
    expect(validateEdit(edit([open, { ...use, extra: 1 } as TestStep, greet]), 'postgres', [], [logIn]).steps).toEqual([open, use, greet])
  })

  it('refuses a check before the shared steps that capture its value', () => {
    expect(() => validateEdit(edit([open, greet, use]), 'postgres', [], [logIn])).toThrow('Step 2 checks {{user}}')
  })

  it('refuses capturing a name twice across the test and its shared steps', () => {
    const again: Step = { type: 'capture', selector: '#u', name: 'user', value: '', at: 0 }
    expect(() => validateEdit(edit([open, again, use]), 'postgres', [], [logIn])).toThrow(
      'Step 3 (step 2 of the shared steps “Log in”): a value is already captured as {{user}}.'
    )
    expect(() => validateEdit(edit([open, use, again]), 'postgres', [], [logIn])).toThrow('Step 3: a value is already captured as {{user}}.')
  })

  it('checks the shared steps’ {{name}}s as this test gives them', () => {
    const typed: SharedSteps = { ...logIn, steps: [{ type: 'fill', selector: '#email', value: '{{email}}', at: 0 }] }
    expect(() => validateEdit(edit([open, use]), 'postgres', [], [typed])).toThrow(
      'Step 2 (step 1 of the shared steps “Log in”) types {{email}}, which isn’t a suite variable or captured before it.'
    )
    expect(validateEdit(edit([open, use]), 'postgres', ['email'], [typed]).steps).toEqual([open, use])
  })

  it('refuses shared steps that no longer exist, and a first step that isn’t the start URL', () => {
    expect(() => validateEdit(edit([open, use]), 'postgres', [], [])).toThrow('Step 2 uses shared steps that no longer exist.')
    expect(() => validateEdit(edit([use, open]), 'postgres', [], [logIn])).toThrow('The first step must open the start URL.')
  })
})

describe('checking shared steps on their own', () => {
  it('keeps only each step type’s fields and needs a step', () => {
    const rect = { x: 0, y: 0, width: 1, height: 1, vw: 1, vh: 1 }
    expect(validateSharedSteps([{ ...logIn.steps[0], rect }])).toEqual([logIn.steps[0]])
    expect(() => validateSharedSteps([])).toThrow('Shared steps need at least one step.')
  })

  it('allows any {{name}} a test may give, but no other shared steps and no uploads', () => {
    expect(validateSharedSteps([greet])).toEqual([greet])
    expect(() => validateSharedSteps([{ ...greet, expected: '{{random.colour}}' }])).toThrow('Step 1:')
    expect(() => validateSharedSteps([use])).toThrow('Step 1: shared steps can’t use other shared steps.')
    expect(() => validateSharedSteps([{ type: 'upload', selector: '#f', files: [{ name: 'a.txt', type: '', size: 1 }], at: 0 }])).toThrow(
      'Step 1: shared steps can’t upload files.'
    )
    const shot = { type: 'screenshot', selector: '@page', baseline: 'b'.repeat(32), viewport: { width: 800, height: 600, scale: 1 }, threshold: 0.01, at: 0 }
    expect(() => validateSharedSteps([shot])).toThrow('Step 1: shared steps can’t check screenshots.')
  })
})

describe('searching a test that uses shared steps', () => {
  const secret: SharedSteps = { ...logIn, steps: [...logIn.steps, { type: 'fill', selector: '#pw', value: 'hunter2', secret: true, at: 0 }] }
  const test: TestCase = { id: 't', ...(edit([open, use, greet]) as Omit<TestEdit, 'screen'>), startUrl: 'https://example.com/?pw=hunter2', capture: { network: false, database: null }, createdAt: 1 }

  it('finds the use by the shared steps’ name or content', () => {
    expect(searchTest(test, 'log in', [secret])?.steps).toEqual([{ index: 1, text: 'Run the shared steps “Log in”' }])
    expect(searchTest(test, '#email', [secret])?.steps).toEqual([{ index: 1, text: 'Run the shared steps “Log in”', also: '#email' }])
  })

  it('masks a password typed in them', () => {
    expect(searchTest(test, 'hunter2', [secret])).toBeNull()
  })
})

describe('saving shared steps', () => {
  let dir: string
  let store: Store
  let vault: MemoryVault
  let c: Controller
  const test: TestCase = { id: 'buy', ...(edit([open, use, greet]) as Omit<TestEdit, 'screen'>), capture: { network: false, database: null }, createdAt: 1 }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retora-shared-'))
    vault = new MemoryVault()
    store = new Store(dir, vault)
    c = new Controller(store, () => Promise.reject(new Error('no browser')), () => undefined)
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('creates them, and refuses a change that would break a test using them', async () => {
    const created = await c.saveShared({ name: ' Log in ', steps: logIn.steps })
    expect(created).toEqual({ id: expect.any(String), name: 'Log in', steps: logIn.steps, createdAt: expect.any(Number) })
    await expect(c.saveShared({ name: 'log in', steps: logIn.steps })).rejects.toThrow('Shared steps are already called “log in”.')
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }, greet] })
    await expect(c.saveShared({ id: created.id, name: 'Log in', steps: [logIn.steps[0]] })).rejects.toThrow(
      'That would break the test “Buy mug”: Step 3 checks {{user}}'
    )
    const changed = await c.saveShared({ id: created.id, name: 'Sign in', steps: [...logIn.steps, open] })
    expect(await store.listShared()).toEqual([changed])
    await expect(c.saveShared({ id: 'gone', name: 'X', steps: logIn.steps })).rejects.toThrow('Those shared steps no longer exist.')
  })

  it('keeps a password typed in them in the keychain, not their file', async () => {
    const pw: Step = { type: 'fill', selector: '#pw', value: 'hunter2', secret: true, at: 0 }
    const created = await c.saveShared({ name: 'Log in', steps: [pw] })
    const [file] = await readdir(join(dir, 'shared'))
    expect(await readFile(join(dir, 'shared', file), 'utf8')).not.toContain('hunter2')
    expect([...vault.entries.values()]).toEqual(['hunter2'])
    expect([...vault.entries.keys()][0]).toMatch(new RegExp(`^shared-${created.id}/fill-`))
    expect((await store.listShared())[0].steps).toEqual([pw])
    // Saved again as it is: the same slot. Deleted: the slot goes.
    await c.saveShared({ id: created.id, name: 'Log in', steps: [pw] })
    expect(vault.entries.size).toBe(1)
    await store.deleteShared(created.id)
    expect(vault.entries.size).toBe(0)
    expect(await store.listShared()).toEqual([])
  })

  it('edits a test to use them, which must exist', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    const using = { ...use, sharedId: created.id }
    await store.saveTest({ ...test, steps: [open] })
    expect((await c.updateTest(test.id, edit([open, using, greet]))).steps).toEqual([open, using, greet])
    await expect(c.updateTest(test.id, edit([open, use]))).rejects.toThrow('Step 2 uses shared steps that no longer exist.')
    await expect(c.updateTest(test.id, edit([open, { ...use, sharedId: '../tests/buy' }]))).rejects.toThrow('Step 2 uses shared steps that no longer exist.')
  })

  it('won’t delete ones a test uses', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }, greet] })
    await expect(store.deleteShared(created.id)).rejects.toThrow('A test uses these shared steps: “Buy mug”. Remove them from it first.')
    expect(await store.listShared()).toHaveLength(1)
  })

  it('clears the replays of tests using them when their steps change, not when they’re renamed', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    const steps = [open, { ...use, sharedId: created.id }, greet]
    const pass = { ok: true, at: 5 }
    await store.saveTest({ ...test, steps, replays: [pass] })
    await c.saveShared({ id: created.id, name: 'Sign in', steps: logIn.steps })
    expect((await store.getTest(test.id)).replays).toEqual([pass])
    await c.saveShared({ id: created.id, name: 'Sign in', steps: [...logIn.steps, open] })
    expect((await store.getTest(test.id)).replays).toBeUndefined()
  })

  it('masks a password typed in shared steps in the command line’s output', async () => {
    const pw: Step = { type: 'fill', selector: '#pw', value: 'hunter2', secret: true, at: 0 }
    const created = await c.saveShared({ name: 'Log in', steps: [pw] })
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }] })
    const out: string[] = []
    await runCli(
      { command: 'run', test: 'Buy mug', options: {} },
      {
        listTests: () => store.listTests(),
        listSuites: () => store.listSuites(),
        listShared: () => store.listShared(),
        replayTest: async () => ({ ok: false, error: 'The page shows “hunter2”', failedStepIndex: 1 }),
        reportPath: (id) => id,
        writeFile: async (f) => f,
        out: (l) => out.push(l),
        err: (l) => out.push(l)
      }
    )
    expect(out.join('\n')).toContain('Failed at step 2: The page shows “••••••”')
  })

  it('won’t run, export or save shared steps without a password the keychain can’t give', async () => {
    const pw: Step = { type: 'fill', selector: '#pw', value: 'hunter2', secret: true, at: 0 }
    const created = await c.saveShared({ name: 'Log in', steps: [pw] })
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }] })
    // Access to the keychain is denied.
    vault.get = async () => {
      throw new Error('denied')
    }
    // Listed without it, so the Shared steps tab still opens.
    expect((await store.listShared())[0].steps).toEqual([{ ...pw, value: '' }])
    await expect(c.replayTest(test.id)).rejects.toThrow('Couldn’t read a password from the keychain: denied'.replace('’', "'"))
    await expect(c.exportTest(test.id, 'node')).rejects.toThrow('keychain')
    await expect(c.saveShared({ id: created.id, name: 'Sign in', steps: [{ ...pw, value: '' }] })).rejects.toThrow('keychain')
    expect(vault.entries.size).toBe(1)
  })

  it('names a step it can’t export as the test and its shared steps number it', async () => {
    const framed: Step = { type: 'click', selector: '#pay', frame: ['#card'], at: 0 }
    const created = await c.saveShared({ name: 'Pay', steps: [{ type: 'click', selector: '#a', at: 0 }, framed] })
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }] })
    await expect(c.exportTest(test.id, 'node')).rejects.toThrow('Step 2 (step 2 of the shared steps “Pay”) is inside an iframe')
  })

  it('won’t share a password this computer doesn’t have', async () => {
    const pw: Step = { type: 'fill', selector: '#pw', value: '', secret: true, at: 0 }
    await expect(c.saveShared({ name: 'Log in', steps: [open, pw] })).rejects.toThrow('Step 2 types a password this computer doesn’t have.')
  })

  it('checks an edited test against the shared steps as they are when it’s saved', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    await store.saveTest({ ...test, steps: [open] })
    const using = edit([open, { ...use, sharedId: created.id }, greet])
    // The shared steps change after the edit was checked, before it's saved.
    let recheck!: (shared: SharedSteps[]) => void
    const saving = store.editTest(test.id, validateEdit(using, 'postgres', [], [created]), (now) => recheck(now))
    recheck = (now) => void validateEdit(using, 'postgres', [], now.map((s) => ({ ...s, steps: [logIn.steps[0]] })))
    await expect(saving).rejects.toThrow('Step 3 checks {{user}}')
    expect((await store.getTest(test.id)).steps).toEqual([open])
  })

  it('doesn’t blame a change for a test that was already broken', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    // Uses a suite variable that no longer exists, whatever the shared steps do.
    const coupon: Step = { type: 'fill', selector: '#c', value: '{{coupon}}', at: 0 }
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }, coupon] })
    const changed = await c.saveShared({ id: created.id, name: 'Log in', steps: [logIn.steps[0]] })
    expect(changed.steps).toEqual([logIn.steps[0]])
  })

  it('names a damaged shared steps file, rather than run or save without it', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }, greet] })
    const path = join(dir, 'shared', `${created.id}.json`)
    await writeFile(path, '{"id": "trunc')
    // Listed without it, and named for the Shared steps tab.
    expect(await store.listShared()).toEqual([])
    expect(await store.damagedShared()).toEqual([path])
    await expect(store.listShared(true)).rejects.toThrow(`The shared steps file ${path} is damaged`)
    await expect(c.replayTest(test.id)).rejects.toThrow('is damaged')
    await expect(c.saveShared({ id: created.id, name: 'X', steps: logIn.steps })).rejects.toThrow('is damaged')
  })

  it('runs and exports a test whatever happens to shared steps it doesn’t use', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    const other = await c.saveShared({ name: 'Other', steps: [logIn.steps[0]] })
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }, greet] })
    await writeFile(join(dir, 'shared', `${other.id}.json`), '{"id": "trunc')
    expect((await c.exportTest(test.id, 'node')).content).toContain('#email')
    // Its edits save, and its replays are kept.
    const edited = await c.updateTest(test.id, { ...edit([open, { ...use, sharedId: created.id }, greet]), name: 'Renamed' })
    expect(edited.name).toBe('Renamed')
    await store.saveReplay(test.id, { ...edited, steps: [open, ...logIn.steps, greet] }, { ok: true, at: 1 }, edited.steps)
    expect((await store.getTest(test.id)).replays).toEqual([{ ok: true, at: 1 }])
    // Other shared steps still save.
    await c.saveShared({ id: created.id, name: 'Log in', steps: [...logIn.steps, open] })
  })

  it('refuses a database check in shared steps for a test with no database', async () => {
    const query: Step = { type: 'query', query: 'select 1', expected: '1', match: 'equals', at: 0 }
    const created = await c.saveShared({ name: 'Row', steps: [query] })
    await store.saveTest({ ...test, steps: [open] })
    await expect(c.updateTest(test.id, edit([open, { ...use, sharedId: created.id }]))).rejects.toThrow(
      'Step 2 (step 1 of the shared steps “Row”) checks the database, and this test has no database connection.'
    )
  })

  it('keeps a replay only if the test’s own steps are the ones its result numbers', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    const inline = { ...test, steps: [open, ...logIn.steps, greet] }
    await store.saveTest(inline)
    // Replaced by shared steps that run the same, while it ran: its result's step numbers are of the old steps.
    await store.saveTest({ ...test, steps: [open, { ...use, sharedId: created.id }, greet] })
    await store.saveReplay(test.id, inline, { ok: false, failedStepIndex: 3, at: 1 }, inline.steps)
    expect((await store.getTest(test.id)).replays).toBeUndefined()
  })

  it('keeps a replay only if the shared steps it ran are still the test’s', async () => {
    const created = await c.saveShared({ name: logIn.name, steps: logIn.steps })
    const saved = { ...test, steps: [open, { ...use, sharedId: created.id }, greet] }
    await store.saveTest(saved)
    const ran = { ...saved, steps: [open, ...logIn.steps, greet] }
    await store.saveReplay(test.id, ran, { ok: true, at: 1 })
    expect((await store.getTest(test.id)).replays).toEqual([{ ok: true, at: 1 }])
    // The shared steps changed while it ran.
    await c.saveShared({ id: created.id, name: 'Log in', steps: [...logIn.steps, open] })
    await store.saveReplay(test.id, ran, { ok: true, at: 2 })
    expect((await store.getTest(test.id)).replays).toBeUndefined()
  })
})

// Drives a real Chrome (headless) through every way a test runs: the app's replay, a scheduled suite run with tests at
// once against an environment, the command line, and an exported script.
describe('replaying tests that use shared steps, in Chrome', () => {
  let site: Awaited<ReturnType<typeof startFixture>>
  let dir: string
  let store: Store
  let c: Controller
  const progress: { index: number; total: number }[] = []
  beforeAll(async () => {
    site = await startFixture()
    dir = await mkdtemp(join(tmpdir(), 'retora-shared-run-'))
    store = new Store(dir, new MemoryVault())
    c = new Controller(
      store,
      (_kind, opts) => launchExternal('chrome', { headless: true, screen: opts.screen }),
      (channel, payload) => channel === 'replay:progress' && progress.push(payload as { index: number; total: number })
    )
  })
  afterAll(async () => {
    await site.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('runs them in place, everywhere, and a change to them changes every test that uses them', async () => {
    const farm = await store.createSuite('Farm House')
    await store.setSuiteParallel(farm.id, 2)
    await store.createVariable(farm.id, { name: 'email', value: 'ada@example.com' })
    const port = new URL(site.url).port
    const local = await store.createEnvironment(farm.id, { name: 'Local', baseUrl: `http://localhost:${port}` })
    const signIn = (selector: string): Step[] => [
      { type: 'navigate', url: `${site.url}login`, at: 0 },
      { type: 'fill', selector: 'input[name="email"]', value: '{{email}}', at: 0 },
      { type: 'fill', selector: 'input[name="password"]', value: 'hunter2', secret: true, at: 0 },
      { type: 'click', selector, text: 'Sign in', at: 0, waitMs: 1500 }
    ]
    const shared = await c.saveShared({ name: 'Log in', steps: signIn('#login button') })
    const welcomed: Step = { type: 'check', selector: '#welcome', expected: 'Welcome back', match: 'contains', at: 0 }
    const tests: TestCase[] = []
    for (const name of ['Welcome', 'Welcome again']) {
      const t: TestCase = { id: Store.newId(), name, suiteId: farm.id, startUrl: `${site.url}me`, browser: 'chrome', steps: [], capture: { network: false, database: null }, createdAt: tests.length }
      await store.saveTest(t)
      tests.push(
        await c.updateTest(t.id, { name, startUrl: t.startUrl, browser: 'chrome', steps: [{ type: 'navigate', url: t.startUrl, at: 0 }, { type: 'shared', sharedId: shared.id, at: 0 }, welcomed] })
      )
    }
    expect(tests[0].steps[1]).toEqual({ type: 'shared', sharedId: shared.id, at: 0 })

    // The app's replay.
    progress.length = 0
    expect(await c.replayTest(tests[0].id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
    // Progress is told in the test's own steps: the shared steps are its step 2.
    expect([...new Set(progress.map((p) => `${p.index + 1}/${p.total}`))]).toEqual(['1/3', '2/3', '3/3'])

    // A scheduled run of the suite, both tests at once, against an environment: the shared steps open it too.
    const urlCheck: Step = { type: 'check', selector: PAGE_URL, expected: `localhost:${port}/account`, match: 'contains', at: 0 }
    for (const t of tests) await c.updateTest(t.id, { name: t.name, startUrl: t.startUrl, browser: 'chrome', steps: [...t.steps, urlCheck] })
    const run = await c.runScheduledSuite(farm.id, local.id)
    expect(run.results.map((r) => [r.testName, r.result])).toEqual([
      ['Welcome again', { ok: true, checks: { passed: 2, total: 2 } }],
      ['Welcome', { ok: true, checks: { passed: 2, total: 2 } }]
    ])
    expect((await store.getTest(tests[0].id)).replays?.at(-1)).toMatchObject({ ok: true, env: 'Local' })

    // The command line.
    const out: string[] = []
    const code = await runCli(
      { command: 'run', test: '', options: { suite: 'Farm House' } },
      {
        listTests: () => store.listTests(),
        listSuites: () => store.listSuites(),
        replayTest: (id, environmentId) => c.replayTest(id, { environmentId }),
        reportPath: (id) => store.reportHtmlPath(id),
        writeFile: async (f) => f,
        out: (l) => out.push(l),
        err: (l) => out.push(l)
      }
    )
    expect(code).toBe(1) // the URL check expects the environment
    expect(out.filter((l) => l.startsWith('Failed'))).toEqual([expect.stringMatching(/^Failed at step 4 /), expect.stringMatching(/^Failed at step 4 /)])

    // An exported script has the shared steps in place, with the password left to the environment.
    const script = (await c.exportTest(tests[0].id, 'node')).content
    expect(script).toMatch(/input\[name=\\?"password\\?"\]/)
    expect(script).toContain('#login button')
    expect(script).not.toContain('hunter2')

    // A change to the shared steps changes both tests: they fail at the step that uses them, saying which of its steps.
    await c.saveShared({ id: shared.id, name: 'Log in', steps: signIn('#nope') })
    expect((await store.getTest(tests[0].id)).replays).toBeUndefined()
    const broken = await c.runScheduledSuite(farm.id, local.id)
    for (const { result } of broken.results) {
      expect(result).toMatchObject({ ok: false, failedStepIndex: 1, reportId: expect.any(String) })
      expect(result.error).toMatch(/\(step 4 of the shared steps “Log in”\)$/)
      expect(result.error).not.toContain('hunter2')
    }
    // The report lists the steps as they ran, shared steps in place.
    const report = JSON.parse(await readFile(join(dir, 'reports', broken.results[0].result.reportId!, 'report.json'), 'utf8'))
    expect(report.steps.map((s: Step) => s.type)).toEqual(['navigate', 'navigate', 'fill', 'fill', 'click', 'check', 'check'])
    expect(report.failedStepIndex).toBe(4)
    expect(JSON.stringify(report)).not.toContain('hunter2')
  }, 120_000)
})
