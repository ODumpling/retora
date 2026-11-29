import type { Frame } from '../shared/types'
import type { CdpSession } from './cdp'

/** Upper bound on kept frame data (base64), so reports stay a shareable size. */
const MAX_BYTES = 12 * 1024 * 1024

/** Records the page as JPEG frames for the report's guide and video. */
export class Screencast {
  private frames: (Frame & { pinned?: boolean })[] = []
  private bytes = 0
  private stopped = false

  constructor(
    private session: CdpSession,
    private maxBytes = MAX_BYTES
  ) {}

  async start(): Promise<void> {
    const s = this.session
    s.on('Page.screencastFrame', (p) => {
      s.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined)
      if (this.stopped) return
      this.frames.push({ at: Date.now(), data: p.data })
      this.bytes += p.data.length
      if (this.bytes > this.maxBytes) this.thin()
    })
    await s.send('Page.enable')
    await s.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1280 })
  }

  /** Keeps the latest frame through thinning; the guide shows it for the step that just happened. */
  pin(): void {
    const last = this.frames.at(-1)
    if (last) last.pinned = true
  }

  snapshot(): Frame[] {
    return this.frames.map(({ at, data }) => ({ at, data }))
  }

  async stop(): Promise<void> {
    this.stopped = true
    await this.session.send('Page.stopScreencast').catch(() => undefined)
  }

  /** Drops every other unpinned frame, halving the video's frame rate. */
  private thin(): void {
    let drop = true // keeps the first unpinned frame, drops the second, and so on
    const last = this.frames.at(-1)
    this.frames = this.frames.filter((f) => {
      if (f.pinned || f === last) return true
      drop = !drop
      return !drop
    })
    this.bytes = this.frames.reduce((n, f) => n + f.data.length, 0)
  }
}
