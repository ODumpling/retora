import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/main/store'
import type { TestCase } from '../src/shared/types'

describe('suites and groups', () => {
  let dir: string
  let store: Store
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retora-suites-'))
    store = new Store(dir)
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const test = (groupId?: string): TestCase => ({
    id: Store.newId(),
    name: 'Add an egg to the basket',
    ...(groupId ? { groupId } : {}),
    startUrl: 'https://farm.example/',
    browser: 'chrome',
    steps: [{ type: 'navigate', url: 'https://farm.example/', at: 0 }],
    capture: { network: false, database: null },
    createdAt: Date.now()
  })

  it('holds groups in suites and tests in groups', async () => {
    expect(await store.listSuites()).toEqual([])
    const farm = await store.createSuite('  Farm House ')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    await store.createGroup(farm.id, 'Milk')
    expect(await store.listSuites()).toEqual([{ id: farm.id, name: 'Farm House', groups: [eggs, { id: expect.any(String), name: 'Milk' }] }])

    const t = test()
    await store.saveTest(t)
    expect((await store.moveTest(t.id, eggs.id)).groupId).toBe(eggs.id)
    expect((await store.getTest(t.id)).groupId).toBe(eggs.id)
    expect('groupId' in (await store.moveTest(t.id, null))).toBe(false)
  })

  it('rejects blank and duplicate names', async () => {
    await expect(store.createSuite(' ')).rejects.toThrow('Enter a name.')
    const farm = await store.createSuite('Farm House')
    await expect(store.createSuite('farm house')).rejects.toThrow('A suite is already called “farm house”.')
    await store.createGroup(farm.id, 'Eggs')
    await expect(store.createGroup(farm.id, 'EGGS')).rejects.toThrow('“Farm House” already has a group called “EGGS”.')
    // the same group name is fine in another suite
    await store.createGroup((await store.createSuite('Barn')).id, 'Eggs')
    await expect(store.createGroup('missing', 'Eggs')).rejects.toThrow('That suite no longer exists.')
  })

  it('keeps suites and groups that still hold tests', async () => {
    const farm = await store.createSuite('Farm House')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    const milk = await store.createGroup(farm.id, 'Milk')
    const t = test(eggs.id)
    await store.saveTest(t)

    await expect(store.deleteGroup(farm.id, eggs.id)).rejects.toThrow('“Eggs” has tests. Move or delete them first.')
    await expect(store.deleteSuite(farm.id)).rejects.toThrow('“Farm House” has tests. Move or delete them first.')
    await store.deleteGroup(farm.id, milk.id)
    expect((await store.listSuites())[0].groups).toEqual([eggs])

    await store.deleteTest(t.id)
    await store.deleteSuite(farm.id)
    expect(await store.listSuites()).toEqual([])
    await expect(store.moveTest(t.id, eggs.id)).rejects.toThrow('That group no longer exists.')
  })

  it('applies concurrent changes one after another', async () => {
    const farm = await store.createSuite('Farm House')
    await Promise.all(['Eggs', 'Milk', 'Wool', 'Hay'].map((n) => store.createGroup(farm.id, n)))
    expect((await store.listSuites())[0].groups.map((g) => g.name)).toEqual(['Eggs', 'Milk', 'Wool', 'Hay'])
  })
})
