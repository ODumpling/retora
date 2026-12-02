import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { BrowserKind, TestCase } from '../src/shared/types'
import { startFixture, startSlackHook } from '../tests/fixture'

// Runs the built app as `retora run <test>`. Run with `npm run e2e`.
let site: Awaited<ReturnType<typeof startFixture>>
let dataDir: string

/** Runs the app with `args` and returns its exit code and output. `pipedTo` runs it as `retora … | pipedTo` in bash. */
function retora(args: string[], { pipedTo, data = dataDir }: { pipedTo?: string; data?: string } = {}): Promise<{ code: number | null; out: string; err: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, RETORA_DATA_DIR: data }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = require('electron') as unknown as string
  const child = pipedTo
    ? spawn('bash', ['-c', `set -o pipefail; "$@" | ${pipedTo}`, 'bash', electron, '.', ...args], { env })
    : spawn(electron, ['.', ...args], { env })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', (d) => (out += d))
  child.stderr.setEncoding('utf8').on('data', (d) => (err += d))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

/** Saves a test that opens the shop and checks its price. `origin` is the site it was recorded on, if not the fixture. */
async function saveTest(
  id: string,
  name: string,
  browser: BrowserKind,
  data = dataDir,
  { origin = site.url, expected = '£100.00', ...place }: { origin?: string; expected?: string; suiteId?: string; groupId?: string } = {}
): Promise<void> {
  const shop = new URL('/shop', origin).href
  const test: TestCase = {
    id,
    name,
    ...place,
    startUrl: shop,
    browser,
    steps: [
      { type: 'navigate', url: shop, at: 0 },
      { type: 'check', selector: '#price', expected, match: 'contains', at: 0 }
    ],
    capture: { network: false, database: null },
    createdAt: Date.now()
  }
  await mkdir(join(data, 'tests'), { recursive: true })
  await writeFile(join(data, 'tests', `${id}.json`), JSON.stringify(test))
}

beforeAll(async () => {
  site = await startFixture()
  dataDir = await mkdtemp(join(tmpdir(), 'retora-cli-'))
  await saveTest('mug-inapp', 'Buy a mug', 'inapp')
  await saveTest('mug-chrome', 'Buy a mug in Chrome', 'chrome')
})
afterAll(async () => {
  await site?.close()
  await rm(dataDir, { recursive: true, force: true })
})

it.each([
  ['the in-app browser', 'Buy a mug'],
  ['Chrome', 'mug-chrome']
])('replays a passing test in %s and exits 0', async (_browser, query) => {
  const r = await retora(['run', query])
  expect(r.code, r.err).toBe(0)
  expect(r.out).toMatch(/^Replaying “Buy a mug.*”…\nPassed \(1 of 1 checks passed\)\.\n$/)
})

it('exits 1 when the test fails, and saves a report', async () => {
  site.price = '£120.00'
  try {
    const r = await retora(['run', 'Buy a mug'])
    expect(r.code, r.err).toBe(1)
    expect(r.out).toContain('Failed at step 2 (0 of 1 checks passed)')
    const report = r.out.match(/^Report: (.+)$/m)?.[1]
    expect(report).toBeDefined()
    expect(report).toBe(join(dataDir, 'reports', report!.split(/[/\\]/).at(-2)!, 'report.html'))
    await access(report!)
  } finally {
    site.price = '£100.00'
  }
})

it('exits 1 when the test fails and its report cannot be saved', async () => {
  const data = await mkdtemp(join(tmpdir(), 'retora-cli-'))
  site.price = '£120.00'
  try {
    await saveTest('mug-inapp', 'Buy a mug', 'inapp', data)
    await writeFile(join(data, 'reports'), '') // a file where the reports folder goes
    const r = await retora(['run', 'Buy a mug'], { data })
    expect(r.code, r.err).toBe(1)
    expect(r.out).toContain('Failed at step 2 (0 of 1 checks passed)')
    expect(r.err).toContain('Its report could not be saved.')
  } finally {
    site.price = '£100.00'
    await rm(data, { recursive: true, force: true })
  }
})

