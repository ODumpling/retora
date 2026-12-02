/**
 * Data a test replays once per row of, from a CSV file attached in the editor: the header row names the columns,
 * and each column is a `{{name}}` that typed text and checks use, like a suite variable. Each row's replay has its
 * own result and, when it fails, its own report naming the row's values.
 */

import { isValidName } from './checks'
import { safeFileName } from './uploads'
import type { ReplayResult, RowResult, TestData } from './types'

/** A CSV file larger than this isn't attached: a test keeps its rows in its file. */
export const MAX_DATA_BYTES = 1024 * 1024

/** At most this many rows: each is a replay of its own, and each kept replay keeps every row's result. */
export const MAX_DATA_ROWS = 100

/** At most this many columns. */
export const MAX_DATA_COLUMNS = 100

/**
 * Reads CSV text as RFC 4180 has it: values separated by commas, one row per line, a value in double quotes able to
 * hold commas, line breaks and "" for a quote. The first row names the columns. A file whose first line has semicolons
 * and no commas, as spreadsheets save CSV where the comma is the decimal mark, is read with semicolons. Blank lines
 * (spaces only, too) are skipped, and so are lines of delimiters only before the header or after the last row, and an empty last column, as a comma at the end of each line makes. Values are
 * kept as written (spaces included); column names are trimmed. Throws, naming the line, for text that isn't such CSV.
 */
export function parseCsv(text: string): Pick<TestData, 'columns' | 'rows'> {
  let csv = text.replace(/^\uFEFF/, '')
  let firstLine = csv.split(/\r\n|\n|\r/, 1)[0]
  // Excel may start the file with a line naming the separator, such as sep=; — read it, and leave the line blank so
  // later lines keep their numbers.
  const sep = /^sep=(.)$/.exec(firstLine)?.[1]
  if (sep) {
    if (sep !== ',' && sep !== ';') throw new Error(`The CSV file separates values with “${sep}”. Save it with commas or semicolons.`)
    csv = csv.slice(firstLine.length)
    firstLine = ''
  }
  // The header is the first line that isn't blank.
  const headerLine = firstLine.trim() ? firstLine : (csv.split(/\r\n|\n|\r/).find((l) => l.trim() !== '') ?? '')
  const delimiter: ',' | ';' = sep === ',' || sep === ';' ? sep : headerLine.includes(';') && !headerLine.includes(',') ? ';' : ','
  const records = csvRecords(csv, delimiter)
  if (!records.length) throw new Error('The CSV file is empty. Its first row names the columns, as in: email,name')
  const [header, ...body] = records
  // A delimiter at the end of every line, or of the header only: an empty column with no name and no values.
  const width = header.values.length
  if (width > 1 && !header.values[width - 1].trim()) {
    const emptyLast = (r: { values: string[] }): boolean => r.values.length === width && r.values[width - 1] === ''
    if (body.every(emptyLast) || body.every((r) => r.values.length === width - 1)) {
      header.values.pop()
      for (const r of body) if (emptyLast(r)) r.values.pop()
    }
  }
  const columns = header.values.map((c) => c.trim())
  columns.forEach((c, i) => {
    if (!c) throw new Error(`Column ${i + 1} of the header row (line ${header.line}) has no name. The first row names the columns, as in: email,name`)
    if (!isValidName(c)) {
      throw new Error(`The column “${c}” (line ${header.line}) can’t be a {{name}}: use letters, digits, _ or -, starting with a letter or _.`)
    }
    if (columns.indexOf(c) !== i) throw new Error(`Two columns are called “${c}” (line ${header.line}).`)
  })
  if (columns.length > MAX_DATA_COLUMNS) throw new Error(`The CSV file has ${columns.length} columns; a test can use up to ${MAX_DATA_COLUMNS}.`)
  if (!body.length) throw new Error('The CSV file has a header row but no rows of data under it.')
  if (body.length > MAX_DATA_ROWS) throw new Error(`The CSV file has ${body.length} rows; a test can replay up to ${MAX_DATA_ROWS}.`)
  for (const r of body) {
    if (r.values.length !== columns.length) {
      throw new Error(
        `Line ${r.line} has ${r.values.length} ${r.values.length === 1 ? 'value' : 'values'}, but the header names ${columns.length} ${columns.length === 1 ? 'column' : 'columns'}.`
      )
    }
  }
  return { columns, rows: body.map((r) => r.values) }
}

/** The records of CSV text, each with the line it starts on; blank lines are left out. */
function csvRecords(text: string, delimiter: ',' | ';'): { line: number; values: string[] }[] {
  const out: { line: number; values: string[]; empty?: boolean }[] = []
  let values: string[] = []
  let value = ''
  /** Whether the current value was quoted, so an empty "" line isn't taken for a blank one. */
  let quotedAny = false
  let line = 1
  let start = 1
  let i = 0
  const endRecord = (): void => {
    values.push(value)
    // A line of only spaces is blank. One of only delimiters is a row of empty values, unless it's before the header or
    // after the last row, where spreadsheets write ",," for cleared rows (see below).
    if (quotedAny || values.some((v) => v.trim() !== '')) out.push({ line: start, values })
    else if (values.length > 1) out.push({ line: start, values, empty: true })
    values = []
    value = ''
    quotedAny = false
  }
  while (i < text.length) {
    const c = text[i]
    if (c === '"' && value === '') {
      // A quoted value: up to the next lone quote.
      quotedAny = true
      const opened = line
      i++
      for (;;) {
        if (i >= text.length) throw new Error(`The quote opened on line ${opened} isn’t closed.`)
        const q = text[i]
        if (q === '"') {
          if (text[i + 1] === '"') {
            value += '"'
            i += 2
            continue
          }
          i++
          break
        }
        if (q === '\n' || (q === '\r' && text[i + 1] !== '\n')) line++
        value += q
        i++
      }
      const next = text[i]
      if (next !== undefined && next !== delimiter && next !== '\n' && next !== '\r') {
        throw new Error(`Line ${line}: a quoted value must end at a ${delimiter === ',' ? 'comma' : 'semicolon'} or the end of the line. Write a quote inside one as "".`)
      }
      continue
    }
    if (c === delimiter) {
      values.push(value)
      value = ''
      i++
      continue
    }
    if (c === '\n' || c === '\r') {
      endRecord()
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1
      line++
      start = line
      continue
    }
    value += c
    i++
  }
  if (values.length || value !== '' || quotedAny) endRecord()
  while (out[0]?.empty) out.shift()
  while (out.at(-1)?.empty) out.pop()
  return out
}

