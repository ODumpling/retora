import { isCriterion } from '../shared/requests'
import type { PickedElement, Step, UploadFile } from '../shared/types'
import { cleanLocators } from '../shared/locators'
import { MAX_UPLOAD_BYTES } from '../shared/uploads'
import { evaluate, type CdpSession } from './cdp'
import { pageRecorderSource } from './pageRecorder'

/** Ignore navigations this soon after a user action; the action caused them. */
const ACTION_NAV_WINDOW_MS = 2000

type UploadStep = Extract<Step, { type: 'upload' }>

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
  /**
   * The content of the files each upload step chose, by the page's id for the upload. The page reads
   * them after sending the step: undefined while a file is being read, null if it couldn't be.
   */
  private uploads = new Map<string, { step: UploadStep; contents: (Buffer | null | undefined)[] }>()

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
      if (!data || typeof data !== 'object') return
      if ('pick' in data) this.endPick(data.pick ?? null)
      else if ('uploadData' in data) this.receiveUpload(data.uploadData)
      else if (this.paused) return
      else if (data.type === 'upload') this.pushUpload(data)
      else this.push({ ...data, at: Date.now() })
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
      this.dropUnreadUploads() // the old document can't finish reading them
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

  private pushUpload(data: { selector?: unknown; fallbacks?: unknown; files?: unknown; multiple?: unknown; upload?: unknown; rect?: UploadStep['rect'] }): void {
    // The page could send anything: ignore a malformed step or a reused upload id.
    if (typeof data.selector !== 'string' || typeof data.upload !== 'string' || !Array.isArray(data.files) || data.files.length === 0) return
    if (this.uploads.has(data.upload)) return
    const files: UploadFile[] = data.files.map((f) => ({ name: String(f?.name ?? ''), type: String(f?.type ?? ''), size: Number(f?.size) || 0 }))
    const fallbacks = cleanLocators(data.fallbacks)
    const step: UploadStep = { type: 'upload', selector: data.selector, ...(fallbacks ? { fallbacks } : {}), files, ...(data.multiple === true ? { multiple: true } : {}), at: Date.now(), ...(data.rect ? { rect: data.rect } : {}) }
    this.uploads.set(data.upload, { step, contents: files.map(() => undefined) })
    this.push(step)
  }

  private receiveUpload(data: { upload?: unknown; index?: unknown; data?: unknown }): void {
    const entry = typeof data?.upload === 'string' ? this.uploads.get(data.upload) : undefined
    const i = Number(data?.index)
    if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.contents.length || entry.contents[i] !== undefined) return
    // The page checks the size too, but a page script could call the binding itself.
    const content = typeof data.data === 'string' && data.data.length <= Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 ? Buffer.from(data.data, 'base64') : null
    entry.contents[i] = content && content.length <= MAX_UPLOAD_BYTES ? content : null
  }

  /** Files the page hasn't finished reading won't be kept: its document went, or the browser closed. */
  dropUnreadUploads(): void {
    for (const u of this.uploads.values()) u.contents = u.contents.map((c) => (c === undefined ? null : c))
  }

  /**
   * The content of each file the step chose, null for a file that couldn't be kept. Waits up to `timeoutMs`
   * for files the page is still reading; ones it hasn't read by then count as not kept.
   */
  async uploadContents(timeoutMs = 10_000): Promise<Map<Step, (Buffer | null)[]>> {
    const deadline = Date.now() + timeoutMs
    const kept = (): { step: UploadStep; contents: (Buffer | null | undefined)[] }[] =>
      [...this.uploads.values()].filter((u) => this.steps.includes(u.step))
    while (kept().some((u) => u.contents.includes(undefined)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    return new Map(kept().map((u) => [u.step, u.contents.map((c) => c ?? null)]))
  }

  private push(step: Step): void {
    // Captures and checks only read the page, so they don't cause navigations.
    if (step.type !== 'navigate' && step.type !== 'capture' && !isCriterion(step)) this.lastActionAt = step.at
    this.steps.push(step)
    this.listeners.forEach((l) => l(step))
  }
}
