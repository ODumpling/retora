import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import type { LastReplay, NetworkEntry, Report, Step, TestCase } from '../src/shared/types'

let dir: string
let store: Store
const test: TestCase = {
  id: Store.newId(),
  name: 'Checkout',
  startUrl: 'https://example.com',
  browser: 'chrome',
  steps: [{ type: 'navigate', url: 'https://example.com', at: 0 }],
  capture: { network: false, database: null },
  createdAt: 1
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'retora-store-'))
  store = new Store(dir, new MemoryVault())
  await store.saveTest(test)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('renames a test and keeps the rest', async () => {
  expect(await store.renameTest(test.id, '  Checkout with saved card ')).toEqual({ ...test, name: 'Checkout with saved card', templates: 2 })
  expect(await store.listTests()).toEqual([{ ...test, name: 'Checkout with saved card', templates: 2 }])
})

it('rejects an empty name', async () => {
  await expect(store.renameTest(test.id, '   ')).rejects.toThrow('Give the test a name.')
  expect((await store.getTest(test.id)).name).toBe('Checkout')
})

it('lists the environment a replay ran against, and none for older reports', async () => {
  const base = { testName: 'Checkout', source: 'replay' as const, browser: 'chrome' as const, startUrl: 'https://example.com', qaNote: '', steps: [] }
  await store.saveReport({ ...base, id: 'old', createdAt: 1 })
  await store.saveReport({ ...base, id: 'new', environment: { name: 'Staging', baseUrl: 'https://staging.example.com' }, createdAt: 2 })
  const [newer, older] = await store.listReports()
  expect(newer).toEqual({ id: 'new', testName: 'Checkout', source: 'replay', qaNote: '', environment: 'Staging', createdAt: 2, steps: 0, unmetChecks: 0, video: false, database: false })
  expect(older).not.toHaveProperty('environment')
})

describe('last replay', () => {
  const last: LastReplay = { ok: false, error: 'No element', failedStepIndex: 0, checks: { passed: 0, total: 1 }, env: 'Staging', reportId: 'r1', at: 5 }

  it('keeps the last replay with the test, through renames', async () => {
    await store.saveLastReplay(test.id, test, last)
    expect((await store.listTests())[0].lastReplay).toEqual(last)
    expect((await store.renameTest(test.id, 'Checkout 2')).lastReplay).toEqual(last)
    expect((await new Store(dir, new MemoryVault()).getTest(test.id)).lastReplay).toEqual(last)
  })

  it('drops it when the test is edited', async () => {
    await store.saveLastReplay(test.id, test, last)
    const steps: Step[] = [...test.steps, { type: 'click', selector: '#buy', at: 1 }]
    expect((await store.editTest(test.id, { name: 'Renamed', startUrl: test.startUrl, browser: test.browser, steps })).lastReplay).toBeUndefined()
    expect((await store.getTest(test.id)).lastReplay).toBeUndefined()
  })

  it('skips a result for steps or a browser the test no longer has, or a deleted test', async () => {
    const steps: Step[] = [...test.steps, { type: 'click', selector: '#buy', at: 1 }]
    await store.editTest(test.id, { name: test.name, startUrl: test.startUrl, browser: test.browser, steps })
    await store.saveLastReplay(test.id, test, last)
    expect((await store.getTest(test.id)).lastReplay).toBeUndefined()
    await store.saveLastReplay(test.id, { steps, browser: 'msedge' }, last)
    expect((await store.getTest(test.id)).lastReplay).toBeUndefined()
    // nor for the console check turned on while it ran
    await store.editTest(test.id, { name: test.name, startUrl: test.startUrl, browser: test.browser, steps, noConsoleErrors: true })
    await store.saveLastReplay(test.id, { steps, browser: test.browser }, last)
    expect((await store.getTest(test.id)).lastReplay).toBeUndefined()
    await store.saveLastReplay(test.id, { steps, browser: test.browser, noConsoleErrors: true }, last)
    expect((await store.getTest(test.id)).lastReplay).toEqual(last)
    await store.deleteTest(test.id)
    await store.saveLastReplay(test.id, { steps, browser: test.browser }, last)
    expect(await store.listTests()).toEqual([])
  })
})

