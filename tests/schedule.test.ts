import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Controller } from '../src/main/controller'
import { failureNotice, Scheduler, toastXml } from '../src/main/scheduler'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import { describeSchedule, dueBetween, validateSchedule } from '../src/shared/schedule'
import { runPool } from '../src/shared/suiteRun'
import type { RecordStartRequest, SuiteSchedule, TestCase, TestSuite } from '../src/shared/types'

/** Local time, so the tests hold in any time zone. 2026-12-07 is a Monday. */
const at = (day: number, h: number, m = 0): number => new Date(2026, 11, day, h, m).getTime()
const weekdays7am: SuiteSchedule = { time: '07:00', days: [1, 2, 3, 4, 5] }

describe('schedules', () => {
  it('checks and tidies a schedule', () => {
    expect(validateSchedule({ time: '7:05', days: [0, 5, 1, 5], environmentId: '' })).toEqual({ time: '07:05', days: [1, 5, 0] })
    expect(validateSchedule({ time: '23:59', days: [3], environmentId: 'e1' })).toEqual({ time: '23:59', days: [3], environmentId: 'e1' })
    expect(() => validateSchedule({ time: '24:00', days: [1] })).toThrow('Enter a time, such as 07:00.')
    expect(() => validateSchedule({ time: '', days: [1] })).toThrow('Enter a time')
    expect(() => validateSchedule({ time: '07:00', days: [] })).toThrow('Pick at least one day.')
    expect(() => validateSchedule({ time: '07:00', days: [7] })).toThrow('Pick at least one day.')
  })

  it('falls due at its time on its days', () => {
    expect(dueBetween(weekdays7am, at(7, 6, 59), at(7, 7, 0))).toBe(true) // Monday, at 07:00
    expect(dueBetween(weekdays7am, at(7, 7, 0), at(7, 7, 1))).toBe(false) // already handled
    expect(dueBetween(weekdays7am, at(7, 6, 0), at(7, 6, 59))).toBe(false)
    expect(dueBetween(weekdays7am, at(12, 6, 59), at(12, 7, 1))).toBe(false) // Saturday
    // a computer that slept from Friday evening to Monday noon: one run
    expect(dueBetween(weekdays7am, at(4, 18), at(7, 12))).toBe(true)
    expect(dueBetween(weekdays7am, at(5, 8), at(6, 23))).toBe(false) // the weekend
    expect(dueBetween({ time: '00:00', days: [2] }, at(7, 23, 59), at(8, 0, 0))).toBe(true) // midnight Tuesday
    expect(dueBetween(weekdays7am, at(1, 0), at(30, 0))).toBe(true) // weeks asleep
  })

  it('keeps to local time across daylight saving changes', () => {
    const tz = process.env.TZ
    const local = (y: number, mo: number, d: number, h: number, m = 0): number => new Date(y, mo - 1, d, h, m).getTime()
    try {
      // New York springs forward at 02:00 on Sunday 8 March 2026 and falls back at 02:00 on Sunday 1 November.
      process.env.TZ = 'America/New_York'
      const sunday = (time: string): SuiteSchedule => ({ time, days: [0] })
      expect(new Date(local(2026, 3, 8, 3)).getTimezoneOffset()).toBe(240) // the zone took effect
      // 02:30 doesn't exist that day; it runs once, at 03:30
      expect(dueBetween(sunday('02:30'), local(2026, 3, 8, 1, 59), local(2026, 3, 8, 3, 29))).toBe(false)
      expect(dueBetween(sunday('02:30'), local(2026, 3, 8, 1, 59), local(2026, 3, 8, 3, 31))).toBe(true)
      expect(dueBetween(sunday('07:00'), local(2026, 3, 8, 6, 59), local(2026, 3, 8, 7, 0))).toBe(true)
      // 01:30 happens twice; it runs at the first
      const first = local(2026, 11, 1, 1, 30)
      expect(dueBetween(sunday('01:30'), first - 60_000, first)).toBe(true)
      expect(dueBetween(sunday('01:30'), first, first + 2 * 3600_000)).toBe(false)
      // Havana springs forward at midnight, 8 March 2026: Sunday starts at 01:00. Monday's 00:30 still runs.
      process.env.TZ = 'America/Havana'
      expect(new Date(2026, 2, 8).getHours()).toBe(1)
      expect(dueBetween({ time: '00:30', days: [1] }, local(2026, 3, 8, 23, 59), local(2026, 3, 9, 0, 31))).toBe(true)
    } finally {
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
  })

  it('reads as a sentence', () => {
    expect(describeSchedule(weekdays7am)).toBe('Weekdays at 07:00')
    expect(describeSchedule({ time: '18:30', days: [0, 1, 2, 3, 4, 5, 6] })).toBe('Every day at 18:30')
    expect(describeSchedule({ time: '09:00', days: [6, 0] })).toBe('Weekends at 09:00')
    expect(describeSchedule({ time: '09:00', days: [4, 0, 1] })).toBe('Mon, Thu, Sun at 09:00')
  })
})

describe('the scheduler', () => {
  const suite = (id: string, schedule?: SuiteSchedule): TestSuite => ({ id, name: id, groups: [], ...(schedule ? { schedule } : {}) })

  function setup(suites: TestSuite[], start = at(7, 6, 59)) {
    let now = start
    let busy = false
    const runs: [string, string | undefined][] = []
    let finish: () => void = () => {}
    const scheduler = new Scheduler({
      listSuites: async () => suites,
      isBusy: () => busy,
      run: (id, env) => {
        runs.push([id, env])
        return new Promise<void>((r) => (finish = r))
      },
      now: () => now
    })
    return {
      scheduler,
      runs,
      setNow: (t: number) => (now = t),
      setBusy: (b: boolean) => (busy = b),
      finish: async () => {
        finish()
        await scheduler.idle()
      }
    }
  }

  it('runs a suite when it falls due, against its environment', async () => {
    const s = setup([suite('farm', { ...weekdays7am, environmentId: 'staging' }), suite('barn')])
    await s.scheduler.tick()
    expect(s.runs).toEqual([])
    s.setNow(at(7, 7, 0))
    await s.scheduler.tick()
    expect(s.runs).toEqual([['farm', 'staging']])
    await s.finish()
    s.setNow(at(7, 7, 1))
    await s.scheduler.tick()
    expect(s.runs).toHaveLength(1) // once a day
  })

  it('waits for a replay to end, and runs due suites one at a time', async () => {
    const s = setup([suite('farm', weekdays7am), suite('barn', { time: '07:00', days: [1] })])
    s.setBusy(true)
    s.setNow(at(7, 7, 0))
    await s.scheduler.tick()
    expect(s.runs).toEqual([])
    s.setBusy(false)
    s.setNow(at(7, 7, 1))
    await s.scheduler.tick()
    expect(s.runs).toEqual([['farm', undefined]])
    await s.scheduler.tick() // farm still running
    expect(s.runs).toHaveLength(1)
    await s.finish()
    await s.scheduler.tick()
    expect(s.runs.map(([id]) => id)).toEqual(['farm', 'barn'])
  })

  it('starts a suite that fell due during another’s run as soon as that run ends', async () => {
    const s = setup([suite('farm', weekdays7am), suite('barn', { time: '07:00', days: [1] })])
    s.scheduler.start() // looks every 30 s; this test doesn't wait for that
    try {
      s.setNow(at(7, 7, 0))
      await s.scheduler.tick()
      expect(s.runs.map(([id]) => id)).toEqual(['farm'])
      await s.finish()
      await vi.waitFor(() => expect(s.runs.map(([id]) => id)).toEqual(['farm', 'barn']))
    } finally {
      s.scheduler.stop()
    }
  })

  it('doesn’t run a time again when the clock is set back a little, but starts afresh from a clock that was far out', async () => {
    const s = setup([suite('farm', weekdays7am)])
    s.setNow(at(7, 7, 0))
    await s.scheduler.tick()
    await s.finish()
    s.setNow(at(7, 6, 58)) // a time sync sets it back
    await s.scheduler.tick()
    s.setNow(at(7, 7, 1))
    await s.scheduler.tick()
    expect(s.runs).toHaveLength(1)
    // A clock that was a year ahead, then put right: Tuesday's run still happens.
    s.setNow(at(7, 7, 2) + 365 * 86_400_000)
    await s.scheduler.tick()
    await s.finish()
    s.setNow(at(8, 6, 59))
    await s.scheduler.tick()
    s.setNow(at(8, 7, 0))
    await s.scheduler.tick()
    expect(s.runs).toHaveLength(3)
  })

  it('runs a waiting suite whose schedule changed at its new time, not at once', async () => {
    const suites = [suite('farm', weekdays7am)]
    const s = setup(suites)
    s.setBusy(true)
    s.setNow(at(7, 7, 0))
    await s.scheduler.tick()
    suites[0].schedule = { time: '09:00', days: [1] }
    s.setBusy(false)
    s.setNow(at(7, 7, 3))
    await s.scheduler.tick()
    expect(s.runs).toEqual([])
    s.setNow(at(7, 9, 0))
    await s.scheduler.tick()
    expect(s.runs).toEqual([['farm', undefined]])
  })

  it('runs a waiting suite at a new time that has already come', async () => {
    const suites = [suite('farm', weekdays7am)]
    const s = setup(suites)
    s.setBusy(true)
    s.setNow(at(7, 7, 0))
    await s.scheduler.tick()
    suites[0].schedule = { time: '07:01', days: [1] }
    s.setBusy(false)
    s.setNow(at(7, 7, 1) + 5_000)
    await s.scheduler.tick()
    expect(s.runs).toEqual([['farm', undefined]])
  })

  it('drops a waiting suite whose schedule was removed', async () => {
    const suites = [suite('farm', weekdays7am)]
    const s = setup(suites)
    s.setBusy(true)
    s.setNow(at(7, 7, 0))
    await s.scheduler.tick()
    delete suites[0].schedule
    s.setBusy(false)
    await s.scheduler.tick()
    expect(s.runs).toEqual([])
  })
})

describe('failure notices', () => {
  const ok = { ok: true }
  it('names the first failure and opens its report', () => {
    expect(failureNotice({ suite: 'Farm', results: [{ testId: 'a', testName: 'A', result: ok }], total: 1, stopped: false })).toBeUndefined()
    expect(
      failureNotice({
        suite: 'Farm',
        env: 'Staging',
        total: 3,
        stopped: false,
        results: [
          { testId: 'a', testName: 'Log in', result: ok },
          { testId: 'b', testName: 'Gone', result: { ok: false, error: 'No such test.' } },
          { testId: 'c', testName: 'Buy eggs', result: { ok: false, error: 'Element not found', failedStepIndex: 2, reportId: 'r1' } }
        ]
      })
    ).toEqual({ title: 'Farm on Staging: 2 of 3 tests failed', body: '“Buy eggs” failed at step 3: Element not found. 1 more failed; see Reports.', reportId: 'r1' })
  })
  it('names the first failed row of a test with data, and opens its report', () => {
    const rows = [
      { row: 1, values: { name: 'Ada' }, ok: true, ms: 1 },
      { row: 2, values: { name: 'Grace' }, ok: false, ms: 1, error: 'Expected “Hopper”.', failedStepIndex: 3, reportId: 'r2' }
    ]
    expect(
      failureNotice({ suite: 'Farm', stopped: false, total: 1, results: [{ testId: 'a', testName: 'Order as', result: { ok: false, error: '1 of 2 rows failed: row 2.', rows } }] })
    ).toEqual({ title: 'Farm: 1 of 1 test failed', body: '“Order as” failed in row 2 at step 4: Expected “Hopper”.', reportId: 'r2' })
    // several failed rows: the first with a report, and how many more
    const more = [
      { row: 1, values: { name: 'Ada' }, ok: false, ms: 1, error: 'Gone.', failedStepIndex: 1 },
      ...rows,
      { row: 3, values: { name: 'Hal' }, ok: false, ms: 1, error: 'Gone.', failedStepIndex: 1, reportId: 'r3' }
    ]
    expect(
      failureNotice({
        suite: 'Farm',
        stopped: false,
        total: 2,
        results: [
          { testId: 'a', testName: 'Order as', result: { ok: false, error: '3 of 4 rows failed: rows 1, 2 and 3.', rows: more } },
          { testId: 'b', testName: 'Buy', result: { ok: false, error: 'Gone' } }
        ]
      })
    ).toEqual({
      title: 'Farm: 2 of 2 tests failed',
      body: '“Order as” failed in row 2 at step 4: Expected “Hopper”. 2 more rows of it failed. 1 more failed; see Reports.',
      reportId: 'r2'
    })
    expect(
      failureNotice({ suite: 'Farm', stopped: false, total: 1, results: [{ testId: 'a', testName: 'Order as', result: { ok: false, error: '…', rows: more } }] })?.body
    ).toBe('“Order as” failed in row 2 at step 4: Expected “Hopper”. 2 more rows of it failed. See Reports.')
  })
})

describe('Windows toasts', () => {
  it('escape markup and drop characters XML can’t hold', () => {
    expect(toastXml('A & B <1>', "Expected “x\u001b[31m” 'y'", 'key=k&report=r')).toBe(
      '<toast launch="key=k&amp;report=r" activationType="foreground"><visual><binding template="ToastGeneric">' +
        '<text>A &amp; B &lt;1&gt;</text><text>Expected “x[31m” &apos;y&apos;</text></binding></visual></toast>'
    )
  })
})

describe('a suite run’s pool', () => {
  const item = (id: string, browser: 'chrome' | 'inapp' = 'chrome') => ({ id, browser })
  /** Runs the pool with each test taking `ms`, and returns the most that ran at once, in-app ones too. */
  async function pool(items: ReturnType<typeof item>[], atOnce: number, stopAfter = Infinity) {
    let now = 0
    let most = 0
    let inApp = 0
    let mostInApp = 0
    const order: string[] = []
    const progress: unknown[] = []
    const done = await runPool(
      items,
      atOnce,
      async (t) => {
        order.push(t.id)
        most = Math.max(most, ++now)
        if (t.browser === 'inapp') mostInApp = Math.max(mostInApp, ++inApp)
        await new Promise((r) => setTimeout(r, 5))
        now--
        if (t.browser === 'inapp') inApp--
      },
      { stopped: () => order.length >= stopAfter, progress: (p) => progress.push(p) }
    )
    return { done, most, mostInApp, order, progress }
  }

  it('runs as many at once as asked, in order', async () => {
    const r = await pool([item('a'), item('b'), item('c'), item('d')], 3)
    expect(r).toMatchObject({ done: 4, most: 3, order: ['a', 'b', 'c', 'd'] })
    expect(r.progress[0]).toEqual({ started: 1, done: 0, total: 4, atOnce: 3 })
    expect(r.progress.at(-1)).toMatchObject({ done: 3, total: 4 }) // the last one still running
    expect((await pool([item('a'), item('b')], 1)).most).toBe(1)
    expect((await pool([item('a')], 8)).progress[0]).toEqual({ started: 1, done: 0, total: 1, atOnce: 1 })
  })

  it('runs in-app browser tests one at a time, others alongside them', async () => {
    const r = await pool([item('a', 'inapp'), item('b', 'inapp'), item('c'), item('d', 'inapp')], 3)
    expect(r).toMatchObject({ done: 4, mostInApp: 1, most: 2 })
  })

  it('takes no more tests once stopped', async () => {
    expect(await pool([item('a'), item('b'), item('c'), item('d')], 2, 2)).toMatchObject({ done: 2, order: ['a', 'b'] })
  })
})

describe('a scheduled suite run', () => {
  let dir: string
  let store: Store
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retora-schedule-'))
    store = new Store(dir, new MemoryVault())
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const test = (name: string, createdAt: number, place: Partial<TestCase> = {}): TestCase => ({
    id: Store.newId(),
    name,
    startUrl: 'https://farm.example/',
    browser: 'chrome',
    steps: [{ type: 'navigate', url: 'https://farm.example/', at: 0 }],
    capture: { network: false, database: null },
    createdAt,
    ...place
  })

  it('keeps a schedule on the suite, and the environment it runs against', async () => {
    const farm = await store.createSuite('Farm House')
    const staging = await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: 'https://staging.farm.example' })
    await expect(store.setSchedule(farm.id, { time: '07:00', days: [1], environmentId: 'gone' })).rejects.toThrow('That environment no longer exists.')
    await expect(store.setSchedule(farm.id, { time: '07:00', days: [] })).rejects.toThrow('Pick at least one day.')
    await store.setSchedule(farm.id, { time: '7:00', days: [1, 2], environmentId: staging.id })
    expect((await store.listSuites())[0].schedule).toEqual({ time: '07:00', days: [1, 2], environmentId: staging.id })
    await expect(store.deleteEnvironment(farm.id, staging.id)).rejects.toThrow('“Farm House” runs on a schedule against “Staging”. Change or remove the schedule first.')
    await store.setSchedule(farm.id, null)
    expect('schedule' in (await store.listSuites())[0]).toBe(false)
    await store.deleteEnvironment(farm.id, staging.id)
  })

  it('replays the suite’s tests as Run suite does, against its environment, and blocks other replays meanwhile', async () => {
    const farm = await store.createSuite('Farm House')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    const staging = await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: 'https://staging.farm.example' })
    await store.setSuiteParallel(farm.id, 2)
    const other = await store.createSuite('Barn')
    const tests = [
      test('In eggs', 3, { suiteId: farm.id, groupId: eggs.id }),
      test('Old eggs test', 1, { groupId: eggs.id }), // saved before suite-only tests existed
      test('In the suite', 2, { suiteId: farm.id }),
      test('In-app', 5, { suiteId: farm.id, browser: 'inapp' }),
      test('Elsewhere', 4, { suiteId: other.id })
    ]
    for (const t of tests) await store.saveTest(t)
    const events: unknown[] = []
    let open = 0
    let most = 0
    const launched: string[] = []
    let controller!: Controller
    controller = new Controller(
      store,
      async (kind) => {
        launched.push(kind)
        most = Math.max(most, ++open)
        try {
          // Nothing else replays while it runs.
          expect(controller.isBusy).toBe(true)
          await expect(controller.replayTest(tests[0].id)).rejects.toThrow('A scheduled suite run is under way. Try again when it ends.')
          await new Promise((r) => setTimeout(r, 10))
          throw new Error('Chrome is not installed.')
        } finally {
          open--
        }
      },
      (channel, payload) => channel === 'suite-run:scheduled' && events.push(payload)
    )
    expect(controller.isBusy).toBe(false)
    const outcome = await controller.runScheduledSuite(farm.id, staging.id)
    expect(outcome).toMatchObject({ suite: 'Farm House', env: 'Staging', stopped: false })
    // In the order the app lists them: the suite's own tests, then each group's; newest first in each.
    expect(outcome.results.map((r) => r.testName)).toEqual(['In-app', 'In the suite', 'In eggs', 'Old eggs test'])
    expect(outcome.results.every((r) => !r.result.ok && r.result.reportId)).toBe(true)
    expect(launched.sort()).toEqual(['chrome', 'chrome', 'chrome', 'inapp'])
    expect(most).toBe(2) // Tests at once
    expect(events[0]).toEqual({ suiteId: farm.id, started: 0, done: 0, total: 0, atOnce: 1 })
    expect(events[1]).toEqual({ suiteId: farm.id, started: 0, done: 0, total: 4, atOnce: 2 })
    expect(events.at(-2)).toMatchObject({ started: 4, done: 3 })
    expect(events.at(-1)).toBeNull()
    expect(controller.isBusy).toBe(false)
    expect(controller.scheduledRun).toBeNull()
    const reports = await store.listReports()
    expect(reports.map((r) => r.environment)).toEqual(['Staging', 'Staging', 'Staging', 'Staging'])
    expect((await store.getTest(tests[0].id)).replays?.at(-1)).toMatchObject({ ok: false, env: 'Staging' })
    expect(failureNotice(outcome)).toMatchObject({ title: 'Farm House on Staging: 4 of 4 tests failed', reportId: outcome.results[0].result.reportId })
  })

  it('stops after the tests it’s running', async () => {
    const farm = await store.createSuite('Farm House')
    const tests = [1, 2, 3].map((n) => test(`Test ${n}`, n, { suiteId: farm.id }))
    for (const t of tests) await store.saveTest(t)
    let controller!: Controller
    controller = new Controller(
      store,
      async () => {
        controller.stopScheduledRun()
        throw new Error('Chrome is not installed.')
      },
      () => undefined
    )
    const outcome = await controller.runScheduledSuite(farm.id)
    expect(outcome.stopped).toBe(true)
    expect(outcome.results.map((r) => r.testName)).toEqual(['Test 3']) // the newest
    // The next run isn't stopped by the last one's Stop.
    controller = new Controller(store, async () => { throw new Error('Chrome is not installed.') }, () => undefined)
    expect((await controller.runScheduledSuite(farm.id)).results).toHaveLength(3)
  })

  it('waits for a suite the window runs, and refuses a suite it can’t run', async () => {
    const farm = await store.createSuite('Farm House')
    const controller = new Controller(store, async () => { throw new Error('Chrome is not installed.') }, () => undefined)
    controller.holdForSuiteRun(true)
    expect(controller.isBusy).toBe(true)
    await expect(controller.runScheduledSuite(farm.id)).rejects.toThrow('A replay or recording is under way.')
    controller.holdForSuiteRun(false)
    await expect(controller.runScheduledSuite(farm.id)).rejects.toThrow('“Farm House” has no tests.')
    await expect(controller.runScheduledSuite(farm.id, 'gone')).rejects.toThrow('“Farm House” has no such environment any more.')
    await expect(controller.runScheduledSuite('gone')).rejects.toThrow('That suite no longer exists.')
    expect(controller.isBusy).toBe(false)
  })

  it('waits while a recording’s browser opens, even one saved in no suite', async () => {
    let opened!: () => void
    const controller = new Controller(store, () => new Promise((_resolve, reject) => (opened = () => reject(new Error('Chrome is not installed.')))), () => undefined)
    const starting = controller.startRecording({ name: 'No suite', startUrl: 'https://farm.example', browser: 'chrome' } as RecordStartRequest)
    expect(controller.isBusy).toBe(true)
    await vi.waitFor(() => expect(opened).toBeTypeOf('function'))
    opened()
    await expect(starting).rejects.toThrow('Chrome is not installed.')
    expect(controller.isBusy).toBe(false)
  })

  it('keeps the window from starting a suite run during a scheduled one, and skips a test deleted meanwhile', async () => {
    const farm = await store.createSuite('Farm House')
    const tests = [1, 2].map((n) => test(`Test ${n}`, n, { suiteId: farm.id }))
    for (const t of tests) await store.saveTest(t)
    let controller!: Controller
    controller = new Controller(
      store,
      async () => {
        expect(() => controller.holdForSuiteRun(true)).toThrow('A scheduled suite run is under way. Try again when it ends.')
        await store.deleteTest(tests[0].id) // Test 1, run after Test 2
        throw new Error('Chrome is not installed.')
      },
      () => undefined
    )
    const outcome = await controller.runScheduledSuite(farm.id)
    expect(outcome.results.map((r) => r.testName)).toEqual(['Test 2'])
    expect(outcome.stopped).toBe(false)
    expect(failureNotice(outcome)?.title).toBe('Farm House: 1 of 1 test failed')
    controller.holdForSuiteRun(true) // allowed once it's over
    expect(controller.isBusy).toBe(true)
  })

  it('counts the window’s suite runs, so one ending doesn’t free another', () => {
    const controller = new Controller(store, async () => { throw new Error('Chrome is not installed.') }, () => undefined)
    controller.holdForSuiteRun(true)
    controller.holdForSuiteRun(true)
    controller.holdForSuiteRun(false)
    expect(controller.isBusy).toBe(true)
    controller.holdForSuiteRun(false)
    expect(controller.isBusy).toBe(false)
    controller.holdForSuiteRun(false) // never below none
    controller.holdForSuiteRun(true)
    expect(controller.isBusy).toBe(true)
    controller.releaseSuiteHolds() // the window reloaded
    expect(controller.isBusy).toBe(false)
  })

  it('stops, without failing tests, when its environment is deleted during the run', async () => {
    const farm = await store.createSuite('Farm House')
    const staging = await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: 'https://staging.farm.example' })
    const tests = [1, 2, 3].map((n) => test(`Test ${n}`, n, { suiteId: farm.id }))
    for (const t of tests) await store.saveTest(t)
    let launches = 0
    const controller = new Controller(
      store,
      async () => {
        // The first test fails; then the schedule is removed and the environment deleted.
        if (++launches === 1) {
          await store.deleteEnvironment(farm.id, staging.id)
          throw new Error('Chrome is not installed.')
        }
        throw new Error('not reached')
      },
      () => undefined
    )
    const outcome = await controller.runScheduledSuite(farm.id, staging.id)
    expect(outcome.results.map((r) => r.testName)).toEqual(['Test 3'])
    expect(outcome.stopped).toBe(true)
    expect(launches).toBe(1)
  })
})
