import { describe, expect, it } from 'vitest'
import { databaseQueries, queryValue, snapshotDatabase } from '../src/main/db'
import type { DbConfig } from '../src/shared/types'

// Needs live databases; set RETORA_PG_URL / RETORA_MYSQL_URL to run.
const targets: [DbConfig['kind'], string | undefined][] = [
  ['postgres', process.env.RETORA_PG_URL],
  ['mysql', process.env.RETORA_MYSQL_URL]
]

/** Runs statements to set a test up, outside Retora's read-only connection. */
async function setUp(kind: DbConfig['kind'], url: string, sql: string): Promise<void> {
  if (kind === 'postgres') {
    const { Client } = await import('pg')
    const c = new Client({ connectionString: url })
    await c.connect()
    // A server that shares one session among its connections (PGlite’s, say) would still be read-only from a check.
    await c.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE')
    await c.query(sql)
    await c.end()
  } else {
    const mysql = await import('mysql2/promise')
    const c = await mysql.createConnection({ uri: url, multipleStatements: true })
    await c.query(sql)
    await c.end()
  }
}

describe.each(targets)('%s database check query', (kind, url) => {
  it.skipIf(!url)('returns the first value as the database writes it, binds values safely and stays read-only', async () => {
    const table = `retora_check_${Date.now()}`
    const cfg: DbConfig = { kind, connectionString: url!, queries: [] }
    const run = (query: string, vars: Record<string, string> = {}): Promise<string | null> => databaseQueries(cfg)(query, vars, 5000)
    await setUp(kind, url!, `CREATE TABLE ${table} (id int, status text, paid_at date, total decimal(6,2)); INSERT INTO ${table} VALUES (7, 'paid', '2026-12-02', 10.5), (8, 'pending', NULL, 3)`)
    try {
      expect(await run(`SELECT status, id FROM ${table} WHERE id = {{orderId}}`, { orderId: '7' })).toBe('paid')
      expect(await run(`SELECT status FROM ${table} WHERE status = '{{s}}' -- {{nothing}}`, { s: 'pending' })).toBe('pending')
      // dates, decimals and counts as the database writes them; NULL as "NULL"
      expect(await run(`SELECT paid_at FROM ${table} WHERE id = 7`)).toBe('2026-12-02')
      expect(await run(`SELECT total FROM ${table} WHERE id = 7`)).toBe('10.50')
      expect(await run(`SELECT count(*) FROM ${table}`)).toBe('2')
      expect(await run(`SELECT paid_at FROM ${table} WHERE id = 8`)).toBe('NULL')
      // the first column by position, whatever the columns are called
      const q = kind === 'postgres' ? `SELECT 'x' AS "2", 'y' AS "1", 'z' AS "2"` : 'SELECT \'x\' AS `2`, \'y\' AS `1`, \'z\' AS `2`'
      expect(await run(q)).toBe('x')
      // no rows, and a value that would change the query if pasted in, return nothing
      expect(await run(`SELECT status FROM ${table} WHERE id = 9`)).toBeNull()
      expect(await run(`SELECT status FROM ${table} WHERE status = {{s}}`, { s: "x' OR '1'='1" })).toBeNull()
      await expect(run(`DELETE FROM ${table}`)).rejects.toThrow(/^The query failed: .*read.only/i)
      await expect(run('COMMIT')).rejects.toThrow('not allowed')
      await expect(run(`SELECT nope FROM ${table}`)).rejects.toThrow(/^The query failed: /)
      await expect(run(`SELECT status FROM ${table} WHERE note LIKE '%{{s}}%'`, { s: 'a' })).rejects.toThrow('outside quotes')
      // and the way the message suggests joining text to a value works
      const like = kind === 'postgres' ? "'%' || {{s}} || '%'" : "CONCAT('%', {{s}}, '%')"
      expect(await run(`SELECT status FROM ${table} WHERE status LIKE ${like}`, { s: 'ai' })).toBe('paid')
      expect(await run(`SELECT count(*) FROM ${table}`)).toBe('2')
    } finally {
      await setUp(kind, url!, `DROP TABLE IF EXISTS ${table}`)
    }
  })

  it.skipIf(!url)('gives up on a slow query when its time is up', async () => {
    const started = Date.now()
    const sleep = kind === 'postgres' ? 'SELECT pg_sleep(5)' : 'SELECT SLEEP(5)'
    await expect(queryValue({ kind, connectionString: url!, queries: [] }, sleep, [], 500)).rejects.toThrow(/0\.5 s|statement timeout/)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it.skipIf(!url)('says when it can’t connect', async () => {
    const bad = kind === 'postgres' ? 'postgres://x:y@127.0.0.1:1/db' : 'mysql://x:y@127.0.0.1:1/db'
    await expect(queryValue({ kind, connectionString: bad, queries: [] }, 'SELECT 1')).rejects.toThrow(/^Connection failed/)
  })
})

describe.each(targets)('%s snapshot', (kind, url) => {
  it.skipIf(!url)('returns rows, blocks writes, and keeps going after a bad query', async () => {
    const table = `retora_test_${Date.now()}`
    const exec = async (sql: string): Promise<void> => {
      if (kind === 'postgres') {
        const { Client } = await import('pg')
        const c = new Client({ connectionString: url })
        await c.connect()
        await c.query(sql)
        await c.end()
      } else {
        const mysql = await import('mysql2/promise')
        const c = await mysql.createConnection({ uri: url!, multipleStatements: true })
        await c.query(sql)
        await c.end()
      }
    }
    const drop = (): Promise<void> => exec(`DROP TABLE IF EXISTS ${table}`)
    await exec(`CREATE TABLE ${table} (id int, customer text); INSERT INTO ${table} VALUES (1, 'Ada')`)

    const out = await snapshotDatabase({
      kind,
      connectionString: url!,
      queries: [
        `SELECT id, customer FROM ${table}`,
        `INSERT INTO ${table} VALUES (2, 'Eve')`,
        'SELECT nope FROM nowhere',
        'COMMIT',
        `DROP TABLE ${table}`,
        `SELECT count(*) AS n FROM ${table}`,
        '  '
      ]
    })
    expect(out).toHaveLength(6)
    expect(out[0].rows).toEqual([{ id: 1, customer: 'Ada' }])
    expect(out[1].error).toMatch(/read.only/i)
    expect(out[2].error).toBeTruthy()
    expect(out[3].error).toMatch(/not allowed/)
    expect(out[4].error).toMatch(/read.only/i)
    expect(Number(out[5].rows![0].n)).toBe(1)

    const tricky = await snapshotDatabase({
      kind,
      connectionString: kind === 'mysql' ? `${url}?multipleStatements=true&flags=MULTI_STATEMENTS` : url!,
      queries: [
        `SELECT 1 AS one; COMMIT; DROP TABLE ${table}`,
        '/* hi */ COMMIT',
        '/*! COMMIT */',
        '# c\nCOMMIT',
        'SELECT 1 AS read_only',
        'SELECT 1 AS ending'
      ]
    })
    expect(tricky[0].error).toBeTruthy()
    expect(tricky[1].error).toMatch(/not allowed/)
    expect(tricky[2].error).toMatch(/not allowed/)
    expect(tricky[3].error).toMatch(/not allowed/)
    expect(tricky[4].rows).toEqual([{ read_only: 1 }])
    expect(tricky[5].rows).toEqual([{ ending: 1 }])
    expect(Number((await snapshotDatabase({ kind, connectionString: url!, queries: [`SELECT count(*) AS n FROM ${table}`] }))[0].rows![0].n)).toBe(1)
    await drop()
  })

  it.skipIf(!url)('times out a slow query and still answers the rest', async () => {
    const started = Date.now()
    const out = await snapshotDatabase(
      { kind, connectionString: url!, queries: [kind === 'postgres' ? 'SELECT pg_sleep(5)' : 'SELECT SLEEP(5)', 'SELECT 1 AS one'] },
      500
    )
    expect(Date.now() - started).toBeLessThan(3000)
    expect(out[0].error).toBeTruthy()
    expect(out[1].rows ?? out[1].error).toBeTruthy()
  })

  it.skipIf(!url)('reports a connection failure per query', async () => {
    const bad = kind === 'postgres' ? 'postgres://x:y@127.0.0.1:1/db' : 'mysql://x:y@127.0.0.1:1/db'
    const out = await snapshotDatabase({ kind, connectionString: bad, queries: ['SELECT 1'] })
    expect(out[0].error).toMatch(/^Connection failed/)
  })
})
