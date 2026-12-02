/**
 * Database checks: a `query` step runs a read-only query on the test's database and requires its
 * first value (first column of the first row) to match, say `select status from orders where id = {{orderId}}`
 * returning `paid`. Captured values are sent as parameters, never pasted into the SQL.
 */
import { referencedNames, TOKEN, WHOLE_LITERAL, type Match, type Vars } from './checks'
import { generateValues, type GeneratedValue } from './generated'
import type { DbConfig, QueryResult, Step } from './types'

export type QueryStep = Extract<Step, { type: 'query' }>
export type SqlDialect = DbConfig['kind']

/** A run of a query's text: code, a quoted string or identifier, or a comment. */
interface Piece {
  kind: 'code' | 'quoted' | 'comment'
  text: string
}

/**
 * Splits SQL into code, quoted text and comments, as the database reads it, so a `{{name}}` in a
 * string or comment isn't taken for a value to send. Follows each dialect's defaults: Postgres's
 * dollar quotes, E'' escapes and nested comments; MySQL's # comments, backslash escapes and backticks.
 */
export function splitSql(sql: string, dialect: SqlDialect): Piece[] {
  const out: Piece[] = []
  let code = ''
  const push = (kind: Piece['kind'], text: string): void => {
    if (code) out.push({ kind: 'code', text: code })
    code = ''
    out.push({ kind, text })
  }
  const n = sql.length
  let i = 0
  while (i < n) {
    const c = sql[i]
    const next = sql[i + 1]
    // MySQL needs a space or control character after --; without one, 1--1 is 1 minus -1.
    const dashes = c === '-' && next === '-' && (dialect === 'postgres' || i + 2 >= n || sql.charCodeAt(i + 2) <= 32)
    if (dashes || (c === '#' && dialect === 'mysql')) {
      const end = sql.indexOf('\n', i)
      const stop = end === -1 ? n : end
      push('comment', sql.slice(i, stop))
      i = stop
      continue
    }
    if (c === '/' && next === '*') {
      // MySQL runs the body of /*! … */ as SQL, and MariaDB that of /*M! … */ too.
      const opener = dialect === 'mysql' ? /^\/\*M?!/.exec(sql.slice(i, i + 4))?.[0] : undefined
      if (opener) {
        code += opener
        i += opener.length
        continue
      }
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (sql.startsWith('*/', j)) {
          depth--
          j += 2
        } else if (dialect === 'postgres' && sql.startsWith('/*', j)) {
          depth++
          j += 2
        } else j++
      }
      push('comment', sql.slice(i, j))
      i = j
      continue
    }
    if (c === "'" || c === '"' || (c === '`' && dialect === 'mysql')) {
      // A string's prefix (E'', U&'' or B'' in Postgres; N'' or _utf8mb4'' in MySQL) belongs to the string,
      // so a '{{name}}' after one isn't taken for a whole string to send as a value.
      const prefix = c === "'" ? (STRING_PREFIX[dialect].exec(code)?.[2] ?? '') : ''
      if (prefix) code = code.slice(0, -prefix.length)
      const backslashes = dialect === 'mysql' ? c !== '`' : /^e$/i.test(prefix)
      let j = i + 1
      while (j < n) {
        if (backslashes && sql[j] === '\\') j += 2
        else if (sql[j] === c && sql[j + 1] === c) j += 2
        else if (sql[j] === c) break
        else j++
      }
      const stop = Math.min(j + 1, n)
      push('quoted', prefix + sql.slice(i, stop))
      i = stop
      continue
    }
    if (c === '$' && dialect === 'postgres' && !/[\w$]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i))?.[0]
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length)
        const stop = end === -1 ? n : end + tag.length
        push('quoted', sql.slice(i, stop))
        i = stop
        continue
      }
    }
    code += c
    i++
  }
  if (code) out.push({ kind: 'code', text: code })
  return out
}

/** Letters that can start a string literal, after something that isn't part of a name. */
const STRING_PREFIX: Record<SqlDialect, RegExp> = {
  postgres: /(^|[^\w$])(e|u&|b|x|n)$/i,
  // A character set may stand apart from its string: _utf8mb4 'abc'.
  mysql: /(^|[^\w$])(n|b|x|_[a-z0-9]+\s*)$/i
}

/**
 * The captured values a query uses, and any it can't: a `{{name}}` inside a longer string or a quoted
 * identifier can't be sent as a parameter. Names in comments don't count.
 */
export function queryNames(sql: string, dialect: SqlDialect = 'postgres'): { names: string[]; quoted: string[] } {
  const names: string[] = []
  const quoted: string[] = []
  for (const p of splitSql(sql, dialect)) {
    if (p.kind === 'code') names.push(...referencedNames(p.text))
    else if (p.kind === 'quoted') {
      const whole = WHOLE_LITERAL.exec(p.text)?.[1]
      if (whole) names.push(whole)
      else quoted.push(...referencedNames(p.text))
    }
  }
  return { names: [...new Set(names)], quoted: [...new Set(quoted)] }
}

