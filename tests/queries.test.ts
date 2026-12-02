import { describe, expect, it } from 'vitest'
import { bindQuery, describeQuery, namesUsed, queryNames, queryResultText, quotedNamesProblem, splitSql } from '../src/shared/queries'
import { describeStep } from '../src/shared/steps'

describe('bindQuery', () => {
  it('sends captured values as parameters, bare or as a whole quoted string', () => {
    const q = "select status from orders where id = {{orderId}} and note = '{{ note }}' or id = {{orderId}}"
    expect(bindQuery(q, { orderId: '7', note: "it's" }, 'postgres')).toEqual({
      sql: 'select status from orders where id = $1 and note = $2 or id = $3',
      params: ['7', "it's", '7'],
      missing: [],
      quoted: []
    })
    expect(bindQuery(q, { orderId: '7', note: 'x' }, 'mysql').sql).toBe('select status from orders where id = ? and note = ? or id = ?')
    expect(bindQuery('select {{a}}, {{b}}, {{b}}', { a: '1' }, 'postgres')).toMatchObject({ sql: 'select $1, {{b}}, {{b}}', missing: ['b'] })
  })

  it('leaves names in comments alone and needs no value for them', () => {
    const q = "select status -- was {{old}}\nfrom orders /* {{x}} */ where id = {{id}}"
    expect(bindQuery(q, { id: '7' }, 'postgres')).toEqual({
      sql: 'select status -- was {{old}}\nfrom orders /* {{x}} */ where id = $1',
      params: ['7'],
      missing: [],
      quoted: []
    })
    // Postgres nests block comments
    expect(bindQuery('select /* a /* {{x}} */ {{y}} */ {{id}}', { id: '1' }, 'postgres')).toMatchObject({ sql: 'select /* a /* {{x}} */ {{y}} */ $1', missing: [] })
    // MySQL: # starts a comment, and -- needs a space after it (1--{{id}} is 1 minus minus id)
    expect(bindQuery('select 1 # {{x}}\n, 1--{{id}}', { id: '2' }, 'mysql')).toMatchObject({ sql: 'select 1 # {{x}}\n, 1--?', params: ['2'], missing: [] })
    expect(bindQuery('select 1 -- {{x}}', {}, 'mysql').missing).toEqual([])
    // ...but in Postgres # is an operator
    expect(bindQuery('select 5 # {{x}}', { x: '3' }, 'postgres').sql).toBe('select 5 # $1')
  })

  it('won’t send a name inside a longer string or a quoted identifier', () => {
    expect(bindQuery("select 1 where note like '%{{q}}%' and id = {{id}}", { q: 'a', id: '1' }, 'postgres')).toEqual({
      sql: "select 1 where note like '%{{q}}%' and id = $1",
      params: ['1'],
      missing: [],
      quoted: ['q']
    })
    expect(bindQuery('select "{{col}}" from t', { col: 'a' }, 'postgres').quoted).toEqual(['col'])
    expect(bindQuery('select `{{col}}` from t', { col: 'a' }, 'mysql').quoted).toEqual(['col'])
    // Postgres can't tell CONCAT's parameter types, so it gets ||; MySQL's || is OR by default, so it gets CONCAT
    expect(quotedNamesProblem(['q'], 'postgres')).toBe(
      "Put {{q}} outside quotes in the query. A captured value is sent on its own: write where id = {{q}}, or join text to it, as in '%' || {{q}} || '%'."
    )
    expect(quotedNamesProblem(['q', 'r'], 'mysql')).toBe(
      "Put {{q}}, {{r}} outside quotes in the query. A captured value is sent on its own: write where id = {{q}}, or join text to it, as in CONCAT('%', {{q}}, '%')."
    )
    expect(quotedNamesProblem([])).toBeUndefined()
  })

  it('reads each dialect’s strings to their real end', () => {
    // a doubled quote stays in the string
    expect(bindQuery("select 'it''s {{a}}', {{b}}", { a: '1', b: '2' }, 'postgres')).toMatchObject({ sql: "select 'it''s {{a}}', $1", quoted: ['a'] })
    // Postgres: a backslash only escapes in E'' strings
    expect(bindQuery("select '\\', {{b}}", { b: '2' }, 'postgres')).toMatchObject({ sql: "select '\\', $1", quoted: [] })
    expect(bindQuery("select E'\\' {{a}}', {{b}}", { a: '1', b: '2' }, 'postgres')).toMatchObject({ sql: "select E'\\' {{a}}', $1", quoted: ['a'] })
    // MySQL: a backslash escapes in any string
    expect(bindQuery("select '\\' {{a}}', {{b}}", { a: '1', b: '2' }, 'mysql')).toMatchObject({ sql: "select '\\' {{a}}', ?", quoted: ['a'] })
    // Postgres dollar quotes, which $1 isn't
    expect(bindQuery('select $$ {{a}} $$, $tag$ {{a}} $tag$, {{b}}', { a: '1', b: '2' }, 'postgres')).toMatchObject({
      sql: 'select $$ {{a}} $$, $tag$ {{a}} $tag$, $1',
      quoted: ['a']
    })
    // an unclosed string runs to the end
    expect(bindQuery("select 'oops {{a}}", { a: '1' }, 'postgres')).toMatchObject({ sql: "select 'oops {{a}}", quoted: ['a'] })
  })

  it('splits SQL into code, quoted text and comments', () => {
    expect(splitSql("a 'b' -- c\nd", 'postgres')).toEqual([
      { kind: 'code', text: 'a ' },
      { kind: 'quoted', text: "'b'" },
      { kind: 'code', text: ' ' },
      { kind: 'comment', text: '-- c' },
      { kind: 'code', text: '\nd' }
    ])
    // MySQL runs the body of /*! … */
    expect(splitSql('/*! {{a}} */', 'mysql')).toEqual([{ kind: 'code', text: '/*! {{a}} */' }])
  })
})

