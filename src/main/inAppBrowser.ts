import { app, BrowserWindow, ipcMain, screen as displays, session, WebContentsView, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { InAppNavAction, InAppNavState } from '../shared/types'
import { closedTab, emulateScreen, once, userAgentMetadata, type BrowserHandle, type BrowserTab, type LaunchOptions } from './browsers'
import { STATE_SEED_PATH } from './browserState'
import { popupSize } from '../shared/screens'
import { fromElectronDebugger, type CdpSession } from './cdp'
import { normalizeUrl } from './urls'

/** Height of the toolbar above the page, in CSS pixels. Matches the toolbar's layout. */
const TOOLBAR_HEIGHT = 44

interface Browser {
  page: WebContents
  /** Moves the keyboard focus to the address bar. */
  focusAddress(): void
  /** Fires the handle's user-navigation listeners. */
  userNavigated(kind: 'go' | 'stop'): void
}

/**
 * Partitions no open browser uses, emptied when their browser closed. Electron keeps a session for every
 * partition name, so names are reused rather than made anew for each browser.
 */
const freePartitions: string[] = []

/** Empties a browser's cookies, storage, cache and remembered HTTP sign-ins. */
async function emptyStorage(s: Electron.Session): Promise<void> {
  await Promise.all([s.clearStorageData(), s.clearCache(), s.clearAuthCache()])
}

/** A partition for a new browser: an emptied one no browser uses, or a new one. */
async function takePartition(): Promise<string> {
  const reused = freePartitions.pop()
  if (reused) {
    // Emptied again: a page closing with the last browser may have written to it after it was emptied then.
    const emptied = await emptyStorage(session.fromPartition(reused)).then(
      () => true,
      () => false
    )
    if (emptied) return reused
  }
  return `retora-inapp-${randomUUID()}`
}

/** Open in-app browsers by their toolbar's webContents id, so toolbar calls reach their own page. */
const browsers = new Map<number, Browser>()

function navState(page: WebContents): InAppNavState {
  return {
    url: page.getURL(),
    canGoBack: page.navigationHistory.canGoBack(),
    canGoForward: page.navigationHistory.canGoForward(),
    loading: page.isLoading()
  }
}

function navigate(b: Browser, action: InAppNavAction): void {
  const { page } = b
  const history = page.navigationHistory
  switch (action.type) {
    case 'back':
      if (!history.canGoBack()) return
      b.userNavigated('go')
      history.goBack()
      return
    case 'forward':
      if (!history.canGoForward()) return
      b.userNavigated('go')
      history.goForward()
      return
    case 'reload':
      b.userNavigated('go')
      page.reload()
      return
    case 'stop':
      b.userNavigated('stop') // a navigation stopped before it lands never comes
      page.stop()
      return
    case 'go': {
      const url = normalizeUrl(action.url)
      b.userNavigated('go')
      void page.loadURL(url).catch(() => undefined) // a failed load shows the browser's error page
      return
    }
  }
}

/** Handles the toolbar's calls. Call once, before any in-app browser opens. */
export function registerInAppBrowserIpc(): void {
  const browserOf = (e: IpcMainInvokeEvent): Browser => {
    const b = browsers.get(e.sender.id)
    if (!b) throw new Error('This browser has closed.')
    return b
  }
  ipcMain.handle('inapp:state', (e) => navState(browserOf(e).page))
  ipcMain.handle('inapp:navigate', (e, action: InAppNavAction) => navigate(browserOf(e), action))
}

/** The browser shortcut a key press stands for, if any. */
function shortcut(input: Electron.Input): 'back' | 'forward' | 'reload' | 'stop' | 'address' | undefined {
  if (input.type !== 'keyDown') return
  const mac = process.platform === 'darwin'
  const mod = mac ? input.meta && !input.control : input.control && !input.meta
  const key = input.key.toLowerCase()
  if (mod && !input.alt && key === '[') return 'back'
  if (mod && !input.alt && key === ']') return 'forward'
  if (input.alt && !input.meta && !input.control && key === 'arrowleft') return 'back'
  if (input.alt && !input.meta && !input.control && key === 'arrowright') return 'forward'
  if ((mod && !input.alt && key === 'r') || (!mac && key === 'f5')) return 'reload'
  if (mod && !input.alt && key === 'l') return 'address'
  if (key === 'escape' && !mod && !input.alt) return 'stop'
}

/**
 * Opens a separate window as the in-app browser and attaches CDP to its page.
 * A toolbar above the page has back, forward, reload and an address bar. Headless, the window stays hidden.
 */
export async function launchInApp({ headless, replay, screen }: LaunchOptions): Promise<BrowserHandle> {
  const partition = await takePartition()
  // A device's user agent goes on the partition, so every page and popup sends it from its first request.
  // A reused partition gets the default back.
  const browserSession = session.fromPartition(partition)
  browserSession.setUserAgent(screen?.userAgent ?? app.userAgentFallback)
  // And the client hints that say what the device is, which a server may pick its layout by, as Chrome sends them.
  const hints = screen?.userAgent ? userAgentMetadata(screen.userAgent, !!screen.mobile) : undefined
  browserSession.webRequest.onBeforeSendHeaders(
    hints
      ? (details, callback) => {
          const headers = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => !/^sec-ch-ua-(mobile|platform)$/i.test(name)))
          callback({ requestHeaders: { ...headers, 'Sec-CH-UA-Mobile': hints.mobile ? '?1' : '?0', 'Sec-CH-UA-Platform': `"${hints.platform}"` } })
        }
      : null
  )
  // With a screen size, the window fits it, so the emulated page shows whole.
  // On the display the user is on, where the fit is measured.
  const display = displays.getDisplayNearestPoint(displays.getCursorScreenPoint()).workArea
  const win = new BrowserWindow({
    ...(screen ? { x: display.x, y: display.y } : {}),
    width: screen?.width ?? 1280,
    height: (screen?.height ?? 860) + TOOLBAR_HEIGHT,
    useContentSize: !!screen,
    // Shown once it fits the display.
    show: !headless && !screen,
    title: 'Retora – in-app browser',
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true }
  })
  // Recording at a screen bigger than the display, the page is drawn smaller to fit, as in DevTools' device mode.
  // A replay, which Retora drives, isn't.
  const fit = screen && !headless && !replay ? fitToDisplay(win, screen, display) : 1
  const size = screen && { width: Math.round(screen.width * fit), height: Math.round(screen.height * fit) }
  if (size && !headless) {
    win.setContentSize(size.width, size.height + TOOLBAR_HEIGHT)
    // Centred if it fits; a watched replay bigger than the display keeps its title bar on screen to move it by.
    const [width, height] = win.getSize()
    if (width <= display.width && height <= display.height) win.center()
    win.show()
  }
  const toolbar = win.webContents
  // A hidden window must keep its timers and painting going, or the page and screencast stall.
  const view = new WebContentsView({
    // Each browser has its own cookies and storage, kept in memory: it starts empty, like a new Chrome or Edge context,
    // so a recording or replay never sees another's sign-in, and a saved state holds only what this one did.
    webPreferences: { partition, sandbox: true, contextIsolation: true, backgroundThrottling: false }
  })
  const page = view.webContents
  const storage = page.session
  win.contentView.addChildView(view)
  const layout = (): void => {
    const { width, height } = win.getContentBounds()
    view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) })
  }
  layout()
  win.on('resize', layout)

  const navListeners: ((kind: 'go' | 'stop') => void)[] = []
  const browser: Browser = {
    page,
    focusAddress: () => {
      toolbar.focus()
      toolbar.send('inapp:focus-address')
    },
    userNavigated: (kind) => navListeners.forEach((l) => l(kind))
  }
  browsers.set(toolbar.id, browser)

  const sendState = (): void => {
    if (!toolbar.isDestroyed() && !page.isDestroyed()) toolbar.send('inapp:state', navState(page))
  }
  // The blank page the browser opens on, and the one a saved state is loaded on, aren't somewhere to go back to.
  let started = false
  page.on('did-navigate', (_e, url) => {
    if (started || url === 'about:blank' || URL.parse(url)?.pathname === STATE_SEED_PATH) return
    started = true
    page.navigationHistory.clear()
  })
  for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'did-fail-load'] as const) {
    page.on(event as 'did-start-loading', sendState)
  }

  // The toolbar is part of the app: it never navigates or opens windows itself.
  toolbar.setWindowOpenHandler(() => ({ action: 'deny' }))
  toolbar.on('will-navigate', (e) => e.preventDefault())
  // Tabs and popups the page opens get windows of their own, like a sign-in window, and are recorded there.
  const popups = new Set<BrowserWindow>()
  const tabListeners: ((tab: BrowserTab) => void)[] = []
  const popupSessionListeners: ((session: CdpSession) => void)[] = []
  // Tabs are announced one at a time, so in the order they opened, each once it runs at the test's screen.
  let announcing = Promise.resolve()
  const allowPopups = (opener: WebContents): void => {
    /** The popup being opened asked for a size of its own and, at a desktop screen, gets it, as a desktop browser gives it. */
    let ownSize: { width: number; height: number } | undefined
    opener.setWindowOpenHandler(({ url, features }) => {
      // On a phone or tablet a popup takes the whole screen, as the test's other tabs do.
      ownSize = screen && !screen.mobile ? popupSize(features) : undefined
      return /^(https?:|about:blank$)/i.test(url)
        ? {
            action: 'allow',
            overrideBrowserWindowOptions: {
              show: !headless,
              // The size is the page's, as in Chrome and Edge, not the window's with its frame.
              ...(ownSize ? { ...ownSize, useContentSize: true } : size ? { ...size, useContentSize: true } : {}),
              webPreferences: { partition, sandbox: true, contextIsolation: true, backgroundThrottling: false }
            }
          }
        : { action: 'deny' }
    })
    opener.on('did-create-window', (popup) => {
      const atScreen = !!screen && !ownSize
      ownSize = undefined
      const openedAt = Date.now()
      const contents = popup.webContents
      popups.add(popup)
      allowPopups(contents)
      const closed = once()
      popup.on('closed', () => {
        popups.delete(popup)
        closed.fire()
      })
      const known = { openedAt, id: contents, ...(opener !== page ? { openerId: opener } : {}) }
      let tab: BrowserTab
      let emulated = Promise.resolve()
      try {
        contents.debugger.attach('1.3')
        const cdp = windowSession(popup, contents)
        popupSessionListeners.forEach((l) => l(cdp))
        // The popup runs at the test's screen size too, before a step can run in it. It may have started loading
        // already: its window has the size from the start, and its layout follows the rest.
        if (atScreen) emulated = emulateScreen(cdp, screen, fit).catch(() => undefined)
        tab = { session: cdp, onClosed: closed.on, ...known }
      } catch {
        tab = { ...closedTab(), ...known } // closed already; it still takes its number, as it will on replay
      }
      announcing = announcing
        .then(() => emulated)
        .then(() => tabListeners.forEach((l) => l(tab)))
        .catch(() => undefined) // keep announcing later tabs
    })
  }
  allowPopups(page)
  const onKey = (e: Electron.Event, input: Electron.Input): void => {
    const action = shortcut(input)
    if (!action) return
    if (action === 'stop' && !page.isLoading()) return // Escape belongs to the page unless it's loading
    e.preventDefault()
    if (action === 'address') browser.focusAddress()
    else navigate(browser, { type: action })
  }
  // Escape stops a load; otherwise it goes to the page, or to the address bar to undo the typing.
  page.on('before-input-event', onKey)
  toolbar.on('before-input-event', onKey)
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') navigate(browser, { type: 'back' })
    if (cmd === 'browser-forward') navigate(browser, { type: 'forward' })
  })

  const closedListeners: (() => void)[] = []
  win.on('closed', () => {
    browsers.delete(toolbar.id)
    if (!page.isDestroyed()) page.close()
    // Destroyed, as a page can refuse to close and would then keep using the storage about to be emptied.
    popups.forEach((p) => p.isDestroyed() || p.destroy())
    // Emptied before another browser may use it.
    void emptyStorage(storage)
      .then(() => freePartitions.push(partition))
      .catch(() => undefined)
    closedListeners.forEach((l) => l())
  })

  // A load cut short by closing the browser isn't an error.
  if (process.env.ELECTRON_RENDERER_URL) toolbar.loadURL(`${process.env.ELECTRON_RENDERER_URL}/toolbar.html`).catch(() => undefined)
  else toolbar.loadFile(join(__dirname, '../renderer/toolbar.html')).catch(() => undefined)

  page.debugger.attach('1.3')
  await page.loadURL('about:blank')
  const cdp = windowSession(win, page)
  // Once the page has a renderer; it lasts across the navigations that follow.
  if (screen) {
    await emulateScreen(cdp, screen, fit).catch((err: unknown) => {
      if (!win.isDestroyed()) win.destroy() // nobody holds the browser to close it
      throw err
    })
  }
  return {
    session: cdp,
    onClosed: (l) => void closedListeners.push(l),
    onNewTab: (l) => void tabListeners.push(l),
    onPopupSession: (l) => void popupSessionListeners.push(l),
    onUserNavigation: (l) => void navListeners.push(l),
    close: async () => {
      if (!win.isDestroyed()) win.close()
    }
  }
}

