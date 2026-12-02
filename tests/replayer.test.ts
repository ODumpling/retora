import { describe, expect, it } from 'vitest'
import type { CdpSession } from '../src/main/cdp'
import { EXCLUDES_QUIET_MS, MIN_QUERY_MS, QUERY_POLL_MS, replay, runQueryCheck } from '../src/main/replayer'

/** A page that can't be read (as mid-navigation) until `readable`, then shows `text`. */
function stubPage(text: string): CdpSession & { readable: boolean } {
  const page = {
    readable: false,
    send: async (method: string): Promise<any> => {
      if (method !== 'Runtime.evaluate') return {}
      if (!page.readable) throw new Error('Execution context was destroyed.')
      return { result: { value: { text } } } // what the step's element shows
    },
    on: () => undefined
  }
  return page
}

describe('retrying a failed step', () => {
  it('retries an excludes check that never read the page', async () => {
    const page = stubPage('All good')
    const retried: number[] = []
    await replay(page, [{ type: 'check', selector: '#msg', expected: 'Wrong password', match: 'excludes', at: 0 }], {
      checkTimeoutMs: 2000,
      retryFailedSteps: true,
      onRetry: (i) => {
        retried.push(i)
        page.readable = true
      }
    })
    expect(retried).toEqual([0])
  })
})

/**
 * A page whose step element is missing, though `backup` finds it once replay tries the backups;
 * it then shows `text`, or what `text` returns for the ms since the page was made.
 */
function pageWithBackup(backup: string, text: string | ((ms: number) => string)): CdpSession {
  const start = Date.now()
  return {
    send: async (method: string, params?: any): Promise<any> => {
      if (method !== 'Runtime.evaluate') return {}
      const shows = typeof text === 'string' ? text : text(Date.now() - start)
      return { result: { value: String(params?.expression).includes(backup) ? { text: shows, via: 0 } : null } }
    },
    on: () => undefined
  } as unknown as CdpSession
}

describe('backup locators', () => {
  const backup = { kind: 'testid' as const, attr: 'data-qa' as const, value: 'error-banner' }

  it('passes a short “doesn’t show” check whose element and backups find nothing', async () => {
    const started = Date.now()
    await replay(
      pageWithBackup('no-such-backup', ''),
      [{ type: 'check', selector: '#error', expected: 'Wrong password', match: 'excludes', fallbacks: [backup], waitMs: 2000, at: 0 }]
    )
    expect(Date.now() - started).toBeLessThan(2500)
  })

  it('passes a short “doesn’t show” check on an element a backup finds', async () => {
    const found: unknown[] = []
    await replay(
      pageWithBackup('error-banner', 'All good'),
      [{ type: 'check', selector: '#error', expected: 'Wrong password', match: 'excludes', fallbacks: [backup], waitMs: 2000, at: 0 }],
      { onFoundBy: (_, locator) => found.push(locator) }
    )
    expect(found).toEqual([backup])
  })

  it('watches an element a backup finds for the whole quiet time, not counting the time the selector missed', async () => {
    // Found by its backup at about 1.75 s; shows the error at 2.5 s, before 1.5 s of watching it are up.
    const page = pageWithBackup('error-banner', (ms) => (ms >= 2500 ? 'Wrong password' : 'All good'))
    await expect(
      replay(page, [{ type: 'check', selector: '#error', expected: 'Wrong password', match: 'excludes', fallbacks: [backup], waitMs: 5000, at: 0 }])
    ).rejects.toThrow('not to show “Wrong password”')
  })

  it('watches an element the next backup finds afresh', async () => {
    const second = { kind: 'role' as const, role: 'alert', name: 'Error' }
    // The first backup's banner is replaced at 3 s by one only the second backup finds, which shows the error at 3.6 s.
    const start = Date.now()
    const page = {
      send: async (method: string, params?: any): Promise<any> => {
        if (method !== 'Runtime.evaluate' || !String(params?.expression).includes('error-banner')) return { result: { value: null } }
        const ms = Date.now() - start
        return { result: { value: { text: ms >= 3600 ? 'Wrong password' : 'All good', via: ms >= 3000 ? 1 : 0 } } }
      },
      on: () => undefined
    } as unknown as CdpSession
    await expect(
      replay(page, [{ type: 'check', selector: '#error', expected: 'Wrong password', match: 'excludes', fallbacks: [backup, second], waitMs: 6000, at: 0 }])
    ).rejects.toThrow('not to show “Wrong password”')
  })

  it('watches the selector’s element afresh when it shows up after a backup’s', async () => {
    // A backup finds a banner at 2 s; the selector's own banner shows up at 3 s and shows the error at 3.6 s.
    const start = Date.now()
    const page = {
      send: async (method: string, params?: any): Promise<any> => {
        if (method !== 'Runtime.evaluate') return {}
        const ms = Date.now() - start
        if (ms >= 3000) return { result: { value: { text: ms >= 3600 ? 'Wrong password' : 'All good' } } }
        return { result: { value: String(params?.expression).includes('error-banner') ? { text: 'All good', via: 0 } : null } }
      },
      on: () => undefined
    } as unknown as CdpSession
    await expect(
      replay(page, [{ type: 'check', selector: '#error', expected: 'Wrong password', match: 'excludes', fallbacks: [backup], waitMs: 6000, at: 0 }])
    ).rejects.toThrow('not to show “Wrong password”')
  })

  it('tries the backups before a short wait runs out', async () => {
    const found: unknown[] = []
    await replay(pageWithBackup('error-banner', 'Oops'), [{ type: 'capture', selector: '#error', name: 'msg', value: 'Oops', fallbacks: [backup], waitMs: 100, at: 0 }], {
      onFoundBy: (_, locator) => found.push(locator)
    })
    expect(found).toEqual([backup])
  })
})

