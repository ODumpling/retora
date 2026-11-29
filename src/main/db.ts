import type { QueryConfig } from 'pg'
import type { DbConfig, DbSnapshot } from '../shared/types'

const MAX_ROWS = 200
const QUERY_TIMEOUT_MS = 15_000
/** Statements that would end the read-only transaction or turn read-only off. */
const TX_CONTROL = /^((commit|rollback|abort|end|begin|start|savepoint|release|reset)\b|set\b.*(transaction|characteristics|autocommit|read_only))/is
// Inert leading comments. MySQL runs the body of a "/*!" comment, so only its opener is dropped.
const LEADING_COMMENTS = /^(\s+|(--|#)[^\n]*\n?|\/\*!\d*|\/\*[\s\S]*?\*\/)*/

/**
 * Runs the configured queries inside a read-only transaction and returns the rows.
 * A failure is reported per query rather than thrown, so a report is always produced.
 */
export async function snapshotDatabase(cfg: DbConfig, timeoutMs = QUERY_TIMEOUT_MS): Promise<DbSnapshot[]> {
  const queries = cfg.queries.map((q) => q.trim()).filter(Boolean)
  if (queries.length === 0) return []
  let conn: Awaited<ReturnType<typeof connect>>
  try {
    conn = await connect(cfg, timeoutMs)
  } catch (err) {
    return queries.map((query) => ({ query, error: `Connection failed: ${(err as Error).message}` }))
  }
  const out: DbSnapshot[] = []
  try {
    // Read-only for the session and the transaction, so even an implicit commit stays read-only.
    if (cfg.kind === 'postgres') {
      await conn.exec('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY')
      await conn.exec('BEGIN READ ONLY')
    } else {
      await conn.exec('SET SESSION TRANSACTION READ ONLY')
      await conn.exec('START TRANSACTION READ ONLY')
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
          await conn.exec('ROLLBACK')
          await conn.exec('BEGIN READ ONLY')
        }
      }
    }
  } catch (err) {
    for (const query of queries.slice(out.length)) out.push({ query, error: (err as Error).message })
  } finally {
    await conn.exec('ROLLBACK').catch(() => undefined)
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
      /** Runs Retora's own statements. */
      exec: async (sql: string): Promise<void> => void (await client.query(sql)),
      /** Runs a user query; the extended protocol allows exactly one statement. */
      run: async (sql: string): Promise<Record<string, unknown>[]> =>
        (await client.query({ text: sql, queryMode: 'extended' } as QueryConfig)).rows ?? [],
      close: () => client.end()
    }
  }
  const mysql = await import('mysql2/promise')
  // drop URL options that enable multiple statements (an explicit false does not override them)
  const uri = new URL(cfg.connectionString)
  for (const key of [...uri.searchParams.keys()]) if (/^(multiplestatements|flags)$/i.test(key)) uri.searchParams.delete(key)
  const c = await mysql.createConnection({ uri: uri.toString(), connectTimeout: 5000 })
  // A stalled command keeps the connection busy, so on timeout drop it and later calls fail fast.
  const withDeadline = async <T>(op: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        c.destroy()
        // destroy() only half-closes the socket; drop it so a stalled server cannot hold it open
        ;(c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy()
        reject(new Error(`Query timed out after ${timeoutMs} ms`))
      }, timeoutMs)
    })
    try {
      return await Promise.race([op, expired])
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    exec: async (sql: string): Promise<void> => void (await withDeadline(c.query(sql))),
    // execute() prepares the query, which allows exactly one statement
    run: async (sql: string): Promise<Record<string, unknown>[]> => {
      const [rows] = await withDeadline(c.execute(sql))
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
    },
    close: async () => c.destroy() // the server rolls back the open transaction
  }
}
