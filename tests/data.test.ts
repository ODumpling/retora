import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli, type CliDeps } from '../src/main/cli'
import { validateEdit } from '../src/main/controller'
import { exportScript } from '../src/main/exportScript'
import { acceptanceCriteria, renderReportHtml } from '../src/main/report'
import { MemoryVault } from '../src/main/secrets'
import { readDataFile, Store } from '../src/main/store'
import { cleanData, keptReplay, MAX_DATA_BYTES, MAX_DATA_ROWS, parseCsv, rowList, rowsResult, rowSummary, rowValues, valuesOf } from '../src/shared/data'
import { generatedForRun } from '../src/shared/queries'
import type { Report, ReplayResult, RowResult, Step, TestCase, TestData, TestEdit } from '../src/shared/types'

type Unstamped<S = Step> = S extends unknown ? Omit<S, 'at'> : never
const stamp = (steps: Unstamped[]): Step[] => steps.map((s) => ({ ...s, at: 0 }) as Step)

const people: TestData = {
  file: 'people.csv',
  columns: ['name', 'email'],
  rows: [
    ['Ada', 'ada@farm.example'],
    ['Grace', 'grace@farm.example']
  ]
}

describe('reading a CSV file', () => {
  it('takes the first row as the columns and each other row as values', () => {
    expect(parseCsv('name,email\nAda,ada@farm.example\nGrace,grace@farm.example\n')).toEqual({ columns: people.columns, rows: people.rows })
  })

  it('reads quoted values with commas, quotes and line breaks, CRLF lines and a BOM', () => {
    const text = '﻿name , note\r\n"Lovelace, Ada","said ""hi""\r\non two lines"\r\nGrace,\r\n'
    expect(parseCsv(text)).toEqual({
      columns: ['name', 'note'],
      rows: [
        ['Lovelace, Ada', 'said "hi"\r\non two lines'],
        ['Grace', '']
      ]
    })
  })

  it('keeps values as written, skips blank lines and reads a quoted empty line as a value', () => {
    expect(parseCsv('a,b\n\n  x , y\n\n').rows).toEqual([['  x ', ' y']])
    expect(parseCsv('a\n""\nb\n').rows).toEqual([[''], ['b']])
    // a quote inside an unquoted value is text, as spreadsheets write it
    expect(parseCsv('a\n5" tall\n').rows).toEqual([['5" tall']])
    // a line of spaces is blank too
    expect(parseCsv('a,b\n1,2\n   \n\t\n').rows).toEqual([['1', '2']])
    // a line of delimiters only is a row of empty values, numbered as the file has it
    expect(parseCsv('a,b\n1,2\n,\n3,4\n').rows).toEqual([
      ['1', '2'],
      ['', ''],
      ['3', '4']
    ])
    expect(parseCsv('a,b\n"",""\n').rows).toEqual([['', '']])
    // except before the header and after the last row, where spreadsheets write them for cleared rows
    expect(parseCsv(',\na,b\n1,2\n\n3,4\n,\n , \n').rows).toEqual([
      ['1', '2'],
      ['3', '4']
    ])
    expect(parseCsv('a;b\n1;2\n;\n').rows).toEqual([['1', '2']])
  })

  it('drops the empty last column a comma at the end of each line makes', () => {
    expect(parseCsv('a,b,\n1,2,\n3,4,\n')).toEqual({ columns: ['a', 'b'], rows: [['1', '2'], ['3', '4']] })
    // not when that column has a value, or a name
    expect(() => parseCsv('a,b,\n1,2,x\n')).toThrow('Column 3 of the header row (line 1) has no name.')
    expect(parseCsv('a,b,c\n1,2,\n').rows).toEqual([['1', '2', '']])
    // a comma at the end of the header only
    expect(parseCsv('a,b,\n1,2\n')).toEqual({ columns: ['a', 'b'], rows: [['1', '2']] })
  })

  it('reads the separator from the sep= line Excel may start a file with', () => {
    expect(parseCsv('sep=;\r\nname;price\r\nAda;1,50\r\n')).toEqual({ columns: ['name', 'price'], rows: [['Ada', '1,50']] })
    expect(parseCsv('sep=,\nname,note\nAda,a;b\n').rows).toEqual([['Ada', 'a;b']])
    // later lines keep their numbers
    expect(() => parseCsv('sep=;\nname;price\nAda\n')).toThrow('Line 3 has 1 value, but the header names 2 columns.')
    expect(() => parseCsv('sep=|\nname|price\n')).toThrow('The CSV file separates values with “|”. Save it with commas or semicolons.')
  })

  it('reads semicolons as spreadsheets save them where the comma is the decimal mark', () => {
    expect(parseCsv('name;price\r\n"Ada; Lovelace";1,50\r\n')).toEqual({ columns: ['name', 'price'], rows: [['Ada; Lovelace', '1,50']] })
    // a header with commas is read with commas, whatever its values hold
    expect(parseCsv('name,note\nAda,a;b\n').rows).toEqual([['Ada', 'a;b']])
    expect(() => parseCsv('name;price\n"Ada" x;1\n')).toThrow('Line 2: a quoted value must end at a semicolon or the end of the line.')
    // the header is the first line that isn't blank
    expect(parseCsv('\n  \nname;price\nAda;1,50\n')).toEqual({ columns: ['name', 'price'], rows: [['Ada', '1,50']] })
  })

  it('says what’s wrong, naming the line', () => {
    expect(() => parseCsv('')).toThrow('The CSV file is empty.')
    expect(() => parseCsv('\n\n')).toThrow('The CSV file is empty.')
    expect(() => parseCsv('name,email\n')).toThrow('The CSV file has a header row but no rows of data under it.')
    expect(() => parseCsv('name,email\nAda\n')).toThrow('Line 2 has 1 value, but the header names 2 columns.')
    expect(() => parseCsv('name\n"Ada,\nx\n')).toThrow('The quote opened on line 2 isn’t closed.')
    expect(() => parseCsv('name\n"Ada" Lovelace\n')).toThrow('Line 2: a quoted value must end at a comma or the end of the line.')
    expect(() => parseCsv('name,\nAda,x\n')).toThrow('Column 2 of the header row (line 1) has no name.')
    expect(() => parseCsv('first name\nAda\n')).toThrow('The column “first name” (line 1) can’t be a {{name}}')
    expect(() => parseCsv('random.email\nx\n')).toThrow('The column “random.email” (line 1) can’t be a {{name}}')
    expect(() => parseCsv('__proto__\nx\n')).toThrow('can’t be a {{name}}')
    expect(() => parseCsv('a,a\nx,y\n')).toThrow('Two columns are called “a” (line 1).')
    expect(() => parseCsv('a\n' + 'x\n'.repeat(MAX_DATA_ROWS + 1))).toThrow(`The CSV file has ${MAX_DATA_ROWS + 1} rows; a test can replay up to ${MAX_DATA_ROWS}.`)
    expect(parseCsv('a\n' + 'x\n'.repeat(MAX_DATA_ROWS)).rows).toHaveLength(MAX_DATA_ROWS)
    // a line inside a quoted value counts, so a later line's number is the file's
    expect(() => parseCsv('a,b\n"x\ny",z\nonly\n')).toThrow('Line 4 has 1 value')
  })

  it('reads a UTF-8 file chosen in the editor, refusing other text and large files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retora-data-'))
    try {
      const file = join(dir, 'people.csv')
      await writeFile(file, 'name,email\nAda,ada@farm.example\nGrace,grace@farm.example\n')
      expect(await readDataFile(file)).toEqual(people)
      await writeFile(file, Buffer.from('name\nZo\xeb\n', 'latin1'))
      await expect(readDataFile(file)).rejects.toThrow('“people.csv” isn’t UTF-8 text. Save it as CSV UTF-8, then attach it again.')
      await writeFile(file, 'name\n' + 'x'.repeat(MAX_DATA_BYTES))
      await expect(readDataFile(file)).rejects.toThrow('“people.csv” is larger than 1 MB, too large to attach to a test.')
      await writeFile(file, 'name,email\nAda\n')
      await expect(readDataFile(file)).rejects.toThrow('“people.csv”: Line 2 has 1 value, but the header names 2 columns.')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('checks data sent from the editor as a file would be', () => {
    expect(cleanData(undefined)).toBeUndefined()
    expect(cleanData(null)).toBeUndefined()
    expect(cleanData(people)).toEqual(people)
    for (const bad of [
      'x',
      { ...people, columns: ['a b', 'email'] },
      { ...people, columns: ['name', 'name'] },
      { ...people, rows: [] },
      { ...people, rows: [['Ada']] },
      { ...people, rows: [['Ada', 1]] },
      { ...people, file: 3 },
      // more than a file read in could hold
      { ...people, rows: [['Ada', 'x'.repeat(MAX_DATA_BYTES)]] }
    ]) {
      expect(() => cleanData(bad)).toThrow('The attached data isn’t a CSV file’s rows. Attach the CSV file again.')
    }
  })
})