/**
 * Why a query's captured values can't be sent, or undefined if they can. The way to join text to a value is the
 * dialect's: Postgres can't tell CONCAT's parameter types, but || works; MySQL's || is OR unless configured otherwise.
 */
export function quotedNamesProblem(quoted: string[], dialect: SqlDialect = 'postgres'): string | undefined {
  if (!quoted.length) return undefined
  const list = quoted.map((n) => `{{${n}}}`).join(', ')
  const name = `{{${quoted[0]}}}`
  const joined = dialect === 'postgres' ? `'%' || ${name} || '%'` : `CONCAT('%', ${name}, '%')`
  return `Put ${list} outside quotes in the query. A captured value is sent on its own: write where id = ${name}, or join text to it, as in ${joined}.`
}

/**
 * Turns a query that uses captured values as `{{name}}` into SQL with parameters ($1 for Postgres, ? for
 * MySQL), so a value can't change what the query does. A string that is just '{{name}}' becomes a
 * parameter too. Lists names with no captured value in `missing`, and names it can't send in `quoted`.
 */
export function bindQuery(
  template: string,
  vars: Vars,
  dialect: SqlDialect
): { sql: string; params: string[]; missing: string[]; quoted: string[] } {
  const params: string[] = []
  const missing = new Set<string>()
  const quoted = new Set<string>()
  /** The placeholder for `name`, given the characters either side of it. */
  const param = (whole: string, name: string, before = '', after = ''): string => {
    if (!Object.hasOwn(vars, name)) {
      missing.add(name)
      return whole
    }
    params.push(vars[name])
    if (dialect === 'mysql') return '?'
    // Postgres reads $ as part of a name (and$1) and rejects a number run into one ($1and), so keep $n apart.
    const word = /[\w$]/
    return `${word.test(before) ? ' ' : ''}$${params.length}${word.test(after) ? ' ' : ''}`
  }
  const pieces = splitSql(template, dialect)
  const sql = pieces
    .map((p, i) => {
      if (p.kind === 'code') {
        return p.text.replace(TOKEN, (whole: string, name: string, at: number) =>
          param(whole, name, p.text[at - 1] ?? pieces[i - 1]?.text.at(-1), p.text[at + whole.length] ?? pieces[i + 1]?.text[0])
        )
      }
      if (p.kind === 'quoted') {
        const whole = WHOLE_LITERAL.exec(p.text)?.[1]
        if (whole) return param(p.text, whole, pieces[i - 1]?.text.at(-1), pieces[i + 1]?.text[0])
        for (const name of referencedNames(p.text)) quoted.add(name)
      }
      return p.text
    })
    .join('')
  return { sql, params, missing: [...missing], quoted: [...quoted] }
}

/** Captured names a database check uses, in its query and its expected value. */
export const queryStepNames = (step: Pick<QueryStep, 'query' | 'expected'>, dialect?: SqlDialect): string[] => [
  ...new Set([...queryNames(step.query, dialect).names, ...referencedNames(step.expected)])
]

/** "returns", "returns a value containing" or "doesn't return a value containing". */
export const queryVerb = (match: Match): string =>
  ({ equals: 'returns', contains: 'returns a value containing', excludes: 'doesn’t return a value containing' })[match]

/** "the query “select …” returns “paid”", with the query on one line. */
export const describeQuery = (step: Pick<QueryStep, 'query' | 'expected' | 'match'>): string =>
  `the query “${oneLine(step.query)}” ${queryVerb(step.match)} “${step.expected}”`

const oneLine = (sql: string): string => sql.replace(/\s+/g, ' ').trim()

/** One line on how a database check went, with the value the query returned. */
export function queryResultText(match: Match, r: QueryResult): string {
  const got = r.noRows ? 'no rows' : `“${r.actual}”`
  if (r.ok) return `The query returned ${got}`
  const want = { equals: 'to return', contains: 'to return a value containing', excludes: 'not to return a value containing' }[match]
  return `Expected the query ${want} “${r.expected}”, but it returned ${got}`
}

/**
 * Names a step uses as `{{name}}`, suite variables or captured values: typed text (not a typed password),
 * a check's expected text, or a database check's query and expected value.
 */
export function namesUsed(step: Step, dialect?: SqlDialect): string[] {
  if (step.type === 'check') return referencedNames(step.expected)
  if (step.type === 'fill') return step.secret ? [] : referencedNames(step.value)
  return step.type === 'query' ? queryStepNames(step, dialect) : []
}

/**
 * The generated values a run of `steps` uses (see generated.ts), each made once as the run starts: for typed text
 * (not a typed password), checks and database checks. `variables`: the suite's variable names, which win over a
 * generated name.
 */
export const generatedForRun = (steps: Step[], variables: Iterable<string>, dialect?: SqlDialect, now?: Date): GeneratedValue[] =>
  generateValues(
    steps.map((s) => namesUsed(s, dialect)),
    steps.map((s) => (s.type === 'capture' ? s.name : undefined)),
    variables,
    now
  )
