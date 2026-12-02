import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { BrowserTab } from '../src/main/browsers'
import type { CdpSession } from '../src/main/cdp'
import { RequestLog } from '../src/main/network'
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
    // told just after: the window is dropped again, and its requests are forgotten
    const dropped: CdpSession[] = []
    r.onTabDropped((s) => dropped.push(s))
    const clickedAt = Date.now()
    await sleep(5)
    const late = tab()
    expect(r.addTab(late)).toBe(true)
    expect(r.activeTab.index).toBe(1)
    userOpened(clickedAt)
    expect(r.activeTab.index).toBe(0)
    expect(dropped).toEqual([late.session])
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

  it('goes back to the tab the user came from when a tab closes', async () => {
    const first = fakeSession()
    const r = new Recorder(first)
    await r.start('https://shop.test/')
    let closeB = (): void => undefined
    expect(r.addTab(tab({ openedByPage: true }))).toBe(true) // A, left open
    // the user goes back to the first tab and clicks, which opens B
    first.fire('Runtime.bindingCalled', { name: '__retoraRecord', payload: JSON.stringify({ type: 'click', selector: '#pay' }) })
    expect(r.activeTab.index).toBe(0)
    expect(r.addTab(tab({ openedByPage: true, onClosed: (l) => void (closeB = l) }))).toBe(true)
    expect(r.activeTab.index).toBe(2)
    closeB()
    expect(r.activeTab.index).toBe(0)
    // a popup C opens popup D: closing D goes back to C, and closing C then goes back to the first tab, not to A
    let closeC = (): void => undefined
    let closeD = (): void => undefined
    expect(r.addTab(tab({ openedByPage: true, onClosed: (l) => void (closeC = l) }))).toBe(true)
    expect(r.addTab(tab({ openedByPage: true, onClosed: (l) => void (closeD = l) }))).toBe(true)
    expect(r.activeTab.index).toBe(4)
    closeD()
    expect(r.activeTab.index).toBe(3)
    closeC()
    expect(r.activeTab.index).toBe(0)
  })

  it('keeps a dialog answered in a popup before an action in another tab, while a second dialog holds the popup up', async () => {
    const first = fakeSession()
    const r = new Recorder(first)
    await r.start('https://shop.test/')
    const fake = fakeSession()
    // The popup's second dialog stops its page, so flushing it for the first answer never finishes.
    const popup: typeof fake = { ...fake, send: async (method: string) => (method === 'Runtime.evaluate' ? new Promise(() => undefined) : {}) } as typeof fake
    expect(r.addTab(tab({ session: popup, openedByPage: true }))).toBe(true)
    await sleep(0)
    const record = (s: typeof fake, step: object): void => s.fire('Runtime.bindingCalled', { name: '__retoraRecord', payload: JSON.stringify(step) })
    record(popup, { type: 'click', selector: '#delete' })
    popup.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' })
    popup.fire('Page.javascriptDialogClosed', { result: true })
    popup.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Really?' })
    await sleep(0)
    record(first, { type: 'click', selector: '#elsewhere' })
    expect(r.steps.map(({ at: _at, ...s }) => s)).toEqual([
      { type: 'navigate', url: 'https://shop.test/' },
      { type: 'click', selector: '#delete', tab: 1 },
      { type: 'dialog', dialog: 'confirm', message: 'Delete?', accept: true, tab: 1 },
      { type: 'click', selector: '#elsewhere' }
    ])
  })

  it('keeps each tab’s dialogs in order with its actions, though another tab’s dialog is stuck', async () => {
    const first = fakeSession()
    const r = new Recorder(first)
    await r.start('https://shop.test/')
    const fake = fakeSession()
    const popup: typeof fake = { ...fake, send: async (method: string) => (method === 'Runtime.evaluate' ? new Promise(() => undefined) : {}) } as typeof fake
    expect(r.addTab(tab({ session: popup, openedByPage: true }))).toBe(true)
    await sleep(0)
    // The popup's answered dialog waits on its page, held up by a second dialog.
    popup.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' })
    popup.fire('Page.javascriptDialogClosed', { result: true })
    popup.fire('Page.javascriptDialogOpening', { type: 'alert', message: 'Bye' })
    // Meanwhile, in the first tab: an action, its dialog, then another action.
    const record = (step: object): void => first.fire('Runtime.bindingCalled', { name: '__retoraRecord', payload: JSON.stringify(step) })
    record({ type: 'click', selector: '#delete' })
    first.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' })
    first.fire('Page.javascriptDialogClosed', { result: false })
    await sleep(0)
    record({ type: 'click', selector: '#next' })
    expect(r.steps.map(({ at: _at, ...s }) => s)).toEqual([
      { type: 'navigate', url: 'https://shop.test/' },
      { type: 'dialog', dialog: 'confirm', message: 'Leave?', accept: true, tab: 1 },
      { type: 'click', selector: '#delete' },
      { type: 'dialog', dialog: 'confirm', message: 'Delete?', accept: false },
      { type: 'click', selector: '#next' }
    ])
  })

  it('flushes a tab that can run while another shows a dialog, and doesn’t wait on the other', async () => {
    const fake = fakeSession()
    const flushed: string[] = []
    const first: typeof fake = {
      ...fake,
      send: async (method: string, params?: { expression?: string }) => {
        if (method === 'Runtime.evaluate') flushed.push(String(params?.expression))
        return {}
      }
    } as typeof fake
    const r = new Recorder(first)
    await r.start('https://shop.test/')
    const popup = fakeSession()
    expect(r.addTab(tab({ session: popup, openedByPage: true }))).toBe(true)
    await sleep(0)
    popup.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' })
    flushed.length = 0
    await r.flush()
    expect(flushed).toEqual(['window.__retoraFlush?.()'])
  })
})

describe('request log', () => {
  it('forgets a tab it drops, and logs no more of it', async () => {
    const [first, popup] = [fakeSession(), fakeSession()]
    const log = new RequestLog(first)
    await log.start()
    await log.add(popup)
    const sent = (s: typeof first, id: string, url: string): void =>
      s.fire('Network.requestWillBeSent', { requestId: id, type: 'Fetch', request: { method: 'GET', url } })
    sent(first, '1', 'https://shop.test/api/cart')
    sent(popup, '1', 'https://shop.test/api/mine')
    log.drop(popup)
    sent(popup, '2', 'https://shop.test/api/mine-again')
    expect(log.since(0).map((r) => r.url)).toEqual(['https://shop.test/api/cart'])
  })
})
