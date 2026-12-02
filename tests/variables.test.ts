import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateEdit } from '../src/main/controller'
import { fillValues } from '../src/main/replayer'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import { escapeTemplate, fillTemplate, isValidName, linkValues, referencedNames, suiteValues, variableEnvName } from '../src/shared/checks'
import type { Step, SuiteVariable, TestEdit } from '../src/shared/types'

const email: SuiteVariable = { id: 'v1', name: 'email', value: 'qa@farm.example', byEnv: { stage: 'qa@staging.farm.example' } }

describe('suite variables', () => {
  it('take the value for the environment, or the recorded site’s', () => {
    expect(suiteValues([email])).toEqual({ email: 'qa@farm.example' })
    expect(suiteValues([email], 'stage')).toEqual({ email: 'qa@staging.farm.example' })
    expect(suiteValues([email], 'local')).toEqual({ email: 'qa@farm.example' })
    expect(suiteValues(undefined, 'stage')).toEqual({})
  })

  it('fill in typed text, failing on names that have no value', () => {
    expect(fillValues('{{ email }} / {{email}}', { email: 'a@b' })).toBe('a@b / a@b')
    expect(() => fillValues('{{nope}} {{nope}}', {})).toThrow('{{nope}} isn’t a suite variable or a value captured before this step.')
    // names only count when set, not when inherited
    expect(() => fillValues('{{toString}}', {})).toThrow('{{toString}} isn’t a suite variable')
    expect(() => fillValues('{{a}} {{b}}', {})).toThrow('{{a}}, {{b}} aren’t suite variables or values captured before this step.')
  })

  it('leave an escaped \\{{name}} as it is, without its backslash', () => {
    expect(fillValues('\\{{email}} is {{email}}', { email: 'a@b' })).toBe('{{email}} is a@b')
    expect(fillValues('\\{{nobody}}', {})).toBe('{{nobody}}')
    expect(referencedNames('\\{{nobody}} {{email}}')).toEqual(['email'])
    // only a token is escaped: other backslashes stay
    expect(fillValues('C:\\{{dir and \\{x}', {})).toBe('C:\\{{dir and \\{x}')
    // a value is put in once, not read again as a template
    expect(fillValues('{{a}}', { a: '\\{{b}}' })).toBe('\\{{b}}')
  })

  it('pair backslashes before a name, so a backslash can come before a value', () => {
    expect(fillValues('C:\\\\{{user}}', { user: 'ada' })).toBe('C:\\ada')
    expect(fillValues('C:\\\\\\{{user}}', { user: 'ada' })).toBe('C:\\{{user}}')
    expect(referencedNames('\\\\{{a}} \\{{b}} \\\\\\{{c}}')).toEqual(['a'])
    // backslashes elsewhere are text as they are
    expect(fillValues('a\\\\b \\ {{user}}', { user: 'ada' })).toBe('a\\\\b \\ ada')
  })

  it('make a check from page text that fills in to that text', () => {
    for (const [page, vars] of [
      ['C:\\Grace', { folder: 'Grace' }],
      ['Hi {{name}}, Grace', { who: 'Grace' }],
      ['\\{{x}}', {}]
    ] as const) {
      const template = linkValues(page, vars)
      expect(fillTemplate(template, vars)).toEqual({ text: page, missing: [] })
    }
    expect(linkValues('C:\\Grace', { folder: 'Grace' })).toBe('C:\\\\{{folder}}')
  })

  it('escape recorded typing so it fills in to exactly what was typed', () => {
    for (const typed of ['Dear {{ name }}', '\\{{name}}', '\\\\{{name}} {{a}}{{b}}', 'C:\\{{dir', 'plain'])
      expect(fillTemplate(escapeTemplate(typed), { name: 'x', a: 'y', b: 'z' })).toEqual({ text: typed, missing: [] })
    expect(referencedNames(escapeTemplate('{{name}}'))).toEqual([])
  })

  it('can’t be called __proto__, which a plain object can’t hold', () => {
    expect(isValidName('__proto__')).toBe(false)
    expect(isValidName('proto')).toBe(true)
  })

  it('are read from RETORA_VAR_<NAME> by exported scripts', () => {
    expect(variableEnvName('login-email')).toBe('RETORA_VAR_LOGIN_EMAIL')
  })
})