/** A page whose every read of a state check gives `now`, as the in-page judge would. */
function stateStub(now: () => { ok: boolean; actual: string; failure: string }): CdpSession {
  return {
    send: async (method: string): Promise<any> => (method === 'Runtime.evaluate' ? { result: { value: now() } } : {}),
    on: () => undefined
  } as unknown as CdpSession
}

describe('checks on an element’s state', () => {
  it('retries a state check that wasn’t met, and passes when the retry meets it', async () => {
    let met = false
    const retried: string[] = []
    await replay(
      stateStub(() => (met ? { ok: true, actual: 'enabled', failure: '' } : { ok: false, actual: 'disabled', failure: 'Expected #save to be enabled, but it was disabled.' })),
      [{ type: 'check', selector: '#save', match: 'enabled', expected: '', waitMs: 300, at: 0 }],
      {
        retryFailedSteps: true,
        onRetry: (_, error) => {
          retried.push(error)
          met = true
        }
      }
    )
    expect(retried).toEqual(['Expected #save to be enabled, but it was disabled.'])
  })

  it('doesn’t retry a hidden check that saw the element showing', async () => {
    const retried: number[] = []
    await expect(
      replay(
        stateStub(() => ({ ok: false, actual: 'visible', failure: 'Expected #toast to be hidden, but it was visible.' })),
        [{ type: 'check', selector: '#toast', match: 'hidden', expected: '', waitMs: 300, at: 0 }],
        { retryFailedSteps: true, onRetry: (i) => retried.push(i) }
      )
    ).rejects.toThrow('Expected #toast to be hidden, but it was visible.')
    expect(retried).toEqual([])
  })

  it('passes a hidden check only once the element has stayed hidden', async () => {
    const start = Date.now()
    // Shows until 400 ms, then hidden for good.
    await replay(
      stateStub(() => (Date.now() - start < 400 ? { ok: false, actual: 'visible', failure: 'shown' } : { ok: true, actual: 'hidden', failure: '' })),
      [{ type: 'check', selector: '#toast', match: 'hidden', expected: '', waitMs: 3000, at: 0 }]
    )
    expect(Date.now() - start).toBeGreaterThanOrEqual(400 + 1500)
  })

  it('says when a hidden check’s wait is too short for the element to stay hidden', async () => {
    await expect(
      replay(stateStub(() => ({ ok: true, actual: 'hidden', failure: '' })), [{ type: 'check', selector: '#toast', match: 'hidden', expected: '', waitMs: 500, at: 0 }])
    ).rejects.toThrow('Expected #toast to stay hidden for 1.5 seconds, but the check’s wait ran out first.')
  })

  it('says when the page couldn’t be read', async () => {
    const page = {
      send: async (method: string): Promise<any> => {
        if (method === 'Runtime.evaluate') throw new Error('Execution context was destroyed.')
        return {}
      },
      on: () => undefined
    } as unknown as CdpSession
    await expect(replay(page, [{ type: 'check', selector: '#save', match: 'visible', expected: '', waitMs: 300, at: 0 }])).rejects.toThrow(
      'Couldn’t check #save: the page didn’t settle, or the selector isn’t valid CSS.'
    )
  })
})