describe('database check names and wording', () => {
  it('lists the names a check uses, in its query and expected value', () => {
    expect(queryNames("select {{a}} where x = '{{b}}' and y like '%{{c}}' -- {{d}}")).toEqual({ names: ['a', 'b'], quoted: ['c'] })
    const step = { type: 'query' as const, query: 'select s from o where id = {{id}}', expected: '{{status}}', match: 'equals' as const, at: 0 }
    expect(namesUsed(step)).toEqual(['id', 'status'])
    expect(namesUsed({ type: 'check', selector: '#t', expected: 'Total {{price}}', match: 'contains', at: 0 })).toEqual(['price'])
    expect(namesUsed({ type: 'request', method: 'GET', url: '/', status: 200, at: 0 })).toEqual([])
  })

  it('describes a check on one line, with its verb for each match', () => {
    const q = { query: 'select status\n  from orders where id = {{id}}', expected: 'paid' }
    expect(describeQuery({ ...q, match: 'equals' })).toBe('the query “select status from orders where id = {{id}}” returns “paid”')
    expect(describeStep({ type: 'query', ...q, match: 'contains', at: 0 })).toBe(
      'Check the query “select status from orders where id = {{id}}” returns a value containing “paid”'
    )
    expect(describeQuery({ ...q, match: 'excludes' })).toContain('doesn’t return a value containing “paid”')
  })

  it('says what the query returned, met or not', () => {
    expect(queryResultText('equals', { ok: true, expected: 'paid', actual: 'paid' })).toBe('The query returned “paid”')
    expect(queryResultText('contains', { ok: true, expected: 'paid', actual: 'paid in full' })).toBe('The query returned “paid in full”')
    expect(queryResultText('excludes', { ok: true, expected: 'refunded', actual: '', noRows: true })).toBe('The query returned no rows')
    expect(queryResultText('equals', { ok: false, expected: 'paid', actual: 'pending' })).toBe('Expected the query to return “paid”, but it returned “pending”')
    expect(queryResultText('contains', { ok: false, expected: 'paid', actual: '', noRows: true })).toBe(
      'Expected the query to return a value containing “paid”, but it returned no rows'
    )
    expect(queryResultText('excludes', { ok: false, expected: 'refunded', actual: 'refunded' })).toBe(
      'Expected the query not to return a value containing “refunded”, but it returned “refunded”'
    )
    expect(queryResultText('equals', { ok: false, expected: 'paid', actual: 'NULL' })).toBe('Expected the query to return “paid”, but it returned “NULL”')
  })
})
