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

  constructor(private session: CdpSession) {}

  async start(): Promise<void> {
    const s = this.session
    s.on('Network.requestWillBeSent', (p) => {
      if (this.entries.size >= MAX_ENTRIES && !this.entries.has(p.requestId)) return
      this.entries.set(p.requestId, {
        requestId: p.requestId,
        method: p.request.method,
        url: p.request.url,
        resourceType: p.type ?? 'Other',
        requestHeaders: p.request.headers ?? {},
        postData: p.request.postData,
        // Retora's clock, like step times; the page announces an action before its requests arrive.
        startedAt: Date.now()
      })
      this.startTs.set(p.requestId, p.timestamp)
    })
    s.on('Network.responseReceived', (p) => {
      const e = this.entries.get(p.requestId)
      if (!e) return
      e.status = p.response.status
      e.statusText = p.response.statusText
      e.responseHeaders = p.response.headers
      e.mimeType = p.response.mimeType
    })
    s.on('Network.loadingFinished', (p) => {
      const e = this.entries.get(p.requestId)
      if (!e) return
      e.durationMs = Math.round((p.timestamp - (this.startTs.get(p.requestId) ?? p.timestamp)) * 1000)
      if (!BODY_TYPES.has(e.resourceType)) return
      s.send('Network.getResponseBody', { requestId: p.requestId })
        .then((b: { body: string; base64Encoded: boolean }) => {
          e.responseBody = b.base64Encoded ? '[binary body omitted]' : truncate(b.body)
        })
        .catch(() => undefined)
    })
    s.on('Network.loadingFailed', (p) => {
      const e = this.entries.get(p.requestId)
      if (e) e.failed = p.errorText
    })
    await s.send('Network.enable')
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

  constructor(private session: CdpSession) {}

  async start(): Promise<void> {
    const s = this.session
    s.on('Network.requestWillBeSent', (p) => {
      const prev = this.current.get(p.requestId)
      if (prev && p.redirectResponse) prev.status = p.redirectResponse.status
      if (this.list.length >= MAX_LOGGED) this.list.splice(0, this.list.length - MAX_LOGGED + 1)
      const entry: Logged = { method: p.request.method, url: p.request.url, startedAt: Date.now(), resourceType: p.type ?? 'Other' }
      this.current.set(p.requestId, entry)
      this.list.push(entry)
    })
    // The status the page got: a response revalidated from the cache counts as the cached 200, so a check doesn't depend on what's cached.
    s.on('Network.responseReceived', (p) => {
      const e = this.current.get(p.requestId)
      if (e) e.status = p.response.status
    })
    s.on('Network.loadingFinished', (p) => this.current.delete(p.requestId))
    s.on('Network.loadingFailed', (p) => {
      const e = this.current.get(p.requestId)
      if (e && e.status === undefined) e.failed = p.errorText
      this.current.delete(p.requestId)
    })
    await s.send('Network.enable')
  }

  /** Requests started at or after `from`, oldest first, with their resource type (Document, XHR, Image, …). */
  since(from: number): (LoggedRequest & { resourceType: string })[] {
    return this.list.filter((e) => e.startedAt >= from).map((e) => ({ ...e }))
  }
}
