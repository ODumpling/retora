import type { Route } from 'playwright-core'
import { findMock, mockUrl, normalizedMocks } from '../shared/mocks'
import type { MockedRequest, MockHeader, MockResponse } from '../shared/types'
import type { BrowserHandle } from './browsers'
import type { CdpSession } from './cdp'

/** A URL as a Fetch.enable pattern, which treats * and ? as wildcards and \ as their escape. */
export const urlPattern = (url: string): string => url.replace(/[\\*?]/g, (c) => `\\${c}`)

interface Paused {
  requestId: string
  request: { method: string; url: string; headers?: Record<string, string> }
}

/**
 * Answers a replay's requests that match the test's mocks, in every tab and popup the page opens and their iframes.
 * In Chrome and Edge, through Playwright's routing, which reaches a popup from its first request and answers CORS
 * preflights; in the in-app browser, through the CDP Fetch domain of each tab and cross-site iframe.
 */
export class ResponseMocks {
  private hits: MockedRequest[] = []
  private sessions = new Set<CdpSession>()
  /** Set when Playwright answers for the whole browser, so tabs need nothing more. */
  private routed = false

  private mocks: MockResponse[]

  constructor(mocks: MockResponse[]) {
    this.mocks = normalizedMocks(mocks)
  }

  /** Starts answering in the browser: before its first tab opens the test's page. */
  async attach(handle: BrowserHandle): Promise<void> {
    if (!this.mocks.length) return
    if (handle.page) {
      const urls = new Set(this.mocks.map((m) => m.url))
      const mocked = (url: URL): boolean => {
        try {
          return urls.has(mockUrl(url.href))
        } catch {
          return false
        }
      }
      await handle.page.context().route(mocked, (route) => this.route(route))
      this.routed = true
      return this.add(handle.session)
    }
    // A popup's session as it opens, before its first request.
    handle.onPopupSession?.((s) => void this.add(s).catch(() => undefined))
    await this.add(handle.session)
  }

  /**
   * Answers the requests of a tab (and its cross-site iframes, now and later), unless Playwright answers for the
   * browser. Either way the tab's requests skip the site's service worker, whose own fetches neither would see.
   */
  async add(session: CdpSession): Promise<void> {
    if (!this.mocks.length || this.sessions.has(session)) return
    this.sessions.add(session)
    // Sent at once, before anything else: a popup is added as it opens, and its first request mustn't get past.
    let fetching: Promise<unknown> = Promise.resolve()
    if (!this.routed) {
      session.on('Fetch.requestPaused', (p: Paused) => void this.answer(session, p))
      // Requests to the mocked sites pause, and are matched as findMock reads them: the browser can write a URL
      // differently from mockUrl (say, a quote in the query), which an exact pattern would let past.
      const origins = [...new Set(this.mocks.map((m) => new URL(m.url).origin))]
      const patterns = origins.map((origin) => ({ urlPattern: `${urlPattern(origin)}/*`, requestStage: 'Request' }))
      fetching = session.send('Fetch.enable', { patterns })
    }
    session.onFrameSession?.((frame) => void this.add(frame).catch(() => undefined))
    // Sent together, as the browser takes commands in order: no gap for a service worker to answer in.
    const bypass = [session.send('Network.enable'), session.send('Network.setBypassServiceWorker', { bypass: true })].map((p) => p.catch(() => undefined))
    await Promise.all([fetching, ...bypass])
  }

  /**
   * The mock for a request, noted as answered, with how to note how the answer went; undefined if none answers it.
   * A delayed answer is pending until it's given, so a report made while the request still waits says so.
   */
  private hit(method: string, url: string): { mock: MockResponse; answered: () => void; refused: () => void } | undefined {
    const mock = findMock(this.mocks, method, url)
    if (!mock) return undefined
    const outcome = mock.fail ? { failed: true } : { status: mock.status }
    const hit: MockedRequest = { method: mock.method, url: mock.url, at: Date.now(), ...(mock.delayMs ? { delayMs: mock.delayMs, pending: true } : outcome) }
    this.hits.push(hit)
    return {
      mock,
      answered: () => {
        delete hit.pending
        Object.assign(hit, outcome)
      },
      // The page or browser went away while the request waited, or the browser refused the answer.
      refused: () => {
        delete hit.pending
        delete hit.status
        hit.failed = true
      }
    }
  }

