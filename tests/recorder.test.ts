import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { BrowserTab } from '../src/main/browsers'
import type { CdpSession } from '../src/main/cdp'
import { Recorder } from '../src/main/recorder'

/** A CDP session whose events the test fires; every command succeeds. */
function fakeSession(): CdpSession & { fire(event: string, params: unknown): void } {
  const events = new EventEmitter()
  return {
    send: async () => ({}),
    on: (event, listener) => void events.on(event, listener),
    fire: (event, params) => void events.emit(event, params)
  } as CdpSession & { fire(event: string, params: unknown): void }
}

const tab = (fields: Partial<BrowserTab> = {}): BrowserTab => ({
  session: fakeSession(),
  openedAt: Date.now(),
  id: {},
  onClosed: () => undefined,
  ...fields
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('recording tabs', () => {
  it('leaves out a tab opened while paused by when it opened, and tabs it opens', async () => {
    const r = new Recorder(fakeSession())
    await r.start('https://shop.test/')
    // opened just before pausing, announced while paused: the page opened it for a recorded action
    const before = Date.now()
    await sleep(5)
    await r.pause()
    expect(r.addTab(tab({ openedAt: before, openedByPage: true }))).toBe(true)
    const whilePaused = { id: {}, openedAt: Date.now() }
    await sleep(5)
    await r.resume()
    // opened while paused, announced after resuming
    expect(r.addTab(tab({ ...whilePaused, openedByPage: true }))).toBe(false)
    // opened by that one
    expect(r.addTab(tab({ openerId: whilePaused.id, openedByPage: true }))).toBe(false)
    expect(r.addTab(tab({ openedByPage: true }))).toBe(true)
    expect(r.activeTab.index).toBe(2)
  })

  it('leaves out a link the user opened in a window of their own, told before or just after it opens', async () => {
    const first = fakeSession()
    const r = new Recorder(first)
    await r.start('https://shop.test/')
    /** The page says the user opened a link in a tab of their own, clicking it at `at`. */
    const userOpened = (at = Date.now()): void =>
      first.fire('Runtime.bindingCalled', { name: '__retoraRecord', payload: JSON.stringify({ userTab: true, at }) })
    // told first
    userOpened()
    const own = tab()
    expect(r.addTab(own)).toBe(false)
    // nor is a popup it opens
    expect(r.addTab(tab({ openerId: own.id }))).toBe(false)
    // told just after: the window is dropped again
    const clickedAt = Date.now()
    await sleep(5)
    expect(r.addTab(tab())).toBe(true)
    expect(r.activeTab.index).toBe(1)
    userOpened(clickedAt)
    expect(r.activeTab.index).toBe(0)
    // the next tab the page opens takes its number, as on replay
    expect(r.addTab(tab())).toBe(true)
    expect(r.activeTab.index).toBe(1)
    // a popup the page opened before the user's click isn't taken for their window, which is left out as it comes
    await sleep(5)
    userOpened()
    expect(r.activeTab.index).toBe(1)
    expect(r.addTab(tab())).toBe(false)
    // Chrome and Edge leave out the user's own tabs themselves, so a notice doesn't take a tab they say the page opened
    await sleep(1100)
    userOpened()
    expect(r.addTab(tab({ openedByPage: true }))).toBe(true)
    expect(r.activeTab.index).toBe(2)
  })
})
