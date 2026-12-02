import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Controller } from '../src/main/controller'
import { suiteRunResult } from '../src/shared/suiteRun'
import { normalizeSlackWebhook, postToSlack, slackMessages, type Fetch, type SuiteRunAlert } from '../src/main/slack'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import type { Report, Step, TestCase } from '../src/shared/types'

const HOOK = 'https://hooks.slack.com/services/T000/B000/s3cr3tT0ken'

describe('webhook URL', () => {
  it('takes an https URL, or http to this computer', () => {
    expect(normalizeSlackWebhook(`  ${HOOK} `)).toBe(HOOK)
    expect(normalizeSlackWebhook('http://localhost:9000/hook')).toBe('http://localhost:9000/hook')
    expect(normalizeSlackWebhook('http://127.0.0.1:9000/hook')).toBe('http://127.0.0.1:9000/hook')
  })

  it('refuses anything else without repeating it', () => {
    for (const bad of ['', 'hooks.slack.com/services/s3cr3tT0ken', 'http://hooks.slack.com/services/s3cr3tT0ken', 'https://u:s3cr3tT0ken@hooks.slack.com/x']) {
      expect(() => normalizeSlackWebhook(bad)).toThrow()
      try {
        normalizeSlackWebhook(bad)
      } catch (err) {
        expect((err as Error).message).not.toContain('s3cr3tT0ken')
      }
    }
  })
})

describe('Slack message', () => {
  const run = (o: Partial<SuiteRunAlert> = {}): SuiteRunAlert => ({ suite: 'Farm House', total: 3, ran: 3, failures: [], ...o })
  const at = Date.UTC(2026, 11, 1, 14, 3)
  /** The one message for a run, or null for none. */
  const slackMessage = (r: SuiteRunAlert, notifyOnPass: boolean): { text: string } | null => {
    const messages = slackMessages(r, notifyOnPass)
    expect(messages.length).toBeLessThanOrEqual(1)
    return messages[0] ?? null
  }

  it('lists failed tests with the environment and their reports', () => {
    const msg = slackMessage(
      run({
        group: 'Eggs',
        environment: 'Staging',
        failures: [
          { test: 'Order as Ada', failedStepIndex: 3, error: 'Timed out waiting for\n  #submit', report: { testName: 'Order as Ada', createdAt: at } },
          { test: 'Buy an egg', error: 'A replay is already running.' }
        ]
      }),
      false
    )
    expect(msg?.text).toBe(
      [
        ':x: *Farm House* › Eggs: 2 of 3 tests failed on Staging.',
        '• *Order as Ada* failed at step 4: Timed out waiting for #submit',
        `    Report: Order as Ada, <!date^${at / 1000}^{date_short_pretty} {time}|2026-12-01 14:03 UTC>`,
        '• *Buy an egg* failed: A replay is already running.',
        '    No report'
      ].join('\n')
    )
  })

  it('posts nothing for a passing run, unless a summary is asked for', () => {
    expect(slackMessage(run(), false)).toBeNull()
    expect(slackMessage(run(), true)).toEqual({ text: ':white_check_mark: *Farm House*: All 3 tests passed on the recorded site.' })
    expect(slackMessage(run({ ran: 2 }), true)?.text).toBe(':white_check_mark: *Farm House*: 2 tests passed on the recorded site. Stopped after 2 of 3.')
    // nothing ran
    expect(slackMessage(run({ ran: 0 }), true)).toBeNull()
  })

  it('says when the run was stopped', () => {
    expect(slackMessage(run({ ran: 1, failures: [{ test: 'A' }] }), false)?.text).toMatch(/^:x: \*Farm House\*: 1 of 1 test failed on the recorded site\. Stopped after 1 of 3\./)
  })

  it('escapes names so they can’t mention @channel or format links', () => {
    const text = slackMessage(run({ suite: '<!channel> & co', failures: [{ test: '<https://evil.example|click>', error: '<@U123>' }] }), false)!.text
    expect(text).not.toMatch(/<[!@h]/)
    expect(text).toContain('&lt;!channel&gt; &amp; co')
  })

  it('keeps long test and report names whole, so tests that share a long start can be told apart', () => {
    const long = `Order ${'with a very long description '.repeat(10)}`
    const failures = ['as Ada', 'as Grace'].map((who) => ({ test: long + who, error: 'Timed out', report: { testName: long + who, createdAt: at } }))
    const text = slackMessages(run({ total: 2, ran: 2, failures }), false).map((m) => m.text).join('\n')
    for (const who of ['as Ada', 'as Grace']) {
      expect(text).toContain(`• *${long}${who}* failed: Timed out`)
      expect(text).toContain(`Report: ${long}${who}, `)
    }
    // a failure longer than a message still goes with the heading
    const huge = 'x'.repeat(1900)
    const messages = slackMessages(run({ total: 1, ran: 1, failures: [{ test: huge, report: { testName: huge, createdAt: at } }] }), false)
    expect(messages).toHaveLength(1)
    expect(messages[0].text).toMatch(/^:x: \*Farm House\*: 1 of 1 test failed on the recorded site\.\n• \*x+\* failed\n {4}Report: x+, /)
  })

  it('lists every failure, over several messages when there are many', () => {
    const failures = Array.from({ length: 60 }, (_, i) => ({ test: `T${i}`, error: 'x'.repeat(200), report: { testName: `T${i}`, createdAt: at } }))
    const messages = slackMessages(run({ total: 60, ran: 60, failures }), false)
    expect(messages.length).toBeGreaterThan(1)
    for (const m of messages) expect(m.text.length).toBeLessThanOrEqual(3500)
    expect(messages[0].text).toMatch(/^:x: \*Farm House\*: 60 of 60 tests failed/)
    expect(messages[1].text).toMatch(/^:x: \*Farm House\*, continued:\n• \*T\d+\*/)
    const all = messages.map((m) => m.text).join('\n')
    for (let i = 0; i < 60; i++) expect(all).toContain(`• *T${i}* failed: x`)
    expect(all.match(/Report: T\d+, /g)).toHaveLength(60)
  })
})