  private async route(route: Route): Promise<void> {
    const req = route.request()
    const hit = this.hit(req.method(), req.url())
    try {
      if (!hit) return await route.fallback()
      const { mock } = hit
      if (mock.delayMs) await sleep(mock.delayMs)
      // Playwright adds the CORS headers a cross-site request needs, unless the mock sets its own.
      if (mock.fail) await route.abort('failed')
      else await route.fulfill({ status: mock.status, headers: headerObject(mock.headers), body: Buffer.from(mock.body, mock.base64 ? 'base64' : 'utf8') })
      hit.answered()
    } catch {
      // The page or browser went away while the request waited, or the browser refused the answer: fail the
      // request rather than leave it waiting, and don't report it as answered.
      hit?.refused()
      await route.abort('failed').catch(() => undefined)
    }
  }

  private async answer(s: CdpSession, p: Paused): Promise<void> {
    const { method, url, headers = {} } = p.request
    const hit = this.hit(method, url)
    try {
      if (!hit) {
        const preflight = method === 'OPTIONS' && header(headers, 'access-control-request-method')
        // A cross-site request the page sends with a preflight: the mock answers it, not the site, which may be down.
        if (preflight && findMock(this.mocks, preflight, url)) {
          return await s.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: preflightHeaders(headers) })
        }
        return await s.send('Fetch.continueRequest', { requestId: p.requestId })
      }
      const { mock } = hit
      if (mock.delayMs) await sleep(mock.delayMs)
      if (mock.fail) await s.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' })
      else {
        await s.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: mock.status,
          responseHeaders: withCors(mock.headers, url, headers),
          body: mock.base64 ? mock.body : Buffer.from(mock.body).toString('base64')
        })
      }
      hit.answered()
    } catch {
      // As for Playwright's routes: a request the browser won't take this answer for fails rather than waits.
      hit?.refused()
      await s.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' }).catch(() => undefined)
    }
  }

  /** The requests answered so far, in the order they were sent. */
  snapshot(): MockedRequest[] {
    return this.hits.map((h) => ({ ...h }))
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function header(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1]
}

/** Headers as Playwright takes them: repeats joined, cookies one per line. */
function headerObject(headers: MockHeader[]): Record<string, string> {
  // Without a prototype, so a header called constructor or __proto__ is just a header.
  const out: Record<string, string> = Object.create(null)
  for (const { name, value } of headers) {
    const key = Object.keys(out).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name
    out[key] = Object.hasOwn(out, key) ?`${out[key]}${key.toLowerCase() === 'set-cookie' ? '\n' : ', '}${value}` : value
  }
  return out
}

/**
 * The mock's headers, letting the page read its answer to a cross-site request, as Playwright does in Chrome and Edge:
 * a mock pasted from a cURL command has no CORS headers, and without them the browser hides the answer from the page.
 */
function withCors(own: MockHeader[], url: string, request: Record<string, string>): MockHeader[] {
  const origin = header(request, 'origin')?.trim()
  if (!origin || origin === new URL(url).origin || own.some((h) => h.name.toLowerCase() === 'access-control-allow-origin')) return own
  return [...own, { name: 'Access-Control-Allow-Origin', value: origin }, { name: 'Access-Control-Allow-Credentials', value: 'true' }, { name: 'Vary', value: 'Origin' }]
}

/** An answer to a CORS preflight allowing what the request asks for. */
function preflightHeaders(request: Record<string, string>): MockHeader[] {
  const asked = header(request, 'access-control-request-headers')
  return [
    { name: 'Access-Control-Allow-Origin', value: header(request, 'origin') ?? '*' },
    { name: 'Access-Control-Allow-Credentials', value: 'true' },
    { name: 'Access-Control-Allow-Methods', value: header(request, 'access-control-request-method') ?? '*' },
    ...(asked ? [{ name: 'Access-Control-Allow-Headers', value: asked }] : []),
    { name: 'Vary', value: 'Origin' }
  ]
}
