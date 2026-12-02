import { escapeTemplate } from '../shared/checks'
import { isCriterion } from '../shared/requests'
import type { DialogKind, PickedElement, Step, StepRect, UploadFile } from '../shared/types'
import { cleanLocators } from '../shared/locators'
import { scrollOffset } from '../shared/scroll'
import { MAX_UPLOAD_BYTES } from '../shared/uploads'
import { cleanBoxPoint } from '../shared/steps'
import type { BrowserTab } from './browsers'
import { evaluate, type CdpSession } from './cdp'
import { FrameTracker, type FramePlace } from './frames'
import { STATE_SEED_PATH } from './browserState'
import { pageRecorderSource } from './pageRecorder'

/**
 * A click, hover, fill, select, press or drag the page sent, with only the fields such a step has, or undefined if it's none
 * of those. Uploads are checked by pushUpload. `at` is set when the step is pushed.
 */
function actionFromPage(d: Record<string, unknown>): Step | undefined {
  if (typeof d.selector !== 'string' || !d.selector) return undefined
  const fallbacks = cleanLocators(d.fallbacks)
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  const r = d.rect as Record<string, unknown> | undefined
  const rect =
    r && typeof r === 'object' && [r.x, r.y, r.width, r.height, r.vw, r.vh].every(num)
      ? ({ x: r.x, y: r.y, width: r.width, height: r.height, vw: r.vw, vh: r.vh } as StepRect)
      : undefined
  const sp = d.span as Record<string, unknown> | undefined
  const span = sp && typeof sp === 'object' && num(sp.from) && num(sp.to) ? { from: sp.from, to: sp.to } : undefined
  const common = { selector: d.selector, at: 0, ...(fallbacks ? { fallbacks } : {}), ...(rect ? { rect } : {}), ...(span ? { span } : {}) }
  switch (d.type) {
    case 'click':
      return { type: 'click', ...common, ...(typeof d.text === 'string' && d.text ? { text: d.text } : {}) }
    case 'hover': {
      const point = cleanBoxPoint(d.point)
      return { type: 'hover', ...common, ...(typeof d.text === 'string' && d.text ? { text: d.text } : {}), ...(point ? { point } : {}) }
    }
    case 'fill':
      if (typeof d.value !== 'string') return undefined
      // What the user typed is typed as it is on replay, even text such as {{name}} meant for the page.
      return d.secret === true ? { type: 'fill', ...common, value: d.value, secret: true } : { type: 'fill', ...common, value: escapeTemplate(d.value) }
    case 'select':
      return typeof d.value === 'string' ? { type: 'select', ...common, value: d.value } : undefined
    case 'press':
      return d.key === 'Enter' ? { type: 'press', ...common, key: 'Enter' } : undefined
    case 'drag': {
      if (typeof d.target !== 'string' || !d.target) return undefined
      const targetFallbacks = cleanLocators(d.targetFallbacks)
      const sourceAt = cleanBoxPoint(d.sourceAt)
      const targetAt = cleanBoxPoint(d.targetAt)
      return {
        type: 'drag',
        ...common,
        target: d.target,
        ...(typeof d.text === 'string' ? { text: d.text } : {}),
        ...(typeof d.targetText === 'string' ? { targetText: d.targetText } : {}),
        ...(sourceAt ? { sourceAt } : {}),
        ...(targetAt ? { targetAt } : {}),
        ...(targetFallbacks ? { targetFallbacks } : {})
      }
    }
    default:
      return undefined
  }
}

/** A step or pick from a page, not an iframe: which iframe it's in is Retora's to say, not the page's. */
function withoutFrame<T extends { frame?: unknown }>({ frame: _fromPage, ...rest }: T): Omit<T, 'frame'> {
  return rest
}

/** Starts picking in a frame, if the recorder is in it; true if it did. The hint shows in a tab's page, not in iframes. */
const pickExpression = (hint: string, showHint: boolean): string =>
  `typeof window.__retoraPick === 'function' ? (window.__retoraPick(${JSON.stringify(hint)}, ${showHint}), true) : false`

/** Ignore navigations this soon after a user action; the action caused them. */
const ACTION_NAV_WINDOW_MS = 2000
/** A tab that opens this soon after the user opened a link in a tab of their own is that tab. */
const USER_TAB_WINDOW_MS = 1000
/** A tab added this soon before the page says the user opened a link in a tab of their own is that tab. */
const LATE_NOTICE_MS = 1000

type UploadStep = Extract<Step, { type: 'upload' }>
type ScrollStep = Extract<Step, { type: 'scroll' }>

/** Dialogs recorded as steps. A beforeunload prompt isn't one: replay can't count on the page showing it. */
const DIALOG_KINDS: string[] = ['alert', 'confirm', 'prompt'] satisfies DialogKind[]

/**
 * How long Retora waits for a page to flush or say its address. A page held up by a dialog runs nothing until it's
 * answered: its own dialog, one in a tab on the same thread (a popup and its opener), or one Retora never heard of
 * (a popup that asked before Retora attached to it).
 */
const PAGE_WAIT_MS = 2000

