import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Controller } from '../src/main/controller'
import { MemoryVault, missingSecrets } from '../src/main/secrets'
import { Store } from '../src/main/store'
import type { TestCase } from '../src/shared/types'

// Passwords typed in a test and its database connection string, kept in the keychain (here, in memory) and out of the test file.
let dir: string
let vault: MemoryVault
let store: Store
const login: TestCase = {
  id: Store.newId(),
  name: 'Log in',
  startUrl: 'https://example.com',
  browser: 'chrome',
  steps: [
    { type: 'navigate', url: 'https://example.com', at: 0 },
    { type: 'fill', selector: '#email', value: 'ann@example.com', at: 1 },
    { type: 'fill', selector: '#password', value: 'hunter2', secret: true, at: 2 },
    { type: 'fill', selector: '#pin', value: '4321', secret: true, at: 3 }
  ],
  capture: { network: false, database: { kind: 'postgres', connectionString: 'postgres://qa:s3cret@db/shop', queries: ['SELECT 1'] } },
  createdAt: 1,
  templates: 2
}
const file = async (id = login.id) => readFile(join(dir, 'tests', `${id}.json`), 'utf8')
const slots = async (id = login.id) => {
  const saved = JSON.parse(await file(id))
  return { password: saved.steps[2].keychain as string, pin: saved.steps[3].keychain as string, database: saved.capture.database.keychain as string }
}
const edit = (steps: TestCase['steps']) => store.editTest(login.id, { name: login.name, startUrl: login.startUrl, browser: login.browser, steps })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'retora-secrets-'))
  await mkdir(join(dir, 'tests'))
  vault = new MemoryVault()
  store = new Store(dir, vault)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('keeps passwords and the connection string in the keychain, not the file, and reads them back', async () => {
  await store.saveTest(login)
  const text = await file()
  expect(text).not.toMatch(/hunter2|4321|s3cret/)
  const saved = JSON.parse(text)
  expect(saved.steps[2]).toEqual({ type: 'fill', selector: '#password', secret: true, keychain: expect.stringMatching(/^fill-[0-9a-f]{12}$/), at: 2 })
  expect(saved.steps[1]).toEqual(login.steps[1])
  expect(saved.capture.database).toEqual({ kind: 'postgres', keychain: expect.stringMatching(/^database-[0-9a-f]{12}$/), queries: ['SELECT 1'] })
  const { password, pin, database } = await slots()
  expect(vault.entries).toEqual(
    new Map([
      [`${login.id}/${password}`, 'hunter2'],
      [`${login.id}/${pin}`, '4321'],
      [`${login.id}/${database}`, 'postgres://qa:s3cret@db/shop']
    ])
  )
  expect(await store.getTest(login.id)).toEqual(login)
  expect(await store.listTests()).toEqual([login])
  expect(missingSecrets(await store.getTest(login.id))).toEqual([])
})

it('writes nothing to the keychain when a save leaves the secrets as they were', async () => {
  await store.saveTest(login)
  const before = await slots()
  let writes = 0
  const set = vault.set.bind(vault)
  vault.set = (a, v) => (writes++, set(a, v))
  await store.renameTest(login.id, 'Sign in')
  await store.saveLastReplay(login.id, login, { ok: true, at: 5 })
  expect(writes).toBe(0)
  expect(await slots()).toEqual(before)
  expect((await store.getTest(login.id)).steps).toEqual(login.steps)
})

it('puts a changed secret under a new slot and drops the old one, and drops them all when the test is deleted', async () => {
  await store.saveTest(login)
  const before = await slots()
  await edit([login.steps[0], login.steps[1], { ...login.steps[2], value: 'correct horse' } as TestCase['steps'][number]])
  const saved = JSON.parse(await file())
  expect(saved.steps[2].keychain).not.toBe(before.password)
  expect(vault.entries.get(`${login.id}/${saved.steps[2].keychain}`)).toBe('correct horse')
  expect([...vault.entries.keys()].sort()).toEqual([`${login.id}/${saved.steps[2].keychain}`, `${login.id}/${before.database}`].sort())
  await store.deleteTest(login.id)
  expect(vault.entries.size).toBe(0)
})

