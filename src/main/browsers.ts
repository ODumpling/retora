import { chromium, type Page } from 'playwright-core'
import type { BrowserKind } from '../shared/types'
import type { CdpSession } from './cdp'

export interface BrowserHandle {
  session: CdpSession
  /** Present for Chrome/Edge; used by tests to drive the page like a user. */
  page?: Page
  onClosed(listener: () => void): void
  close(): Promise<void>
}

export type InAppLauncher = () => Promise<BrowserHandle>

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
  const context = await browser.newContext({ viewport: null })
  const page = await context.newPage()
  const session = (await context.newCDPSession(page)) as unknown as CdpSession
  let closed = false
  const listeners: (() => void)[] = []
  const fire = (): void => {
    if (closed) return
    closed = true
    listeners.forEach((l) => l())
  }
  page.on('close', fire)
  browser.on('disconnected', fire)
  return {
    session,
    page,
    onClosed: (l) => void listeners.push(l),
    close: async () => {
      await browser.close().catch(() => undefined)
    }
  }
}

export async function launchBrowser(kind: BrowserKind, inApp: InAppLauncher): Promise<BrowserHandle> {
  return kind === 'inapp' ? inApp() : launchExternal(kind)
}