/** Why something that reads the page can't run now. */
export const DIALOG_OPEN = 'Answer the dialog in the browser first.'

/** A tab being recorded: the first, or one the page opened. */
interface RecordedTab {
  /** Its number in steps: 0 for the first tab, then in the order the page opened them. */
  index: number
  session: CdpSession
  /** Its frames, iframes included, to record in each and say which one a step came from. Set as it's attached. */
  frames?: FrameTracker
  closed: boolean
  mainFrameId?: string
  loadStartedAt?: number
  /** The page now loading started while paused, so no recorded action caused it. */
  loadStartedPaused: boolean
  /** Its URL when recording paused; missing if it was added while pausing. */
  pausedAt?: string
  /** It turned out to be a tab the user opened themselves, after it was added: it's not recorded. */
  dropped?: boolean
  /** The user did something in it, though the step may still be finding its iframe. */
  acted?: boolean
  /** When it was added (epoch ms). */
  addedAt: number
  id: object
  /** The browser knows the page opened it (see BrowserTab). */
  openedByPage?: true
  /** The tab the user was in before they moved to this one. */
  cameFrom?: RecordedTab
  /** When it opened (epoch ms), and the tab that opened it, if not the first (see BrowserTab). */
  openedAt: number
  openerId?: object
  /** A dialog of any kind is open in it, recorded or not: its page runs no script until the dialog is answered. */
  dialogShown?: boolean
  /** The alert, confirm or prompt open in it, recorded once the user answers it. */
  openDialog?: { dialog: DialogKind; message: string }
  /** Where its page is, as its navigations say: read while a dialog is open, when the page can't be asked. */
  lastUrl?: string
  /** Flushing its page for answered dialogs: what it sends came before them, so it's recorded even if the user paused since. */
  flushingAnswered?: number
  /** Its answered dialogs still being added, in order; another tab's dialog doesn't hold them up. */
  dialogs?: Promise<void>
}

/** Records user actions in a page, and in the tabs and popups it opens, as replayable steps. */
export class Recorder {
  readonly steps: Step[] = []
  private tabs: RecordedTab[]
  /** The tab the user is working in: the last one they acted in or that opened. */
  private active: RecordedTab
  private lastActionAt = 0
  private listeners: ((step: Step) => void)[] = []
  private updateListeners: ((index: number, step: Step) => void)[] = []
  /** Which element in which page each scroll step scrolled; only a scroll of the same one merges into it. */
  private scrollers = new WeakMap<Step, string>()
  private tabListeners: ((session: CdpSession) => void)[] = []
  private droppedListeners: ((session: CdpSession) => void)[] = []
  private resolvePick?: (picked: PickedElement | null) => void
  /** Counts picks ended, so a pick still being placed in its iframe when its pick ends isn't delivered. */
  private pickGen = 0
  private pickHint = ''
  /** While paused, what the user does in the page isn't recorded. */
  private isPaused = false
  /** pause() is under way: picks must not start, though typing it flushes is still recorded. */
  private pausingNow = false
  /** The user went back, forward, reloaded or typed an address; the next page is theirs, not an action's. */
  private userNavPending = false
  /**
   * The content of the files each upload step chose, by the page's id for the upload. The page reads
   * them after sending the step: undefined while a file is being read, null if it couldn't be.
   */
  private uploads = new Map<string, { step: UploadStep; tab: number; contents: (Buffer | null | undefined)[] }>()
  /** When the user opened links in tabs of their own (Ctrl/⌘-, Shift- or middle-clicking them), oldest first; those tabs aren't recorded. */
  private userTabs: number[] = []
  /** Tabs that aren't recorded, by their BrowserTab `id`: tabs they open aren't either, as a replay won't open them. */
  private skipped = new WeakSet<object>()
  /** When recording was paused, from pause() being called to resume() finishing. */
  private pauses: { from: number; to?: number }[] = []
  /** Answered dialogs waiting for their page to record the action that opened them, which another dialog may hold up. */
  private answered: Step[] = []
  /** What the pages sent, handled in order: finding the iframe a step came from takes a moment. */
  private queue: Promise<void> = Promise.resolve()
  /** Tasks in the queue not yet done. */
  private pending = 0
  /** Iframe paths found for frames before, by frame id, in case a frame is gone by the time its step is handled. */
  private framePaths = new Map<string, string[]>()

  constructor(session: CdpSession) {
    this.active = { index: 0, session, closed: false, loadStartedPaused: false, addedAt: Date.now(), id: session, openedAt: Date.now() }
    this.tabs = [this.active]
  }

  onStep(listener: (step: Step) => void): void {
    this.listeners.push(listener)
  }

  /** Called when a step already recorded changes: scrolling the same element again moves its scroll step. */
  onStepUpdated(listener: (index: number, step: Step) => void): void {
    this.updateListeners.push(listener)
  }

  /** Called when a tab that was being recorded turns out to be one the user opened themselves, with its session. */
  onTabDropped(listener: (session: CdpSession) => void): void {
    this.droppedListeners.push(listener)
  }

  /** Called when the user moves to another tab, with its session. */
  onActiveTab(listener: (session: CdpSession) => void): void {
    this.tabListeners.push(listener)
  }

