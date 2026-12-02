import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { slugify, Store, SUITE_FILE } from '../src/main/store'
import type { LastReplay, TestCase } from '../src/shared/types'

let dir: string
let folder: string
let store: Store
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'retora-data-'))
  folder = join(await mkdtemp(join(tmpdir(), 'retora-repo-')), 'farm-tests')
  store = new Store(dir)
})
afterEach(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
  await rm(join(folder, '..'), { recursive: true, force: true })
})

const login = (fields: Partial<TestCase> = {}): TestCase => ({
  id: Store.newId(),
  name: 'Log in',
  startUrl: 'https://farm.example/',
  browser: 'chrome',
  steps: [
    { type: 'navigate', url: 'https://farm.example/', at: 0 },
    { type: 'fill', selector: '#email', value: 'ada@farm.example', at: 1 },
    { type: 'fill', selector: '#password', value: 'hunter2', secret: true, at: 2 }
  ],
  capture: { network: false, database: { kind: 'postgres', connectionString: 'postgres://qa:pw@db/farm', queries: ['SELECT 1'] } },
  createdAt: 1,
  ...fields
})
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
const last: LastReplay = { ok: true, checks: { passed: 0, total: 0 }, at: 5 }

describe('a suite stored in a folder', () => {
  it('moves an existing suite and its tests to the folder as readable files', async () => {
    const farm = await store.createSuite('Farm House')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: 'https://staging.farm.example' })
    const inSuite = login({ suiteId: farm.id })
    const inGroup = login({ name: 'Add an egg!', suiteId: farm.id, groupId: eggs.id, createdAt: 2 })
    const legacy = login({ name: 'Old egg', groupId: eggs.id, createdAt: 3 }) // saved before suite-only tests: group id only
    const elsewhere = login({ name: 'Elsewhere', createdAt: 4 })
    for (const t of [inSuite, inGroup, legacy, elsewhere]) await store.saveTest(t)
    await store.saveLastReplay(inSuite.id, inSuite, last)

    const moved = await store.storeSuiteInFolder(farm.id, folder)
    expect(moved).toMatchObject({ id: farm.id, name: 'Farm House', folder, groups: [eggs] })
    expect(moved).not.toHaveProperty('folderMissing')

    // One settings file, one readable file per test, named after it.
    expect(await json(join(folder, SUITE_FILE))).toEqual({
      id: farm.id,
      name: 'Farm House',
      groups: [eggs],
      environments: [{ id: expect.any(String), name: 'Staging', baseUrl: 'https://staging.farm.example' }]
    })
    expect((await readdir(join(folder, 'tests'))).sort()).toEqual(['add-an-egg.json', 'log-in.json', 'old-egg.json'])
    // Only the test outside the suite stays in the data folder.
    expect(await readdir(join(dir, 'tests'))).toEqual([`${elsewhere.id}.json`])

    // Secrets and the last replay stay on this computer; the app sees the whole test.
    const file = await json(join(folder, 'tests', 'log-in.json'))
    expect(file).not.toHaveProperty('lastReplay')
    expect(file).not.toHaveProperty('suiteId')
    expect(file.steps[2]).toEqual({ type: 'fill', selector: '#password', value: '', secret: true, at: 2 })
    expect(file.steps[1].value).toBe('ada@farm.example')
    expect(file.capture.database).toEqual({ kind: 'postgres', connectionString: '', queries: ['SELECT 1'] })
    expect(JSON.stringify(await readdir(folder, { recursive: true }))).not.toContain('hunter2')
    expect(await store.getTest(inSuite.id)).toEqual({ ...inSuite, lastReplay: last })
    expect(await store.getTest(legacy.id)).toEqual({ ...legacy, suiteId: farm.id })
    expect((await store.listTests()).map((t) => t.name)).toEqual(['Elsewhere', 'Old egg', 'Add an egg!', 'Log in'])
    expect(await store.listSuites()).toEqual([moved])
  })

  it('keeps suite and test changes in the folder', async () => {
    const farm = await store.createSuite('Farm House')
    await store.storeSuiteInFolder(farm.id, folder)
    const eggs = await store.createGroup(farm.id, 'Eggs')
    expect((await json(join(folder, SUITE_FILE))).groups).toEqual([eggs])
    expect(JSON.stringify(await json(join(dir, 'suites.json')))).not.toContain('Eggs')

    // New and moved tests go to the folder; moving out brings them back.
    const t = login()
    await store.saveTest(t)
    await store.moveTest(t.id, { suiteId: farm.id, groupId: eggs.id })
    expect(await readdir(join(dir, 'tests'))).toEqual([])
    expect(await json(join(folder, 'tests', 'log-in.json'))).toMatchObject({ id: t.id, groupId: eggs.id })

    // Renaming renames the file; a name already taken gets a number.
    await store.saveTest(login({ name: 'Log in', suiteId: farm.id, createdAt: 2 }))
    expect((await readdir(join(folder, 'tests'))).sort()).toEqual(['log-in-2.json', 'log-in.json'])
    await store.renameTest(t.id, 'Log in with email')
    expect((await readdir(join(folder, 'tests'))).sort()).toEqual(['log-in-2.json', 'log-in-with-email.json'])

    // Editing keeps the password if it's unchanged and drops the last replay.
    await store.saveLastReplay(t.id, await store.getTest(t.id), last)
    const before = await store.getTest(t.id)
    const edited = await store.editTest(t.id, { name: before.name, startUrl: before.startUrl, browser: before.browser, steps: before.steps })
    expect(edited.lastReplay).toBeUndefined()
    expect((await store.getTest(t.id)).steps[2]).toMatchObject({ value: 'hunter2' })

    const back = await store.moveTest(t.id, null)
    expect(back).toEqual({ ...login({ id: t.id, name: 'Log in with email' }) })
    expect(await readdir(join(folder, 'tests'))).toEqual(['log-in-2.json'])
    expect(await readdir(join(dir, 'local'))).not.toContain(`${t.id}.json`) // the sidecar went with it
  })

  it('shows changes made outside Retora, such as a git pull', async () => {
    const farm = await store.createSuite('Farm House')
    await store.storeSuiteInFolder(farm.id, folder)
    let changes = 0
    await store.watchFolders(() => changes++)
    await new Promise((r) => setTimeout(r, 300)) // macOS drops events right after a watch starts

    // tests/ appears with the first pulled test, after watching started.
    const pulled = { ...login({ name: 'Pulled' }), steps: [{ type: 'navigate', url: 'https://farm.example/', at: 0 }] }
    await mkdir(join(folder, 'tests'))
    await expect.poll(() => changes).toBeGreaterThan(0)
    changes = 0
    await writeFile(join(folder, 'tests', 'pulled.json'), JSON.stringify(pulled))
    await expect.poll(() => changes).toBeGreaterThan(0)
    expect(await store.listTests()).toEqual([{ ...pulled, suiteId: farm.id }])

    const file = await json(join(folder, SUITE_FILE))
    await writeFile(join(folder, SUITE_FILE), JSON.stringify({ ...file, name: 'Farm', groups: [{ id: 'g1', name: 'Milk' }] }))
    expect(await store.listSuites()).toMatchObject([{ id: farm.id, name: 'Farm', groups: [{ id: 'g1', name: 'Milk' }], folder }])

    // Files that can't be read (mid merge conflict) are skipped, not fatal.
    await writeFile(join(folder, 'tests', 'broken.json'), '<<<<<<< HEAD\n{')
    expect(await store.listTests()).toHaveLength(1)
  })

  it('opens a suite folder from elsewhere, such as a clone', async () => {
    const farm = await store.createSuite('Farm House')
    const t = login({ suiteId: farm.id })
    await store.saveTest(t)
    await store.storeSuiteInFolder(farm.id, folder)

    // Another computer: no passwords here, so the password step is blank.
    const other = new Store(await mkdtemp(join(tmpdir(), 'retora-data-')))
    expect(await other.openSuiteFolder(folder)).toMatchObject({ id: farm.id, name: 'Farm House', folder })
    expect((await other.getTest(t.id)).steps[2]).toMatchObject({ value: '' })
    await expect(other.openSuiteFolder(folder)).rejects.toThrow('“Farm House” is already open.')
    await expect(other.openSuiteFolder(join(folder, 'tests'))).rejects.toThrow('That folder doesn’t hold a suite')
    await expect(store.storeSuiteInFolder((await store.createSuite('Barn')).id, folder)).rejects.toThrow('Another suite is stored in that folder.')
  })

  it('marks a suite whose folder is gone, and lets it be deleted', async () => {
    const farm = await store.createSuite('Farm House')
    await store.storeSuiteInFolder(farm.id, folder)
    await rm(folder, { recursive: true })
    expect(await store.listSuites()).toEqual([{ id: farm.id, name: 'Farm House', groups: [], environments: [], folder, folderMissing: true }])
    await expect(store.createGroup(farm.id, 'Eggs')).rejects.toThrow('Can’t find the folder of “Farm House”')
    await store.deleteSuite(farm.id)
    expect(await store.listSuites()).toEqual([])
  })

  it('deletes an empty folder suite’s settings file but nothing else', async () => {
    const farm = await store.createSuite('Farm House')
    await store.storeSuiteInFolder(farm.id, folder)
    await writeFile(join(folder, 'README.md'), 'hi')
    const t = login({ suiteId: farm.id })
    await store.saveTest(t)
    await expect(store.deleteSuite(farm.id)).rejects.toThrow('has tests')
    await store.deleteTest(t.id)
    await store.deleteSuite(farm.id)
    expect(await readdir(folder)).toEqual(['README.md'])
  })

  it('refuses a folder that already holds a suite', async () => {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, SUITE_FILE), '{}')
    const farm = await store.createSuite('Farm House')
    await expect(store.storeSuiteInFolder(farm.id, folder)).rejects.toThrow('That folder already holds a suite.')
    expect(await store.listSuites()).toEqual([farm])
  })
})

it('names test files after the test', () => {
  expect(slugify('Add an égg to the basket!')).toBe('add-an-egg-to-the-basket')
  expect(slugify('???')).toBe('test')
})
