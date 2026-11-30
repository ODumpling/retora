import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/main/store'
import type { TestCase } from '../src/shared/types'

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