describe('suite run results', () => {
  it('keep only what the alert shows', () => {
    expect(suiteRunResult('t1', { ok: true, checks: { passed: 1, total: 1 }, generated: [{ name: 'random.email', value: 'a@b.c' }] })).toEqual({ testId: 't1', ok: true })
    expect(suiteRunResult('t2', { ok: false, error: 'Gone', failedStepIndex: 0, reportId: 'r1', retried: [0] })).toEqual({
      testId: 't2',
      ok: false,
      error: 'Gone',
      failedStepIndex: 0,
      reportId: 'r1'
    })
  })
  it('of a test with data say its first failed row, preferring one with a report', () => {
    const rows = [
      { row: 1, values: { name: 'Ada' }, ok: false, ms: 1, error: 'Gone.', failedStepIndex: 1 },
      { row: 2, values: { name: 'Grace' }, ok: true, ms: 1 },
      { row: 3, values: { name: 'Hal' }, ok: false, ms: 1, error: 'Expected “Hal”.', failedStepIndex: 3, reportId: 'r3' }
    ]
    expect(suiteRunResult('t3', { ok: false, error: '2 of 3 rows failed: rows 1 and 3.', rows })).toEqual({
      testId: 't3',
      ok: false,
      error: 'row 3 of 3 at step 4: Expected “Hal”. (1 more row failed)',
      reportId: 'r3'
    })
    expect(suiteRunResult('t4', { ok: true, rows: [rows[1]] })).toEqual({ testId: 't4', ok: true })
  })
})

