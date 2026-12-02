import { chromium, type BrowserContext, type CDPSession, type Dialog, type Frame, type Page } from 'playwright-core'
import { POPUP_FULL_SCREEN } from '../shared/screens'
import type { BrowserKind, ScreenSize } from '../shared/types'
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
  /**
   * Each popup's session the moment it attaches, before the popup's first request and before `onNewTab` announces it,
   * for setup its first page load needs. In-app browser only; Playwright sets up Chrome and Edge's popups itself.
   */
  onPopupSession?(listener: (session: CdpSession) => void): void
  /** The user moved the page with the browser's own controls (back, forward, reload, address bar), or stopped it. In-app browser only. */
  onUserNavigation?(listener: (kind: 'go' | 'stop') => void): void
  close(): Promise<void>
}

export interface LaunchOptions {
  /** Run without a visible window, as replays do unless the user wants to watch. */
  headless: boolean
  /** For a replay: a dialog nobody answers is dismissed, as no user is there to answer it. */
  replay?: boolean
  /** Screen size or device the page runs at; by default the window's own size (headless: HEADLESS_VIEWPORT). */
  screen?: ScreenSize
  /**
   * Keep the site's service workers out, as a replay with mocked responses does: a worker could answer in a mock's
   * place. Chrome and Edge block them from the start; the in-app browser bypasses them per tab (see ResponseMocks).
   */
  blockServiceWorkers?: boolean
}

/**
 * How long a replay leaves a popup's dialog to the replayer before dismissing it. A popup that asks as it opens
 * can do so before Retora attaches to it, so Retora never hears of that dialog, which would stall the replay.
 */