it('keeps secrets with the same value in one slot, apart from a connection string that is the same text', async () => {
  const same: TestCase = {
    ...login,
    steps: [login.steps[0], login.steps[2], { ...login.steps[3], value: 'hunter2' } as TestCase['steps'][number]],
    capture: { network: false, database: { kind: 'postgres', connectionString: 'hunter2', queries: [] } }
  }
  await store.saveTest(same)
  const saved = JSON.parse(await file())
  expect(saved.steps[1].keychain).toBe(saved.steps[2].keychain)
  expect(saved.capture.database.keychain).toMatch(/^database-/)
  expect(vault.entries.size).toBe(2)
  expect(await store.getTest(login.id)).toEqual(same)
  await store.deleteTest(login.id)
  expect(vault.entries.size).toBe(0)
})

it('leaves the saved test and its secrets as they were when the keychain fails part way through a save', async () => {
  await store.saveTest(login)
  const before = new Map(vault.entries)
  const set = vault.set.bind(vault)
  let writes = 0
  vault.set = (a, v) => (++writes === 2 ? Promise.reject(new Error('locked')) : set(a, v))
  const changed = { ...login, steps: login.steps.map((s) => (s.type === 'fill' && s.secret ? { ...s, value: `${s.value}!` } : s)) }
  await expect(store.saveTest(changed)).rejects.toThrow("Couldn't save a password or connection string to the keychain: locked")
  expect(vault.entries).toEqual(before)
  expect(await store.getTest(login.id)).toEqual(login)
})

it('refuses to save a new test’s secrets in plain text when the keychain fails', async () => {
  vault.set = () => Promise.reject(new Error('locked'))
  await expect(store.saveTest(login)).rejects.toThrow("Couldn't save a password or connection string to the keychain: locked")
  await expect(file()).rejects.toThrow()
})

describe('a test saved before secrets moved to the keychain', () => {
  const { templates: _t, ...old } = login

  it('has them moved when it is opened', async () => {
    await store.saveTest({ ...login, steps: [login.steps[0]], capture: { network: false, database: null } })
    await writeFile(join(dir, 'tests', `${login.id}.json`), JSON.stringify(old))
    expect(await store.getTest(login.id)).toEqual(login)
    expect(await file()).not.toMatch(/hunter2|4321|s3cret/)
    expect(vault.entries.size).toBe(3)
    expect(await store.getTest(login.id)).toEqual(login)
  })

  it('has them moved when tests are listed, or it is saved', async () => {
    await writeFile(join(dir, 'tests', `${login.id}.json`), JSON.stringify(old))
    expect(await store.listTests()).toEqual([login])
    expect(await file()).not.toMatch(/hunter2|4321|s3cret/)

    const other = { ...old, id: Store.newId() }
    await writeFile(join(dir, 'tests', `${other.id}.json`), JSON.stringify(other))
    await store.renameTest(other.id, 'Sign in')
    expect(await file(other.id)).not.toMatch(/hunter2|4321|s3cret/)
    expect(await store.getTest(other.id)).toEqual({ ...login, id: other.id, name: 'Sign in' })
  })

  it('still opens, with them in its file, when the keychain can’t take them', async () => {
    await writeFile(join(dir, 'tests', `${login.id}.json`), JSON.stringify(old))
    vault.set = () => Promise.reject(new Error('locked'))
    expect(await store.getTest(login.id)).toEqual(login)
    expect(await file()).toContain('hunter2')
  })
})