/**
 * How much to shrink a page at `screen` so `win`, with its frame, title bar and toolbar, fits the work area of the
 * display it opens on; 1 if it fits already.
 */
function fitToDisplay(win: BrowserWindow, screen: { width: number; height: number }, area: Electron.Rectangle): number {
  const [width, height] = win.getSize()
  const [contentWidth, contentHeight] = win.getContentSize()
  const frame = { width: width - contentWidth, height: height - contentHeight + TOOLBAR_HEIGHT }
  const fit = Math.min(1, (area.width - frame.width) / screen.width, (area.height - frame.height) / screen.height)
  // Rounded down to a whole percent, so rounding never makes the window overflow.
  return Math.max(0.01, Math.floor(fit * 100) / 100)
}

/** CDP for a page shown in `win`. Bringing the page to the front means focusing its window, if it's shown. */
function windowSession(win: BrowserWindow, page: WebContents): CdpSession {
  const cdp = fromElectronDebugger(page.debugger)
  return {
    send: (method, params) => {
      if (method !== 'Page.bringToFront') return cdp.send(method, params)
      if (!win.isDestroyed() && win.isVisible()) {
        win.focus()
        page.focus()
      }
      return Promise.resolve({} as never)
    },
    on: cdp.on,
    onFrameSession: cdp.onFrameSession
  }
}