it('lists what each report holds', async () => {
  const request = (startedAt: number): NetworkEntry => ({ requestId: String(startedAt), method: 'GET', url: 'https://example.com/api', resourceType: 'Fetch', requestHeaders: {}, startedAt })
  const base: Report = {
    id: Store.newId(),
    testName: 'Checkout',
    source: 'replay',
    browser: 'chrome',
    startUrl: 'https://example.com',
    qaNote: 'Total is wrong',
    steps: [
      { type: 'navigate', url: 'https://example.com', at: 1000 },
      { type: 'check', selector: '#total', expected: '$10', match: 'equals', at: 2000, result: { ok: false, expected: '$10', actual: '$12' } },
      { type: 'check', selector: '#name', expected: 'Ada', match: 'contains', at: 3000, result: { ok: true, expected: 'Ada', actual: 'Ada' } },
      { type: 'check', selector: '#tax', expected: '$1', match: 'equals', at: 4000 }
    ],
    frames: [{ at: 1000, data: '' }],
    // the second request is polling the report leaves out
    network: [request(1100), request(60000)],
    database: [{ query: 'SELECT 1', rows: [] }],
    createdAt: 2
  }
  await store.saveReport(base)
  const bare = { ...base, id: Store.newId(), steps: base.steps.slice(0, 1), frames: undefined, network: undefined, database: [{ query: 'SELECT 1', error: 'Connection failed' }], createdAt: 1 }
  await store.saveReport(bare)
  const list = await store.listReports()
  expect(list).toMatchObject([
    { id: base.id, steps: 4, unmetChecks: 1, video: true, requests: 1, database: true },
    { id: bare.id, steps: 1, unmetChecks: 0, video: false, database: false }
  ])
  expect(list[1]).not.toHaveProperty('requests')
})

it('lists a report saved before contents were stored as having no video', async () => {
  const id = Store.newId()
  await mkdir(join(dir, 'reports', id), { recursive: true })
  const old = { id, testName: 'Old', source: 'recording', browser: 'chrome', startUrl: 'https://example.com', qaNote: '', steps: [], createdAt: 1 }
  await writeFile(join(dir, 'reports', id, 'report.json'), JSON.stringify(old))
  expect(await store.listReports()).toEqual([{ id, testName: 'Old', source: 'recording', qaNote: '', createdAt: 1, steps: 0, unmetChecks: 0, video: false, database: false }])
})