describe('rows', () => {
  it('give each column its value, and read as a short list', () => {
    expect(rowValues(people, 1)).toEqual({ name: 'Grace', email: 'grace@farm.example' })
    expect(rowSummary({ name: 'Grace', email: 'grace@farm.example' })).toBe('name = “Grace”, email = “grace@farm.example”')
    expect(rowSummary({ a: '1', b: '2', c: '3', d: '4' })).toBe('a = “1”, b = “2”, c = “3”, …')
    expect(rowSummary({ a: 'x'.repeat(50) })).toBe(`a = “${'x'.repeat(39)}…”`)
    expect(rowList([2])).toBe('row 2')
    expect(rowList([1, 3, 4])).toBe('rows 1, 3 and 4')
  })

  it('pass together only when each passes, naming those that failed', () => {
    const row = (n: number, r: Partial<RowResult>): RowResult => ({ row: n, values: { name: `n${n}` }, ok: true, ms: 1, ...r })
    const locator = { kind: 'role' as const, role: 'button', name: 'Buy' }
    expect(rowsResult([row(1, {}), row(2, {})])).toEqual({ ok: true, rows: [row(1, {}), row(2, {})] })
    const failed = rowsResult([
      row(1, { foundBy: [{ stepIndex: 2, locator, selector: '#buy' }, { stepIndex: 4, locator, selector: '#x' }] }),
      row(2, { ok: false, error: 'Gone', failedStepIndex: 4, foundBy: [{ stepIndex: 3, locator, selector: '#y' }] }),
      row(3, { ok: false, error: 'Gone', failedStepIndex: 4 })
    ])
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe('2 of 3 rows failed: rows 2 and 3.')
    // backups any row found its element by, except at a step a row failed at, for Update selectors
    expect(failed.foundBy?.map((f) => f.stepIndex)).toEqual([2, 3])
    expect(failed.failedStepIndex).toBeUndefined()
    expect(rowsResult([row(1, { ok: false })]).error).toBe('1 of 1 row failed: row 1.')
  })

  it('are kept with a test’s replays without their values, which the test’s data gives back', () => {
    const replay: ReplayResult = {
      ok: false,
      rows: [
        {
          row: 2,
          values: rowValues(people, 1),
          ok: true,
          ms: 1,
          checks: { passed: 1, total: 1 },
          generated: [{ name: 'now', value: 'x' }],
          retried: [3],
          reportId: 'r1'
        },
        { row: 1, values: rowValues(people, 0), ok: false, ms: 2, error: 'Gone', failedStepIndex: 3, reportId: 'r2' }
      ]
    }
    const kept = keptReplay(replay)
    // a passed row keeps only what the history shows; a failed one all but its values
    expect(kept.rows).toEqual([
      { row: 2, ok: true, ms: 1, retried: [3], reportId: 'r1' },
      { row: 1, ok: false, ms: 2, error: 'Gone', failedStepIndex: 3, reportId: 'r2' }
    ])
    expect(valuesOf(kept.rows![0], people)).toEqual({ name: 'Grace', email: 'grace@farm.example' })
    expect(valuesOf(replay.rows![0], undefined)).toEqual({ name: 'Grace', email: 'grace@farm.example' })
    expect(keptReplay({ ok: true })).toEqual({ ok: true })
  })

  it('are names typed text and checks can use, and win over a generated value of the same name', () => {
    const edit = (steps: Unstamped[], data?: TestData): TestEdit => ({
      name: 'Order',
      startUrl: 'https://farm.example/',
      browser: 'chrome',
      steps: stamp([{ type: 'navigate', url: 'https://farm.example/' }, ...steps]),
      ...(data ? { data } : {})
    })
    const typed: Unstamped[] = [
      { type: 'fill', selector: '#name', value: '{{name}} <{{email}}>' },
      { type: 'check', selector: '#who', expected: 'Hi {{name}}', match: 'contains' }
    ]
    expect(validateEdit(edit(typed, people)).data).toEqual(people)
    expect(() => validateEdit(edit(typed))).toThrow('Step 2 types {{name}}, {{email}}, which aren’t suite variables or captured before it.')
    expect(() => validateEdit(edit([{ type: 'fill', selector: '#x', value: '{{nme}}' }], people))).toThrow(
      'Step 2 types {{nme}}, which isn’t a suite variable, a column of the test’s data or captured before it.'
    )
    expect(() => validateEdit(edit(typed, { ...people, rows: [] }))).toThrow('The attached data isn’t a CSV file’s rows.')
    // removing the data drops it
    expect(validateEdit(edit([])).data).toBeUndefined()
    // a column called now is that value, not the time
    const steps = stamp([{ type: 'fill', selector: '#x', value: '{{now}} {{random.email}}' }])
    expect(generatedForRun(steps, ['now']).map((g) => g.name)).toEqual(['random.email'])
  })
})

