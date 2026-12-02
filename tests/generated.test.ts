import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateEdit } from '../src/main/controller'
import { acceptanceCriteria, renderReportHtml } from '../src/main/report'
import { fillValues } from '../src/main/replayer'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import { escapeTemplate, fillTemplate, referencedNames, unknownNamesText } from '../src/shared/checks'
import { generatedKind, generateValue, generateValues } from '../src/shared/generated'
import { bindQuery, generatedForRun } from '../src/shared/queries'
import type { Report, Step, TestEdit } from '../src/shared/types'

type Unstamped<S = Step> = S extends unknown ? Omit<S, 'at'> : never
const stamp = (steps: Unstamped[]): Step[] => steps.map((s) => ({ ...s, at: 0 }) as Step)

describe('generated values', () => {
  it('are random.email and random.number, with an optional label, and now', () => {
    expect(generatedKind('random.email')).toBe('email')
    expect(generatedKind('random.number')).toBe('number')
    expect(generatedKind('random.email.buyer')).toBe('email')
    expect(generatedKind('now')).toBe('now')
    for (const name of ['random', 'random.mail', 'random.email.a.b', 'email', 'now.later']) expect(generatedKind(name)).toBeUndefined()
  })

  it('look like an address, a number of 8 digits and the time, new each time', () => {
    const emails = new Set<string>()
    for (let i = 0; i < 200; i++) {
      const email = generateValue('email')
      expect(email).toMatch(/^retora-[a-z0-9]{10}@example\.com$/)
      emails.add(email)
      expect(generateValue('number')).toMatch(/^[1-9]\d{7}$/)
    }
    expect(emails.size).toBe(200)
    expect(generateValue('now', new Date('2026-12-02T09:30:00.123Z'))).toBe('2026-12-02T09:30:00Z')
  })

  it('are made once a run, in the order the steps first use them', () => {
    const steps = stamp([
      { type: 'navigate', url: 'https://farm.example/' },
      { type: 'fill', selector: '#email', value: '{{random.email}} {{ random.number.b }}' },
      { type: 'fill', selector: '#secret', value: '{{random.number.secret}}', secret: true },
      { type: 'check', selector: '#who', expected: '{{random.email}} at {{now}} \\{{random.number}}', match: 'equals' },
      { type: 'query', query: 'select 1 where n = {{random.number}}', expected: '1', match: 'equals' }
    ])
    const made = generatedForRun(steps, [], 'postgres', new Date('2026-12-02T09:30:00Z'))
    // a typed password isn't a template; an escaped name is text
    expect(made.map((g) => g.name)).toEqual(['random.email', 'random.number.b', 'now', 'random.number'])
    expect(made.find((g) => g.name === 'now')?.value).toBe('2026-12-02T09:30:00Z')
    expect(new Set(made.map((g) => g.value)).size).toBe(4)
  })

  it('leave {{now}} to a suite variable, or a capture before it, of that name', () => {
    expect(generateValues([['now']], [undefined], ['now'])).toEqual([])
    expect(generateValues([[], ['now']], ['now', undefined], [])).toEqual([])
    // a capture after it: the time until then
    expect(generateValues([['now'], []], [undefined, 'now'], []).map((g) => g.name)).toEqual(['now'])
  })

  it('are names in templates; other dotted names stay text', () => {
    expect(referencedNames('{{random.email}} {{ random.number.x }} {{now}}')).toEqual(['random.email', 'random.number.x', 'now'])
    expect(referencedNames('{{user.name}} {{random.}} {{.x}}')).toEqual([])
    expect(fillValues('\\{{random.email}}', {})).toBe('{{random.email}}')
    expect(fillTemplate(escapeTemplate('Hi {{random.email}}'), {}).text).toBe('Hi {{random.email}}')
    expect(fillValues('Hi {{random.email}}', { 'random.email': 'a@example.com' })).toBe('Hi a@example.com')
  })

  it('are sent as parameters in a database check', () => {
    const vars = { 'random.email': "o'neil@example.com" }
    expect(bindQuery("select id from users where email = {{random.email}} or email = '{{random.email}}'", vars, 'postgres')).toEqual({
      sql: 'select id from users where email = $1 or email = $2',
      params: [vars['random.email'], vars['random.email']],
      missing: [],
      quoted: []
    })
  })

  it('name the ones that exist when a {{random.…}} isn’t one', () => {
    expect(() => fillValues('{{random.mail}}', {})).toThrow('{{random.mail}} isn’t a value Retora generates: use {{random.email}}, {{random.number}}, {{now}}. One label can follow random ones, as in {{random.email.seller}}.')
    expect(unknownNamesText(['x', 'random.mail'])).toBe(
      '{{x}} isn’t a suite variable or a value captured before this step. {{random.mail}} isn’t a value Retora generates: use {{random.email}}, {{random.number}}, {{now}}. One label can follow random ones, as in {{random.email.seller}}.'
    )
    // while recording, nothing has been generated yet
    expect(unknownNamesText(['random.email'])).toBe(
      '{{random.email}} is generated when the test replays: check the text the page shows now, then change it to that name in the test editor.'
    )
  })
})