describe('posting', () => {
  const answer = (status: number, body = ''): Fetch => async () => ({ ok: status < 300, status, text: async () => body })

  it('posts the message as JSON', async () => {
    const calls: { url: string; init: Parameters<Fetch>[1] }[] = []
    await postToSlack(HOOK, { text: 'hi' }, async (url, init) => {
      calls.push({ url, init })
      return { ok: true, status: 200, text: async () => 'ok' }
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(HOOK)
    expect(calls[0].init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"hi"}', redirect: 'manual' })
  })

  it('doesn’t follow a redirect, which would drop the post', async () => {
    const server = createServer((req, res) => (req.url === '/hook' ? res.writeHead(302, { location: '/page' }).end() : res.end('<html>page</html>')))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`
      await expect(postToSlack(url, { text: 'hi' })).rejects.toThrow(/^Slack refused the alert \(HTTP 302\)\.$/)
    } finally {
      await new Promise((r) => server.close(r))
    }
  })

  it('reports Slack’s answer, or a network error, without the URL', async () => {
    await expect(postToSlack(HOOK, { text: 'hi' }, answer(404, 'no_service'))).rejects.toThrow('Slack refused the alert (HTTP 404: no_service).')
    await expect(postToSlack(HOOK, { text: 'hi' }, answer(500, `<html>${HOOK}</html>`))).rejects.toThrow(/^Slack refused the alert \(HTTP 500\)\.$/)
    // a relay echoing the token, which looks like a code, isn't shown
    await expect(postToSlack(HOOK, { text: 'hi' }, answer(403, 's3cr3t_token'))).rejects.toThrow(/^Slack refused the alert \(HTTP 403\)\.$/)
    const failing: Fetch = async () => {
      throw Object.assign(new TypeError(`fetch failed for ${HOOK}`), { cause: Object.assign(new Error(`connect ECONNREFUSED ${HOOK}`), { code: 'ECONNREFUSED' }) })
    }
    await expect(postToSlack(HOOK, { text: 'hi' }, failing)).rejects.toThrow(/^Couldn’t reach Slack \(ECONNREFUSED\)\.$/)
    // Electron's net.fetch, as the app uses, names its errors net::ERR_…, and aborts a timed-out post
    const netFailing: Fetch = async () => {
      throw new Error('net::ERR_NAME_NOT_RESOLVED')
    }
    await expect(postToSlack(HOOK, { text: 'hi' }, netFailing)).rejects.toThrow(/^Couldn’t reach Slack \(ERR_NAME_NOT_RESOLVED\)\.$/)
    const http2: Fetch = async () => {
      throw new Error('net::ERR_HTTP2_PROTOCOL_ERROR')
    }
    await expect(postToSlack(HOOK, { text: 'hi' }, http2)).rejects.toThrow(/^Couldn’t reach Slack \(ERR_HTTP2_PROTOCOL_ERROR\)\.$/)
    const redirected: Fetch = async () => {
      throw new Error('Redirect was cancelled')
    }
    await expect(postToSlack(HOOK, { text: 'hi' }, redirected)).rejects.toThrow(/^Slack answered with a redirect, so the alert wasn’t posted\. Check the webhook URL\.$/)
    const quoting: Fetch = async () => {
      throw new Error(`net::ERR_FAILED ${HOOK}`)
    }
    await expect(postToSlack(HOOK, { text: 'hi' }, quoting)).rejects.toThrow(/^Couldn’t reach Slack\.$/)
    const aborted: Fetch = async () => {
      throw new DOMException('This operation was aborted', 'AbortError')
    }
    await expect(postToSlack(HOOK, { text: 'hi' }, aborted)).rejects.toThrow(/^Slack didn’t answer in time\.$/)
  })
})

describe('suite run alerts', () => {
  let dir: string
  let store: Store
  let posted: { url: string; text: string }[]
  let controller: Controller
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retora-slack-'))
    store = new Store(dir, new MemoryVault())
    posted = []
    controller = new Controller(
      store,
      async () => {
        throw new Error('no browser in this test')
      },
      () => undefined,
      undefined,
      async (url, message) => void posted.push({ url, text: message.text })
    )
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const saveTest = async (name: string, suiteId: string, groupId?: string): Promise<TestCase> => {
    const t: TestCase = {
      id: Store.newId(),
      name,
      suiteId,
      ...(groupId ? { groupId } : {}),
      startUrl: 'https://farm.example/',
      browser: 'chrome',
      steps: [{ type: 'navigate', url: 'https://farm.example/', at: 0 }],
      capture: { network: false, database: null },
      createdAt: Date.now()
    }
    await store.saveTest(t)
    return t
  }

  it('keeps the webhook with the suite, and turns alerts off', async () => {
    const farm = await store.createSuite('Farm House')
    await expect(store.setSlackAlerts(farm.id, { webhookUrl: 'nope', notifyOnPass: false })).rejects.toThrow('That isn’t a web address.')
    expect(await store.setSlackAlerts(farm.id, { webhookUrl: ` ${HOOK}`, notifyOnPass: true })).toMatchObject({ slack: { webhookUrl: HOOK, notifyOnPass: true } })
    expect((await store.listSuites())[0].slack).toEqual({ webhookUrl: HOOK, notifyOnPass: true })
    await store.setSlackAlerts(farm.id, null)
    expect('slack' in (await store.listSuites())[0]).toBe(false)
    await expect(store.setSlackAlerts('gone', null)).rejects.toThrow('That suite no longer exists.')
  })

  it('doesn’t quote a damaged suites.json, which holds webhooks', async () => {
    await writeFile(join(dir, 'suites.json'), `[{"slack":{"webhookUrl":"${HOOK}"`)
    await expect(store.listSuites()).rejects.toThrow(/^suites\.json is damaged and can’t be read\.$/)
  })

  it('posts a run’s failures with test, environment and report names', async () => {
    const farm = await store.createSuite('Farm House')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    const staging = await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: 'https://staging.farm.example' })
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    const ada = await saveTest('Order as Ada', farm.id, eggs.id)
    const grace = await saveTest('Order as Grace', farm.id, eggs.id)
    const report: Report = {
      id: Store.newId(),
      testId: ada.id,
      testName: 'Order as Ada',
      source: 'replay',
      browser: 'chrome',
      startUrl: ada.startUrl,
      qaNote: 'Automated replay failed',
      steps: ada.steps as Step[],
      createdAt: Date.UTC(2026, 11, 1, 14, 3)
    }
    await store.saveReport(report)

    const posts = await controller.alertSuiteRun({
      suiteId: farm.id,
      groupId: eggs.id,
      environmentId: staging.id,
      total: 2,
      results: [
        { testId: ada.id, ok: false, error: 'Timed out', failedStepIndex: 0, reportId: report.id },
        { testId: grace.id, ok: true }
      ]
    })
    expect(posts).toBe(true)
    expect(posted).toHaveLength(1)
    expect(posted[0].url).toBe(HOOK)
    expect(posted[0].text).toMatch(/^:x: \*Farm House\* › Eggs: 1 of 2 tests failed on Staging\.\n• \*Order as Ada\* failed at step 1: Timed out\n {4}Report: Order as Ada, <!date\^/)
    expect(posted[0].text).not.toContain('Order as Grace')

    // the webhook is nowhere in the report
    const files = await readdir(join(dir, 'reports', report.id))
    for (const f of files) expect(await readFile(join(dir, 'reports', report.id, f), 'utf8')).not.toContain('s3cr3tT0ken')
  })

  it('spaces out the messages of a long alert', async () => {
    const farm = await store.createSuite('Farm House')
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    const tests = await Promise.all(Array.from({ length: 20 }, (_, i) => saveTest(`Test ${i}`, farm.id)))
    const times: number[] = []
    const c = new Controller(store, async () => ({}) as never, () => undefined, undefined, async (_url, message) => {
      times.push(Date.now())
      posted.push({ url: _url, text: message.text })
    })
    const results = tests.map((t) => ({ testId: t.id, ok: false, error: 'x'.repeat(300) }))
    expect(await c.alertSuiteRun({ suiteId: farm.id, total: 20, results })).toBe(true)
    expect(posted).toHaveLength(2)
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000)
    for (let i = 0; i < 20; i++) expect(posted.map((p) => p.text).join('\n')).toContain(`• *Test ${i}* failed`)
  })

  it('posts nothing for a passing run, a suite without alerts, or a run where nothing ran', async () => {
    const farm = await store.createSuite('Farm House')
    const barn = await store.createSuite('Barn')
    const t = await saveTest('Order as Grace', farm.id)
    const u = await saveTest('Feed the cows', barn.id)
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    expect(await controller.alertSuiteRun({ suiteId: farm.id, total: 1, results: [{ testId: t.id, ok: true }] })).toBe(false)
    expect(await controller.alertSuiteRun({ suiteId: barn.id, total: 1, results: [{ testId: u.id, ok: false, error: 'x' }] })).toBe(false)
    expect(await controller.alertSuiteRun({ suiteId: farm.id, total: 1, results: [] })).toBe(false)
    expect(posted).toEqual([])

    // with a summary turned on, a passing run posts one
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: true })
    expect(await controller.alertSuiteRun({ suiteId: farm.id, total: 1, results: [{ testId: t.id, ok: true }] })).toBe(true)
    expect(posted.map((p) => p.text)).toEqual([':white_check_mark: *Farm House*: 1 test passed on the recorded site.'])
  })
  it('leaves out tests deleted during the run, without calling it stopped', async () => {
    const farm = await store.createSuite('Farm House')
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    const a = await saveTest('Buy eggs', farm.id)
    await controller.alertSuiteRun({
      suiteId: farm.id,
      total: 2,
      results: [
        { testId: a.id, ok: false, error: 'Timed out' },
        { testId: 'deleted', ok: false, error: "ENOENT: no such file or directory, open '/home/someone/data/tests/deleted.json'" }
      ]
    })
    expect(posted.map((p) => p.text)).toEqual([':x: *Farm House*: 1 of 1 test failed on the recorded site.\n• *Buy eggs* failed: Timed out\n    No report'])
    // Only deleted tests failed: nothing to post.
    expect(await controller.alertSuiteRun({ suiteId: farm.id, total: 2, results: [{ testId: a.id, ok: true }, { testId: 'deleted', ok: false, error: 'ENOENT' }] })).toBe(false)
    expect(posted).toHaveLength(1)
  })

  it('says how much of a long alert went out when a later message fails', async () => {
    const farm = await store.createSuite('Farm House')
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    const tests = await Promise.all(Array.from({ length: 20 }, (_, i) => saveTest(`Test ${i}`, farm.id)))
    let calls = 0
    const c = new Controller(store, async () => ({}) as never, () => undefined, undefined, async () => {
      if (++calls > 1) throw new Error('Slack didn’t answer in time.')
    })
    const results = tests.map((t) => ({ testId: t.id, ok: false, error: 'x'.repeat(300) }))
    await expect(c.alertSuiteRun({ suiteId: farm.id, total: 20, results })).rejects.toThrow(/^Only 1 of the alert’s 2 messages were sent\. Slack didn’t answer in time\.$/)
  })

  it.skipIf(process.platform === 'win32')('keeps suites.json, which holds the webhook, readable by this user only', async () => {
    const farm = await store.createSuite('Farm House')
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    expect((await stat(join(dir, 'suites.json'))).mode & 0o777).toBe(0o600)
  })

  it('masks a typed password quoted in an error', async () => {
    const farm = await store.createSuite('Farm House')
    await store.setSlackAlerts(farm.id, { webhookUrl: HOOK, notifyOnPass: false })
    const t: TestCase = {
      id: Store.newId(),
      name: 'Log in',
      suiteId: farm.id,
      startUrl: 'https://farm.example/',
      browser: 'chrome',
      steps: [{ type: 'fill', selector: '#pw', value: 'hunter2', secret: true, at: 0 }],
      capture: { network: false, database: null },
      createdAt: Date.now()
    }
    await store.saveTest(t)
    await controller.alertSuiteRun({ suiteId: farm.id, total: 1, results: [{ testId: t.id, ok: false, error: 'Expected #pw to be empty, but it showed “hunter2”.' }] })
    expect(posted[0].text).toContain('failed: Expected #pw to be empty, but it showed “••••••”.')
    expect(posted[0].text).not.toContain('hunter2')
  })
})