describe('updating selectors after a backup found the element', () => {
  const buy = { kind: 'role' as const, role: 'button', name: 'Buy' }
  const name = { kind: 'role' as const, role: 'textbox', name: 'Name' }
  const steps: Step[] = [
    { type: 'navigate', url: 'https://example.com', at: 0 },
    { type: 'fill', selector: '#name-a', value: 'Ada', fallbacks: [name], at: 1 },
    { type: 'click', selector: '#buy-a', fallbacks: [buy], at: 2 },
    { type: 'click', selector: '#help', at: 3 }
  ]
  const ran: TestCase = { ...test, steps }

  it('rewrites only the steps a backup found, keeps their backups, and clears them from the last replay', async () => {
    await store.saveTest(ran)
    await store.saveLastReplay(test.id, ran, {
      ok: true,
      at: 5,
      foundBy: [
        { stepIndex: 1, locator: name, selector: '#name-b' },
        { stepIndex: 2, locator: buy } // from before suggested selectors were kept
      ]
    })
    const updated = await store.updateSelectors(test.id, [{ stepIndex: 1, selector: '#name-b' }])
    expect(updated.steps).toEqual([steps[0], { ...steps[1], selector: '#name-b' }, steps[2], steps[3]])
    expect(updated.lastReplay).toEqual({ ok: true, at: 5, foundBy: [{ stepIndex: 2, locator: buy }] })
    expect(await store.getTest(test.id)).toEqual(updated)
  })

  it('leaves the step a failed replay stopped at', async () => {
    await store.saveTest(ran)
    await store.saveLastReplay(test.id, ran, {
      ok: false,
      error: 'Expected text',
      failedStepIndex: 2,
      at: 5,
      foundBy: [
        { stepIndex: 1, locator: name, selector: '#name-b' },
        { stepIndex: 2, locator: buy, selector: '#buy-b' }
      ]
    })
    const updated = await store.updateSelectors(test.id, [{ stepIndex: 1, selector: '#name-b' }])
    expect(updated.steps).toEqual([steps[0], { ...steps[1], selector: '#name-b' }, steps[2], steps[3]])
    expect(updated.lastReplay?.foundBy).toEqual([{ stepIndex: 2, locator: buy, selector: '#buy-b' }])
  })

  it('refuses when the last replay has no selector to take', async () => {
    await store.saveTest(ran)
    await expect(store.updateSelectors(test.id, [{ stepIndex: 1, selector: '#name-b' }])).rejects.toThrow('No step’s selector needs updating.')
    await store.saveLastReplay(test.id, ran, { ok: true, at: 5, foundBy: [{ stepIndex: 2, locator: buy }] })
    await expect(store.updateSelectors(test.id, [])).rejects.toThrow('No step’s selector needs updating.')
    // a later replay, say from the command line, found every element by its selector
    await expect(store.updateSelectors(test.id, [{ stepIndex: 2, selector: '#buy-b' }])).rejects.toThrow('The test was replayed again since this result.')
    expect((await store.getTest(test.id)).steps).toEqual(steps)
  })

  it('refuses when another replay has run since the result on screen', async () => {
    await store.saveTest(ran)
    // shown: step 1 from an earlier replay; saved: a later one (say, from the command line) that found step 2
    await store.saveLastReplay(test.id, ran, { ok: true, at: 6, foundBy: [{ stepIndex: 2, locator: buy, selector: '#buy-b' }] })
    await expect(store.updateSelectors(test.id, [{ stepIndex: 1, selector: '#name-b' }])).rejects.toThrow('The test was replayed again since this result.')
    expect((await store.getTest(test.id)).steps).toEqual(steps)
  })
})

describe('copies of uploaded files', () => {
  const uploading = (files: Extract<Step, { type: 'upload' }>['files']): Step[] => [test.steps[0], { type: 'upload', selector: '#docs', files, at: 1 }]
  const edit = (steps: Step[]) => store.editTest(test.id, { name: test.name, startUrl: test.startUrl, browser: test.browser, steps })

  it('keeps names differing only in case apart, as macOS and Windows disks don’t', async () => {
    const content = Buffer.from('Q3 numbers')
    const lower = { name: 'report.pdf', type: 'application/pdf', size: content.length, sha256: await store.saveUpload(test.id, 'report.pdf', content) }
    await edit(uploading([lower]))
    // replaced by the same bytes under another case: the new name's copy stays, the old one goes
    const upper = { ...lower, name: 'Report.pdf', sha256: await store.saveUpload(test.id, 'Report.pdf', content) }
    await edit(uploading([upper]))
    expect((await store.readUpload(test.id, upper))?.toString()).toBe('Q3 numbers')
    expect(store.uploadPath(test.id, upper)).toMatch(/[/\\]Report\.pdf$/)
    // both in one test
    await store.saveUpload(test.id, 'report.pdf', content)
    await edit(uploading([lower, upper]))
    expect((await store.readUpload(test.id, lower))?.toString()).toBe('Q3 numbers')
    expect((await store.readUpload(test.id, upper))?.toString()).toBe('Q3 numbers')
  })

  it('copies a chosen file, and drops copies no step uses once the edit is saved or the test deleted', async () => {
    const path = join(dir, 'invoice.txt')
    await writeFile(path, 'Invoice 42')
    const chosen = await store.addUpload(test.id, path)
    expect(chosen).toEqual({ name: 'invoice.txt', type: 'text/plain', size: 10, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    await edit(uploading([chosen]))
    expect((await store.readUpload(test.id, chosen))?.toString()).toBe('Invoice 42')
    await edit([test.steps[0]])
    expect(await store.readUpload(test.id, chosen)).toBeUndefined()
    expect(await readdir(join(dir, 'files', test.id))).toEqual([])
    await store.deleteTest(test.id)
    await expect(store.addUpload(test.id, path)).rejects.toThrow()
    expect(existsSync(join(dir, 'files', test.id))).toBe(false)
  })
})
