import { describe, expect, it } from 'vitest'
import type { CdpSession } from '../src/main/cdp'
import { replay } from '../src/main/replayer'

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
