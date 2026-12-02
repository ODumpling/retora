import { isCriterion } from '../shared/requests'
import type { PickedElement, Step } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'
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
  private resolvePick?: (picked: PickedElement | null) => void
  /** While paused, what the user does in the page isn't recorded. Set to the page's URL when paused. */
  private pausedAt?: string
  /** pause() is under way: picks must not start, though typing it flushes is still recorded. */
  private pausingNow = false
  /** The page now loading started while paused, so no recorded action caused it. */
  private loadStartedPaused = false
  /** The user went back, forward, reloaded or typed an address; the next page is theirs, not an action's. */
  private userNavPending = false

  constructor(private session: CdpSession) {}

  onStep(listener: (step: Step) => void): void {
    this.listeners.push(listener)
  }

  async start(startUrl: string): Promise<void> {
    const s = this.session
    s.on('Runtime.bindingCalled', (p) => {
      if (p.name !== '__retoraRecord') return
      let data
      try {
        data = JSON.parse(p.payload)
      } catch {
        return // malformed payload from page; ignore
      }
      if (data && typeof data === 'object' && 'pick' in data) this.endPick(data.pick ?? null)
      else if (!this.paused) this.push({ ...data, at: Date.now() })
    })
    // A navigation commits after its document request; remember when it began.
    s.on('Page.frameStartedLoading', (p) => {
      if (!this.mainFrameId || p.frameId === this.mainFrameId) {
        this.loadStartedAt = Date.now()
        this.loadStartedPaused = this.paused
      }
    })
    s.on('Page.frameNavigated', (p) => {
      if (p.frame.parentId || (this.mainFrameId && p.frame.id !== this.mainFrameId)) return
      this.mainFrameId = p.frame.id
      this.endPick(null) // the picker went with the old document
      const byUser = this.userNavPending
      this.userNavPending = false
      if (this.paused) return
      const url: string = p.frame.url
      const last = [...this.steps].reverse().find((st) => st.type === 'navigate')
      if (!byUser && !this.loadStartedPaused && Date.now() - this.lastActionAt < ACTION_NAV_WINDOW_MS) return
      // A redirect, or a reload of the page a step just went to, adds nothing.
      const repeat = byUser ? this.steps.at(-1) : last
      if (repeat && repeat.type === 'navigate' && repeat.url === url) return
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

  /**
   * The user moved the page with the browser's controls. The page it lands on is a step even if an action
   * just happened or a step already went there: going back to the start page must replay as going there.
   * Stopping the page cancels a navigation that hasn't landed.
   */
  userNavigated(kind: 'go' | 'stop'): void {
    this.userNavPending = kind === 'go'
  }

  get paused(): boolean {
    return this.pausedAt !== undefined
  }

  /** Pausing, but not yet paused. */
  get pausing(): boolean {
    return this.pausingNow
  }

  /** Stops recording what the user does. Typing so far is recorded first. */
  async pause(): Promise<void> {
    if (this.paused) return
    this.pausingNow = true
    try {
      await evaluate(this.session, 'window.__retoraFlush?.()').catch(() => undefined)
      this.cancelPick()
      this.pausedAt = await this.currentUrl()
    } finally {
      this.pausingNow = false
    }
  }

  /**
   * Records again. If the user moved to another page while paused, a step goes to that page,
   * so a replay continues where the recording does.
   */
  async resume(): Promise<Step | undefined> {
    if (!this.paused) return
    const pausedAt = this.pausedAt
    await evaluate(this.session, 'window.__retoraDiscard?.()').catch(() => undefined)
    const url = await this.currentUrl()
    this.pausedAt = undefined
    if (!url || url === pausedAt) return
    const step: Step = { type: 'navigate', url, at: Date.now() }
    this.push(step)
    return step
  }

  private async currentUrl(): Promise<string> {
    return (await evaluate<string>(this.session, 'location.href').catch(() => undefined)) ?? ''
  }

  /** Adds a step that didn't come from the page, such as a capture or check. */
  add(step: Step): void {
    this.push(step)
  }

  remove(index: number): void {
    this.steps.splice(index, 1)
  }

  /** Lets the user click an element in the page. Resolves null if they cancel or the page changes. */
  async pick(hint: string): Promise<PickedElement | null> {
    this.endPick(null)
    const picked = new Promise<PickedElement | null>((r) => (this.resolvePick = r))
    const started = await evaluate<boolean>(
      this.session,
      `typeof window.__retoraPick === 'function' ? (window.__retoraPick(${JSON.stringify(hint)}), true) : false`
    )
    if (!started) {
      this.endPick(null)
      throw new Error('This page can’t be picked from. Wait for it to load, or move to a page of the site.')
    }
    return picked
  }

  cancelPick(): void {
    this.endPick(null)
    evaluate(this.session, 'window.__retoraCancelPick?.()').catch(() => undefined)
  }

  private endPick(picked: PickedElement | null): void {
    const resolve = this.resolvePick
    this.resolvePick = undefined
    resolve?.(picked)
  }

  private push(step: Step): void {
    // Captures and checks only read the page, so they don't cause navigations.
    if (step.type !== 'navigate' && step.type !== 'capture' && !isCriterion(step)) this.lastActionAt = step.at
    this.steps.push(step)
    this.listeners.forEach((l) => l(step))
  }
}
