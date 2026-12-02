import type { LoggedRequest } from '../shared/requests'
import type { NetworkEntry } from '../shared/types'
import type { CdpSession } from './cdp'

const MAX_ENTRIES = 1000
const MAX_BODY = 64 * 1024
const BODY_TYPES = new Set(['XHR', 'Fetch', 'Document'])

/** Records request/response details from a CDP session. */
export class NetworkCapture {
  private entries = new Map<string, NetworkEntry>()
  private startTs = new Map<string, number>()

  /** Tabs being recorded, to tell their request ids apart; and tabs no longer recorded. */
  private tabs = new Map<CdpSession, number>()
  private dropped = new Set<number>()

  constructor(private session: CdpSession) {}

  start(): Promise<void> {
    return this.add(this.session)
  }

  /** Records another tab's requests too, such as a popup the page opened. */
  async add(s: CdpSession): Promise<void> {
    const tab = this.tabs.size
    this.tabs.set(s, tab)
    const key = (requestId: string): string => `${tab}:${requestId}`
    s.on('Network.requestWillBeSent', (p) => {
      if (this.dropped.has(tab)) return
      const id = key(p.requestId)
      if (this.entries.size >= MAX_ENTRIES && !this.entries.has(id)) return
      this.entries.set(id, {
        requestId: p.requestId,
        method: p.request.method,
        url: p.request.url,
        resourceType: p.type ?? 'Other',
        requestHeaders: p.request.headers ?? {},
        postData: p.request.postData,
        // Retora's clock, like step times; the page announces an action before its requests arrive.
        startedAt: Date.now()
      })
      this.startTs.set(id, p.timestamp)
    })
    s.on('Network.responseReceived', (p) => {
      const e = this.entries.get(key(p.requestId))
      if (!e) return
      e.status = p.response.status
      e.statusText = p.response.statusText
      e.responseHeaders = p.response.headers
      e.mimeType = p.response.mimeType
    })
    s.on('Network.loadingFinished', (p) => {
      const e = this.entries.get(key(p.requestId))
      if (!e) return
      e.durationMs = Math.round((p.timestamp - (this.startTs.get(key(p.requestId)) ?? p.timestamp)) * 1000)
      if (!BODY_TYPES.has(e.resourceType)) return
      s.send('Network.getResponseBody', { requestId: p.requestId })
        .then((b: { body: string; base64Encoded: boolean }) => {
          e.responseBody = b.base64Encoded ? '[binary body omitted]' : truncate(b.body)
        })
        .catch(() => undefined)
    })
    s.on('Network.loadingFailed', (p) => {
      const e = this.entries.get(key(p.requestId))
      if (e) e.failed = p.errorText
    })
    await s.send('Network.enable')
  }

  /** Forgets a tab's requests, and records no more of them: it turned out not to be the page's. */
  drop(s: CdpSession): void {
    const tab = this.tabs.get(s)
    if (tab === undefined) return
    this.dropped.add(tab)
    for (const id of this.entries.keys()) if (id.startsWith(`${tab}:`)) this.entries.delete(id)
  }

  snapshot(): NetworkEntry[] {
    return [...this.entries.values()].map((e) => ({ ...e }))
  }
}

function truncate(body: string): string {
  return body.length > MAX_BODY ? body.slice(0, MAX_BODY) + `\n…[truncated ${body.length - MAX_BODY} chars]` : body
}

/** Page loads and the page's own fetches: the requests a person usually checks. */
export const isPageOrFetch = (resourceType: string): boolean => ['XHR', 'Fetch', 'Document'].includes(resourceType)

/** Requests a log keeps; enough for a long recording, and small, as only method, URL and status are kept. */
const MAX_LOGGED = 10_000

type Logged = LoggedRequest & { resourceType: string }

/**
 * Keeps the method, URL and status of each request a page makes, for network checks.
 * A redirect counts as its own request, with its 3xx status.
 */
export class RequestLog {
  private list: Logged[] = []
  private current = new Map<string, Logged>()
  /** Tabs being logged, to tell their request ids apart; the tab of each request; and tabs no longer logged. */
  private tabs = new Map<CdpSession, number>()
  private tabOf = new WeakMap<Logged, number>()
  private dropped = new Set<number>()

  constructor(private session: CdpSession) {}

  start(): Promise<void> {
    return this.add(this.session)
  }

  /** Logs another tab's requests too, such as a popup the page opened. */
  async add(s: CdpSession): Promise<void> {
    const tab = this.tabs.size
    this.tabs.set(s, tab)
    const key = (requestId: string): string => `${tab}:${requestId}`
    s.on('Network.requestWillBeSent', (p) => {
      if (this.dropped.has(tab)) return
      const prev = this.current.get(key(p.requestId))
      if (prev && p.redirectResponse) prev.status = p.redirectResponse.status
      if (this.list.length >= MAX_LOGGED) this.list.splice(0, this.list.length - MAX_LOGGED + 1)
      const entry: Logged = { method: p.request.method, url: p.request.url, startedAt: Date.now(), resourceType: p.type ?? 'Other' }
      this.current.set(key(p.requestId), entry)
      this.tabOf.set(entry, tab)
      this.list.push(entry)
    })
    // The status the page got: a response revalidated from the cache counts as the cached 200, so a check doesn't depend on what's cached.
    s.on('Network.responseReceived', (p) => {
      const e = this.current.get(key(p.requestId))
      if (e) e.status = p.response.status
    })
    s.on('Network.loadingFinished', (p) => this.current.delete(key(p.requestId)))
    s.on('Network.loadingFailed', (p) => {
      const e = this.current.get(key(p.requestId))
      if (e && e.status === undefined) e.failed = p.errorText
      this.current.delete(key(p.requestId))
    })
    await s.send('Network.enable')
  }

  /** Forgets a tab's requests, and logs no more of them: it turned out not to be the page's. */
  drop(s: CdpSession): void {
    const tab = this.tabs.get(s)
    if (tab === undefined) return
    this.dropped.add(tab)
    this.list = this.list.filter((e) => this.tabOf.get(e) !== tab)
  }

  /** Requests started at or after `from`, oldest first, with their resource type (Document, XHR, Image, …). */
  since(from: number): (LoggedRequest & { resourceType: string })[] {
    return this.list.filter((e) => e.startedAt >= from).map((e) => ({ ...e }))
  }
}