describe('database checks', () => {
  const step = (match: 'contains' | 'equals' | 'excludes', expected = 'paid', query = 'select status from orders where id = {{id}}') =>
    ({ type: 'query', query, expected, match, at: 0 }) as const
  /** A database whose query returns each of `values` in turn (null: no rows), then the last one. */
  const db = (...values: (string | null)[]) => {
    const calls: { query: string; vars: Record<string, string>; timeoutMs: number }[] = []
    const run = async (query: string, vars: Record<string, string>, timeoutMs: number): Promise<string | null> => {
      calls.push({ query, vars, timeoutMs })
      return values[Math.min(calls.length - 1, values.length - 1)]
    }
    return { run, calls }
  }

  it('runs the query again until it returns the value, giving each run what’s left of the wait', async () => {
    const { run, calls } = db('pending', null, '  paid ')
    const started = Date.now()
    expect(await runQueryCheck(step('equals'), { id: '7' }, run, 5000)).toEqual({ ok: true, expected: 'paid', actual: 'paid' })
    expect(calls.map((c) => c.vars)).toEqual([{ id: '7' }, { id: '7' }, { id: '7' }])
    expect(Date.now() - started).toBeGreaterThanOrEqual(2 * QUERY_POLL_MS - 50)
    expect(calls[0].timeoutMs).toBeLessThanOrEqual(5000)
    expect(calls[0].timeoutMs).toBeGreaterThan(4900)
    expect(calls[2].timeoutMs).toBeLessThan(calls[0].timeoutMs - 2 * QUERY_POLL_MS + 50)
  })

  it('gives the last run at least a second, and fails with the last value when the wait runs out', async () => {
    const { run, calls } = db('pending')
    expect(await runQueryCheck(step('contains'), {}, run, 700)).toEqual({ ok: false, expected: 'paid', actual: 'pending' })
    expect(calls.at(-1)!.timeoutMs).toBe(MIN_QUERY_MS)
  })

  it('fills captured values into the expected value, and says when the query returned no rows', async () => {
    expect(await runQueryCheck(step('equals', '{{status}}'), { status: 'paid' }, db(null).run, 300)).toEqual({
      ok: false,
      expected: 'paid',
      actual: '',
      noRows: true
    })
  })

  it('passes “doesn’t return” once the value has stayed away, counting no rows as away', async () => {
    const started = Date.now()
    expect(await runQueryCheck(step('excludes', 'refunded'), {}, db(null, 'paid').run, 5000)).toEqual({ ok: true, expected: 'refunded', actual: 'paid' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(EXCLUDES_QUIET_MS)
    // a value that shows up late fails it, naming that value even if it went away again
    const late = await runQueryCheck(step('excludes', 'refunded'), {}, db('paid', 'refunded', 'paid').run, 1000)
    expect(late).toEqual({ ok: false, expected: 'refunded', actual: 'refunded' })
  })

  it('watches a “doesn’t return” value from the first read without it, so one slow query isn’t enough', async () => {
    let calls = 0
    const slow = async (): Promise<string | null> => {
      calls++
      if (calls === 1) await new Promise((r) => setTimeout(r, EXCLUDES_QUIET_MS + 200))
      return 'paid'
    }
    expect(await runQueryCheck(step('excludes', 'refunded'), {}, slow, 5000)).toEqual({ ok: true, expected: 'refunded', actual: 'paid' })
    expect(calls).toBeGreaterThan(1)
    // a wait shorter than the quiet time passes if the value stayed away all along
    expect(await runQueryCheck(step('excludes', 'refunded'), {}, db('paid').run, 300)).toEqual({ ok: true, expected: 'refunded', actual: 'paid' })
  })

  it('fails at once when the query fails, or there is no database or captured value', async () => {
    const failing = async (): Promise<string | null> => {
      throw new Error('The query failed: relation "orders" does not exist')
    }
    await expect(runQueryCheck(step('equals'), {}, failing, 5000)).rejects.toThrow('relation "orders" does not exist')
    await expect(runQueryCheck(step('equals'), {}, undefined, 5000)).rejects.toThrow('This test has no database connection to run the query on.')
    await expect(runQueryCheck(step('equals', '{{status}}'), {}, db('paid').run, 5000)).rejects.toThrow('{{status}} isn’t a suite variable or a value captured before this step.')
  })

  it('fails a replay at the check, with the query’s value, and retries it when asked', async () => {
    const page = stubPage('')
    page.readable = true
    const outcomes: unknown[] = []
    await expect(
      replay(page, [{ type: 'navigate', url: 'about:blank', at: 0 }, step('equals')], { checkTimeoutMs: 200, query: db('pending').run, onOutcome: (_i, o) => outcomes.push(o) })
    ).rejects.toMatchObject({ stepIndex: 1, message: 'Expected the query to return “paid”, but it returned “pending”.' })
    expect(outcomes).toEqual([{ result: { ok: false, expected: 'paid', actual: 'pending' } }])

    const retried: number[] = []
    const { run } = db('pending', 'pending', 'pending', 'paid')
    await replay(page, [step('equals', 'paid', 'select 1')], { checkTimeoutMs: 600, retryFailedSteps: true, query: run, onRetry: (i) => retried.push(i) })
    expect(retried).toEqual([0])
    // a value it mustn't return was really there, so a retry can't help
    retried.length = 0
    await expect(
      replay(page, [step('excludes', 'refunded', 'select 1')], { checkTimeoutMs: 300, retryFailedSteps: true, query: db('refunded', null).run, onRetry: (i) => retried.push(i) })
    ).rejects.toThrow('but it returned “refunded”')
    expect(retried).toEqual([])
  })
})
