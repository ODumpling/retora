import type { Frame } from '../shared/types'
import type { CdpSession } from './cdp'

/** Upper bound on kept frame data (base64), so reports stay a shareable size. */
const MAX_BYTES = 12 * 1024 * 1024

/** Records the page as JPEG frames for the report's guide and video. */
export class Screencast {
  private frames: (Frame & { pinned?: boolean })[] = []
  private bytes = 0
  /** The tab whose frames are kept. */
  private shown: CdpSession
  /** Each tab's latest frame, shown or not, so switching to a tab starts with how it looks now. */
  private latest = new Map<CdpSession, string>()

  constructor(
    private session: CdpSession,
    private maxBytes = MAX_BYTES
  ) {
    this.shown = session
  }

  start(): Promise<void> {
    return this.add(this.session)
  }

  /** Records another tab too, such as a popup the page opened. Only the shown tab's frames are kept. */
  async add(s: CdpSession): Promise<void> {
    s.on('Page.screencastFrame', (p) => {
      s.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined)
      this.latest.set(s, p.data)
      if (s === this.shown) this.keep(p.data)
    })
    await s.send('Page.enable')
    await s.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1280 })
  }

  /** Keeps the frames of this tab from now on: the one the user or the replay is working in. */
  show(s: CdpSession): void {
    if (s === this.shown) return
    this.shown = s
    // A page that isn't changing sends no frames, so the tab's last one stands for it from now.
    const data = this.latest.get(s)
    if (data) this.keep(data)
  }

  private keep(data: string): void {
    this.frames.push({ at: Date.now(), data })
    this.bytes += data.length
    if (this.bytes > this.maxBytes) this.thin()
  }

  /** Keeps the latest frame through thinning; the guide shows it for the step that just happened. */
  pin(): void {
    const last = this.frames.at(-1)
    if (last) last.pinned = true
  }

  snapshot(): Frame[] {
    return this.frames.map(({ at, data }) => ({ at, data }))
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