describe('a test with data', () => {
  const base = (): TestCase => ({
    id: 'd1',
    name: 'Order as',
    startUrl: 'https://farm.example/',
    browser: 'chrome',
    steps: stamp([
      { type: 'navigate', url: 'https://farm.example/' },
      { type: 'fill', selector: '#name', value: '{{name}}' }
    ]),
    capture: { network: false, database: null },
    createdAt: 0
  })

  it('keeps its data when saved and edited, and keeps replays only of the same data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retora-data-store-'))
    try {
      const store = new Store(dir, new MemoryVault())
      const test = { ...base(), data: people }
      await store.saveTest(test)
      expect((await store.getTest(test.id)).data).toEqual(people)
      const ran = { ok: true, at: 1, rows: [{ row: 1, values: rowValues(people, 0), ok: true, ms: 5 }] }
      const last = { ...ran, rows: [{ row: 1, ok: true, ms: 5 }] }
      // a replay of other data isn't kept
      await store.saveReplay(test.id, { ...test, data: { ...people, rows: [['Bea', 'bea@farm.example']] } }, ran)
      expect((await store.getTest(test.id)).replays).toBeUndefined()
      // one of this data is kept without its rows' values, which the data has
      await store.saveReplay(test.id, test, ran)
      expect((await store.getTest(test.id)).replays).toEqual([last])
      // an edit that keeps the data keeps the history (a rename, say)
      expect((await store.editTest(test.id, { ...test, name: 'Order as each' })).replays).toEqual([last])
      // an edit without data removes it, and the history of replays with it
      const { data: _d, ...fields } = test
      const edited = await store.editTest(test.id, fields)
      expect(edited.data).toBeUndefined()
      expect(edited.replays).toBeUndefined()
      expect((await store.getTest(test.id)).data).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('has a report per failed row naming the row, and the row’s values its checks used', () => {
    const report: Report = {
      id: 'r1',
      testName: 'Order as',
      source: 'replay',
      browser: 'chrome',
      startUrl: 'https://farm.example/',
      qaNote: 'Automated replay with row 2 of 2 (name = “Grace”, email = “grace@farm.example”) failed at step 3: nope',
      row: { row: 2, of: 2, file: 'people.csv', values: { name: 'Grace', email: 'grace@farm.example' } },
      steps: stamp([
        { type: 'navigate', url: 'https://farm.example/' },
        { type: 'capture', selector: '#who', name: 'email', value: 'other@farm.example' },
        { type: 'check', selector: '#who', expected: 'Hi {{name}} {{email}}', match: 'contains', result: { ok: false, expected: 'Hi Grace other@farm.example', actual: 'Hi Ada' } }
      ]),
      failedStepIndex: 2,
      createdAt: 0
    }
    // a capture of the same name replaces the row's value from then on, as on replay
    expect(acceptanceCriteria(report)[0].uses).toEqual([
      { name: 'name', value: 'Grace', row: 2 },
      { name: 'email', value: 'other@farm.example', index: 1 }
    ])
    const html = renderReportHtml(report)
    expect(html).toContain('<h2>Data row</h2><p class="muted">Row 2 of 2 in people.csv.')
    expect(html).toContain('<tr><th><code>{{name}}</code></th><td>Grace</td></tr><tr><th><code>{{email}}</code></th><td>grace@farm.example</td></tr>')
    expect(html).toContain('<code>{{name}}</code> = “Grace”, from row 2 of the data')
    expect(html).toContain(' · Row 2 of 2 · ')
    expect(renderReportHtml({ ...report, row: undefined })).not.toContain('Data row')
  })

  it('is run by retora run once per row, with a result and report per row in the output, JSON and JUnit', async () => {
    const test = { ...base(), data: people }
    const result = rowsResult([
      { row: 1, values: rowValues(people, 0), ok: true, checks: { passed: 1, total: 1 }, ms: 1200 },
      {
        row: 2,
        values: rowValues(people, 1),
        ok: false,
        error: 'Expected “Hi Grace”',
        failedStepIndex: 2,
        reportId: 'r2',
        checks: { passed: 0, total: 1 },
        generated: [{ name: 'random.email', value: 'retora-abc@example.com' }],
        ms: 800
      }
    ])
    const out: string[] = []
    const err: string[] = []
    const files: Record<string, string> = {}
    const deps: CliDeps = {
      listTests: async () => [test],
      listSuites: async () => [],
      replayTest: async (): Promise<ReplayResult> => result,
      reportPath: (id) => `/data/reports/${id}/report.html`,
      writeFile: async (f, content) => ((files[f] = content), `/work/${f}`),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      now: () => 0
    }
    const code = await runCli({ command: 'run', test: 'Order as', options: { junit: 'j.xml', json: 'r.json' } }, deps)
    expect(code).toBe(1)
    expect(out.slice(0, 6)).toEqual([
      'Replaying “Order as”…',
      'Row 1 of 2 (name = “Ada”, email = “ada@farm.example”): Passed (1 of 1 checks passed).',
      'Row 2 of 2 (name = “Grace”, email = “grace@farm.example”): Failed at step 3 (0 of 1 checks passed): Expected “Hi Grace”',
      '  Generated {{random.email}} = “retora-abc@example.com”.',
      '  Report: /data/reports/r2/report.html',
      'Failed in 1 of 2 rows: row 2.'
    ])
    expect(err).toEqual([])
    const json = JSON.parse(files['r.json'])
    expect(json.tests[0]).toMatchObject({ status: 'failed', message: 'Failed in 1 of 2 rows: row 2.', report: null })
    expect(json.tests[0].rows).toEqual([
      {
        row: 1,
        values: { name: 'Ada', email: 'ada@farm.example' },
        status: 'passed',
        durationMs: 1200,
        message: 'Row 1 of 2 (name = “Ada”, email = “ada@farm.example”): Passed (1 of 1 checks passed).',
        checks: { passed: 1, total: 1 },
        report: null
      },
      {
        row: 2,
        values: { name: 'Grace', email: 'grace@farm.example' },
        status: 'failed',
        durationMs: 800,
        message: 'Row 2 of 2 (name = “Grace”, email = “grace@farm.example”): Failed at step 3 (0 of 1 checks passed): Expected “Hi Grace”',
        checks: { passed: 0, total: 1 },
        failedStep: 3,
        generated: { 'random.email': 'retora-abc@example.com' },
        report: '/data/reports/r2/report.html'
      }
    ])
    const junit = files['j.xml']
    expect(junit).toContain('<testsuites name="Retora" tests="2" failures="1" errors="0"')
    expect(junit).toContain('<testcase name="Order as [row 1]" classname="No suite" time="1.200"/>')
    expect(junit).toContain('<testcase name="Order as [row 2]" classname="No suite" time="0.800">')
    expect(junit).toContain('Report: /data/reports/r2/report.html</failure>')

    // all rows passing
    const passed = rowsResult([{ row: 1, values: rowValues(people, 0), ok: true, ms: 1 }])
    out.length = 0
    expect(await runCli({ command: 'run', test: 'Order as', options: {} }, { ...deps, replayTest: async () => passed })).toBe(0)
    expect(out.at(-1)).toBe('Passed in its 1 row.')
  })

  it('is exported with its columns as variables set to the first row', () => {
    const test = {
      ...base(),
      steps: stamp([
        { type: 'navigate', url: 'https://farm.example/' },
        { type: 'fill', selector: '#name', value: '{{name}} {{now}}' }
      ]),
      data: { ...people, columns: ['name', 'now'] }
    }
    const script = exportScript(test, 'node', { suite: { name: 'Farm', environments: [], variables: [{ id: 'v', name: 'name', value: 'Suite', byEnv: {} }] } })
    expect(script).toContain('//   RETORA_VAR_NAME  {{name}}, “Ada” in row 1 of people.csv')
    expect(script).toContain('//   RETORA_VAR_NOW   {{now}}, “ada@farm.example” in row 1 of people.csv')
    expect(script).toContain('// In Retora the test replays once per row of people.csv (2 rows). The script runs once,')
    // a column called now isn't the time
    expect(script).not.toContain('"now": "now"')
  })
})