  /** The tab the user is working in. */
  get activeTab(): { index: number; session: CdpSession; closed: boolean } {
    return this.active
  }

  /** The session of a tab still open, by its number. */
  tabSession(index: number): CdpSession | undefined {
    const t = this.tabs[index]
    return t && !t.closed ? t.session : undefined
  }

  /** The frames of a tab still open, by its number. */
  tabFrames(index: number): FrameTracker | undefined {
    const t = this.tabs[index]
    return t && !t.closed ? t.frames : undefined
  }

  async start(startUrl: string): Promise<void> {
    const first = this.tabs[0]
    await this.attach(first)
    this.push({ type: 'navigate', url: startUrl, at: Date.now() })
    this.lastActionAt = Date.now() // redirects of the start URL are not new steps
    const res = await first.session.send('Page.navigate', { url: startUrl })
    if (res.errorText) throw new Error(`Could not open ${startUrl}: ${res.errorText}`)
  }

  /**
   * A tab or popup the page opened. What the user does there is recorded as steps in that tab, and it becomes
   * the active tab. One opened while paused, or that the user opened from a link with Ctrl/⌘, Shift or the middle
   * button, isn't recorded, as a replay won't open it; returns false then.
   */
  addTab(tab: BrowserTab): boolean {
    // Opened by a tab that isn't recorded, it isn't either.
    const fromSkipped = tab.openerId !== undefined && this.skipped.has(tab.openerId)
    // A tab the user opened from a link themselves: a replay's steps don't open it.
    // Chrome and Edge leave out the user's own tabs themselves; the in-app browser can't tell, so the page tells.
    this.userTabs = this.userTabs.filter((at) => Date.now() - at < USER_TAB_WINDOW_MS)
    const own = !fromSkipped && !tab.openedByPage && this.userTabs.shift() !== undefined
    // Judged by when it opened, not when it was announced, which can be a moment later.
    const whilePaused = this.pauses.some((p) => tab.openedAt >= p.from && (p.to === undefined || tab.openedAt < p.to))
    if (fromSkipped || own || whilePaused) {
      this.skipped.add(tab.id)
      return false
    }
    const t: RecordedTab = { index: this.tabs.length, session: tab.session, closed: false, loadStartedPaused: false, addedAt: Date.now(),
      id: tab.id,
      openedAt: tab.openedAt,
      ...(tab.openerId ? { openerId: tab.openerId } : {}),
      ...(tab.openedByPage ? { openedByPage: true as const } : {})
    }
    this.tabs.push(t)
    tab.onClosed(() => this.tabClosed(t))
    if (!t.closed) this.activate(t)
    // The tab may have loaded its page before Retora attached, so the recorder is also put into the page there now.
    void this.attach(t)
      .then(() => t.frames?.everywhere(pageRecorderSource))
      .catch(() => undefined)
    return true
  }

  /**
   * The user opened a link in a tab of their own, clicking it at `clickedAt` in tab `from`. Usually the page says so
   * before the tab is announced, and the tab is left out as it opens; in the in-app browser the window can come
   * first, so the newest tab, if that tab opened it after the click just now and nothing happened in it, is taken
   * to be that one and dropped.
   */
  private userOpenedTab(from: RecordedTab, clickedAt: number): void {
    const newest = this.tabs.at(-1)!
    const late =
      newest.index > 0 &&
      !newest.openedByPage &&
      !newest.dropped &&
      // It opened from the tab the user clicked in, after the click: a popup the page opened before isn't it.
      (newest.openerId ?? this.tabs[0].id) === from.id &&
      newest.openedAt >= clickedAt &&
      Date.now() - newest.addedAt < LATE_NOTICE_MS &&
      !this.steps.some((s) => s.tab === newest.index) &&
      !newest.acted &&
      !this.skipped.has(newest.id)
    if (!late) return void this.userTabs.push(Date.now())
    this.tabs.pop()
    newest.dropped = true
    newest.closed = true
    this.skipped.add(newest.id)
    if (this.active === newest) this.activate(this.backFrom(newest), true)
    this.droppedListeners.forEach((l) => l(newest.session))
  }

  private tabClosed(t: RecordedTab): void {
    if (t.dropped) return
    t.closed = true
    // Its page can't finish reading them; after the steps sent before, which may still be finding their iframes.
    this.enqueue(() => this.dropUnreadUploads(t.index))
    if (this.active !== t) return
    this.activate(this.backFrom(t), true)
  }

  /** The tab to go back to from a tab that closed: the one the user came from, or the newest one still open. */
  private backFrom(t: RecordedTab): RecordedTab {
    const seen = new Set<RecordedTab>([t]) // moving back and forth makes the trail loop
    for (let from = t.cameFrom; from && !seen.has(from); from = from.cameFrom) {
      if (!from.closed) return from
      seen.add(from)
    }
    return this.tabs.findLast((o) => !o.closed) ?? this.tabs[0]
  }

