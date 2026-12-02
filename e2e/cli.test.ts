import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { BrowserKind, TestCase } from '../src/shared/types'
import { startFixture } from '../tests/fixture'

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

async function saveTest(id: string, name: string, browser: BrowserKind, data = dataDir): Promise<void> {
  const shop = `${site.url}shop`
  const test: TestCase = {
    id,
    name,
    startUrl: shop,
    browser,
    steps: [
      { type: 'navigate', url: shop, at: 0 },
      { type: 'check', selector: '#price', expected: '£100.00', match: 'contains', at: 0 }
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
