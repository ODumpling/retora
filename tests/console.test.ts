import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { CdpSession } from '../src/main/cdp'
import { ConsoleCapture, consoleFailure } from '../src/main/console'
import { maskSecrets } from '../src/main/controller'
import { replay } from '../src/main/replayer'
import { consoleErrorsByStep, renderReportHtml } from '../src/main/report'
import type { ConsoleError, Report } from '../src/shared/types'

/** A CDP session whose events the test fires; Runtime.evaluate answers `value`. */
function fakeSession(value: unknown = null): CdpSession & { fire(event: string, params: unknown): void } {
  const events = new EventEmitter()
  return {
    send: async (method: string) => (method === 'Runtime.evaluate' ? { result: { value } } : {}),
    on: (event, listener) => void events.on(event, listener),
    fire: (event, params) => void events.emit(event, params)
  } as CdpSession & { fire(event: string, params: unknown): void }
}

const logged = (type: string, ...args: unknown[]) => ({ type, args, stackTrace: { callFrames: [{ url: 'https://shop.test/app.js', lineNumber: 11 }] } })

const rejected = (id: number) => ({ exceptionDetails: { exceptionId: id, text: 'Uncaught (in promise)', exception: { type: 'string', value: 'nope' } } })

describe('console errors', () => {
  it('collects console.error, failed asserts and uncaught exceptions, as DevTools prints them', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s, (t) => t.replaceAll('hunter2', '••••••'))
    await c.start()
    s.fire('Runtime.consoleAPICalled', logged('log', { type: 'string', value: 'fine' }))
    s.fire('Runtime.consoleAPICalled', logged('warning', { type: 'string', value: 'meh' }))
    s.fire(
      'Runtime.consoleAPICalled',
      logged('error', { type: 'string', value: 'Checkout failed' }, {
        type: 'object',
        description: 'Object',
        preview: { properties: [{ name: 'status', type: 'number', value: '500' }, { name: 'code', type: 'string', value: 'E_PAY' }] }
      })
    )
    s.fire('Runtime.consoleAPICalled', logged('assert', { type: 'string', value: 'total matches' }))
    s.fire('Runtime.consoleAPICalled', logged('assert', { type: 'string', value: 'console.assert' }))
    s.fire(
      'Runtime.consoleAPICalled',
      logged('error', { type: 'string', value: '%cFailed to load %s (%d%%)' }, { type: 'string', value: 'color:red' }, { type: 'string', value: '/api/cart' }, { type: 'number', value: 50.5 }, {
        type: 'object',
        subtype: 'array',
        preview: { overflow: true, properties: [{ name: '0', type: 'number', value: '1' }, { name: '1', type: 'string', value: 'two' }] }
      })
    )
    s.fire('Runtime.consoleAPICalled', logged('error', { type: 'object', subtype: 'regexp', description: '/x/g', preview: { properties: [{ name: 'lastIndex', type: 'number', value: '0' }] } }))
    s.fire('Runtime.consoleAPICalled', logged('error'))
    s.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: 'Rate %f' }, { type: 'number', unserializableValue: 'Infinity', description: 'Infinity' }))
    s.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: 'Login with hunter2 failed' }))
    s.fire('Runtime.exceptionThrown', {
      exceptionDetails: { exceptionId: 1, text: 'Uncaught', url: 'https://shop.test/app.js', lineNumber: 4, exception: { type: 'object', subtype: 'error', description: 'TypeError: x is undefined\n    at app.js:5' } }
    })
    expect(c.errors.map(({ at: _at, ...e }) => e)).toEqual([
      { kind: 'console', text: 'Checkout failed {status: 500, code: "E_PAY"}', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: 'Assertion failed: total matches', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: 'Assertion failed', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: 'Failed to load /api/cart (50%) [1, "two", …]', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: '/x/g', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: '(no message)', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: 'Rate Infinity', source: 'https://shop.test/app.js:12' },
      { kind: 'console', text: 'Login with •••••• failed', source: 'https://shop.test/app.js:12' },
      { kind: 'exception', text: 'TypeError: x is undefined\n    at app.js:5', source: 'https://shop.test/app.js:5' }
    ])
  })

  it('masks a password with spaces at its ends when logged on its own', async () => {
    const s = fakeSession()
    const pw = ' hunter2  '
    const c = new ConsoleCapture(s, (t) => maskSecrets(t, [{ type: 'fill', selector: '#pw', value: pw, secret: true, at: 0 }]))
    await c.start()
    s.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: pw }))
    expect(c.errors.map((e) => e.text)).toEqual(['••••••'])
  })

  it('masks a password with %% in it, logged as the format string', async () => {
    const s = fakeSession()
    const pw = 'sample%%pass'
    const c = new ConsoleCapture(s, (t) => maskSecrets(t, [{ type: 'fill', selector: '#pw', value: pw, secret: true, at: 0 }]))
    await c.start()
    s.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: pw }))
    expect(c.errors.map((e) => e.text)).toEqual(['••••••'])
  })

  it('keeps an error logged while many rejected promises wait to be handled', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s)
    await c.start()
    for (let id = 1; id <= 150; id++) s.fire('Runtime.exceptionThrown', rejected(id))
    s.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: 'Checkout failed' }))
    expect(c.errors).toHaveLength(101)
    expect(c.errors[0].text).toBe('Checkout failed')
    expect(c.errors[100]).toMatchObject({ kind: 'console', text: '51 more errors, not listed', notListed: 51 })
    for (let id = 1; id <= 150; id++) s.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: id })
    expect(c.errors.map((e) => e.text)).toEqual(['Checkout failed'])
  })

  it('counts console errors past the limit', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s)
    await c.start()
    for (let n = 1; n <= 150; n++) s.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: `row ${n} failed` }))
    expect(c.errors).toHaveLength(101)
    expect(c.errors[100].text).toBe('50 more errors, not listed')
  })

  it('still fails on a rejected promise past the limit that the page never handles', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s)
    await c.start()
    for (let id = 1; id <= 101; id++) s.fire('Runtime.exceptionThrown', rejected(id))
    for (let id = 1; id <= 100; id++) s.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: id })
    expect(c.errors.map((e) => e.text)).toEqual(['1 more error, not listed'])
  })

  it('keeps a rejected promise once the page is gone, as a new page reuses its id', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s)
    await c.start()
    s.fire('Runtime.exceptionThrown', rejected(1))
    s.fire('Runtime.executionContextsCleared', {})
    s.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 1 })
    expect(c.errors.map((e) => e.text)).toEqual(['nope'])
  })

  it('masks a password in the source before shortening it', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s, (t) => t.replaceAll('hunter2', '••••••'))
    await c.start()
    const url = 'https://shop.test/login?' + 'x'.repeat(267) + '&pin=hunter2'
    s.fire('Runtime.exceptionThrown', { exceptionDetails: { exceptionId: 1, text: 'Uncaught', url, lineNumber: 0 } })
    const [e] = c.errors
    expect(e.source).not.toMatch(/hunt/)
    expect(e.source).toMatch(/pin=•+…$/)
  })

  it('forgets a rejected promise the page handles after all', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s)
    await c.start()
    s.fire('Runtime.exceptionThrown', { exceptionDetails: { exceptionId: 7, text: 'Uncaught (in promise)', exception: { type: 'string', value: 'nope' } } })
    expect(c.errors).toHaveLength(1)
    s.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 7 })
    expect(c.errors).toEqual([])
  })

  it('watches a popup the page opened, telling its rejected promises apart from the first tab’s', async () => {
    const first = fakeSession()
    const popup = fakeSession()
    const c = new ConsoleCapture(first)
    await c.start()
    await c.add(popup)
    first.fire('Runtime.exceptionThrown', rejected(1))
    popup.fire('Runtime.exceptionThrown', rejected(1))
    popup.fire('Runtime.consoleAPICalled', logged('error', { type: 'string', value: 'Sign-in failed' }))
    expect(c.errors.map((e) => e.text)).toEqual(['Sign-in failed', 'nope', 'nope'])
    // the popup handles its promise; the first tab's, with the same id, still counts
    popup.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 1 })
    expect(c.errors.map((e) => e.text)).toEqual(['Sign-in failed', 'nope'])
    // the popup closes: the first tab's promise can still be handled
    popup.fire('Runtime.executionContextsCleared', {})
    first.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 1 })
    expect(c.errors.map((e) => e.text)).toEqual(['Sign-in failed'])
  })

  it('names the first error on one line', () => {
    const e = (text: string, kind: ConsoleError['kind'] = 'console'): ConsoleError => ({ kind, text, at: 0 })
    expect(consoleFailure([e('\nFailed to save\nretrying')])).toBe('The page logged a console error: “Failed to save”.')
    expect(consoleFailure([e('TypeError: boom\n  at x', 'exception'), e('more')])).toBe('The page threw an uncaught exception: “TypeError: boom” (and 1 more).')
    // a last entry standing for errors past the limit counts them, and isn't named
    const notListed: ConsoleError = { kind: 'console', text: '50 more errors, not listed', at: 0, notListed: 50 }
    expect(consoleFailure([e('first'), e('second'), notListed])).toBe('The page logged a console error: “first” (and 51 more).')
    expect(consoleFailure([{ ...notListed, notListed: 1 }])).toBe('The page logged 1 error past the 100 it lists, such as promise rejections it never handled.')
  })

  it('names a logged error when a step fails for another reason', async () => {
    const errors: ConsoleError[] = []
    const steps = [{ type: 'check' as const, selector: '#total', expected: 'Complete', match: 'contains' as const, at: 0 }]
    const run = replay(fakeSession(null), steps, { checkTimeoutMs: 300, consoleErrors: { errors } })
    errors.push({ kind: 'console', text: 'checkout request failed', at: 0 })
    await expect(run).rejects.toMatchObject({
      stepIndex: 0,
      message: 'Expected #total to show “Complete”, but it was empty or missing. The page logged a console error: “checkout request failed”.'
    })
  })

  it('doesn’t retry a step that failed after the page logged an error', async () => {
    const errors: ConsoleError[] = []
    const steps = [{ type: 'check' as const, selector: '#total', expected: 'Complete', match: 'contains' as const, at: 0 }]
    const retried: number[] = []
    const run = replay(fakeSession(null), steps, { checkTimeoutMs: 300, retryFailedSteps: true, onRetry: (i) => retried.push(i), consoleErrors: { errors } })
    errors.push({ kind: 'exception', text: 'TypeError: total is undefined', at: 0 })
    await expect(run).rejects.toMatchObject({ stepIndex: 0, message: expect.stringContaining('The page threw an uncaught exception') })
    expect(retried).toEqual([])
  })

  it('doesn’t retry a step when the page logs an error while it waits to', async () => {
    const errors: ConsoleError[] = []
    const steps = [{ type: 'check' as const, selector: '#total', expected: 'Complete', match: 'contains' as const, at: 0 }]
    const retried: number[] = []
    const run = replay(fakeSession(null), steps, { checkTimeoutMs: 300, retryFailedSteps: true, onRetry: (i) => retried.push(i), consoleErrors: { errors } })
    setTimeout(() => errors.push({ kind: 'console', text: 'late', at: 0 }), 600)
    await expect(run).rejects.toMatchObject({ stepIndex: 0, message: expect.stringContaining('The page logged a console error: “late”') })
    expect(retried).toEqual([])
  })

  it('passes when the page handles a rejected promise soon after the last step', async () => {
    const s = fakeSession({ text: '£10' })
    const c = new ConsoleCapture(s)
    await c.start()
    const steps = [{ type: 'capture' as const, selector: '#total', name: 'total', value: '', at: 0 }]
    const run = replay(s, steps, { consoleErrors: c })
    s.fire('Runtime.exceptionThrown', rejected(1))
    setTimeout(() => s.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 1 }), 500)
    await expect(run).resolves.toBeUndefined()
  })

  it('retries a step when the page handles a rejected promise while it waits to', async () => {
    const s = fakeSession(null)
    const c = new ConsoleCapture(s)
    await c.start()
    const steps = [{ type: 'check' as const, selector: '#total', expected: 'Complete', match: 'contains' as const, at: 0 }]
    const retried: number[] = []
    const run = replay(s, steps, { checkTimeoutMs: 300, retryFailedSteps: true, onRetry: (i) => retried.push(i), consoleErrors: c })
    s.fire('Runtime.exceptionThrown', rejected(1))
    setTimeout(() => s.fire('Runtime.exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 1 }), 500)
    await expect(run).rejects.toMatchObject({ stepIndex: 0, message: 'Expected #total to show “Complete”, but it was empty or missing.' })
    expect(retried).toEqual([0])
  })

  it('fails the last step when the page closes while it waits for errors', async () => {
    let closed = false
    const s = fakeSession({ text: '£10' })
    const send = s.send
    s.send = async (method: string, params?: Record<string, unknown>) => {
      if (closed) throw new Error('Target closed')
      return send(method, params)
    }
    const steps = [{ type: 'capture' as const, selector: '#total', name: 'total', value: '', at: 0 }]
    const run = replay(s, steps, { consoleErrors: { errors: [] } })
    setTimeout(() => (closed = true), 500)
    await expect(run).rejects.toMatchObject({ stepIndex: 0, message: 'The page closed before Retora could check it logged no errors: Target closed' })

    // an error logged before it closed is the one named
    closed = false
    const errors: ConsoleError[] = []
    const again = replay(s, steps, { consoleErrors: { errors } })
    setTimeout(() => {
      errors.push({ kind: 'console', text: 'Checkout failed', at: 0 })
      closed = true
    }, 500)
    await expect(again).rejects.toMatchObject({ stepIndex: 0, message: 'The page logged a console error: “Checkout failed”.' })
  })

  it('names an error logged while it asks whether the page is still open', async () => {
    const errors: ConsoleError[] = []
    const s = fakeSession({ text: '£10' })
    const send = s.send
    s.send = async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'Page.getFrameTree') return send(method, params)
      errors.push({ kind: 'console', text: 'Checkout failed', at: 0 })
      throw new Error('Target closed')
    }
    const steps = [{ type: 'capture' as const, selector: '#total', name: 'total', value: '', at: 0 }]
    await expect(replay(s, steps, { consoleErrors: { errors } })).rejects.toMatchObject({ message: 'The page logged a console error: “Checkout failed”.' })
  })

  it('counts a crashed page as an error', async () => {
    const s = fakeSession()
    const c = new ConsoleCapture(s)
    await c.start()
    s.fire('Inspector.targetCrashed', {})
    expect(c.errors.map(({ at: _at, ...e }) => e)).toEqual([{ kind: 'crash', text: 'The page crashed.' }])
    expect(consoleFailure(c.errors)).toBe('The page crashed.')
  })

  it('takes a page that is slow to answer after the last step as still open', async () => {
    const s = fakeSession({ text: '£10' })
    const send = s.send
    s.send = (method: string, params?: Record<string, unknown>) => (method === 'Page.getFrameTree' ? new Promise(() => {}) : send(method, params))
    const steps = [{ type: 'capture' as const, selector: '#total', name: 'total', value: '', at: 0 }]
    const started = Date.now()
    await expect(replay(s, steps, { consoleErrors: { errors: [] } })).resolves.toBeUndefined()
    expect(Date.now() - started).toBeLessThan(4000) // the 1 s wait and at most half a second for the answer, not the stalled reply
  })

  it('fails the last step on an error logged just after it', async () => {
    const errors: ConsoleError[] = []
    const steps = [{ type: 'capture' as const, selector: '#total', name: 'total', value: '', at: 0 }]
    const run = replay(fakeSession({ text: '£10' }), steps, { consoleErrors: { errors } })
    setTimeout(() => errors.push({ kind: 'console', text: 'late', at: 0 }), 200)
    await expect(run).rejects.toMatchObject({ stepIndex: 0, message: 'The page logged a console error: “late”.' })
  })

  it('lists errors in the report by step, in the order they came, and counts those not listed', () => {
    const report: Report = {
      id: 'r',
      testName: 'Checkout',
      source: 'replay',
      browser: 'chrome',
      startUrl: 'https://shop.test',
      qaNote: '',
      steps: [
        { type: 'navigate', url: 'https://shop.test', at: 1000 },
        { type: 'click', selector: '#buy', at: 2000 }
      ],
      consoleErrors: [
        { kind: 'console', text: 'stays', at: 2500 },
        { kind: 'exception', text: 'pending <b>', at: 1500 },
        { kind: 'console', text: '3 more errors, not listed', at: 1200, notListed: 3 }
      ],
      createdAt: 0
    }
    expect(consoleErrorsByStep(report).map(({ error, step }) => [error.text, step])).toEqual([
      ['pending <b>', 0],
      ['stays', 1]
    ])
    const html = renderReportHtml(report)
    expect(html).toContain('Console errors (5)')
    expect(html).toContain('pending &lt;b&gt;')
    expect(html).toContain('And 3 more errors, not listed.')
    const onlyMore = renderReportHtml({ ...report, consoleErrors: [report.consoleErrors![2]] })
    expect(onlyMore).toContain('Console errors (3)')
    expect(onlyMore).toContain('3 errors, not listed.')
    expect(onlyMore).not.toContain('<ul class="console">')
  })
})