  /** Makes `t` the tab the user is in. `returning` from a tab that closed keeps where `t` itself was come to from. */
  private activate(t: RecordedTab, returning = false): void {
    if (this.active === t) return
    if (!returning) t.cameFrom = this.active
    this.active = t
    this.tabListeners.forEach((l) => l(t.session))
  }

  /** Listens to the tab and puts the recorder into each page it loads, and each iframe's. */
  private async attach(t: RecordedTab): Promise<void> {
    const s = t.session
    // A navigation commits after its document request; remember when it began.
    s.on('Page.frameStartedLoading', (p) => {
      if (t.dropped) return
      if (!t.mainFrameId || p.frameId === t.mainFrameId) {
        t.loadStartedAt = Date.now()
        t.loadStartedPaused = this.paused
      }
    })
    s.on('Page.frameNavigated', (p) => {
      // A dropped window keeps its old number, which a later tab has taken.
      if (t.dropped || p.frame.parentId || (t.mainFrameId && p.frame.id !== t.mainFrameId)) return
      t.mainFrameId = p.frame.id
      t.lastUrl = String(p.frame.url) + (p.frame.urlFragment ?? '')
      if (this.resolvePick) this.cancelPick() // the picker went with the old document; stop it in the other tabs too
      // The old document can't finish reading them; after the steps sent before, which may still be finding their iframes.
      this.enqueue(() => this.dropUnreadUploads(t.index))
      // The browser's own controls move the first tab only.
      const byUser = t.index === 0 && this.userNavPending
      if (t.index === 0) this.userNavPending = false
      if (this.paused) return
      const url: string = p.frame.url
      if (URL.parse(url)?.pathname === STATE_SEED_PATH) return // the page a saved state was loaded on, gone back to
      const at = Date.now()
      if (!byUser && !t.loadStartedPaused && at - this.lastActionAt < ACTION_NAV_WINDOW_MS) return
      const span = t.loadStartedAt ? { span: { from: t.loadStartedAt, to: at } } : {}
      // After the steps sent before it, which may still be finding their iframes.
      this.enqueue(() => {
        // Until the user acts in a tab the page opened, the page is still loading it: a replay opens it the same way.
        if (t.index > 0 && !this.steps.some((st) => st.tab === t.index)) return
        // A redirect, or a reload of the page a step just went to, adds nothing.
        const inTab = this.steps.filter((st) => (st.tab ?? 0) === t.index)
        const repeat = byUser ? this.steps.at(-1) : inTab.findLast((st) => st.type === 'navigate')
        if (repeat && repeat.type === 'navigate' && (repeat.tab ?? 0) === t.index && repeat.url === url) return
        this.push({ type: 'navigate', url, at, ...span, ...tabField(t.index) })
      })
    })
    s.on('Page.navigatedWithinDocument', (p) => {
      if (!t.mainFrameId || p.frameId === t.mainFrameId) t.lastUrl = String(p.url)
    })
    // The browser shows the dialog; when the user answers it, the answer is a step in its tab.
    s.on('Page.javascriptDialogOpening', (p) => {
      if (t.dropped) return
      t.dialogShown = true
      const kind = DIALOG_KINDS.includes(p.type) && !this.paused
      t.openDialog = kind ? { dialog: p.type, message: String(p.message ?? '') } : undefined
    })
    s.on('Page.javascriptDialogClosed', (p) => {
      t.dialogShown = false
      const open = t.openDialog
      t.openDialog = undefined
      // A dialog that opened while recording is the action's, even if the user paused before answering it.
      if (!open || t.dropped) return
      if (!this.paused && !t.closed) this.activate(t) // answering it is acting in this tab
      const accept = open.dialog === 'alert' || !!p.result // an alert has only OK
      const text = open.dialog === 'prompt' && accept ? { text: String(p.userInput ?? '') } : {}
      const step: Step = { type: 'dialog', ...open, accept, ...text, at: Date.now(), ...tabField(t.index) }
      this.lastActionAt = step.at // a page the answer leads to is the action's
      this.answered.push(step)
      // The action that opened the dialog, and typing before it, are recorded once the page runs again: flush, then add it,
      // after the steps queued meanwhile, which may still be finding their iframes.
      t.dialogs = (t.dialogs ?? Promise.resolve())
        .then(async () => {
          t.flushingAnswered = (t.flushingAnswered ?? 0) + 1
          try {
            // Its iframes too: typing in one may be what opened the dialog.
            await this.everywhere('window.__retoraFlush?.()', [t])
          } finally {
            t.flushingAnswered--
          }
        })
        .catch(() => undefined) // the page may be moving on
        // In the queue, so steps sent after the answer come after it.
        .then(() => new Promise<void>((done) => this.enqueue(() => {
          try {
            this.addAnswered(step)
          } finally {
            done()
          }
        })))
    })
    await s.send('Page.enable')
    // A tab can have loaded its page before Retora attached; its navigations say where it goes from here.
    s.send('Page.getFrameTree')
      .then((tree) => {
        const frame = tree?.frameTree?.frame
        if (!frame) return
        t.mainFrameId ??= frame.id
        t.lastUrl ??= String(frame.url) + (frame.urlFragment ?? '')
      })
      .catch(() => undefined)
    t.frames = new FrameTracker(s, (session, isTop) => this.recordIn(t, session, isTop))
    // Where each iframe is, found while its document starts, in case the first thing done in it removes it.
    t.frames.onFrame((frameId) => {
      void t.frames!.locate(frameId).then((found) => found && this.framePaths.set(frameId, found.path))
      // An iframe whose document starts while the user is picking (say, it reloaded) picks too, once the recorder is in it.
      const picking = this.picking
      const ctx = t.frames!.contextOf(frameId)
      if (picking === undefined || !ctx || t.frames!.isTop(frameId)) return
      void evaluate(ctx.session, pageRecorderSource, ctx.contextId)
        .then(() => (this.picking === picking ? evaluate(ctx.session, pickExpression(picking, false), ctx.contextId) : undefined))
        .catch(() => undefined)
    })
    await t.frames.start()
  }

