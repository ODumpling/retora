import type { QueryConfig } from 'pg'
import { bindQuery, quotedNamesProblem, splitSql } from '../shared/queries'
import type { DbConfig, DbSnapshot } from '../shared/types'
import type { QueryRunner } from './replayer'

const MAX_ROWS = 200
const QUERY_TIMEOUT_MS = 15_000
/** Statements that would end the read-only transaction or turn read-only off. */
const TX_CONTROL = /^((commit|rollback|abort|end|begin|start|savepoint|release|reset)\b|prepare\s+transaction\b|set\b.*(transaction|characteristics|autocommit|read_only))/is

/**
 * Runs the configured queries inside a read-only transaction and returns the rows.
 * A failure is reported per query rather than thrown, so a report is always produced.
 */
export async function snapshotDatabase(cfg: DbConfig, timeoutMs = QUERY_TIMEOUT_MS): Promise<DbSnapshot[]> {
  const queries = cfg.queries.map((q) => q.trim()).filter(Boolean)
  if (queries.length === 0) return []
  let conn: Connection
  try {
    conn = await connect(cfg, timeoutMs)
  } catch (err) {
    return queries.map((query) => ({ query, error: `Connection failed: ${(err as Error).message}` }))
  }
  const out: DbSnapshot[] = []
  try {
    await beginReadOnly(conn, cfg.kind)
    for (const query of queries) {
      if (controlsTransaction(query, cfg.kind)) {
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

/**
 * Runs a database check's query in a read-only transaction, with `params` for its `$1`s or `?`s, and returns
 * its first value (first column of the first row) as the database writes it, or null when it returns no rows.
 * Throws if the query fails, or takes longer than `timeoutMs` all told.
 */
export async function queryValue(cfg: DbConfig, sql: string, params: string[] = [], timeoutMs = QUERY_TIMEOUT_MS): Promise<string | null> {
  if (!sql.trim()) throw new Error('Enter a query.')
  if (controlsTransaction(sql, cfg.kind)) throw new Error('Transaction control statements are not allowed.')
  const deadline = Date.now() + timeoutMs
  const conn = await connect(cfg, timeoutMs).catch((err: Error) => {
    throw new Error(`Connection failed: ${err.message}`)
  })
  let timer: NodeJS.Timeout | undefined
  let aborted = false
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      aborted = true
      conn.abort()
      reject(new Error(`The query took longer than ${seconds(timeoutMs)}.`))
    }, Math.max(0, deadline - Date.now()))
  })
  try {
    return await Promise.race([
      (async () => {
        try {
          await beginReadOnly(conn, cfg.kind)
          return valueText(await conn.first(sql, params))
        } catch (err) {
          throw new Error(`The query failed: ${(err as Error).message}`)
        }
      })(),
      expired
    ])
  } finally {
    clearTimeout(timer)
    // A dropped connection rolls back by itself, and can't take another statement.
    if (!aborted) await conn.exec('ROLLBACK').catch(() => undefined)
    await conn.close().catch(() => undefined)
  }
}

const seconds = (ms: number): string => (ms % 1000 === 0 ? `${ms / 1000} s` : `${(ms / 1000).toFixed(1)} s`)