const UNANSWERED_DIALOG_MS = 1000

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
  opts: { headless?: boolean; replay?: boolean; screen?: ScreenSize; blockServiceWorkers?: boolean } = {}
): Promise<BrowserHandle> {
  let browser
  try {
    browser = await chromium.launch({ channel, headless: opts.headless ?? false })
  } catch (err) {
    const name = channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'
    throw new Error(`Could not start ${name}. Is it installed? (${(err as Error).message.split('\n')[0]})`)
  }
  const { screen } = opts
  const context = await browser.newContext({
    ...(screen
      ? {
          viewport: { width: screen.width, height: screen.height },
          deviceScaleFactor: screen.scale ?? 1,
          isMobile: !!screen.mobile,
          hasTouch: !!screen.mobile,
          ...(screen.userAgent ? { userAgent: screen.userAgent } : {})
        }
      : { viewport: opts.headless ? HEADLESS_VIEWPORT : null }),
    ...(opts.blockServiceWorkers ? { serviceWorkers: 'block' as const } : {})
  })
  // On a phone or tablet a popup opens full screen, whatever size window.open asks for. Without the size, Playwright
  // opens it at the test's screen from its first script; with it, at the size asked for.
  if (screen?.mobile) await context.addInitScript(POPUP_FULL_SCREEN)
  const page = await context.newPage()
  // Playwright dismisses dialogs nobody listens for. Leave them to the user while recording and to the replayer,
  // in every tab; listening on the context catches a popup's dialog before Playwright has announced the popup.
  const latest = new Map<Page, Dialog>()
  context.on('dialog', (d) => {
    const p = d.page()
    // Retora attaches to the first tab before it loads, so it answers all of its dialogs.
    if (!opts.replay || !p || p === page) return
    latest.set(p, d)
    // Answered by Retora, or replaced by a newer dialog by then, it isn't this one to dismiss.
    setTimeout(() => {
      if (latest.get(p) !== d) return
      latest.delete(p)
      d.dismiss().catch(() => undefined)
    }, UNANSWERED_DIALOG_MS)
  })
  const session: CdpSession = { ...wrap(await context.newCDPSession(page)), onFrameSession: frameSessions(context, page) }
  const closed = once()
  page.on('close', closed.fire)
  browser.on('disconnected', closed.fire)

  const tabListeners: ((tab: BrowserTab) => void)[] = []
  // Sessions attach one tab at a time, so tabs are announced in the order they opened.
  let opening = Promise.resolve()
  const targetOf = async (s: CdpSession): Promise<{ targetId?: string; openerId?: string } | undefined> =>
    (await s.send('Target.getTargetInfo').catch(() => undefined))?.targetInfo
  const firstTarget = (await targetOf(session))?.targetId
  /** Tabs the page opened, by target id, to tell which tab opened another. */
  const pages = new Map<string, Page>()
  /** Target ids of tabs the user opened themselves, and of tabs those opened: none of them are the page's. */
  const ownTargets = new Set<string>()
  context.on('page', (p) => {
    if (p === page) return
    const openedAt = Date.now()
    const tabClosed = once()
    p.on('close', tabClosed.fire)
    opening = opening.then(async () => {
      const raw = await context.newCDPSession(p).catch(() => undefined)
      // Its iframes are followed as the first tab's are.
      const s: CdpSession | undefined = raw && { ...wrap(raw), onFrameSession: frameSessions(context, p) }
      // A tab that closed before Retora could attach still counts as the page's, as it will on replay.
      const info = s && (await targetOf(s))
      const detach = (): Promise<void> => raw!.detach().catch(() => undefined)
      if (!s || !info) {
        if (s) await detach()
        return announce({ ...closedTab(), openedByPage: true, openedAt, id: p })
      }
      // A tab the user opened themselves (with Ctrl+T, or by Ctrl/⌘-, Shift- or middle-clicking a link) has no
      // opener: it isn't the page's, and a replay won't open it. The browser's opener id stays once the opener has
      // closed, unlike Playwright's opener(), so a popup a closing sign-in window opened still counts.
      if (!info.openerId || ownTargets.has(info.openerId)) {
        if (info.targetId) ownTargets.add(info.targetId)
        await detach()
        return
      }
      if (info.targetId) pages.set(info.targetId, p)
      const opener = info.openerId === firstTarget ? undefined : pages.get(info.openerId)
      announce({ session: s, page: p, onClosed: tabClosed.on, openedByPage: true, openedAt, id: p, ...(opener ? { openerId: opener } : {}) })
    }).catch(() => undefined) // keep announcing later tabs
  })
  const announce = (tab: BrowserTab): void => tabListeners.forEach((l) => l(tab))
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

function wrap(s: CDPSession): CdpSession {
  return {
    send: (method, params) => s.send(method as never, params as never),
    on: (event, listener) => void s.on(event as never, listener)
  }
}

/** Sessions of the page's cross-site iframes, which Chrome runs in processes of their own. */
function frameSessions(context: BrowserContext, page: Page): NonNullable<CdpSession['onFrameSession']> {
  const listeners: ((s: CdpSession) => void)[] = []
  /** By target id. A cross-site iframe's target id is its frame's id, so it comes back when the frame does. */
  const sessions = new Map<string, { raw: CDPSession; session: CdpSession }>()
  const alive = (raw: CDPSession): Promise<boolean> => raw.send('Target.getTargetInfo').then(
    () => true,
    () => false
  )
  const attach = async (frame: Frame): Promise<void> => {
    if (!frame.parentFrame()) return
    let raw: CDPSession
    try {
      raw = await context.newCDPSession(frame)
    } catch {
      return // the frame runs in its parent's process, and the parent's session reaches it
    }
    const id = await raw
      .send('Target.getTargetInfo')
      .then((r) => r.targetInfo.targetId)
      .catch(() => undefined)
    // A frame that navigates within its site keeps its target, and its session. One that left its process and
    // came back (to another site and back again) has a new target with the same id, which needs a new session.
    const known = id ? sessions.get(id) : undefined
    if (!id || (known && (await alive(known.raw)))) return void raw.detach().catch(() => undefined)
    const session = wrap(raw)
    sessions.set(id, { raw, session })
    listeners.forEach((l) => l(session))
  }
  // One frame at a time, so a frame announced twice (attached, then navigated) gets one session.
  let attaching = Promise.resolve()
  const queue = (frame: Frame): void => void (attaching = attaching.then(() => attach(frame)).catch(() => undefined))
  let watching = false
  return (listener) => {
    listeners.push(listener)
    sessions.forEach(({ session }) => listener(session))
    if (watching) return
    watching = true
    page.on('frameattached', queue)
    page.on('framenavigated', queue)
    page.frames().forEach(queue)
  }
}

export async function launchBrowser(kind: BrowserKind, inApp: InAppLauncher, opts: LaunchOptions): Promise<BrowserHandle> {
  return kind === 'inapp' ? inApp(opts) : launchExternal(kind, opts)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** A browser's tabs by number: 0 is the one it started with, then the tabs the page opened, in order. */
export class Tabs {
  private tabs: { session: CdpSession; closed: boolean }[]
  private openListeners: ((session: CdpSession, index: number) => void)[] = []

  constructor(handle: BrowserHandle) {
    const first = { session: handle.session, closed: false }
    this.tabs = [first]
    handle.onClosed(() => (first.closed = true))
    handle.onNewTab((t) => {
      const tab = { session: t.session, closed: false }
      this.tabs.push(tab)
      t.onClosed(() => (tab.closed = true))
      const index = this.tabs.length - 1
      if (!tab.closed) this.openListeners.forEach((l) => l(t.session, index))
    })
  }

  /** Calls `listener` with each tab the page opens from now on, and its number. */
  onOpen(listener: (session: CdpSession, index: number) => void): void {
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

/**
 * Makes the page run at the screen size, emulating a phone or tablet if it is one. Lasts across navigations.
 * For browsers Retora drives through CDP alone (the in-app browser); Playwright does this for Chrome and Edge.
 */
export async function emulateScreen(session: CdpSession, screen: ScreenSize, fit = 1): Promise<void> {
  const mobile = !!screen.mobile
  // One touch point, as Playwright gives Chrome and Edge.
  const touch = { enabled: true, maxTouchPoints: 1 }
  // The size last: a page that has loaded already reads the rest again when it resizes.
  if (screen.userAgent) {
    await session.send('Emulation.setUserAgentOverride', { userAgent: screen.userAgent, userAgentMetadata: userAgentMetadata(screen.userAgent, mobile) })
  }
  if (mobile) {
    await session.send('Emulation.setTouchEmulationEnabled', touch)
    // Cross-site iframes run in processes of their own, which take touch separately (their size is the page's).
    session.onFrameSession?.((frame) => void frame.send('Emulation.setTouchEmulationEnabled', touch).catch(() => undefined))
  }
  const portrait = screen.height >= screen.width
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: screen.width,
    height: screen.height,
    deviceScaleFactor: screen.scale ?? 1,
    mobile,
    screenWidth: screen.width,
    screenHeight: screen.height,
    // Drawn smaller to fit a window that can't take the whole screen; the page still lays out at its size.
    ...(fit < 1 ? { scale: fit } : {}),
    // As Playwright sets it for Chrome and Edge, so a page sees the same device in every browser.
    ...(mobile ? { screenOrientation: portrait ? { type: 'portraitPrimary', angle: 0 } : { type: 'landscapePrimary', angle: 90 } } : {})
  })
}

/** What navigator.userAgentData says for a user agent, worked out as Playwright does for Chrome and Edge. */
export function userAgentMetadata(
  ua: string,
  mobile: boolean
): { mobile: boolean; model: string; architecture: string; platform: string; platformVersion: string } {
  const metadata = { mobile, model: '', architecture: 'x86', platform: 'Windows', platformVersion: '' }
  const android = /Android (\d+(\.\d+)?(\.\d+)?)/.exec(ua)
  const ios = /iPhone OS (\d+(_\d+)?)/.exec(ua) ?? /iPad; CPU OS (\d+(_\d+)?)/.exec(ua)
  const mac = /Mac OS X (\d+(_\d+)?(_\d+)?)/.exec(ua)
  const windows = /Windows\D+(\d+(\.\d+)?(\.\d+)?)/.exec(ua)
  if (android) Object.assign(metadata, { platform: 'Android', platformVersion: android[1], architecture: 'arm' })
  else if (ios) Object.assign(metadata, { platform: 'iOS', platformVersion: ios[1], architecture: 'arm' })
  else if (mac) Object.assign(metadata, { platform: 'macOS', platformVersion: mac[1], ...(ua.includes('Intel') ? {} : { architecture: 'arm' }) })
  else if (windows) Object.assign(metadata, { platform: 'Windows', platformVersion: windows[1] })
  else if (ua.toLowerCase().includes('linux')) metadata.platform = 'Linux'
  if (ua.includes('ARM')) metadata.architecture = 'arm'
  return metadata
}