  /** Records what the user does in the tab's page or, for a cross-site iframe, in the frames `s` reaches. */
  private async recordIn(t: RecordedTab, s: CdpSession, isTop: boolean): Promise<void> {
    s.on('Runtime.bindingCalled', (p) => this.received(t, s, p))
    await s.send('Runtime.addBinding', { name: '__retoraRecord' })
    await s.send('Page.addScriptToEvaluateOnNewDocument', { source: pageRecorderSource })
    if (isTop) return
    // An iframe's document may have loaded before its session was found; and a pick under way picks there too.
    const picking = this.picking
    await Promise.all(
      t.frames!.contextsOf(s).map(async (id) => {
        await evaluate(s, pageRecorderSource, id).catch(() => undefined)
        if (picking !== undefined && this.picking === picking) await evaluate(s, pickExpression(picking, false), id).catch(() => undefined)
      })
    )
  }

  private received(t: RecordedTab, s: CdpSession, p: { name: string; payload: string; executionContextId: number }): void {
    if (p.name !== '__retoraRecord' || t.dropped) return
    let raw
    try {
      raw = JSON.parse(p.payload)
    } catch {
      return // malformed payload from page; ignore
    }
    if (!raw || typeof raw !== 'object') return
    const data: Record<string, unknown> = raw
    // An iframe's session also reaches contexts that aren't a frame's page (say, an extension's): not the user's doing.
    const frameId = t.frames!.frameOf(s, p.executionContextId)
    if (!frameId && s !== t.session) return
    if ('userTab' in data) {
      const at = Number(data.at)
      this.userOpenedTab(t, Number.isFinite(at) && at <= Date.now() ? at : Date.now())
      return
    }
    // Found now, while the iframe is surely there: what the user just did may remove it.
    const where = this.locating(t, frameId)
    if ('pick' in data) {
      const pending = this.resolvePick
      this.resolvePick = undefined
      if (!pending) return
      // Cancelled (or paused, or the page moved on) before the pick is placed in its iframe: it's not delivered.
      const gen = this.pickGen
      const resolve = (el: PickedElement | null): void => pending(gen === this.pickGen ? el : null)
      this.cancelPickers() // the pick is made; stop it in the other tabs and frames
      const picked = data.pick && typeof data.pick === 'object' ? (data.pick as PickedElement) : null
      if (picked) this.activate(t)
      // An element in an iframe that went before it could be found can't be picked.
      const found = (el: Omit<PickedElement, 'frame'> & { frame?: string[] }): void => resolve({ ...el, ...tabField(t.index) })
      if (!picked) this.enqueue(() => resolve(null))
      else if (!where) this.enqueue(() => found(withoutFrame(picked)))
      else this.enqueue(async () => {
        const inFrame = await this.inFrame(t, frameId, where, picked).catch(() => null)
        if (inFrame) found(inFrame)
        else resolve(null)
      })
      return
    }
    // In order after the step it belongs to, which may still be finding its iframe.
    if ('uploadData' in data) return this.enqueue(() => this.receiveUpload(t, data.uploadData as Parameters<Recorder['receiveUpload']>[1]))
    // While paused, nothing is recorded, but what a page sends as it flushes for an answered dialog came before it.
    if (this.paused && !t.flushingAnswered) return
    // Any frame can call the binding, an ad's or a widget's too, so only an action of the kinds recorded is taken.
    // Uploads and scrolls are checked as they're added.
    const action = data.type === 'upload' || data.type === 'scroll' ? data : actionFromPage(data)
    if (!action) return
    // While picking, a click or drag in a frame that isn't picking (one that started after the pick did) isn't a step;
    // what the keyboard does is, as the picker doesn't stop it.
    if (this.resolvePick && (action.type === 'click' || action.type === 'hover' || action.type === 'drag')) return
    // Drags are replayed in the page itself; one inside an iframe isn't recorded yet.
    if (action.type === 'drag' && where) return
    const at = Date.now()
    // Set now, not when the step is pushed: an iframe step's navigation can land before then. Scrolling doesn't navigate.
    if (action.type !== 'scroll') this.lastActionAt = at
    t.acted = true
    this.activate(t)
    const add = (step: Record<string, unknown> & { type?: unknown }): void => {
      if (step.type === 'upload') this.pushUpload(t, step as Parameters<Recorder['pushUpload']>[1])
      else if (step.type === 'scroll') this.pushScroll(t, step as Parameters<Recorder['pushScroll']>[1])
      else this.push({ ...step, at, ...tabField(t.index) } as Step)
    }
    if (!where) this.enqueue(() => add(withoutFrame(action)))
    else this.enqueue(async () => add(await this.inFrame(t, frameId, where, action)))
  }

