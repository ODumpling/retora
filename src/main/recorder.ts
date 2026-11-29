import type { Step } from '../shared/types'
import type { CdpSession } from './cdp'
import { pageRecorderSource } from './pageRecorder'

/** Ignore navigations this soon after a user action; the action caused them. */
const ACTION_NAV_WINDOW_MS = 2000

/** Records user actions in a page as replayable steps. */
export class Recorder {
  readonly steps: Step[] = []
  private lastActionAt = 0
  private mainFrameId?: string
  private loadStartedAt?: number
  private listeners: ((step: Step) => void)[] = []

  constructor(private session: CdpSession) {}

  onStep(listener: (step: Step) => void): void {
    this.listeners.push(listener)
  }

  async start(startUrl: string): Promise<void> {
    const s = this.session
    s.on('Runtime.bindingCalled', (p) => {
      if (p.name !== '__retoraRecord') return
      try {
        this.push({ ...JSON.parse(p.payload), at: Date.now() })
      } catch {
        // malformed payload from page; ignore
      }
    })
    // A navigation commits after its document request; remember when it began.
    s.on('Page.frameStartedLoading', (p) => {
      if (!this.mainFrameId || p.frameId === this.mainFrameId) this.loadStartedAt = Date.now()
    })
    s.on('Page.frameNavigated', (p) => {
      if (p.frame.parentId || (this.mainFrameId && p.frame.id !== this.mainFrameId)) return
      this.mainFrameId = p.frame.id
      const url: string = p.frame.url
      const last = [...this.steps].reverse().find((st) => st.type === 'navigate')
      if (Date.now() - this.lastActionAt < ACTION_NAV_WINDOW_MS) return
      if (last && last.type === 'navigate' && last.url === url) return
      const at = Date.now()
      this.push({ type: 'navigate', url, at, ...(this.loadStartedAt ? { span: { from: this.loadStartedAt, to: at } } : {}) })
    })
    await s.send('Page.enable')
    await s.send('Runtime.enable')
    await s.send('Runtime.addBinding', { name: '__retoraRecord' })
    await s.send('Page.addScriptToEvaluateOnNewDocument', { source: pageRecorderSource })
    this.push({ type: 'navigate', url: startUrl, at: Date.now() })
    this.lastActionAt = Date.now() // redirects of the start URL are not new steps
    const res = await s.send('Page.navigate', { url: startUrl })
    if (res.errorText) throw new Error(`Could not open ${startUrl}: ${res.errorText}`)
  }

  private push(step: Step): void {
    if (step.type !== 'navigate') this.lastActionAt = step.at
    this.steps.push(step)
    this.listeners.forEach((l) => l(step))
  }
}