describe('tests saved before suite variables', () => {
  it('replay as they did: typed text as it was, and a backslash before a value as text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retora-vars-'))
    try {
      const store = new Store(dir, new MemoryVault())
      const steps: Step[] = [
        { type: 'navigate', url: 'https://farm.example/', at: 0 },
        { type: 'fill', selector: '#tpl', value: 'Dear {{first_name}}', at: 1 },
        { type: 'fill', selector: '#pw', value: '{{x}}', secret: true, at: 2 },
        { type: 'capture', selector: '#user', name: 'user', value: 'Ada', at: 3 },
        { type: 'check', selector: '#path', expected: 'C:\\{{user}}', match: 'equals', at: 4 },
        { type: 'query', query: 'select 1 where a = {{user}}', expected: '\\{{user}}', match: 'equals', at: 5 }
      ]
      const legacy = { id: 'old', name: 'Old', startUrl: 'https://farm.example/', browser: 'chrome', capture: { network: false, database: null }, createdAt: 1, steps }
      await mkdir(join(dir, 'tests'), { recursive: true })
      await writeFile(join(dir, 'tests', 'old.json'), JSON.stringify(legacy))
      const read = await store.getTest('old')
      expect(read.templates).toBe(3)
      expect(read.steps.map((s) => ('value' in s ? s.value : 'expected' in s ? s.expected : ''))).toEqual([
        '',
        'Dear \\{{first_name}}',
        '{{x}}',
        'Ada',
        'C:\\\\{{user}}',
        '\\\\{{user}}'
      ])
      expect(read.steps[5]).toMatchObject({ query: 'select 1 where a = {{user}}' })
      expect(fillTemplate((read.steps[1] as { value: string }).value, {}).text).toBe('Dear {{first_name}}')
      expect(fillTemplate((read.steps[4] as { expected: string }).expected, { user: 'Ada' }).text).toBe('C:\\Ada')
      expect((await store.listTests())[0]).toEqual(read)

      // saved again, it's read as it is now, not escaped twice
      await store.saveTest(read)
      expect(await store.getTest('old')).toEqual(read)
      await store.saveTest({ ...read, id: 'new', templates: undefined, steps: [steps[0], { ...steps[1], value: '{{email}}' } as Step] })
      expect((await store.getTest('new')).steps[1]).toMatchObject({ value: '{{email}}' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('editing a test that uses variables', () => {
  type Unstamped<S = Step> = S extends unknown ? Omit<S, 'at'> : never
  const edit = (steps: Unstamped[]): TestEdit => ({
    name: 'Sign up',
    startUrl: 'https://farm.example/',
    browser: 'chrome',
    steps: [{ type: 'navigate', url: 'https://farm.example/' }, ...steps].map((s) => ({ ...s, at: 0 }) as Step)
  })

  it('lets typed text and checks use the suite’s variables', () => {
    const steps = edit([
      { type: 'fill', selector: '#email', value: 'Hi {{email}}' },
      { type: 'check', selector: '#who', expected: '{{email}}', match: 'equals' }
    ])
    expect(validateEdit(steps, undefined, ['email']).steps).toHaveLength(3)
  })

  it('rejects names that are neither variables nor captured earlier', () => {
    expect(() => validateEdit(edit([{ type: 'fill', selector: '#email', value: '{{email}}' }]))).toThrow(
      'Step 2 types {{email}}, which isn’t a suite variable or captured before it. To type it as it is, write \\{{email}}.'
    )
    // escaped, it's typed as it is
    expect(validateEdit(edit([{ type: 'fill', selector: '#tpl', value: 'Hello \\{{name}}' }])).steps[1]).toMatchObject({ value: 'Hello \\{{name}}' })
    expect(() => validateEdit(edit([{ type: 'check', selector: '#who', expected: '{{a}} {{b}}', match: 'equals' }]), undefined, ['email'])).toThrow(
      'Step 2 checks {{a}}, {{b}}, which aren’t suite variables or captured before it.'
    )
    // a password is typed as it is
    expect(validateEdit(edit([{ type: 'fill', selector: '#pw', value: '{{x}}', secret: true }])).steps[1]).toMatchObject({ value: '{{x}}', secret: true })
  })
})