describe('secrets this computer’s keychain doesn’t have, as in a test file from another', () => {
  beforeEach(async () => {
    await store.saveTest(login)
    vault.entries.clear()
  })

  it('opens the test with them empty, and says which are missing', async () => {
    const opened = await store.getTest(login.id)
    expect(opened.steps[2]).toEqual({ type: 'fill', selector: '#password', value: '', secret: true, at: 2 })
    expect(opened.capture.database?.connectionString).toBe('')
    expect(missingSecrets(opened)).toEqual(['the password typed in step 3', 'the password typed in step 4', 'the database connection string'])
  })

  it('keeps naming their slots through saves and edits that leave them empty, so they read back once the keychain has them', async () => {
    const saved = await slots()
    await store.renameTest(login.id, 'Sign in')
    await store.saveLastReplay(login.id, await store.getTest(login.id), { ok: false, error: 'Wrong password', at: 5 })
    const opened = await store.getTest(login.id)
    await edit(opened.steps.map((s) => ({ ...s })))
    expect(await slots()).toEqual(saved)
    vault.entries.set(`${login.id}/${saved.password}`, 'hunter2')
    vault.entries.set(`${login.id}/${saved.database}`, 'postgres://qa:s3cret@db/shop')
    const back = await store.getTest(login.id)
    expect(back.steps[2]).toEqual(login.steps[2])
    expect(back.capture.database).toEqual(login.capture.database)
    expect(missingSecrets(back)).toEqual(['the password typed in step 4'])
  })

  it('keeps naming them when the editor removes or moves steps, or a selector is updated after a backup found the element', async () => {
    const saved = await slots()
    const opened = await store.getTest(login.id)
    // the email step removed and the two password steps swapped, the PIN's selector changed
    await edit([opened.steps[0], { ...opened.steps[3], selector: '#code' } as TestCase['steps'][number], { ...opened.steps[2] }])
    const edited = JSON.parse(await file())
    expect(edited.steps.map((s: { keychain?: string }) => s.keychain)).toEqual([undefined, saved.pin, saved.password])

    const ran = await store.getTest(login.id)
    await store.saveLastReplay(login.id, ran, { ok: true, at: 5, foundBy: [{ stepIndex: 2, locator: { kind: 'role', role: 'textbox', name: 'Password' }, selector: '#pass' }] })
    await store.updateSelectors(login.id, [{ stepIndex: 2, selector: '#pass' }])
    expect(JSON.parse(await file()).steps[2]).toMatchObject({ selector: '#pass', keychain: saved.password })
  })

  it('takes a password typed again in the editor', async () => {
    const opened = await store.getTest(login.id)
    await edit(opened.steps.map((s, i) => (i === 2 ? { ...s, value: 'hunter3' } : { ...s })))
    const back = await store.getTest(login.id)
    expect(back.steps[2]).toEqual({ ...login.steps[2], value: 'hunter3' })
    expect(missingSecrets(back)).toEqual(['the password typed in step 4', 'the database connection string'])
  })

  it('refuses to replay, rather than type an empty password or connect to a default database', async () => {
    const launches: unknown[] = []
    const controller = new Controller(store, async () => (launches.push(1), Promise.reject(new Error('no browser'))), () => undefined)
    await expect(controller.replayTest(login.id)).rejects.toThrow(
      'The password typed in step 3, the password typed in step 4 and the database connection string aren’t in this computer’s keychain'
    )
    expect(launches).toEqual([])
  })
})

describe('a keychain that can’t be read, say as access to it was denied', () => {
  const message = "Couldn't read a password or connection string from the keychain: access denied"
  beforeEach(async () => {
    await store.saveTest(login)
    await store.saveTest({ ...login, id: Store.newId(), name: 'No secrets', steps: [login.steps[0]], capture: { network: false, database: null } })
    vault.get = () => Promise.reject(new Error('access denied'))
  })

  it('fails to open or change the test, rather than open it without its secrets for a save to drop', async () => {
    const entries = new Map(vault.entries)
    await expect(store.getTest(login.id)).rejects.toThrow(message)
    await expect(store.renameTest(login.id, 'Sign in')).rejects.toThrow(message)
    await expect(edit(login.steps)).rejects.toThrow(message)
    // a replay's result isn't kept for a test that can't be read
    await store.saveLastReplay(login.id, login, { ok: true, at: 5 })
    expect(vault.entries).toEqual(entries)
    expect(JSON.parse(await file())).toMatchObject({ name: 'Log in', steps: [{}, {}, { keychain: expect.any(String) }, { keychain: expect.any(String) }] })
    expect(JSON.parse(await file()).lastReplay).toBeUndefined()
  })

  it('still lists every test, that one without its secrets', async () => {
    const listed = await store.listTests()
    expect(listed.map((t) => t.name).sort()).toEqual(['Log in', 'No secrets'])
    expect(listed.find((t) => t.name === 'Log in')?.steps[2]).toEqual({ type: 'fill', selector: '#password', value: '', secret: true, at: 2 })
  })
})
