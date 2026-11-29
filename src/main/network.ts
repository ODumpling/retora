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
