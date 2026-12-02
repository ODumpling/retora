import { describe, expect, it } from 'vitest'
import { controlsTransaction } from '../src/main/db'
import { acceptanceCriteria } from '../src/main/report'
import { bindQuery } from '../src/shared/queries'
import type { Report, Step } from '../src/shared/types'

describe('prefixed string literals', () => {
  it('keeps a prefix with its string, so a quoted name after one isn’t sent as a whole value', () => {
    // E'', U&'' and N'' in Postgres
    for (const q of ["select E'{{id}}'", "select U&'{{id}}'", "select n'{{id}}'"]) {
      expect(bindQuery(q, { id: '1' }, 'postgres')).toEqual({ sql: q, params: [], missing: [], quoted: ['id'] })
    }
    // N'' and a character set in MySQL
    for (const q of ["select N'{{id}}'", "select _utf8mb4'{{id}}'"]) {
      expect(bindQuery(q, { id: '1' }, 'mysql')).toEqual({ sql: q, params: [], missing: [], quoted: ['id'] })
    }
    // a name that only ends in one of those letters isn't a prefix
    expect(bindQuery("select 1 where name = '{{id}}'", { id: '1' }, 'postgres').sql).toBe('select 1 where name = $1')
    expect(bindQuery("select code='{{id}}'", { id: '1' }, 'mysql').sql).toBe('select code=?')
    // MySQL lets a character set stand apart from its string
    expect(bindQuery("select _utf8mb4 '{{id}}'", { id: '1' }, 'mysql')).toMatchObject({ sql: "select _utf8mb4 '{{id}}'", quoted: ['id'] })
    // E'' still reads backslash escapes
    expect(bindQuery("select E'\\' {{a}}', {{b}}", { a: '1', b: '2' }, 'postgres')).toMatchObject({ sql: "select E'\\' {{a}}', $1", quoted: ['a'] })
  })
})

describe('Postgres placeholders', () => {
  it('keeps $n apart from a word it would run into', () => {
    expect(bindQuery("select 1 where 1=1 and'{{a}}'=1", { a: '1' }, 'postgres').sql).toBe('select 1 where 1=1 and $1=1')
    expect(bindQuery("select 1 where '{{a}}'and true", { a: '1' }, 'postgres').sql).toBe('select 1 where $1 and true')
    expect(bindQuery('select x{{a}}y, ({{a}})', { a: '1' }, 'postgres').sql).toBe('select x $1 y, ($2)')
    expect(bindQuery("select 1 where 1=1 and'{{a}}'=1", { a: '1' }, 'mysql').sql).toBe('select 1 where 1=1 and?=1')
  })
})

describe('transaction control', () => {
  it('sees through leading comments as each database reads them', () => {
    expect(controlsTransaction('COMMIT', 'postgres')).toBe(true)
    expect(controlsTransaction('  -- hi\n /* there */ rollback', 'postgres')).toBe(true)
    // Postgres nests block comments
    expect(controlsTransaction('/* /* */ */ COMMIT', 'postgres')).toBe(true)
    expect(controlsTransaction('/* a /* b */ c */ select 1', 'postgres')).toBe(false)
    // MySQL runs the body of /*! … */, and # starts a comment
    expect(controlsTransaction('/*!40101 COMMIT */', 'mysql')).toBe(true)
    // MariaDB runs /*M! … */ too
    expect(controlsTransaction('/*M!100100 COMMIT */', 'mysql')).toBe(true)
    // ...or skips it, when it's empty or for a newer server
    expect(controlsTransaction('/*! */ COMMIT', 'mysql')).toBe(true)
    expect(controlsTransaction('/*!40101*/ SET SESSION TRANSACTION READ WRITE', 'mysql')).toBe(true)
    expect(controlsTransaction('/*!99999 x */ COMMIT', 'mysql')).toBe(true)
    expect(controlsTransaction('/*!40101 SQL_NO_CACHE */ select 1', 'mysql')).toBe(false)
    // stacked openers take linear time, not exponential
    const started = Date.now()
    expect(controlsTransaction(('/*!'.repeat(20) + '*/').repeat(20) + ' select 1', 'mysql')).toBe(false)
    expect(controlsTransaction(('/*!'.repeat(20) + '*/').repeat(20) + ' COMMIT', 'mysql')).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
    // and don't run out of stack
    expect(controlsTransaction('/*!'.repeat(20000) + ' select 1', 'mysql')).toBe(false)
    expect(controlsTransaction('/*!'.repeat(20000) + ' COMMIT', 'mysql')).toBe(true)
    expect(controlsTransaction("PREPARE TRANSACTION 'x'", 'postgres')).toBe(true)
    expect(controlsTransaction('# c\nCOMMIT', 'mysql')).toBe(true)
    expect(controlsTransaction('# c\nCOMMIT', 'postgres')).toBe(true)
    expect(controlsTransaction('SET SESSION TRANSACTION READ WRITE', 'mysql')).toBe(true)
    expect(controlsTransaction('select 1 as read_only', 'postgres')).toBe(false)
    expect(controlsTransaction('select status from orders -- then commit', 'postgres')).toBe(false)
  })
})

describe('report of a database check', () => {
  it('lists the captured values the query uses, read as the test’s database reads it', () => {
    const steps: Step[] = [
      { type: 'capture', selector: '#id', name: 'orderId', value: '7', at: 1 },
      { type: 'capture', selector: '#old', name: 'old', value: '6', at: 2 },
      { type: 'query', query: 'select status from orders where id = {{orderId}} # was {{old}}', expected: 'paid', match: 'equals', at: 3 }
    ]
    const report = (databaseKind?: Report['databaseKind']): Report =>
      ({ id: 'r', testName: 't', source: 'replay', browser: 'chrome', startUrl: 'https://x/', qaNote: '', steps, createdAt: 0, ...(databaseKind ? { databaseKind } : {}) }) as Report
    expect(acceptanceCriteria(report('mysql'))[0].uses.map((u) => u.name)).toEqual(['orderId'])
    // in Postgres, # is an operator, so {{old}} is used
    expect(acceptanceCriteria(report('postgres'))[0].uses.map((u) => u.name)).toEqual(['orderId', 'old'])
  })
})
