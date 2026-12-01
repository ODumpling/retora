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
      return { result: { value: text } }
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
