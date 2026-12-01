import { describe, expect, it } from 'vitest'
import { announceStep, passedOnRetry, stepList } from '../src/shared/steps'

describe('step announcements', () => {
  it('names the step number and what it does', () => {
    expect(announceStep(5, { type: 'click', selector: '#buy', text: 'Buy now', at: 0 })).toBe('Step 5: Click “Buy now” (#buy)')
  })

  it('adds how a check went', () => {
    const check = { type: 'check', selector: '#total', expected: 'Total', match: 'contains', at: 0 } as const
    const result = { expected: 'Total', actual: 'Total: £1', ok: true }
    expect(announceStep(2, { ...check, result })).toMatch(/^Step 2: Check .+\. Check met$/)
    expect(announceStep(2, { ...check, result: { ...result, ok: false } })).toMatch(/\. Check not met$/)
    expect(announceStep(2, check)).not.toMatch(/Check (not )?met$/)
  })
})

describe('step lists', () => {
  it('names steps by number, in order', () => {
    expect(stepList([])).toBe('no steps')
    expect(stepList([1])).toBe('step 2')
    expect(stepList([4, 1])).toBe('steps 2 and 5')
    expect(stepList([4, 1, 2])).toBe('steps 2, 3 and 5')
  })
})

describe('steps that passed on a retry', () => {
  it('names the retried steps other than the one that failed', () => {
    expect(passedOnRetry([1, 3], 3)).toBe(' · step 2 passed on a retry')
    expect(passedOnRetry([3], 3)).toBe('')
    expect(passedOnRetry(undefined, 3)).toBe('')
  })
})
