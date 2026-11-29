import { describe, expect, it } from 'vitest'
import { snapshotDatabase } from '../src/main/db'
import type { DbConfig } from '../src/shared/types'

// Needs live databases; set RETORA_PG_URL / RETORA_MYSQL_URL to run.
const targets: [DbConfig['kind'], string | undefined][] = [
  ['postgres', process.env.RETORA_PG_URL],
  ['mysql', process.env.RETORA_MYSQL_URL]
]

describe.each(targets)('%s snapshot', (kind, url) => {
  it.skipIf(!url)('returns rows, blocks writes, and keeps going after a bad query', async () => {
    const setup = kind === 'postgres' ? await import('pg') : null
    if (setup) {
      const c = new setup.Client({ connectionString: url })
      await c.connect()
      await c.query('DROP TABLE IF EXISTS orders; CREATE TABLE orders (id int, customer text); INSERT INTO orders VALUES (1, $$Ada$$)')
      await c.end()
    } else {
      const mysql = await import('mysql2/promise')
      const c = await mysql.createConnection({ uri: url!, multipleStatements: true })
      await c.query("DROP TABLE IF EXISTS orders; CREATE TABLE orders (id int, customer text); INSERT INTO orders VALUES (1, 'Ada')")
      await c.end()
    }

    const out = await snapshotDatabase({
      kind,
      connectionString: url!,
      queries: ['SELECT id, customer FROM orders', "INSERT INTO orders VALUES (2, 'Eve')", 'SELECT nope FROM orders', 'SELECT count(*) AS n FROM orders', '  ']
    })
    expect(out).toHaveLength(4)
    expect(out[0].rows).toEqual([{ id: 1, customer: 'Ada' }])
    expect(out[1].error).toMatch(/read.only/i)
    expect(out[2].error).toBeTruthy()
    expect(Number(out[3].rows![0].n)).toBe(1)
  })

  it.skipIf(!url)('reports a connection failure per query', async () => {
    const bad = kind === 'postgres' ? 'postgres://x:y@127.0.0.1:1/db' : 'mysql://x:y@127.0.0.1:1/db'
    const out = await snapshotDatabase({ kind, connectionString: bad, queries: ['SELECT 1'] })
    expect(out[0].error).toMatch(/^Connection failed/)
  })
})