/** A first value as a check compares it: undefined (no rows) as null, SQL NULL as "NULL", bytes as UTF-8. */
function valueText(v: unknown): string | null {
  if (v === undefined) return null
  if (v === null) return 'NULL'
  if (typeof v === 'string') return v
  if (v instanceof Uint8Array) return Buffer.from(v).toString('utf8')
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** Runs database checks' queries on `db`: read-only, with captured values sent as parameters. */
export function databaseQueries(db: DbConfig): QueryRunner {
  return async (query, vars, timeoutMs) => {
    const { sql, params, missing, quoted } = bindQuery(query, vars, db.kind)
    const problem = quotedNamesProblem(quoted, db.kind)
    if (problem) throw new Error(problem)
    if (missing.length) throw new Error(`No value was captured as ${missing.map((n) => `{{${n}}}`).join(', ')} before this check.`)
    return queryValue(db, sql, params, timeoutMs)
  }
}

/**
 * Whether a query would end the read-only transaction or turn read-only off; such queries aren't run. Leading
 * comments are skipped as the database reads them (Postgres nests them). MySQL runs the body of a /*! comment unless
 * its version is newer than the server's, so it's checked both ways: as if the body ran, and as if it were skipped.
 * A leading # line is skipped for either: in Postgres the query fails anyway.
 */
export function controlsTransaction(sql: string, dialect: DbConfig['kind']): boolean {
  // Each way through starts somewhere in `sql`. Visiting each start once, from a list rather than by recursion,
  // keeps stacked /*! openers from branching exponentially or running out of stack.
  const todo = [0]
  const seen = new Set<number>()
  while (todo.length) {
    const at = todo.pop()!
    if (seen.has(at)) continue
    seen.add(at)
    let rest = sql.slice(at).trimStart()
    for (;;) {
      const opener = dialect === 'mysql' ? /^\/\*M?!\d*/.exec(rest)?.[0] : undefined
      if (opener) {
        const start = sql.length - rest.length
        const end = rest.indexOf('*/', opener.length)
        todo.push(start + opener.length)
        if (end !== -1) todo.push(start + end + 2)
        break
      }
      const skip = /^#[^\n]*/.exec(rest)?.[0] ?? splitSql(rest, dialect).find((p, i) => i === 0 && p.kind === 'comment')?.text
      if (!skip) {
        if (TX_CONTROL.test(rest)) return true
        break
      }
      rest = rest.slice(skip.length).trimStart()
    }
  }
  return false
}

/** Read-only for the session and the transaction, so even an implicit commit stays read-only. */
async function beginReadOnly(conn: Connection, kind: DbConfig['kind']): Promise<void> {
  if (kind === 'postgres') {
    await conn.exec('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY')
    await conn.exec('BEGIN READ ONLY')
  } else {
    await conn.exec('SET SESSION TRANSACTION READ ONLY')
    await conn.exec('START TRANSACTION READ ONLY')
  }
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

type Connection = Awaited<ReturnType<typeof connect>>

async function connect(cfg: DbConfig, timeoutMs = QUERY_TIMEOUT_MS) {
  if (cfg.kind === 'postgres') {
    const { Client } = await import('pg')
    const client = new Client({
      connectionString: cfg.connectionString,
      connectionTimeoutMillis: Math.min(5000, timeoutMs),
      statement_timeout: timeoutMs
    })
    // A connection dropped on purpose (abort) or by the server is reported by the call that was using it.
    client.on('error', () => undefined)
    await client.connect()
    return {
      /** Runs Retora's own statements. */
      exec: async (sql: string): Promise<void> => void (await client.query(sql)),
      /** Runs a user query; the extended protocol allows exactly one statement. */
      run: async (sql: string): Promise<Record<string, unknown>[]> =>
        (await client.query({ text: sql, queryMode: 'extended' } as QueryConfig)).rows ?? [],
      /**
       * Runs a user query with parameters and returns its first row's first column as the server wrote it
       * (rows as arrays, so the column is taken by position; no type parsing), or undefined for no rows.
       */
      first: async (sql: string, values: string[]): Promise<unknown> =>
        (await client.query({ text: sql, values, rowMode: 'array', queryMode: 'extended', types: { getTypeParser: () => (v: unknown) => v } } as QueryConfig))
          .rows?.[0]?.[0],
      /** Drops the connection at once, ending a query that's taking too long. */
      abort: (): void => (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy(),
      close: () => client.end()
    }
  }
  const mysql = await import('mysql2/promise')
  // drop URL options that enable multiple statements (an explicit false does not override them)
  const uri = new URL(cfg.connectionString)
  for (const key of [...uri.searchParams.keys()]) if (/^(multiplestatements|flags)$/i.test(key)) uri.searchParams.delete(key)
  const c = await mysql.createConnection({ uri: uri.toString(), connectTimeout: Math.min(5000, timeoutMs) })
  const abort = (): void => {
    c.destroy()
    // destroy() only half-closes the socket; drop it so a stalled server cannot hold it open
    ;(c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy()
  }
  // A stalled command keeps the connection busy, so on timeout drop it and later calls fail fast.
  const withDeadline = async <T>(op: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort()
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
    /** As for Postgres: the first row's first column by position, dates and big numbers as text, or undefined for no rows. */
    first: async (sql: string, values: string[]): Promise<unknown> => {
      const [rows] = await withDeadline(c.execute({ sql, values, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true }))
      return Array.isArray(rows) ? (rows as unknown[][])[0]?.[0] : undefined
    },
    abort,
    close: async () => c.destroy() // the server rolls back the open transaction
  }
}