/** The data an edited test sends, checked as a file read by parseCsv would be; undefined for none. */
export function cleanData(raw: unknown): TestData | undefined {
  if (raw === undefined || raw === null) return undefined
  const bad = (): never => {
    throw new Error('The attached data isn’t a CSV file’s rows. Attach the CSV file again.')
  }
  if (typeof raw !== 'object') return bad()
  const { file, columns, rows } = raw as Record<string, unknown>
  if (typeof file !== 'string' || !Array.isArray(columns) || !Array.isArray(rows)) return bad()
  if (!columns.length || columns.length > MAX_DATA_COLUMNS || !rows.length || rows.length > MAX_DATA_ROWS) return bad()
  if (columns.some((c, i) => typeof c !== 'string' || !isValidName(c) || columns.indexOf(c) !== i)) return bad()
  for (const r of rows) if (!Array.isArray(r) || r.length !== columns.length || r.some((v) => typeof v !== 'string')) bad()
  // No more than a file read in could hold.
  if ((rows as string[][]).reduce((n, r) => r.reduce((m, v) => m + v.length, n), 0) > MAX_DATA_BYTES) bad()
  return { file: file ? safeFileName(file) : 'data.csv', columns: [...columns] as string[], rows: (rows as string[][]).map((r) => [...r]) }
}

/** Row `index` (from 0) as values by column name. */
export const rowValues = (data: TestData, index: number): Record<string, string> =>
  Object.fromEntries(data.columns.map((c, j) => [c, data.rows[index]?.[j] ?? '']))

/** A row's values: from its result, or from the test's data for a replay the test kept (see keptReplay). */
export const valuesOf = (row: Pick<RowResult, 'row' | 'values'>, data: TestData | undefined): Record<string, string> =>
  row.values ?? (data ? rowValues(data, row.row - 1) : {})

/**
 * A replay as a test keeps it in its history: without each row's values, which the test's data holds, so 50 kept
 * replays of 100 rows don't each copy the data.
 */
export function keptReplay<R extends ReplayResult>(replay: R): R {
  if (!replay.rows) return replay
  return {
    ...replay,
    rows: replay.rows.map(({ values: _values, ...row }): RowResult => {
      if (!row.ok) return row
      // A passed row keeps only what the history shows: that it passed, any steps it retried and its report.
      return { row: row.row, ok: true, ms: row.ms, ...(row.retried ? { retried: row.retried } : {}), ...(row.reportId ? { reportId: row.reportId } : {}) }
    })
  }
}

/** A row's values for a line of text: `email = “ada@farm.example”, plan = “pro”`, long values and many columns cut short. */
export function rowSummary(values: Record<string, string>, maxColumns = 3): string {
  const entries = Object.entries(values)
  const cut = (v: string): string => {
    const chars = Array.from(v.replace(/\s+/g, ' '))
    return chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : chars.join('')
  }
  const shown = entries.slice(0, maxColumns).map(([k, v]) => `${k} = “${cut(v)}”`)
  return entries.length > maxColumns ? `${shown.join(', ')}, …` : shown.join(', ')
}

/** Rows by number, for a line of text: “row 2”, “rows 2 and 5”, “rows 1, 3 and 4”. */
export function rowList(numbers: number[]): string {
  if (numbers.length === 1) return `row ${numbers[0]}`
  return `rows ${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`
}

/** In how many rows a replay passed or failed, after “Passed” or “Failed”: “ in all 3 rows”, “ in 1 of 3 rows”. */
export function rowsOutcome(rows: Pick<RowResult, 'ok'>[]): string {
  const failed = rows.filter((r) => !r.ok).length
  if (failed) return ` in ${failed} of ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`
  return rows.length === 1 ? ' in its 1 row' : ` in all ${rows.length} rows`
}

/**
 * The result of replaying every row: passed when each row did, with each row's result in `rows`. It names the rows
 * that failed, and lists steps found by a backup locator in any row (not one a row failed at), so their selectors can
 * be updated at once.
 */
export function rowsResult(rows: RowResult[]): ReplayResult {
  const failed = rows.filter((r) => !r.ok).map((r) => r.row)
  const failedAt = new Set(rows.flatMap((r) => (r.failedStepIndex !== undefined ? [r.failedStepIndex] : [])))
  const foundBy = new Map<number, NonNullable<ReplayResult['foundBy']>[number]>()
  for (const r of rows) for (const f of r.foundBy ?? []) if (!foundBy.has(f.stepIndex) && !failedAt.has(f.stepIndex)) foundBy.set(f.stepIndex, f)
  return {
    ok: failed.length === 0,
    ...(failed.length ? { error: `${failed.length} of ${rows.length} ${rows.length === 1 ? 'row' : 'rows'} failed: ${rowList(failed)}.` } : {}),
    ...(foundBy.size ? { foundBy: [...foundBy.values()].sort((a, b) => a.stepIndex - b.stepIndex) } : {}),
    rows
  }
}