describe('editing a test that uses generated values', () => {
  const edit = (steps: Unstamped[]): TestEdit => ({
    name: 'Sign up',
    startUrl: 'https://farm.example/',
    browser: 'chrome',
    steps: stamp([{ type: 'navigate', url: 'https://farm.example/' }, ...steps])
  })

  it('takes them in typed text, checks and database checks, before or after they are typed', () => {
    const steps = [
      { type: 'check', selector: '#banner', expected: 'not {{random.email}}', match: 'excludes' },
      { type: 'fill', selector: '#email', value: '{{random.email}}' },
      { type: 'check', selector: '#who', expected: 'Welcome {{random.email}} at {{now}}', match: 'contains' },
      { type: 'query', query: 'select count(*) from users where email = {{random.email}}', expected: '1', match: 'equals' }
    ] as Unstamped[]
    expect(validateEdit(edit(steps)).steps.slice(1)).toEqual(stamp(steps))
  })

  it('refuses a {{random.…}} Retora doesn’t generate', () => {
    expect(() => validateEdit(edit([{ type: 'fill', selector: '#email', value: '{{random.mail}}' }]))).toThrow(
      'Step 2: {{random.mail}} isn’t a value Retora generates: use {{random.email}}, {{random.number}}, {{now}}. One label can follow random ones, as in {{random.email.seller}}. To type it as it is, write '
    )
    expect(() => validateEdit(edit([{ type: 'check', selector: '#who', expected: '{{random.mail}}', match: 'contains' }]))).toThrow(/\{\{random\.email\.seller\}\}\.$/)
  })
})

describe('tests saved before generated values', () => {
  it('replay as they did: {{random.…}} typed or checked as text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retora-generated-'))
    try {
      const store = new Store(dir, new MemoryVault())
      const steps = stamp([
        { type: 'navigate', url: 'https://farm.example/' },
        { type: 'fill', selector: '#tpl', value: 'Hi {{random.email}} \\{{random.number}} {{name}}' },
        { type: 'check', selector: '#tpl', expected: 'Hi {{random.email}} \\\\{{random.number}}', match: 'equals' },
        { type: 'query', query: 'select 1', expected: '{{random.email}}', match: 'equals' },
        { type: 'fill', selector: '#at', value: '{{now}}' }
      ])
      const saved = { id: '', name: 'Old', startUrl: 'https://farm.example/', browser: 'chrome', capture: { network: false, database: null }, createdAt: 1, steps }
      await mkdir(join(dir, 'tests'), { recursive: true })
      // saved with suite variables, and before them
      await writeFile(join(dir, 'tests', 'v2.json'), JSON.stringify({ ...saved, id: 'v2', templates: 2 }))
      await writeFile(join(dir, 'tests', 'v1.json'), JSON.stringify({ ...saved, id: 'v1' }))
      const v2 = await store.getTest('v2')
      expect(v2.templates).toBe(3)
      const texts = (s: Step[]): string[] => s.map((x) => fillTemplate('value' in x ? x.value : 'expected' in x ? x.expected : '', { name: 'Ada', now: 'NOW' }).text)
      // what a replay typed and checked before, with {{name}} and {{now}} still filled in
      expect(texts(v2.steps as Step[])).toEqual(['', 'Hi {{random.email}} \\{{random.number}} Ada', 'Hi {{random.email}} \\\\{{random.number}}', '{{random.email}}', 'NOW'])
      expect(referencedNames((v2.steps[1] as { value: string }).value)).toEqual(['name'])
      // before suite variables, typed text was all text, and a backslash before a name in a check was too
      const v1 = await store.getTest('v1')
      expect(texts(v1.steps as Step[])).toEqual(['', 'Hi {{random.email}} \\{{random.number}} {{name}}', 'Hi {{random.email}} \\\\{{random.number}}', '{{random.email}}', '{{now}}'])
      // read once: saved again, it isn't escaped twice
      await store.saveTest(v2)
      expect(await store.getTest('v2')).toEqual(v2)
      // nor is a test saved by a later version
      await writeFile(join(dir, 'tests', 'v9.json'), JSON.stringify({ ...saved, id: 'v9', templates: 9 }))
      expect((await store.getTest('v9')).steps).toEqual(steps)
      // and saving it keeps its stamp, so it isn't read as this version's
      await store.saveTest(await store.getTest('v9'))
      expect((await store.getTest('v9')).templates).toBe(9)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('a report of a run that generated values', () => {
  const report: Report = {
    id: 'r',
    testName: 'Sign up',
    source: 'replay',
    browser: 'chrome',
    startUrl: 'https://farm.example/',
    qaNote: 'Automated replay failed at step 3.',
    generated: [{ name: 'random.email', value: 'retora-abc@example.com' }],
    steps: stamp([
      { type: 'navigate', url: 'https://farm.example/' },
      { type: 'fill', selector: '#email', value: '{{random.email}}' },
      {
        type: 'check',
        selector: '#who',
        expected: 'Welcome {{random.email}}',
        match: 'contains',
        result: { ok: false, expected: 'Welcome retora-abc@example.com', actual: 'Welcome back' }
      }
    ]),
    failedStepIndex: 2,
    createdAt: 0
  }

  it('lists them, and the values each check used', () => {
    expect(acceptanceCriteria(report)[0].uses).toEqual([{ name: 'random.email', value: 'retora-abc@example.com' }])
    const html = renderReportHtml(report)
    expect(html).toContain('<h2>Generated values</h2>')
    expect(html).toContain('<tr><th><code>{{random.email}}</code></th><td>retora-abc@example.com</td></tr>')
    expect(html).toContain('<code>{{random.email}}</code> = “retora-abc@example.com”, generated for this run')
    expect(renderReportHtml({ ...report, generated: undefined })).not.toContain('Generated values')
  })
})