it('runs a group against an environment, exits 1 when a test fails and writes JUnit and JSON results', async () => {
  const data = await mkdtemp(join(tmpdir(), 'retora-cli-'))
  try {
    const suite = { id: 'farm', name: 'Farm House', groups: [{ id: 'mugs', name: 'Mugs' }], environments: [{ id: 'local', name: 'Local', baseUrl: new URL(site.url).origin }] }
    await writeFile(join(data, 'suites.json'), JSON.stringify([suite]))
    // Recorded on a site that doesn't exist: they reach the shop only through the environment.
    const place = { suiteId: 'farm', groupId: 'mugs', origin: 'http://shop.invalid' }
    await saveTest('mug-pass', 'Buy a mug', 'inapp', data, place)
    await saveTest('mug-fail', 'Buy a cheap mug', 'chrome', data, { ...place, expected: '£5.00' })
    await saveTest('loose', 'Not in the group', 'inapp', data)
    const junit = join(data, 'results', 'junit.xml') // in a folder that doesn't exist yet
    const json = join(data, 'results', 'results.json')
    const r = await retora(['run', '--suite', 'Farm House', '--group', 'Mugs', '--env', 'Local', '--junit', junit, '--json', json], { data })
    expect(r.code, r.err).toBe(1)
    expect(r.out).toMatch(/^Running 2 tests in “Farm House › Mugs” against Local\.\n/)
    expect(r.out).toContain('1 of 2 passed.')
    expect(r.out).toContain(`JUnit results: ${junit}`)
    const xml = await readFile(junit, 'utf8')
    expect(xml).toContain('<testsuite name="Farm House › Mugs" tests="2" failures="1" errors="0"')
    expect(xml).toContain('<property name="environment" value="Local"/>')
    expect(xml).toMatch(/<testcase name="Buy a mug" classname="Farm House\.Mugs" time="[\d.]+"\/>/)
    expect(xml).toMatch(/<testcase name="Buy a cheap mug" classname="Farm House\.Mugs" time="[\d.]+">\n {6}<failure message="Failed at step 2 \(0 of 1 checks passed\)/)
    const results = JSON.parse(await readFile(json, 'utf8'))
    expect(results).toMatchObject({ suite: 'Farm House', group: 'Mugs', environment: { name: 'Local' }, total: 2, passed: 1, failed: 1, errors: 0 })
    const byName = Object.fromEntries(results.tests.map((t: { name: string }) => [t.name, t]))
    expect(byName['Buy a mug']).toMatchObject({ status: 'passed', report: null })
    expect(byName['Buy a cheap mug']).toMatchObject({ status: 'failed', failedStep: 2 })
    await access(byName['Buy a cheap mug'].report)
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

it('exits 0 when every test in a suite passes', async () => {
  const data = await mkdtemp(join(tmpdir(), 'retora-cli-'))
  try {
    await writeFile(join(data, 'suites.json'), JSON.stringify([{ id: 'farm', name: 'Farm House', groups: [] }]))
    await saveTest('mug-pass', 'Buy a mug', 'inapp', data, { suiteId: 'farm' })
    const r = await retora(['run', '--suite', 'farm house'], { data })
    expect(r.code, r.err).toBe(0)
    expect(r.out).toBe('Running 1 test in “Farm House”.\nReplaying “Buy a mug”…\nPassed (1 of 1 checks passed).\n1 of 1 passed.\n')
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

it('posts a suite run’s failures to the suite’s Slack webhook', async () => {
  const data = await mkdtemp(join(tmpdir(), 'retora-cli-'))
  const hook = await startSlackHook()
  try {
    await writeFile(join(data, 'suites.json'), JSON.stringify([{ id: 'farm', name: 'Farm House', groups: [], slack: { webhookUrl: hook.url, notifyOnPass: false } }]))
    await saveTest('mug-pass', 'Buy a mug', 'inapp', data, { suiteId: 'farm' })
    await saveTest('mug-fail', 'Buy a cheap mug', 'inapp', data, { suiteId: 'farm', expected: '£5.00' })
    const r = await retora(['run', '--suite', 'Farm House'], { data })
    expect(r.code, r.err).toBe(1)
    expect(r.out).toMatch(/\n1 of 2 passed\.\nPosted the results to Slack\.\n$/)
    expect(r.out + r.err).not.toContain('s3cr3tT0ken')
    expect(hook.posts).toHaveLength(1)
    expect(hook.posts[0].text).toMatch(/^:x: \*Farm House\*: 1 of 2 tests failed on the recorded site\.\n• \*Buy a cheap mug\* failed at step 2: .+\n {4}Report: Buy a cheap mug, <!date\^\d+\^/)

    // A passing run posts nothing; a webhook that can't be reached is reported without its address, and the exit code stays 0.
    await saveTest('mug-fail', 'Buy a cheap mug', 'inapp', data, { suiteId: 'farm' })
    expect((await retora(['run', '--suite', 'Farm House'], { data })).code).toBe(0)
    expect(hook.posts).toHaveLength(1)
    await writeFile(join(data, 'suites.json'), JSON.stringify([{ id: 'farm', name: 'Farm House', groups: [], slack: { webhookUrl: hook.url, notifyOnPass: true } }]))
    hook.answer.status = 404
    hook.answer.body = 'no_service'
    const refused = await retora(['run', '--suite', 'Farm House'], { data })
    expect(refused.code, refused.err).toBe(0)
    expect(refused.err).toBe('The Slack alert wasn’t sent. Slack refused the alert (HTTP 404: no_service).\n')
    expect(hook.posts[1].text).toBe(':white_check_mark: *Farm House*: All 2 tests passed on the recorded site.')
  } finally {
    await hook.close()
    await rm(data, { recursive: true, force: true })
  }
})

it.each([
  ['the in-app browser', 'inapp'],
  ['Chrome', 'chrome']
] as const)('serves a test’s mocked responses in %s, in a suite run against an environment', async (_browser, browser) => {
  const data = await mkdtemp(join(tmpdir(), 'retora-cli-'))
  try {
    const origin = new URL(site.url).origin
    await writeFile(join(data, 'suites.json'), JSON.stringify([{ id: 'farm', name: 'Farm House', groups: [], environments: [{ id: 'local', name: 'Local', baseUrl: origin }] }]))
    // Recorded on a site that doesn't exist: the mocks of its requests move to the environment with it.
    const recorded = 'http://shop.invalid'
    const test: TestCase = {
      id: 'mocked',
      name: 'Stock from a mocked backend',
      suiteId: 'farm',
      startUrl: `${recorded}/stock`,
      browser,
      steps: [
        { type: 'navigate', url: `${recorded}/stock`, at: 0 },
        // the page itself is mocked, and the stock it fetches: slow, and failing
        { type: 'check', selector: '#stock', expected: 'Sold out', match: 'equals', at: 0 },
        { type: 'check', selector: '#again', expected: 'Down', match: 'equals', at: 0 }
      ],
      capture: { network: false, database: null },
      createdAt: Date.now(),
      mocks: [
        {
          method: 'GET',
          url: `${recorded}/stock`,
          status: 200,
          headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body:
            '<!doctype html><p id="stock"></p><p id="again"></p><script>' +
            "fetch('/api/stock').then((r) => r.json()).then((j) => (stock.textContent = j.inStock ? 'In stock' : 'Sold out'));" +
            "fetch('/api/stock?again').then(() => (again.textContent = 'Up'), () => (again.textContent = 'Down'))</script>"
        },
        { method: 'GET', url: `${recorded}/api/stock`, status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: '{"inStock":false}', delayMs: 500 },
        { method: 'GET', url: `${recorded}/api/stock?again`, status: 200, headers: [], body: '', fail: true }
      ]
    }
    await mkdir(join(data, 'tests'), { recursive: true })
    await writeFile(join(data, 'tests', 'mocked.json'), JSON.stringify(test))
    const before = site.paths.length
    const r = await retora(['run', '--suite', 'Farm House', '--env', 'Local'], { data })
    expect(r.code, r.out + r.err).toBe(0)
    expect(r.out).toContain('Passed (2 of 2 checks passed).')
    // nothing reached the site: the page and the stock were mocked
    expect(site.paths.slice(before).filter((p) => !p.startsWith('/favicon'))).toEqual([])
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

it('exits 2 for a test that does not exist', async () => {
  const r = await retora(['run', 'Nope'])
  expect(r.code).toBe(2)
  expect(r.err).toContain('No saved test is named “Nope” or has that id.')
})

it('exits 2 for an unknown command, without opening the window', async () => {
  const r = await retora(['rnu', 'Buy a mug'])
  expect(r.code).toBe(2)
  expect(r.err).toContain('Unknown command “rnu”.')
})

it.skipIf(process.platform === 'win32')('still exits 0 when its output is read only in part', async () => {
  const r = await retora(['run', 'Buy a mug'], { pipedTo: 'head -1' })
  expect(r.err).not.toContain('EPIPE')
  expect(r.code, r.err).toBe(0)
  expect(r.out).toBe('Replaying “Buy a mug”…\n')
})
