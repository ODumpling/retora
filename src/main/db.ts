import type { DbConfig, DbSnapshot } from '../shared/types'

const MAX_ROWS = 200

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
    await conn.run(cfg.kind === 'postgres' ? 'BEGIN READ ONLY' : 'START TRANSACTION READ ONLY')
    for (const query of queries) {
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
    const client = new Client({ connectionString: cfg.connectionString, connectionTimeoutMillis: 5000 })
    await client.connect()
    return {
      run: async (sql: string) => (await client.query(sql)).rows ?? [],
      close: () => client.end()
    }
  }
  const mysql = await import('mysql2/promise')
  const c = await mysql.createConnection({ uri: cfg.connectionString, connectTimeout: 5000 })
  return {
    run: async (sql: string) => {
      const [rows] = await c.query(sql)
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
    },
    close: () => c.end()
  }
}
