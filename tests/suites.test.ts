import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import type { TestCase } from '../src/shared/types'

describe('suites and groups', () => {
  let dir: string
  let store: Store
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retora-suites-'))
    store = new Store(dir, new MemoryVault())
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
    expect(await store.listSuites()).toEqual([
      { id: farm.id, name: 'Farm House', groups: [eggs, { id: expect.any(String), name: 'Milk' }], environments: [] }
    ])

    const t = test()
    await store.saveTest(t)
    expect(await store.moveTest(t.id, { suiteId: farm.id, groupId: eggs.id })).toMatchObject({ suiteId: farm.id, groupId: eggs.id })
    expect(await store.getTest(t.id)).toMatchObject({ suiteId: farm.id, groupId: eggs.id })
    // in the suite itself, without a group
    const inSuite = await store.moveTest(t.id, { suiteId: farm.id })
    expect(inSuite.suiteId).toBe(farm.id)
    expect('groupId' in inSuite).toBe(false)
    const out = await store.moveTest(t.id, null)
    expect('suiteId' in out || 'groupId' in out).toBe(false)
  })

  it('refuses a place that no longer exists', async () => {
    const farm = await store.createSuite('Farm House')
    const barn = await store.createSuite('Barn')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    const t = test()
    await store.saveTest(t)
    await expect(store.moveTest(t.id, { suiteId: 'gone' })).rejects.toThrow('That suite no longer exists.')
    // a group must be in the suite named with it
    await expect(store.moveTest(t.id, { suiteId: barn.id, groupId: eggs.id })).rejects.toThrow('That group no longer exists.')
  })

  it('keeps a suite that holds tests outside its groups', async () => {
    const farm = await store.createSuite('Farm House')
    const t = test()
    await store.saveTest(t)
    await store.moveTest(t.id, { suiteId: farm.id })
    await expect(store.deleteSuite(farm.id)).rejects.toThrow('“Farm House” has tests. Move or delete them first.')
    await store.moveTest(t.id, null)
    await store.deleteSuite(farm.id)
    expect(await store.listSuites()).toEqual([])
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
    await expect(store.moveTest(t.id, { suiteId: farm.id, groupId: eggs.id })).rejects.toThrow('That suite no longer exists.')
  })

  it('applies concurrent changes one after another', async () => {
    const farm = await store.createSuite('Farm House')
    await Promise.all(['Eggs', 'Milk', 'Wool', 'Hay'].map((n) => store.createGroup(farm.id, n)))
    expect((await store.listSuites())[0].groups.map((g) => g.name)).toEqual(['Eggs', 'Milk', 'Wool', 'Hay'])
  })

  it('keeps environments for each suite', async () => {
    const farm = await store.createSuite('Farm House')
    const staging = await store.createEnvironment(farm.id, { name: ' Staging ', baseUrl: 'staging.farm.example/' })
    expect(staging).toEqual({ id: expect.any(String), name: 'Staging', baseUrl: 'https://staging.farm.example' })
    await store.createEnvironment(farm.id, { name: 'Local', baseUrl: 'localhost:3000' })
    expect((await store.listSuites())[0].environments!.map((e) => e.baseUrl)).toEqual(['https://staging.farm.example', 'http://localhost:3000'])

    await expect(store.createEnvironment(farm.id, { name: 'staging', baseUrl: 'x.example' })).rejects.toThrow(
      '“Farm House” already has an environment called “staging”.'
    )
    await expect(store.createEnvironment(farm.id, { name: 'Prod', baseUrl: 'https://farm.example/eggs' })).rejects.toThrow(
      'Enter just the site’s address, such as https://farm.example.'
    )
    await expect(store.createEnvironment(farm.id, { name: 'Prod', baseUrl: ' ' })).rejects.toThrow('Enter the environment’s address.')
    await expect(store.createEnvironment('missing', { name: 'Prod', baseUrl: 'farm.example' })).rejects.toThrow('That suite no longer exists.')

    // renaming to its own name is fine; taking another's isn't
    expect(await store.updateEnvironment(farm.id, staging.id, { name: 'Staging', baseUrl: 'https://stage.farm.example' })).toEqual({
      ...staging,
      baseUrl: 'https://stage.farm.example'
    })
    await expect(store.updateEnvironment(farm.id, staging.id, { name: 'local', baseUrl: 'x.example' })).rejects.toThrow('already has an environment')

    await store.deleteEnvironment(farm.id, staging.id)
    expect((await store.listSuites())[0].environments!.map((e) => e.name)).toEqual(['Local'])
  })

  it('keeps variables for each suite, with a value per environment', async () => {
    const farm = await store.createSuite('Farm House')
    const staging = await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: 'staging.farm.example' })
    const local = await store.createEnvironment(farm.id, { name: 'Local', baseUrl: 'localhost:3000' })
    const email = await store.createVariable(farm.id, {
      name: ' email ',
      value: 'qa@farm.example',
      byEnv: { [staging.id]: 'qa@staging.farm.example', [local.id]: '', gone: 'x' }
    })
    // blank and unknown environments are dropped
    expect(email).toEqual({ id: expect.any(String), name: 'email', value: 'qa@farm.example', byEnv: { [staging.id]: 'qa@staging.farm.example' } })
    expect((await store.listSuites())[0].variables).toEqual([email])

    await expect(store.createVariable(farm.id, { name: '1st', value: '' })).rejects.toThrow('Name the variable with letters')
    await expect(store.createVariable('missing', { name: 'x', value: '' })).rejects.toThrow('That suite no longer exists.')
    // exported scripts read RETORA_VAR_EMAIL for both
    await expect(store.createVariable(farm.id, { name: 'EMAIL', value: '' })).rejects.toThrow('“Farm House” already has a variable called {{email}}.')
    await store.createVariable(farm.id, { name: 'login-name', value: 'ada' })
    await expect(store.createVariable(farm.id, { name: 'login_name', value: '' })).rejects.toThrow('already has a variable called {{login-name}}')

    expect(await store.updateVariable(farm.id, email.id, { name: 'email', value: 'ada@farm.example', byEnv: { [local.id]: 'dev@localhost' } })).toEqual({
      ...email,
      value: 'ada@farm.example',
      byEnv: { [local.id]: 'dev@localhost' }
    })
    await expect(store.updateVariable(farm.id, email.id, { name: 'login_name', value: '' })).rejects.toThrow('already has a variable')
    await expect(store.updateVariable(farm.id, 'gone', { name: 'x', value: '' })).rejects.toThrow('That variable no longer exists.')

    // deleting an environment drops its values
    await store.deleteEnvironment(farm.id, local.id)
    expect((await store.listSuites())[0].variables![0].byEnv).toEqual({})

    await store.deleteVariable(farm.id, email.id)
    expect((await store.listSuites())[0].variables!.map((v) => v.name)).toEqual(['login-name'])
  })

  it('keeps how many of a suite’s tests run at once', async () => {
    const farm = await store.createSuite('Farm House')
    expect(farm.parallel).toBeUndefined() // runs one at a time
    expect(await store.setSuiteParallel(farm.id, 4)).toMatchObject({ id: farm.id, parallel: 4 })
    expect((await store.listSuites())[0].parallel).toBe(4)
    for (const n of [0, 9, 2.5, NaN]) await expect(store.setSuiteParallel(farm.id, n)).rejects.toThrow('Run from 1 to 8 tests at once.')
    await expect(store.setSuiteParallel('missing', 2)).rejects.toThrow('That suite no longer exists.')
    expect((await store.listSuites())[0].parallel).toBe(4)
  })

  it('reads suites saved before environments existed', async () => {
    await writeFile(join(dir, 'suites.json'), JSON.stringify([{ id: 'old', name: 'Barn', groups: [] }]))
    const env = await store.createEnvironment('old', { name: 'Staging', baseUrl: 'staging.barn.example' })
    expect((await store.listSuites())[0].environments).toEqual([env])
  })

  it('keeps whether a suite retries failed steps, off until turned on', async () => {
    const farm = await store.createSuite('Farm House')
    expect(farm.retryFailedSteps).toBeUndefined()
    expect(await store.setRetryFailedSteps(farm.id, true)).toMatchObject({ retryFailedSteps: true })
    expect((await new Store(dir, new MemoryVault()).listSuites())[0]).toMatchObject({ retryFailedSteps: true })
    await store.setRetryFailedSteps(farm.id, false)
    expect((await store.listSuites())[0]).toMatchObject({ retryFailedSteps: false })
    await expect(store.setRetryFailedSteps('gone', true)).rejects.toThrow('That suite no longer exists.')
  })
})
