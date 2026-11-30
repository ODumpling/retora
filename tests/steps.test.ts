import { describe, expect, it } from 'vitest'
import { announceStep } from '../src/shared/steps'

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
