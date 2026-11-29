import type { QueryConfig } from 'pg'
import type { DbConfig, DbSnapshot } from '../shared/types'

const MAX_ROWS = 200
const QUERY_TIMEOUT_MS = 15_000
/** Statements that would end the read-only transaction or turn read-only off. */
const TX_CONTROL = /^(commit|rollback|abort|end|begin|start|savepoint|release|reset|set\b.*(transaction|characteristics|autocommit|read_only))/is
const LEADING_COMMENTS = /^(\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/

/**
 * Runs the configured queries inside a read-only transaction and returns the rows.
 * A failure is reported per query rather than thrown, so a report is always produced.
 */
export async function snapshotDatabase(cfg: DbConfig, timeoutMs = QUERY_TIMEOUT_MS): Promise<DbSnapshot[]> {
  const queries = cfg.queries.map((q) => q.trim()).filter(Boolean)
  if (queries.length === 0) return []
  let conn: { run(sql: string): Promise<Record<string, unknown>[]>; close(): Promise<void> }
  try {
    conn = await connect(cfg, timeoutMs)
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
      if (TX_CONTROL.test(query.replace(LEADING_COMMENTS, ''))) {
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

async function connect(cfg: DbConfig, timeoutMs = QUERY_TIMEOUT_MS) {
  if (cfg.kind === 'postgres') {
    const { Client } = await import('pg')
    const client = new Client({
      connectionString: cfg.connectionString,
      connectionTimeoutMillis: 5000,
      statement_timeout: timeoutMs
    })
    await client.connect()
    return {
      // the extended protocol allows exactly one statement per query
      run: async (sql: string) => (await client.query({ text: sql, queryMode: 'extended' } as QueryConfig)).rows ?? [],
      close: () => client.end()
    }
  }
  const mysql = await import('mysql2/promise')
  // one statement per query: drop a multipleStatements flag from the URL (an explicit false does not override it)
  const uri = new URL(cfg.connectionString)
  for (const key of [...uri.searchParams.keys()]) if (/^multiplestatements$/i.test(key)) uri.searchParams.delete(key)
  const c = await mysql.createConnection({ uri: uri.toString(), connectTimeout: 5000 })
  return {
    run: async (sql: string) => {
      try {
        const [rows] = await c.query({ sql, timeout: timeoutMs })
        return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
      } catch (err) {
        // a timed-out query keeps the connection busy; drop it so later calls fail fast
        if ((err as { code?: string }).code === 'PROTOCOL_SEQUENCE_TIMEOUT') c.destroy()
        throw err
      }
    },
    close: async () => c.destroy() // the server rolls back the open transaction
  }
}
