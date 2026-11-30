import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/main/store'
import type { LastReplay, Step, TestCase } from '../src/shared/types'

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
  store = new Store(dir)
  await store.saveTest(test)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('renames a test and keeps the rest', async () => {
  expect(await store.renameTest(test.id, '  Checkout with saved card ')).toEqual({ ...test, name: 'Checkout with saved card' })
  expect(await store.listTests()).toEqual([{ ...test, name: 'Checkout with saved card' }])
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
  expect(newer).toEqual({ id: 'new', testName: 'Checkout', source: 'replay', qaNote: '', environment: 'Staging', createdAt: 2 })
  expect(older).not.toHaveProperty('environment')
})

describe('last replay', () => {
  const last: LastReplay = { ok: false, error: 'No element', failedStepIndex: 0, checks: { passed: 0, total: 1 }, env: 'Staging', reportId: 'r1', at: 5 }

  it('keeps the last replay with the test, through renames', async () => {
    await store.saveLastReplay(test.id, test, last)
    expect((await store.listTests())[0].lastReplay).toEqual(last)
    expect((await store.renameTest(test.id, 'Checkout 2')).lastReplay).toEqual(last)
    expect((await new Store(dir).getTest(test.id)).lastReplay).toEqual(last)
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
    await store.deleteTest(test.id)
    await store.saveLastReplay(test.id, { steps, browser: test.browser }, last)
    expect(await store.listTests()).toEqual([])
  })
})
