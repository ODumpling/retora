import type { DbConfig, Step, TestCase } from '../shared/types'

/** Where a test's passwords and connection string live, out of its file: the OS keychain, or memory in tests. */
export interface SecretVault {
  /** The value, or undefined if there is none. */
  get(account: string): Promise<string | undefined>
  set(account: string, value: string): Promise<void>
  delete(account: string): Promise<void>
}

/** The macOS Keychain or Windows Credential Manager, under the service "Retora" (another for e2e tests). */
export class KeychainVault implements SecretVault {
  constructor(private service = 'Retora') {}

  private async entry(account: string) {
    const { AsyncEntry } = await import('@napi-rs/keyring')
    return new AsyncEntry(this.service, account)
  }

  async get(account: string): Promise<string | undefined> {
    return (await (await this.entry(account)).getPassword()) ?? undefined
  }

  async set(account: string, value: string): Promise<void> {
    await (await this.entry(account)).setPassword(value)
  }

  async delete(account: string): Promise<void> {
    await (await this.entry(account)).deletePassword()
  }
}

export class MemoryVault implements SecretVault {
  readonly entries = new Map<string, string>()

  async get(account: string): Promise<string | undefined> {
    return this.entries.get(account)
  }

  async set(account: string, value: string): Promise<void> {
    this.entries.set(account, value)
  }

  async delete(account: string): Promise<void> {
    this.entries.delete(account)
  }
}

/** A secret's slot in the keychain, named in the test file in place of the value: `fill-1`, `fill-2`… or `database`. */
type Slot = string

/** A test as written to its file: secret values are replaced by the slot that holds them. */
export type StoredStep = Step | (Omit<Extract<Step, { type: 'fill' }>, 'value'> & { value?: undefined; keychain: Slot })
export type StoredDb = DbConfig | (Omit<DbConfig, 'connectionString'> & { connectionString?: undefined; keychain: Slot })
export type StoredTest = Omit<TestCase, 'steps' | 'capture'> & {
  steps: StoredStep[]
  capture: { network: boolean; database: StoredDb | null }
}

/** The keychain account for a slot of a test. */
export const account = (testId: string, slot: Slot): string => `${testId}/${slot}`

/** Splits a test into what its file holds and the secrets that go to the keychain, by slot. */
export function splitSecrets(test: TestCase): { stored: StoredTest; secrets: Map<Slot, string> } {
  const secrets = new Map<Slot, string>()
  const steps = test.steps.map((step): StoredStep => {
    if (step.type !== 'fill' || !step.secret || !step.value) return step
    const slot = `fill-${secrets.size + 1}`
    secrets.set(slot, step.value)
    const { value: _value, ...rest } = step
    return { ...rest, keychain: slot }
  })
  const db = test.capture.database
  let database: StoredDb | null = db
  if (db?.connectionString) {
    secrets.set('database', db.connectionString)
    const { connectionString: _cs, ...rest } = db
    database = { ...rest, keychain: 'database' }
  }
  return { stored: { ...test, steps, capture: { ...test.capture, database } }, secrets }
}

/** Slots a stored test refers to. */
export function slotsOf(stored: StoredTest): Slot[] {
  const slots = stored.steps.flatMap((s) => ('keychain' in s ? [s.keychain] : []))
  const db = stored.capture.database
  if (db && 'keychain' in db) slots.push(db.keychain)
  return slots
}

/** Whether a stored test still has a secret in plain text, from before secrets moved to the keychain. */
export function hasPlainSecrets(stored: StoredTest): boolean {
  return stored.steps.some((s) => s.type === 'fill' && s.secret && !!s.value) || !!stored.capture.database?.connectionString
}

/** A stored test with its secrets read back. One missing from this computer's keychain (say, a test file from someone else) is empty. */
export async function joinSecrets(stored: StoredTest, read: (slot: Slot) => Promise<string | undefined>): Promise<TestCase> {
  const steps = await Promise.all(
    stored.steps.map(async (s): Promise<Step> => {
      if (!('keychain' in s)) return s
      const { keychain, ...rest } = s
      return { ...rest, value: (await read(keychain)) ?? '' }
    })
  )
  const db = stored.capture.database
  let database: DbConfig | null = null
  if (db && 'keychain' in db) {
    const { keychain, ...rest } = db
    database = { ...rest, connectionString: (await read(keychain)) ?? '' }
  } else if (db) database = db
  return { ...stored, steps, capture: { ...stored.capture, database } }
}