  /** Starts finding where an iframe of the tab is; undefined for its page. */
  private locating(t: RecordedTab, frameId: string | undefined): ReturnType<FrameTracker['locate']> | undefined {
    if (!frameId || t.frames!.isTop(frameId)) return undefined
    return t.frames!.locate(frameId).catch(() => undefined)
  }

  /**
   * Runs `task` after the ones queued before it. With nothing queued, a task that doesn't wait (a step from a page,
   * not an iframe) runs at once, as steps did before iframes were recorded.
   */
  private enqueue(task: () => void | Promise<void>): void {
    if (this.pending === 0) {
      let result: void | Promise<void>
      try {
        result = task()
      } catch {
        return
      }
      if (!(result instanceof Promise)) return
      this.track(result)
      return
    }
    this.track(this.queue.then(task))
  }

  /** Keeps `work` in the queue until it's done. */
  private track(work: Promise<void>): void {
    this.pending++
    this.queue = work.catch(() => undefined).finally(() => this.pending--)
  }

  /**
   * Adds the iframe a step or pick came from (`where`, from locating()), with its rect moved into the page's
   * viewport. Which iframe it's in is Retora's to say, not the page's.
   */
  private async inFrame<T extends { rect?: StepRect; frame?: unknown }>(
    t: RecordedTab,
    frameId: string | undefined,
    where: ReturnType<Recorder['locating']>,
    { frame: _fromPage, rect, ...item }: T
  ): Promise<Omit<T, 'frame' | 'rect'> & { rect?: StepRect; frame?: string[] }> {
    if (!frameId || !where) return { ...item, ...(rect ? { rect } : {}) }
    const found = await where
    const path = found?.path ?? this.framePaths.get(frameId)
    // A step from a frame that went before it could be found can't be replayed where it happened.
    if (!path) throw new Error('The iframe the step came from has gone.')
    this.framePaths.set(frameId, path)
    const moved = rect && found ? await this.pageRect(t, rect, found) : undefined
    return { ...item, ...(moved ? { rect: moved } : {}), frame: path }
  }

  /** An iframe's rect moved by its offset into the viewport of the tab's page, and measured against that. */
  private async pageRect(t: RecordedTab, rect: StepRect, { offset, scale }: FramePlace): Promise<StepRect | undefined> {
    const size = await evaluate<[number, number]>(t.session, '[innerWidth, innerHeight]').catch(() => undefined)
    if (!size) return undefined
    const x = offset.x + scale.x * rect.x
    const y = offset.y + scale.y * rect.y
    return { x: Math.round(x), y: Math.round(y), width: Math.round(scale.x * rect.width), height: Math.round(scale.y * rect.height), vw: size[0], vh: size[1] }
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
    return this.isPaused
  }

  /** Pausing, but not yet paused. */
  get pausing(): boolean {
    return this.pausingNow
  }

  private openTabs(): RecordedTab[] {
    return this.tabs.filter((t) => !t.closed)
  }

  /**
   * Records typing still buffered in the pages and their iframes, and answered dialogs, before Retora reads the steps,
   * once the steps sent so far are in. A page showing a dialog can't run the flush, so it's skipped there rather than
   * waiting for the user to answer.
   */
  async flush(): Promise<void> {
    const tabs = this.openTabs().filter((t) => !t.dialogShown)
    await this.limit(this.everywhere('window.__retoraFlush?.()', tabs), () => [])
    // A step finding its iframe waits while a dialog holds the page up.
    await this.limit(this.queue, () => undefined)
    if (!this.dialogOpen) await this.limit(this.dialogsAdded(), () => undefined)
  }

  /** Resolves once the steps sent so far are in, or after PAGE_WAIT_MS. */
  settled(): Promise<void> {
    return this.limit(this.queue, () => undefined)
  }

  /** Runs `expression` in every frame of the tabs (every open tab if missing), ignoring frames it fails in. */
  private everywhere(expression: string, tabs = this.openTabs()): Promise<unknown> {
    return Promise.all(tabs.map((t) => t.frames?.everywhere(expression) ?? evaluate(t.session, expression).catch(() => undefined)))
  }

  /** Flushes, then fails if a dialog is open: reading the page would wait for the user to answer it. */
  async flushToRead(): Promise<void> {
    await this.flush()
    if (this.dialogOpen) throw new Error(DIALOG_OPEN)
  }

  /** A dialog is open in a tab, so its page runs no script, and reading it would wait for the user to answer. */
  get dialogOpen(): boolean {
    return this.openTabs().some((t) => t.dialogShown)
  }

