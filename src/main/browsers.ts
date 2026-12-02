import { chromium, type Page } from 'playwright-core'
import type { BrowserKind } from '../shared/types'
import type { CdpSession } from './cdp'

/** A tab or popup the page opened, such as a sign-in window. */
export interface BrowserTab {
  session: CdpSession
  /** Present for Chrome/Edge; used by tests to drive the page like a user. */
  page?: Page
  /**
   * The browser knows the page opened it (Chrome and Edge tell by its opener), so it isn't a link the user opened
   * in a tab of their own. Missing in the in-app browser, which can't tell them apart.
   */
  openedByPage?: true
  /** When it opened (epoch ms), which may be a moment before it's announced. */
  openedAt: number
  /** Stands for the tab, to tell which tab opened another. */
  id: object
  /** The tab that opened it, by `id`; missing when the first tab did. */
  openerId?: object
  /** Called when the tab closes; straight away if it already has. */
  onClosed(listener: () => void): void
}

export interface BrowserHandle {
  session: CdpSession
  /** Present for Chrome/Edge; used by tests to drive the page like a user. */
  page?: Page
  onClosed(listener: () => void): void
  /** A tab or popup opened by the page, announced in the order they opened. */
  onNewTab(listener: (tab: BrowserTab) => void): void
  /** The user moved the page with the browser's own controls (back, forward, reload, address bar), or stopped it. In-app browser only. */
  onUserNavigation?(listener: (kind: 'go' | 'stop') => void): void
  close(): Promise<void>
}

export interface LaunchOptions {
  /** Run without a visible window, as replays do unless the user wants to watch. */
  headless: boolean
}

export type InAppLauncher = (opts: LaunchOptions) => Promise<BrowserHandle>

/** Viewport of a headless browser, which has no window to size the page. */
const HEADLESS_VIEWPORT = { width: 1280, height: 800 }

/** Something that happens once, such as a tab closing; listeners added afterwards are called straight away. */
export function once(): { fire(): void; on(listener: () => void): void } {
  let fired = false
  const listeners: (() => void)[] = []
  return {
    fire: () => {
      if (fired) return
      fired = true
      listeners.forEach((l) => l())
    },
    on: (l) => (fired ? l() : void listeners.push(l))
  }
}

/** The session of a tab that closed before Retora could attach to it: it still counts as opened. */
const CLOSED_SESSION: CdpSession = {
  send: () => Promise.reject(new Error('The tab has closed.')),
  on: () => undefined
}

/** A tab that opened and closed before Retora could attach to it. */
export function closedTab(): Pick<BrowserTab, 'session' | 'onClosed'> {
  return { session: CLOSED_SESSION, onClosed: (l) => l() }
}

/** Launches the user's installed Chrome or Edge. */
export async function launchExternal(
  channel: 'chrome' | 'msedge',
  opts: { headless?: boolean } = {}
): Promise<BrowserHandle> {
  let browser
  try {
    browser = await chromium.launch({ channel, headless: opts.headless ?? false })
  } catch (err) {
    const name = channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'
    throw new Error(`Could not start ${name}. Is it installed? (${(err as Error).message.split('\n')[0]})`)
  }
  const context = await browser.newContext({ viewport: opts.headless ? HEADLESS_VIEWPORT : null })
  const page = await context.newPage()
  const session = (await context.newCDPSession(page)) as unknown as CdpSession
  const closed = once()
  page.on('close', closed.fire)
  browser.on('disconnected', closed.fire)

  const tabListeners: ((tab: BrowserTab) => void)[] = []
  // Sessions attach one tab at a time, so tabs are announced in the order they opened.
  let opening = Promise.resolve()
  /** Tabs the user opened themselves, and tabs those opened: none of them are the page's. */
  const ownPages = new WeakSet<Page>()
  context.on('page', (p) => {
    if (p === page) return
    const openedAt = Date.now()
    const tabClosed = once()
    p.on('close', tabClosed.fire)
    opening = opening.then(async () => {
      // A tab the user opened themselves (with Ctrl+T, or by Ctrl/⌘-, Shift- or middle-clicking a link) has no
      // opener: it isn't the page's, and a replay won't open it.
      const opener = await p.opener().catch(() => null)
      if ((!opener && !p.isClosed()) || (opener && ownPages.has(opener))) return void ownPages.add(p)
      const s = await context.newCDPSession(p).catch(() => undefined)
      const known = { openedByPage: true as const, openedAt, id: p, ...(opener && opener !== page ? { openerId: opener } : {}) }
      const tab: BrowserTab = s ? { session: s as unknown as CdpSession, page: p, onClosed: tabClosed.on, ...known } : { ...closedTab(), ...known }
      tabListeners.forEach((l) => l(tab))
    }).catch(() => undefined) // keep announcing later tabs
  })
  return {
    session,
    page,
    onClosed: closed.on,
    onNewTab: (l) => void tabListeners.push(l),
    close: async () => {
      await browser.close().catch(() => undefined)
    }
  }
}

export async function launchBrowser(kind: BrowserKind, inApp: InAppLauncher, opts: LaunchOptions): Promise<BrowserHandle> {
  return kind === 'inapp' ? inApp(opts) : launchExternal(kind, opts)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** A browser's tabs by number: 0 is the one it started with, then the tabs the page opened, in order. */
export class Tabs {
  private tabs: { session: CdpSession; closed: boolean }[]
  private openListeners: ((session: CdpSession) => void)[] = []

  constructor(handle: BrowserHandle) {
    const first = { session: handle.session, closed: false }
    this.tabs = [first]
    handle.onClosed(() => (first.closed = true))
    handle.onNewTab((t) => {
      const tab = { session: t.session, closed: false }
      this.tabs.push(tab)
      t.onClosed(() => (tab.closed = true))
      if (!tab.closed) this.openListeners.forEach((l) => l(t.session))
    })
  }

  /** Calls `listener` with each tab the page opens from now on. */
  onOpen(listener: (session: CdpSession) => void): void {
    this.openListeners.push(listener)
  }

  /** The tab's session, waiting up to `timeoutMs` for the page to open it. */
  async get(index: number, timeoutMs: number): Promise<CdpSession> {
    const deadline = Date.now() + timeoutMs
    while (!this.tabs[index]) {
      // With the first tab gone, the browser has closed and won't open more.
      if (this.tabs[0].closed) throw new Error(`The browser closed before the page opened tab ${index + 1}.`)
      if (Date.now() >= deadline) throw new Error(`The page didn’t open tab ${index + 1}.`)
      await sleep(100)
    }
    if (this.tabs[index].closed) throw new Error(`Tab ${index + 1} closed before this step.`)
    return this.tabs[index].session
  }

  isClosed(index: number): boolean {
    return this.tabs[index]?.closed ?? false
  }
}
