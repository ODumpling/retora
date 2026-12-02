import { describe, expect, it } from 'vitest'
import { announceStep, DEFAULT_CHECK_WAIT_MS, DEFAULT_WAIT_MS, describeStep, passedOnRetry, stepList, stepWaitMs } from '../src/shared/steps'

describe('step announcements', () => {
  it('names the step number and what it does', () => {
    expect(announceStep(5, { type: 'click', selector: '#buy', text: 'Buy now', at: 0 })).toBe('Step 5: Click “Buy now” (#buy)')
  })

  it('describes a hover', () => {
    expect(announceStep(3, { type: 'hover', selector: '#products', text: 'Products', at: 0 })).toBe('Step 3: Hover over “Products” (#products)')
  })

  it('adds how a check went', () => {
    const check = { type: 'check', selector: '#total', expected: 'Total', match: 'contains', at: 0 } as const
    const result = { expected: 'Total', actual: 'Total: £1', ok: true }
    expect(announceStep(2, { ...check, result })).toMatch(/^Step 2: Check .+\. Check met$/)
    expect(announceStep(2, { ...check, result: { ...result, ok: false } })).toMatch(/\. Check not met$/)
    expect(announceStep(2, check)).not.toMatch(/Check (not )?met$/)
  })

  it('says which tab a step ran in when the test uses more than one', () => {
    const click = { type: 'click', selector: '#buy', at: 0 } as const
    expect(announceStep(1, { ...click, tab: 1 })).toBe('Step 1: Tab 2 · Click (#buy)')
    expect(announceStep(1, click, true)).toBe('Step 1: Tab 1 · Click (#buy)')
    expect(announceStep(1, click)).toBe('Step 1: Click (#buy)')
  })

  it('says which iframe the step is in', () => {
    expect(describeStep({ type: 'fill', selector: 'input[name="cvc"]', value: '123', frame: ['#card', '#cvc'], at: 0 })).toBe(
      'Type “123” into input[name="cvc"] in iframe #card › #cvc'
    )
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

describe('step waits', () => {
  it('gives checks and network checks the shorter default, unless a step sets its own', () => {
    expect(stepWaitMs({ type: 'click', selector: '#buy', at: 0 })).toBe(DEFAULT_WAIT_MS)
    expect(stepWaitMs({ type: 'check', selector: '#total', expected: 'x', match: 'contains', at: 0 })).toBe(DEFAULT_CHECK_WAIT_MS)
    expect(stepWaitMs({ type: 'request', method: 'POST', url: '/api/order', status: 201, at: 0 })).toBe(DEFAULT_CHECK_WAIT_MS)
    expect(stepWaitMs({ type: 'request', method: 'POST', url: '/api/order', status: 201, at: 0, waitMs: 9000 })).toBe(9000)
  })
})