  /** Waits for `work` on the pages up to PAGE_WAIT_MS; `fallback` then. */
  private async limit<T>(work: Promise<T>, fallback: () => T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<T>((r) => (timer = setTimeout(() => r(fallback()), PAGE_WAIT_MS)))
    try {
      return await Promise.race([work, late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Adds answered dialogs as steps, in order, up to `last` (all of them if missing); ones already added are skipped. */
  addAnswered(last?: Step): void {
    const upTo = last ? this.answered.indexOf(last) + 1 : this.answered.length
    for (const step of this.answered.splice(0, upTo)) this.push(step)
  }

  /** Resolves once answered dialogs are added as steps. */
  dialogsAdded(): Promise<void> {
    return Promise.all(this.tabs.map((t) => t.dialogs)).then(() => undefined)
  }

  /** Stops recording what the user does. Typing so far is recorded first. */
  async pause(): Promise<void> {
    if (this.paused) return
    // Tabs that open from now on aren't recorded: no recorded action opened them.
    const pause = this.pausingNow ? undefined : { from: Date.now() }
    if (pause) this.pauses.push(pause)
    this.pausingNow = true
    try {
      await this.flush()
      this.cancelPick()
      const tabs = this.openTabs()
      const urls = await Promise.all(tabs.map((t) => this.currentUrl(t)))
      tabs.forEach((t, i) => (t.pausedAt = urls[i]))
      this.isPaused = true
    } catch (err) {
      if (pause) this.pauses.splice(this.pauses.indexOf(pause), 1)
      throw err
    } finally {
      this.pausingNow = false
    }
  }

  /**
   * Records again. If the user moved a tab to another page while paused, a step goes to that page,
   * so a replay continues where the recording does. Returns the last such step.
   */
  async resume(): Promise<Step | undefined> {
    if (!this.paused) return
    // Typing done while paused is dropped by the page, which can't run while a dialog is open.
    if (this.dialogOpen) throw new Error(DIALOG_OPEN)
    const tabs = this.openTabs()
    await this.limit(this.everywhere('window.__retoraDiscard?.()', tabs), () => [])
    if (this.dialogOpen) throw new Error(DIALOG_OPEN)
    const urls = await Promise.all(tabs.map((t) => this.currentUrl(t)))
    this.isPaused = false
    const pause = this.pauses.at(-1)
    if (pause && pause.to === undefined) pause.to = Date.now()
    let added: Step | undefined
    tabs.forEach((t, i) => {
      const url = urls[i]
      // A tab added while pausing has nowhere to come back to: its page is the one the action opened.
      if (!url || t.pausedAt === undefined || url === t.pausedAt) return
      added = { type: 'navigate', url, at: Date.now(), ...tabField(t.index) }
      this.push(added)
    })
    return added
  }

  /** The address of tab `t` (the one the user is in if missing); if a dialog holds the page up, the one its navigations last reported. */
  async currentUrl(t: RecordedTab = this.active): Promise<string> {
    if (t.dialogShown) return t.lastUrl ?? ''
    return this.limit(
      evaluate<string>(t.session, 'location.href').then((href) => href ?? '', () => ''),
      () => t.lastUrl ?? ''
    )
  }

  /** Adds a step that didn't come from the page, such as a capture or check. */
  add(step: Step): void {
    this.push(step)
  }

  remove(index: number): void {
    this.steps.splice(index, 1)
  }

  /** Lets the user click an element in any open tab, or an iframe in one. Resolves null if they cancel or the page changes. */
  async pick(hint: string): Promise<PickedElement | null> {
    this.endPick(null)
    const picked = new Promise<PickedElement | null>((r) => (this.resolvePick = r))
    this.pickHint = hint
    // Every frame picks; the hint shows in each tab's page, not in its iframes.
    const expr = (showHint: boolean): string => pickExpression(hint, showHint)
    const started = await Promise.all(
      this.openTabs().flatMap((t) => [
        evaluate<boolean>(t.session, expr(true)).catch(() => false),
        ...(t.frames?.iframes() ?? []).map((c) => evaluate(c.session, expr(false), c.contextId).then(() => false, () => false))
      ])
    )
    if (!started.includes(true)) {
      this.cancelPick() // iframes that started picking stop again
      throw new Error('This page can’t be picked from. Wait for it to load, or move to a page of the site.')
    }
    return picked
  }

  cancelPick(): void {
    this.endPick(null)
    this.cancelPickers()
  }

  private cancelPickers(): void {
    void this.everywhere('window.__retoraCancelPick?.()')
  }

  /** The hint of the pick under way, if one is. */
  private get picking(): string | undefined {
    return this.resolvePick ? this.pickHint : undefined
  }

  private endPick(picked: PickedElement | null): void {
    this.pickGen++
    const resolve = this.resolvePick
    this.resolvePick = undefined
    resolve?.(picked)
  }

  private pushUpload(
    t: RecordedTab,
    data: { selector?: unknown; fallbacks?: unknown; files?: unknown; multiple?: unknown; upload?: unknown; rect?: UploadStep['rect']; frame?: string[] }
  ): void {
    // The page could send anything: ignore a malformed step or a reused upload id.
    if (typeof data.selector !== 'string' || typeof data.upload !== 'string' || !Array.isArray(data.files) || data.files.length === 0) return
    if (this.uploads.has(uploadKey(t, data.upload))) return
    const files: UploadFile[] = data.files.map((f) => ({ name: String(f?.name ?? ''), type: String(f?.type ?? ''), size: Number(f?.size) || 0 }))
    const fallbacks = cleanLocators(data.fallbacks)
    const step: UploadStep = {
      type: 'upload',
      selector: data.selector,
      ...(fallbacks ? { fallbacks } : {}),
      files,
      ...(data.multiple === true ? { multiple: true } : {}),
      at: Date.now(),
      ...(data.rect ? { rect: data.rect } : {}),
      ...(data.frame ? { frame: data.frame } : {}),
      ...tabField(t.index)
    }
    this.uploads.set(uploadKey(t, data.upload), { step, tab: t.index, contents: files.map(() => undefined) })
    this.push(step)
  }

  private receiveUpload(t: RecordedTab, data: { upload?: unknown; index?: unknown; data?: unknown }): void {
    const entry = typeof data?.upload === 'string' ? this.uploads.get(uploadKey(t, data.upload)) : undefined
    const i = Number(data?.index)
    if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.contents.length || entry.contents[i] !== undefined) return
    // The page checks the size too, but a page script could call the binding itself.
    const content = typeof data.data === 'string' && data.data.length <= Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 ? Buffer.from(data.data, 'base64') : null
    entry.contents[i] = content && content.length <= MAX_UPLOAD_BYTES ? content : null
  }

  /** Files the page hasn't finished reading won't be kept: its document went (in tab `tab`), or the browser closed. */
  dropUnreadUploads(tab?: number): void {
    for (const u of this.uploads.values()) if (tab === undefined || u.tab === tab) u.contents = u.contents.map((c) => (c === undefined ? null : c))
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

  /** A scroll step from the page. Its offsets end up in exported scripts' code, so they must be numbers. */
  private pushScroll(
    t: RecordedTab,
    data: { selector?: unknown; fallbacks?: unknown; x?: unknown; y?: unknown; scroller?: unknown; rect?: ScrollStep['rect']; span?: unknown; frame?: string[] }
  ): void {
    // Numbers only: strings are for what's typed in the editor.
    const x = typeof data.x === 'number' ? scrollOffset(data.x) : null
    const y = typeof data.y === 'number' ? scrollOffset(data.y) : null
    if (typeof data.selector !== 'string' || !data.selector || x === null || y === null) return
    const fallbacks = cleanLocators(data.fallbacks)
    const span = data.span as { from?: unknown; to?: unknown } | undefined
    const step: ScrollStep = {
      type: 'scroll',
      selector: data.selector,
      ...(fallbacks ? { fallbacks } : {}),
      x,
      y,
      at: Date.now(),
      ...(data.rect ? { rect: data.rect } : {}),
      ...(typeof span?.from === 'number' && typeof span.to === 'number' ? { span: { from: span.from, to: span.to } } : {}),
      ...(data.frame ? { frame: data.frame } : {}),
      ...tabField(t.index)
    }
    if (typeof data.scroller === 'string') this.scrollers.set(step, data.scroller)
    this.push(step)
  }

  private push(step: Step): void {
    // Dialogs answered in another tab, still waiting for their page to flush (which another dialog may hold up),
    // came before this: the user answered them, then acted here.
    const fromOtherTab = step.type === 'dialog' ? undefined : this.answered.findLast((d) => (d.tab ?? 0) !== (step.tab ?? 0))
    if (fromOtherTab) this.addAnswered(fromOtherTab)
    // Captures and checks only read the page, and scrolling doesn't navigate, so they don't cause navigations.
    if (step.type !== 'navigate' && step.type !== 'capture' && step.type !== 'scroll' && !isCriterion(step)) this.lastActionAt = step.at
    // Scrolling the same element again with no step in between (say, after picking was cancelled, or a pause) is one step: where it ended.
    const last = this.steps.at(-1)
    const scroller = this.scrollers.get(step)
    // It keeps where the element was found first: scrolling may have changed what finds it, say its id.
    if (step.type === 'scroll' && last?.type === 'scroll' && scroller && this.scrollers.get(last) === scroller) {
      const { fallbacks: _later, ...latest } = step
      const merged: Step = {
        ...latest,
        selector: last.selector,
        ...(last.fallbacks ? { fallbacks: last.fallbacks } : {}),
        span: { from: last.span?.from ?? last.at, to: step.span?.to ?? step.at }
      }
      this.scrollers.set(merged, scroller)
      this.steps[this.steps.length - 1] = merged
      this.updateListeners.forEach((l) => l(this.steps.length - 1, merged))
      return
    }
    this.steps.push(step)
    this.listeners.forEach((l) => l(step))
  }
}

/** An upload by its tab and the page's id for it; each tab's page makes up its own ids. */
const uploadKey = (t: RecordedTab, upload: string): string => `${t.index}:${upload}`

/** The `tab` field of a step in this tab; steps in the first tab leave it out. */
export function tabField(index: number | undefined): { tab?: number } {
  return index ? { tab: index } : {}
}
