import type { DbConfig, DbSnapshot } from '../shared/types'

const MAX_ROWS = 200
const QUERY_TIMEOUT_MS = 15_000
/** Statements that would end the read-only transaction or turn read-only off. */
const TX_CONTROL =
  /^\s*(commit|rollback|abort|end|begin|start|savepoint|release|reset|set\s+(session\s+|global\s+|local\s+)?(transaction|characteristics|autocommit|default_transaction_read_only|@@))|read_only/i

/**
 * Runs the configured queries inside a read-only transaction and returns the rows.
 * A failure is reported per query rather than thrown, so a report is always produced.
 */
export async function snapshotDatabase(cfg: DbConfig): Promise<DbSnapshot[]> {
  const queries = cfg.queries.map((q) => q.trim()).filter(Boolean)
  if (queries.length === 0) return []
  let conn: { run(sql: string): Promise<Record<string, unknown>[]>; close(): Promise<void> }
  try {
    conn = await connect(cfg)
  } catch (err) {
    return queries.map((query) => ({ query, error: `Connection failed: ${(err as Error).message}` }))
  }
  const out: DbSnapshot[] = []
  try {
    // Read-only for the session and the transaction, so even an implicit commit stays read-only.
    if (cfg.kind === 'postgres') {
      await conn.run('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY')
      await conn.run('BEGIN READ ONLY')
    } else {
      await conn.run('SET SESSION TRANSACTION READ ONLY')
      await conn.run('START TRANSACTION READ ONLY')
    }
    for (const query of queries) {
      if (TX_CONTROL.test(query)) {
        out.push({ query, error: 'Transaction control statements are not allowed.' })
        continue
      }
      try {
        out.push({ query, rows: (await conn.run(query)).slice(0, MAX_ROWS) })
      } catch (err) {
        out.push({ query, error: (err as Error).message })
        if (cfg.kind === 'postgres') {
          // a failed statement aborts the Postgres transaction; start a new one
          await conn.run('ROLLBACK')
          await conn.run('BEGIN READ ONLY')
        }
      }
    }
  } catch (err) {
    for (const query of queries.slice(out.length)) out.push({ query, error: (err as Error).message })
  } finally {
    await conn.run('ROLLBACK').catch(() => undefined)
    await conn.close().catch(() => undefined)
  }
  return out
}

export async function testDatabase(cfg: DbConfig): Promise<{ ok: boolean; error?: string }> {
  try {
    const conn = await connect(cfg)
    await conn.run('SELECT 1')
    await conn.close()
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

async function connect(cfg: DbConfig) {
  if (cfg.kind === 'postgres') {
    const { Client } = await import('pg')
    const client = new Client({
      connectionString: cfg.connectionString,
      connectionTimeoutMillis: 5000,
      statement_timeout: QUERY_TIMEOUT_MS
    })
    await client.connect()
    return {
      // the extended protocol (values: []) allows exactly one statement per query
      run: async (sql: string) => (await client.query({ text: sql, values: [] })).rows ?? [],
      close: () => client.end()
    }
  }
  const mysql = await import('mysql2/promise')
  const c = await mysql.createConnection({ uri: cfg.connectionString, connectTimeout: 5000 })
  return {
    run: async (sql: string) => {
      const [rows] = await c.query({ sql, timeout: QUERY_TIMEOUT_MS })
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
    },
    close: () => c.end()
  }
}
