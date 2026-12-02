import type { DbConfig, RunnableTest, Step, TestCase, TestStep } from '../shared/types'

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

/**
 * A secret's slot in the keychain, named in the test file in place of the value, such as `fill-3f9a1c2e` or `database-…`.
 * A changed value gets a new slot, so a save that fails part way leaves the slots the old file names as they were.
 */
type Slot = string

/** A test as written to its file: secret values are replaced by the slot that holds them. */
export type StoredStep = TestStep | (Omit<Extract<Step, { type: 'fill' }>, 'value'> & { value?: undefined; keychain: Slot })
export type StoredDb = DbConfig | (Omit<DbConfig, 'connectionString'> & { connectionString?: undefined; keychain: Slot })
export type StoredTest = Omit<TestCase, 'steps' | 'capture'> & {
  steps: StoredStep[]
  capture: { network: boolean; database: StoredDb | null }
}

/** The keychain account for a slot of a test. */
export const account = (testId: string, slot: Slot): string => `${testId}/${slot}`

/**
 * Steps and database settings opened without their secret, as this computer's keychain doesn't have it (say, a test file
 * from someone else), by the slot the file names. Saving such a step or setting as it is keeps naming the slot.
 */
const unresolved = new WeakMap<object, Slot>()

/** Marks `to`, a copy of `from` with the same secret, as missing it too. */
export function keepUnresolved(from: object, to: object): void {
  const slot = unresolved.get(from)
  if (slot) unresolved.set(to, slot)
}

/**
 * Splits a test into what its file holds and its secrets, which `slotFor` names a slot for.
 * A step or database setting whose secret wasn't in the keychain, unchanged since, keeps naming its slot.
 */
export function splitSecrets(test: TestCase, slotFor: (kind: 'fill' | 'database', value: string) => Slot): StoredTest {
  const steps = test.steps.map((step): StoredStep => {
    if (step.type !== 'fill' || !step.secret) return step
    const missing = !step.value && unresolved.get(step)
    if (!step.value && !missing) return step
    const { value, ...rest } = step
    return { ...rest, keychain: missing || slotFor('fill', value) }
  })
  const db = test.capture.database
  let database: StoredDb | null = db
  const missing = db && !db.connectionString && unresolved.get(db)
  if (db && (db.connectionString || missing)) {
    const { connectionString, ...rest } = db
    database = { ...rest, keychain: missing || slotFor('database', connectionString) }
  }
  return { ...test, steps, capture: { ...test.capture, database } }
}

/** Slots a stored test refers to, each once. */
export function slotsOf(stored: StoredTest): Slot[] {
  const slots = stored.steps.flatMap((s) => ('keychain' in s ? [s.keychain] : []))
  const db = stored.capture.database
  if (db && 'keychain' in db) slots.push(db.keychain)
  // Secrets with the same value share a slot.
  return [...new Set(slots)]
}

/** Whether a stored test still has a secret in plain text, from before secrets moved to the keychain. */
export function hasPlainSecrets(stored: StoredTest): boolean {
  return stored.steps.some((s) => s.type === 'fill' && s.secret && !!s.value) || !!stored.capture.database?.connectionString
}

/** A stored test with its secrets read back. One missing from this computer's keychain is empty, and marked as missing. */
export async function joinSecrets(stored: StoredTest, read: (slot: Slot) => Promise<string | undefined>): Promise<TestCase> {
  const steps = await Promise.all(
    stored.steps.map(async (s): Promise<TestStep> => {
      if (!('keychain' in s)) return s
      const { keychain, ...rest } = s
      const value = await read(keychain)
      const step = { ...rest, value: value ?? '' }
      if (value === undefined) unresolved.set(step, keychain)
      return step
    })
  )
  const db = stored.capture.database
  let database: DbConfig | null = null
  if (db && 'keychain' in db) {
    const { keychain, ...rest } = db
    const value = await read(keychain)
    database = { ...rest, connectionString: value ?? '' }
    if (value === undefined) unresolved.set(database, keychain)
  } else if (db) database = db
  return { ...stored, steps, capture: { ...stored.capture, database } }
}

/** What of the test was opened without its secret, as this computer's keychain doesn't have it, such as "the password typed in step 3". */
export function missingSecrets(test: TestCase | RunnableTest): string[] {
  const missing = test.steps.flatMap((s, i) => (unresolved.has(s) ? [`the password typed in step ${i + 1}`] : []))
  if (test.capture.database && unresolved.has(test.capture.database)) missing.push('the database connection string')
  return missing
}

/** The keychain couldn't be read or written. */
export class KeychainError extends Error {}
