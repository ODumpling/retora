import { describe, expect, it } from 'vitest'
import { validateEdit } from '../src/main/controller'
import { fillValues } from '../src/main/replayer'
import { suiteValues, variableEnvName } from '../src/shared/checks'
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

  it('are read from RETORA_VAR_<NAME> by exported scripts', () => {
    expect(variableEnvName('login-email')).toBe('RETORA_VAR_LOGIN_EMAIL')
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
      'Step 2 types {{email}}, which isn’t a suite variable or captured before it.'
    )
    expect(() => validateEdit(edit([{ type: 'check', selector: '#who', expected: '{{a}} {{b}}', match: 'equals' }]), undefined, ['email'])).toThrow(
      'Step 2 checks {{a}}, {{b}}, which aren’t suite variables or captured before it.'
    )
    // a password is typed as it is
    expect(validateEdit(edit([{ type: 'fill', selector: '#pw', value: '{{x}}', secret: true }])).steps[1]).toMatchObject({ value: '{{x}}', secret: true })
  })
})
