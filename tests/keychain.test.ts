import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { KeychainVault } from '../src/main/secrets'

// The real macOS Keychain or Windows Credential Manager, under a service of its own, cleaned up after.
describe.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')('the OS keychain', () => {
  it('saves, reads back, replaces and deletes a secret', async () => {
    const vault = new KeychainVault('Retora unit test')
    const account = `${randomUUID()}/fill-1`
    try {
      expect(await vault.get(account)).toBeUndefined()
      await vault.set(account, 'hunter2 – ünïcödé 🔑')
      expect(await vault.get(account)).toBe('hunter2 – ünïcödé 🔑')
      await vault.set(account, 'postgres://qa:s3cret@db:5432/shop?sslmode=require')
      expect(await vault.get(account)).toBe('postgres://qa:s3cret@db:5432/shop?sslmode=require')
    } finally {
      await vault.delete(account)
    }
    expect(await vault.get(account)).toBeUndefined()
    // deleting what isn't there is not an error
    await vault.delete(account)
  })
})
