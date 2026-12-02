import {
  comparedUrl,
  ELEMENT_TEXT_SOURCE,
  excerpt,
  fillTemplate,
  isStateMatch,
  normalizeText,
  NOT_FOUND,
  PAGE,
  PAGE_URL,
  STATE_OF_SOURCE,
  STATE_PROBE,
  targetName,
  TEXT_OF_SOURCE,
  textMatches,
  unknownNamesText,
  type Vars
} from '../shared/checks'
import { cleanBoxPoint, DEFAULT_CHECK_WAIT_MS, DEFAULT_WAIT_MS, frameName, nextDialogStep, oneLine, readsOnly, runsInTab } from '../shared/steps'
import { queryResultText, type QueryStep } from '../shared/queries'
import { isCriterion, judgeRequest, requestResultText, type RequestStep } from '../shared/requests'
import { shotResultText, shotTarget, type ShotStep } from '../shared/screenshots'
import type { BoxPoint, CheckResult, ConsoleError, Locator, QueryResult, RequestResult, ScreenshotResult, ShotViewport, Step, TextMatch, UploadFile } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'
import { consoleFailure } from './console'
import { FIND_IFRAME, FrameTracker, type FoundFrame } from './frames'
import { findExpression, type Control } from './locatorKit'
import { RequestLog } from './network'
import { SCROLL_GROWTH_WAIT_MS, SCROLL_ONCE_SOURCE } from '../shared/scroll'
import { capture, compareShots, pageClip, readPng, showAt, SHOT_STYLE, shotStyle, unhover, type ShotClip } from './screenshot'

/** What a capture read, or how a check, network check or screenshot check went. */
export type StepOutcome = { value: string } | { result: CheckResult } | { result: RequestResult } | { shot: ShotOutcome }

/** What a screenshot check saw on replay, and the baseline it was compared with. */
export interface ShotOutcome {
  result: ScreenshotResult
  baseline: Buffer
  /** Which version of the baseline it was (see ReplayOptions.baseline), so its new picture replaces only that one. */
  version?: string
  actual?: Buffer
  diffImage?: Buffer
}

export interface ReplayOptions {
  /** How long to wait for an element to appear. A step's own `waitMs` overrides it. */
  timeoutMs?: number
  /** How long a check waits for the page to show the expected text, or for the expected request. A check's own `waitMs` overrides it. */
  checkTimeoutMs?: number
  /** Errors the page has logged; given when the test fails on them. The replay stops at the step during which one is logged. */
  consoleErrors?: { readonly errors: ConsoleError[] }
  onStep?: (index: number, step: Step) => void
  /** Called when the replay moves to another tab, with its number and session: before the first step on a page, and on each switch. */
  onTab?: (index: number, session: CdpSession) => void
  /** Called for each capture and check, including a check that fails. */
  onOutcome?: (index: number, outcome: StepOutcome) => void
  /** Tries a failing step once more before the replay fails, for flaky pages. */
  retryFailedSteps?: boolean
  /** Called when a step failed, just before it's tried again, with why it failed. */
  onRetry?: (index: number, error: string) => void
  /**
   * Called when a step's selector matched nothing and one of its backup locators found the element,
   * with a selector for that element as the page showed it.
   */
  onFoundBy?: (index: number, locator: Locator, selector: string | undefined) => void
  /** Runs a database check's query on the test's database. Without it, a database check fails. */
  query?: QueryRunner
  /** Where the test keeps its copy of a file an upload step chooses. Throws if there's none. */
  uploadPath?: (file: UploadFile) => Promise<string>
  /** The suite's variables for this run, for `{{name}}` in typed text and checks. A capture of the same name replaces one. */
  vars?: Vars
  /** Reads a screenshot check's baseline picture (PNG) by its id. Without it, a screenshot check fails. */
  baseline?: (id: string) => Promise<{ png: Buffer; version?: string }>
  /**
   * The test runs at a screen size or device of its own, which it was recorded at too: screenshot checks leave the
   * page at it, rather than showing it at the size each picture was taken at.
   */
  screenSet?: boolean
}

/**
 * Runs a database check's query read-only, with its `{{name}}`s sent as the captured values, taking at most
 * `timeoutMs`. Resolves to its first value as text, or null when it returns no rows; rejects if the query fails.
 */
export type QueryRunner = (query: string, vars: Vars, timeoutMs: number) => Promise<string | null>

export class StepError extends Error {
  constructor(
    readonly stepIndex: number,
    message: string
  ) {
    super(message)
  }
}

/** A failure a retry can't change, such as an `excludes` check that saw the text it must not show. */
class Definite extends Error {}

/** The step's tab closed before it could finish; a retry can't reopen it. */
const tabClosedBefore = (what: string): Definite => new Definite(`The tab closed before ${what}.`)

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Fills in the `{{name}}`s of typed text or a check's expected text with the run's values: the suite's
 * variables and what was captured so far. A name with no value fails the step; a retry can't give it one.
 */
export function fillValues(template: string, vars: Vars): string {
  const { text, missing } = fillTemplate(template, vars)
  if (missing.length) throw new Definite(unknownNamesText(missing))
  return text
}

/** How long a retried step waits before its second try, giving a flaky page a moment. */
export const RETRY_DELAY_MS = 500

/** How long a replay that fails on console errors waits after the last step for one to arrive. */
export const CONSOLE_QUIET_MS = 1000
/** How long the check that the page is still open waits for an answer. */
const CONSOLE_PROBE_MS = 500

/** The browser's tabs by number: 0 is the first, then the tabs the page opened, in order. */
export interface ReplayTabs {
  /** The tab's session, waiting up to `timeoutMs` for the page to open it. Throws if it closed. */
  get(index: number, timeoutMs: number): Promise<CdpSession>
  isClosed(index: number): boolean
  /** Calls `listener` with each tab the page opens from now on, as it opens. */
  onOpen?(listener: (session: CdpSession, index: number) => void): void
}

/** A browser with only the one tab. */
export function oneTab(session: CdpSession): ReplayTabs {
  return {
    get: async (index) => {
      if (index === 0) return session
      throw new Error(`The page didn’t open tab ${index + 1}.`)
    },
    isClosed: () => false
  }
}

/**
 * Replays recorded steps through CDP, each in the tab it was recorded in; a step in a tab the page opens
 * waits for it to open. Throws StepError on the first failing step;
 * with `retryFailedSteps`, a step fails only if its second try fails too, unless a retry can't change it.
 */
export async function replay(browser: CdpSession | ReplayTabs, steps: Step[], opts: ReplayOptions = {}): Promise<void> {
  const tabs = 'get' in browser ? browser : oneTab(browser)
  const defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_MS
  const defaultCheckTimeoutMs = opts.checkTimeoutMs ?? DEFAULT_CHECK_WAIT_MS
  const vars: Vars = { ...opts.vars }
  const consoleError = (): string | undefined => {
    const errors = opts.consoleErrors?.errors
    return errors?.length ? consoleFailure(errors) : undefined
  }
  const first = await tabs.get(0, 0)
  // A dialog can open in any tab, say a popup asking as it loads.
  const dialogs = answerDialogs(steps)
  dialogs.add(first, 0)
  tabs.onOpen?.((s, index) => dialogs.add(s, index, true))
  // A network check sees the requests of every tab, such as a sign-in popup's.
  const requests = steps.some((s) => s.type === 'request') ? new RequestLog(first) : undefined
  await requests?.start()
  tabs.onOpen?.((s) => void requests?.add(s).catch(() => undefined))
  // Cross-site iframes need sessions of their own, so they're followed only for a test with steps in iframes, or with
  // screenshot checks, whose pictures are taken as recorded in every iframe (no scrollbars, nothing hovered).
  const iframes = steps.some((s) => s.frame?.length || s.type === 'screenshot')
  /** Each tab's frames, by its session, and the start of following them. */
  const trackers = new Map<CdpSession, { frames: FrameTracker; started: Promise<void> }>()
  // A click that opens a file chooser mustn't show a dialog, in an iframe either; upload steps set the files instead.
  const intercept = (s: CdpSession): Promise<void> => s.send('Page.setInterceptFileChooserDialog', { enabled: true }).then(() => undefined, () => undefined)
  const follow = (frames: FrameTracker, session: CdpSession): Promise<void> => frames.start({ iframes }).then(() => intercept(session))
  const track = (session: CdpSession): { frames: FrameTracker; started: Promise<void> } => {
    let t = trackers.get(session)
    if (!t) {
      const frames = new FrameTracker(session, (s, isTop) => (isTop ? Promise.resolve() : intercept(s)))
      t = { frames, started: follow(frames, session) }
      trackers.set(session, t)
    }
    return t
  }
  // A tab the page opens is followed as it opens, before anything else (console capture, say) enables Runtime on it:
  // the tracker learns the tab's frames from the events Runtime sends once it's enabled.
  tabs.onOpen?.((s) => void track(s).started.catch(() => undefined))
  /** The tab the replay is in, and the tabs it has been in. */
  let current: number | undefined
  const entered = new Set<number>()
  // Pictures only line up at the size and pixel ratio they were taken at, so each tab shows its page at that size.
  const shotsIn = new Map<number, ShotViewport>()
  for (const s of steps) if (s.type === 'screenshot' && !shotsIn.has(s.tab ?? 0)) shotsIn.set(s.tab ?? 0, s.viewport)
  const shownAt = new Map<CdpSession, ShotViewport>()
  const showFor = async (session: CdpSession, v: ShotViewport): Promise<void> => {
    if (opts.screenSet) return
    const now = shownAt.get(session)
    if (now && now.width === v.width && now.height === v.height && now.scale === v.scale) return
    await showAt(session, v)
    shownAt.set(session, v)
  }
  /** Moves the replay to the tab, once the page has opened it, and brings it to the front. */
  const enter = async (tab: number, timeoutMs: number): Promise<CdpSession> => {
    const session = await tabs.get(tab, timeoutMs).catch((err: Error) => {
      // A closed tab or browser stays closed: a retry can't help.
      throw tabs.isClosed(tab) || tabs.isClosed(0) ? new Definite(err.message) : err
    })
    const t = track(session)
    try {
      await t.started
    } catch {
      // Say, the page was between documents: the same tracker tries again, as it has seen the frames so far.
      t.started = follow(t.frames, session)
      await t.started
    }
    // A tab with screenshot checks lays out at its first picture's size from the start, as it was recorded.
    const shot = shotsIn.get(tab)
    if (shot && !shownAt.has(session)) await showFor(session, shot)
    if (tab !== current) {
      if (current !== undefined) await session.send('Page.bringToFront').catch(() => undefined)
      current = tab
      entered.add(tab)
      opts.onTab?.(tab, session)
    }
    return session
  }
  /** Once the tab the replay is in closes (say, a popup's last button closed it), it's back in the newest one still open. */
  const leaveClosedTab = async (): Promise<void> => {
    if (current === undefined || !tabs.isClosed(current)) return
    const back = [...entered].sort((a, b) => b - a).find((t) => !tabs.isClosed(t))
    const session = back === undefined ? undefined : await tabs.get(back, 0).catch(() => undefined)
    if (back === undefined || !session) return
    current = back
    opts.onTab?.(back, session)
  }
  /** When the last action began; a network check looks at requests made from then on. */
  let actionStartedAt = Date.now()
  const attempt = async (i: number, step: Step, found: Found, start: () => void): Promise<void> => {
    const timeoutMs = step.waitMs ?? defaultTimeoutMs
    const tab = step.tab ?? 0
    // A step on a page starts once it's in its tab; a network or database check where the replay is. A dialog is
    // answered in whichever tab shows it, which may have closed since (say, a popup that asked before closing).
    const session = runsInTab(step) && step.type !== 'dialog' ? await enter(tab, timeoutMs) : first
    const frames = trackers.get(session)?.frames ?? new FrameTracker(session)
    start()
    if (step.type === 'dialog') {
      const shownIn = await dialogs.waitFor(i, timeoutMs)
      // Answering it may load another page; a popup it closed has nothing to wait for.
      await settle(shownIn, timeoutMs, () => tabs.isClosed(tab))
      return
    }
    if (step.type === 'request') {
      const result = await runRequestCheck(requests!, step, actionStartedAt, step.waitMs ?? defaultCheckTimeoutMs)
      opts.onOutcome?.(i, { result })
      if (!result.ok) throw new Error(requestResultText(step, result) + '.')
      return
    }
    if (step.type === 'query') {
      const result = await runQueryCheck(step, vars, opts.query, step.waitMs ?? defaultCheckTimeoutMs)
      opts.onOutcome?.(i, { result })
      // As for a page check: a value the query mustn't return was really there.
      const sawUnwanted = step.match === 'excludes' && !result.noRows && !textMatches(result.actual, result.expected, 'excludes')
      if (!result.ok) throw sawUnwanted ? new Definite(queryResultText(step.match, result) + '.') : new Error(queryResultText(step.match, result) + '.')
      return
    }
    const closed = (): boolean => tabs.isClosed(tab)
    if (step.type === 'screenshot') {
      // A missing picture stays missing: a retry can't help.
      if (!opts.baseline) throw new Definite('The baseline picture is missing.')
      // Read on each try: a retry compares with the baseline as it is then, and says which version that was.
      const { png, version } = await opts.baseline(step.baseline).catch(() => {
        throw new Definite('The baseline picture is missing. Record the screenshot check again.')
      })
      await showFor(session, step.viewport)
      const shot = await runShot(frames, step, png, step.waitMs ?? defaultCheckTimeoutMs, found, closed)
      opts.onOutcome?.(i, { shot: { ...shot, ...(version ? { version } : {}) } })
      if (!shot.result.ok) throw new Error(shotFailure(step, shot.result))
      return
    }
    if (step.type === 'capture') {
      const value = await readText(frames, target(step, timeoutMs), timeoutMs, (t) => t !== '', found, closed).catch((err) => {
        if (!(err instanceof ReadTimeout)) throw err
        throw new Error(`Nothing to capture as {{${step.name}}}: ${where(step)} was ${err.last === undefined ? 'not found' : 'empty'}.`)
      })
      vars[step.name] = value
      opts.onOutcome?.(i, { value })
      return
    }
    if (step.type === 'check' && isStateMatch(step.match)) {
      const { result, failure, definite } = await runStateCheck(frames, step, vars, step.waitMs ?? defaultCheckTimeoutMs, found, closed)
      opts.onOutcome?.(i, { result })
      if (!result.ok) throw definite ? new Definite(failure) : new Error(failure)
      return
    }
    if (step.type === 'check') {
      const result = await runCheck(frames, step, vars, step.waitMs ?? defaultCheckTimeoutMs, found, closed)
      opts.onOutcome?.(i, { result })
      // Unwanted text that showed was really there, even if a retry would no longer see it.
      // (An excludes check also fails when the page stayed unreadable; a retry can help then.)
      const sawUnwanted = step.match === 'excludes' && !textMatches(result.actual, result.expected, 'excludes')
      if (!result.ok) throw sawUnwanted ? new Definite(checkFailure(step, result)) : new Error(checkFailure(step, result))
      return
    }
    const acted = { done: false }
    try {
      if (step.type === 'upload') await setFiles(frames, step, timeoutMs, opts.uploadPath, found, acted, closed)
      else await runStep(frames, step.type === 'fill' && !step.secret ? { ...step, value: fillValues(step.value, vars) } : step, timeoutMs, found, acted, closed)
    } catch (err) {
      // A step that closes its tab once it acts, like a popup's last button, is done. The first tab closing
      // is the browser closing, which fails the replay.
      if (!acted.done || tab === 0) throw err
      if (!closed()) await sleep(500)
      if (!closed()) throw err
    }
    await settle(session, timeoutMs, closed)
  }
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    let started = false
    /** The step starts once it's in its tab, so the frame shown for it is that tab's. */
    const start = (): void => {
      if (!started) opts.onStep?.(i, step)
      started = true
    }
    dialogs.current = i
    // Which backup found the element, if any; the step's last lookup counts.
    let last: Hit | undefined
    const found: Found = (hit) => (last = hit)
    // A step that fails may have been broken by an error the page logged; name it, and don't retry, as a retry can't unlog it.
    const failure = (err: unknown): StepError => {
      const logged = consoleError()
      return new StepError(i, logged ? `${(err as Error).message} ${logged}` : (err as Error).message)
    }
    // Set once per step, so requests from a first try still count after a retry. A dialog is answered while the
    // action that opened it runs, so requests that follow the answer belong to that action.
    if (!isCriterion(step) && step.type !== 'capture' && step.type !== 'dialog') actionStartedAt = Date.now()
    try {
      await attempt(i, step, found, start)
    } catch (err) {
      start() // a step whose tab never opened still started, and failed
      if (!opts.retryFailedSteps || err instanceof Definite) throw failure(err)
      await sleep(RETRY_DELAY_MS)
      // Checked after the delay, so a rejected promise the page handles meanwhile doesn't stop the retry.
      if (consoleError()) throw failure(err)
      opts.onRetry?.(i, (err as Error).message)
      if (step.type !== 'dialog' && !readsOnly(step)) dialogs.forget(i)
      last = undefined
      try {
        await attempt(i, step, found, start)
      } catch (again) {
        throw failure(again)
      }
    } finally {
      const loc = last?.via === undefined ? undefined : step.fallbacks?.[last.via]
      if (loc) opts.onFoundBy?.(i, loc, last?.selector)
    }
    await leaveClosedTab()
    if (opts.consoleErrors) {
      // An error caused by the last action may arrive a moment after it, and a rejected promise may yet be handled.
      if (i === steps.length - 1) {
        await sleep(CONSOLE_QUIET_MS)
        // With no error seen, the page must still be there, or it wasn't watched for the whole wait (a watched
        // replay's window can be closed). Asked of the tab, so a navigation or an open dialog doesn't fail it;
        // a closed tab answers at once, so a busy one that's slow to answer is taken as still there (a crash is logged).
        if (!consoleError()) {
          // The tab the replay ended in, or once that closed (a popup's last step may close it), the first.
          const session = current !== undefined && !tabs.isClosed(current) ? await tabs.get(current, 0).catch(() => first) : first
          let stopWaiting = (): void => {}
          const closed = await Promise.race([
            Promise.resolve()
              .then(() => session.send('Page.getFrameTree'))
              .then(
                () => undefined,
                (err: Error) => err
              ),
            new Promise<undefined>((r) => {
              const timer = setTimeout(() => r(undefined), CONSOLE_PROBE_MS)
              stopWaiting = () => clearTimeout(timer)
            })
          ])
          stopWaiting()
          // An error logged while it was asked is the one to name.
          if (closed && !consoleError()) throw new StepError(i, `The page closed before Retora could check it logged no errors: ${closed.message}`)
        }
      }
      const logged = consoleError()
      if (logged) throw new StepError(i, logged)
    }
  }
}

type CheckStep = Extract<Step, { type: 'check' }>

/**
 * Answers the page's dialogs as the test's dialog steps say, the moment they open: the step that opens
 * one (say, a click) can't finish until it's answered. A beforeunload prompt is accepted, so the page can
 * move on; another dialog the test doesn't expect is dismissed, so the replay doesn't hang on it.
 */
export function answerDialogs(steps: Step[]): {
  current: number
  /** Answers the dialogs of tab `tab`'s page; `enable` turns on its page events, for a tab the replay hasn't entered yet. */
  add(session: CdpSession, tab: number, enable?: boolean): void
  /** Waits for step `index`'s dialog to have been answered; resolves with the tab it showed in. */
  waitFor(index: number, timeoutMs: number): Promise<CdpSession>
  forget(index: number): void
} {
  /** Dialog steps a dialog has opened for, with the tab it showed in. */
  const claimed = new Map<number, CdpSession>()
  /** How each claimed step went: null once answered, or why it failed. */
  const outcomes = new Map<number, string | null>()
  /** The last dialog dismissed because no dialog step expected it then, to name when an expected one doesn't show. */
  let unexpected: { kind: string; message: string; step: number } | undefined
  const state = {
    current: 0,
    async waitFor(index: number, timeoutMs: number): Promise<CdpSession> {
      const deadline = Date.now() + timeoutMs
      while (!outcomes.has(index)) {
        if (Date.now() >= deadline) {
          const step = steps[index] as DialogStep
          const expected = `${step.dialog} “${oneLine(step.message)}”`
          if (claimed.has(index)) throw new Error(`Couldn’t answer the ${expected} in time.`)
          const dismissed = unexpected
            ? ` It dismissed the ${unexpected.kind} “${unexpected.message}” at step ${unexpected.step + 1}, where the test expected no dialog.`
            : ''
          throw new Error(`Expected the page to show the ${expected}, but it showed no dialog.${dismissed}`)
        }
        await sleep(50)
      }
      // A dialog of the wrong kind, or one that couldn't be answered, has gone: a retry can't change it.
      const failure = outcomes.get(index)
      if (failure) throw new Definite(failure)
      return claimed.get(index)!
    },
    /** Step `index`, an action, is tried again: the dialogs it opened the first time (see nextDialogStep) may open again. */
    forget(index: number): void {
      const tab = steps[index].tab ?? 0
      for (let i = index + 1; i < steps.length; i++) {
        if ((steps[i].tab ?? 0) !== tab) continue // another tab's dialogs and actions (see nextDialogStep)
        if (steps[i].type === 'dialog') {
          claimed.delete(i)
          outcomes.delete(i)
        } else if (!readsOnly(steps[i])) {
          return
        }
      }
    },
    add(session: CdpSession, tab: number, enable = false): void {
      session.on('Page.javascriptDialogOpening', (p) => opened(session, tab, p))
      if (enable) session.send('Page.enable').catch(() => undefined) // the tab may have closed already
    }
  }
  const opened = (session: CdpSession, tab: number, p: { type: string; message?: string }): void => {
    const handle = (accept: boolean, promptText?: string): Promise<unknown> =>
      session.send('Page.handleJavaScriptDialog', { accept, ...(promptText !== undefined ? { promptText } : {}) })
    const index = p.type === 'beforeunload' ? undefined : nextDialogStep(steps, state.current, claimed, tab)
    if (index === undefined) {
      if (p.type !== 'beforeunload') unexpected = { kind: p.type, message: oneLine(String(p.message ?? '')), step: state.current }
      handle(p.type === 'beforeunload').catch(() => undefined) // the page may have gone meanwhile
      return
    }
    claimed.set(index, session)
    const step = steps[index] as DialogStep
    const expected = `${step.dialog} “${oneLine(step.message)}”`
    if (p.type !== step.dialog) {
      outcomes.set(index, `Expected the page to show the ${expected}, but it showed the ${p.type} “${oneLine(String(p.message ?? ''))}”.`)
      handle(false).catch(() => undefined)
      return
    }
    handle(step.accept, step.accept ? step.text : undefined).then(
      () => outcomes.set(index, null),
      (err: Error) => outcomes.set(index, `Couldn’t answer the ${expected}: ${err.message}`)
    )
  }
  return state
}

type DialogStep = Extract<Step, { type: 'dialog' }>

/** What found a step's element: `via` is the index of the backup locator, missing when the selector did; `selector` is one for the element a backup found. */
interface Hit {
  via?: number
  selector?: string
}

/** Told what found the step's element. */
type Found = (hit: Hit | undefined) => void

/** How long a step looks for its selector alone before trying backups too: the element may just not be there yet. */
export const BACKUP_GRACE_MS = 2000

/** The step's selector, and the iframe it's in if it's in one: for messages. */
const where = (step: { selector: string; frame?: string[] }): string =>
  step.frame?.length ? `${step.selector} in iframe ${frameName(step.frame)}` : step.selector

/** What a check is about, for people: "the page", "the URL", or the element's selector and its iframe. */
const named = (step: { selector: string; frame?: string[] }): string => (step.frame?.length ? where(step) : targetName(step.selector))

/** How to find a step's element: in its iframe, if it's in one, by its selector, then its backups. */
interface Target {
  selector: string
  frame?: string[]
  fallbacks: Locator[]
  /** When backups may be tried (epoch ms). */
  backupsFrom: number
  /** The form control a backup must find, for steps that set a value or type. */
  control?: Control
  /** Whether a lookup that tried the backups has run in the page (or there are none): a step doesn't time out before one has. */
  tried: boolean
  /** Lookups with backups that failed to run, say mid-navigation. */
  failures: number
}

/** The step's element, to look for from now for up to `timeoutMs`; backups wait `graceMs` (default: up to BACKUP_GRACE_MS). */
const target = (
  step: { selector: string; fallbacks?: Locator[]; frame?: string[] },
  timeoutMs: number,
  control?: Control,
  graceMs = Math.min(BACKUP_GRACE_MS, timeoutMs / 2)
): Target => ({
  selector: step.selector,
  ...(step.frame?.length ? { frame: step.frame } : {}),
  fallbacks: step.fallbacks ?? [],
  backupsFrom: Date.now() + graceMs,
  control,
  tried: !step.fallbacks?.length,
  failures: 0
})

/** An expression for `{ el, via, selector }`, trying backups only once the grace period is over. */
const lookup = (t: Target): string => findExpression(t.selector, Date.now() >= t.backupsFrom ? t.fallbacks : [], t.control)

/**
 * Evaluates an expression `build` makes with lookup() in the frame of the step's element, noting when one that
 * tried the backups has run. When an iframe on the way isn't there, neither is the element: the expression runs
 * on a document with no elements instead, so it finds nothing, just as it would on a page without the element.
 */
async function evaluateLookup<T>(frames: FrameTracker, t: Target, build: (t: Target) => string): Promise<T> {
  return (await evaluateWithFrame<T>(frames, t, build)).value
}

/** As evaluateLookup, also saying whether every iframe on the way is shown (true for the page itself, or a missing iframe). */
async function evaluateWithFrame<T>(frames: FrameTracker, t: Target, build: (t: Target) => string): Promise<{ value: T; shown: boolean }> {
  const due = Date.now() >= t.backupsFrom
  try {
    const f = await frames.find(t.frame)
    const expr = build({ ...t, backupsFrom: due ? 0 : Infinity })
    const value = f
      ? await evaluate<T>(f.session, expr, f.contextId)
      : await evaluate<T>(frames.session, `((document) => ${expr})(document.implementation.createDocument(null, null))`)
    if (due) t.tried = true
    return { value, shown: f?.shown ?? true }
  } catch (err) {
    // A page mid-navigation gets a few more tries; a lookup that keeps failing (say, an invalid selector) doesn't hold up the step.
    if (due && ++t.failures >= 3) t.tried = true
    throw err
  }
}

/** How long unwanted text must stay away for an `excludes` check to pass; errors often arrive a moment after the action. */
export const EXCLUDES_QUIET_MS = 1500

/**
 * Waits up to `timeoutMs` for the element to show the expected text; the page may still be updating.
 * An `excludes` check passes once the text has stayed away for EXCLUDES_QUIET_MS; a missing element counts as not showing it.
 */
export async function runCheck(
  frames: FrameTracker,
  step: CheckStep,
  vars: Vars,
  timeoutMs: number,
  found?: Found,
  closed?: () => boolean
): Promise<CheckResult> {
  const expected = fillValues(step.expected, vars)
  const result = (ok: boolean, actual: string | undefined): CheckResult => ({
    ok,
    expected,
    actual: excerpt(actual ?? '', expected, step.match as TextMatch)
  })
  const deadline = Date.now() + timeoutMs
  // An `excludes` check leaves room after the grace period to watch an element a backup finds for EXCLUDES_QUIET_MS.
  const grace = step.match === 'excludes' ? Math.max(0, Math.min(BACKUP_GRACE_MS, (timeoutMs - EXCLUDES_QUIET_MS) / 2)) : undefined
  const t = target(step, timeoutMs, undefined, grace)
  let last: string | undefined
  let quietSince: number | undefined
  let source: number | undefined // what found the element once a backup has: the backup's index, or -1 for the selector
  for (;;) {
    if (closed?.()) throw tabClosedBefore(`${named(step)} could be checked`)
    const read = await readOnce(frames, t)
    const text = step.selector === PAGE_URL && typeof read?.text === 'string' ? comparedUrl(read.text, expected) : read?.text
    if (typeof text === 'string') found?.(read)
    if (text !== undefined) {
      if (step.match === 'excludes') {
        // Watching one element doesn't count as watching another found another way, nor does time the selector found nothing.
        const from = read?.via ?? -1
        if (typeof text === 'string' && (read?.via !== undefined || source !== undefined) && from !== source) {
          source = from
          quietSince = undefined
        }
        if (textMatches(text ?? '', expected, 'excludes')) {
          quietSince ??= Date.now()
          // A missing element passes only once its backups have been looked for too; its quiet time counts from the start.
          if (Date.now() - quietSince >= EXCLUDES_QUIET_MS && (text !== null || t.tried)) return result(true, text ?? '')
        } else {
          quietSince = undefined
          last = text ?? ''
        }
      } else if (text !== null) {
        last = text
        if (textMatches(text, expected, step.match as TextMatch)) return result(true, text)
      }
    }
    if (Date.now() >= deadline && t.tried) return result(false, last)
    await sleep(100)
  }
}

/** How a state check stood at one reading; `via`: the backup that found the element, if one did. */
interface StateNow {
  ok: boolean
  actual: string
  failure: string
  via?: number
  selector?: string
}

/**
 * Waits up to `timeoutMs` for a check on an element's state to be met; the page may still be updating. The element
 * is found as a text check's is, by its selector and then its backups; a `count` check counts what its selector
 * matches, without backups. A `hidden` check passes once the element has stayed hidden or gone for EXCLUDES_QUIET_MS,
 * as an `excludes` check does, so an element that appears a moment late still fails it.
 * Returns how it went and, for an unmet check, why in a sentence; `definite` when a retry can't change that.
 */
export async function runStateCheck(
  frames: FrameTracker,
  step: CheckStep,
  vars: Vars,
  timeoutMs: number,
  found?: Found,
  closed?: () => boolean
): Promise<{ result: CheckResult; failure: string; definite: boolean }> {
  const expected = fillValues(step.expected, vars)
  const args = { match: step.match, attribute: step.attribute ?? '', expected }
  const count = step.match === 'count'
  const hidden = step.match === 'hidden'
  // A `hidden` check leaves room after the grace period to watch an element a backup finds for EXCLUDES_QUIET_MS.
  const grace = hidden ? Math.max(0, Math.min(BACKUP_GRACE_MS, (timeoutMs - EXCLUDES_QUIET_MS) / 2)) : undefined
  const t = target(count ? { selector: step.selector, frame: step.frame } : step, timeoutMs, undefined, grace)
  const expr = (t: Target): string =>
    count
      ? `(${STATE_PROBE})(${JSON.stringify({ ...args, selector: t.selector })})`
      : `(() => {
    const found = ${lookup(t)};
    return { ...(${STATE_OF_SOURCE})(found ? found.el : null, ${JSON.stringify({ ...args, target: named(step) })}), via: found ? found.via : undefined, selector: found ? found.selector : undefined };
  })()`
  const done = (now: StateNow): { result: CheckResult; failure: string; definite: boolean } => ({
    result: { ok: now.ok, expected, actual: now.actual },
    failure: now.ok ? '' : now.failure,
    // An element that showed was really there, even if a retry would no longer see it.
    definite: hidden && !now.ok && now.actual === 'visible'
  })
  const deadline = Date.now() + timeoutMs
  let last: StateNow | undefined
  let quietSince: number | undefined
  let source: number | undefined // what found the element once a backup has: the backup's index, or -1 for the selector
  for (;;) {
    if (closed?.()) throw tabClosedBefore(`${named(step)} could be checked`)
    const now = await evaluateWithFrame<StateNow>(frames, t, expr) // undefined mid-navigation
      .then(({ value, shown }) => (shown ? value : inHiddenFrame(value, step.match, named(step))))
      .catch(() => undefined)
    if (now) {
      const seen = now.actual !== NOT_FOUND
      if (seen && !count) found?.(now)
      if (hidden) {
        // Watching one element doesn't count as watching another found another way, nor does time the selector found nothing.
        const from = now.via ?? -1
        if (seen && (now.via !== undefined || source !== undefined) && from !== source) {
          source = from
          quietSince = undefined
        }
        if (now.ok) {
          quietSince ??= Date.now()
          // A missing element passes only once its backups have been looked for too.
          if (Date.now() - quietSince >= EXCLUDES_QUIET_MS && (seen || t.tried)) return done(now)
        } else {
          quietSince = undefined
          last = now
        }
      } else if (now.ok) {
        return done(now)
      } else {
        last = now
      }
    }
    if (Date.now() >= deadline && t.tried) {
      const target = named(step)
      // Hidden, but not yet for the whole quiet time: the step's wait is shorter than it.
      if (hidden && quietSince !== undefined && now?.ok) {
        return done({ ok: false, actual: now.actual, failure: `Expected ${target} to stay hidden for ${EXCLUDES_QUIET_MS / 1000} seconds, but the check’s wait ran out first.` })
      }
      return done(last ?? { ok: false, actual: '', failure: `Couldn’t check ${target}: the page didn’t settle, or the selector isn’t valid CSS.` })
    }
    await sleep(100)
  }
}

/** An element that shows in an iframe that's hidden doesn't show on the page: a check on whether it's visible says so. */
function inHiddenFrame(now: StateNow, match: string, target: string): StateNow {
  if ((match !== 'visible' && match !== 'hidden') || now.actual !== 'visible') return now
  return { ...now, actual: 'hidden', ok: match === 'hidden', failure: match === 'visible' ? `Expected ${target} to be visible, but its iframe is hidden.` : '' }
}

/**
 * How a state check stands now, by its selector alone (in its iframe, if it's in one), as recording shows it;
 * undefined while the page is between documents or the selector is invalid.
 */
export async function probeState(
  frames: FrameTracker,
  check: { selector: string; frame?: string[]; match: string; attribute?: string; expected: string }
): Promise<{ ok: boolean; actual: string } | undefined> {
  const args = { selector: check.selector, match: check.match, attribute: check.attribute ?? '', expected: check.expected }
  try {
    const { value, shown } = await evaluateWithFrame<StateNow>(frames, target(check, 0), () => `(${STATE_PROBE})(${JSON.stringify(args)})`)
    const { ok, actual } = shown ? value : inHiddenFrame(value, check.match, check.selector)
    return { ok, actual }
  } catch {
    return undefined
  }
}

/** Waits up to `timeoutMs` for a request matching the network check, made since `from`, to return the expected status. */
export async function runRequestCheck(log: RequestLog, step: RequestStep, from: number, timeoutMs: number): Promise<RequestResult> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { ok, request } = judgeRequest(step, log.since(from))
    if (ok || Date.now() >= deadline) return { ok, ...(request ? { request } : {}) }
    await sleep(100)
  }
}

/** How often a database check runs its query again while waiting for the expected value. */
export const QUERY_POLL_MS = 500
/** The least time one run of a database check's query gets, even when the check's wait is nearly over. */
export const MIN_QUERY_MS = 1000

/**
 * Runs the query until its first value matches, for up to `timeoutMs`: the app may still be writing it. Each run gets
 * what's left of the wait (at least MIN_QUERY_MS). An `excludes` check passes once the value has stayed away for
 * EXCLUDES_QUIET_MS from the first read without it, or for the whole wait; no rows counts as not returning it.
 * A query that fails stops the check.
 */
export async function runQueryCheck(step: QueryStep, vars: Vars, run: QueryRunner | undefined, timeoutMs: number): Promise<QueryResult> {
  if (!run) throw new Definite('This test has no database connection to run the query on.')
  const expected = fillValues(step.expected, vars)
  const result = (ok: boolean, value: string | null): QueryResult =>
    value === null ? { ok, expected, actual: '', noRows: true } : { ok, expected, actual: excerpt(value, expected, step.match) }
  const deadline = Date.now() + timeoutMs
  let quietSince: number | undefined
  let shown: string | null | undefined // for the result: the last value read, or for `excludes`, the last unwanted one
  for (;;) {
    const startedAt = Date.now()
    const raw = await run(step.query, vars, Math.max(MIN_QUERY_MS, deadline - startedAt))
    const value = raw === null ? null : normalizeText(raw)
    if (step.match === 'excludes') {
      if (value === null || textMatches(value, expected, 'excludes')) {
        // From when the value was seen to be away, so one slow query doesn't count as watching it.
        quietSince ??= Date.now()
        if (Date.now() - quietSince >= EXCLUDES_QUIET_MS) return result(true, value)
      } else {
        quietSince = undefined
        shown = value
      }
    } else {
      shown = value
      if (value !== null && textMatches(value, expected, step.match)) return result(true, value)
    }
    if (Date.now() >= deadline) {
      // Away for the whole wait, though not yet for the quiet time.
      if (step.match === 'excludes' && shown === undefined) return result(true, value)
      return result(false, shown === undefined ? value : shown)
    }
    await sleep(Math.min(QUERY_POLL_MS, deadline - Date.now()))
  }
}

export function checkFailure(step: CheckStep, r: CheckResult): string {
  const target = named(step)
  if (step.selector === PAGE_URL) {
    const how = { contains: 'to contain', equals: 'to be', excludes: 'not to contain' }[step.match as TextMatch]
    return `Expected the URL ${how} “${r.expected}”, but it was “${r.actual}”.`
  }
  if (step.match === 'excludes') return `Expected ${target} not to show “${r.expected}”, but it showed “${r.actual}”.`
  const how = step.match === 'equals' ? 'to be exactly' : 'to show'
  return r.actual === ''
    ? `Expected ${target} ${how} “${r.expected}”, but it was empty or missing.`
    : `Expected ${target} ${how} “${r.expected}”, but it showed “${r.actual}”.`
}

function shotFailure(step: ShotStep, r: ScreenshotResult): string {
  const text = shotResultText(r, step)
  return `Expected ${step.frame?.length ? where(step) : shotTarget(step.selector)} to look like its baseline screenshot. ${text}${/[.!?]$/.test(text) ? '' : '.'}`
}

/** A picture taken, with what found its element (or for the page, where it was scrolled to); or why none could be. */
type Shot = { png: Buffer; hit?: Hit; scroll?: { x: number; y: number } } | { missing: string }

/** Where an element is in its frame's viewport (CSS px), scrolled into view, and what found it. */
interface ElementBox extends Hit {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * Takes one picture of the step's element, or of the visible page for PAGE (scrolled to `scroll`), with nothing
 * hovered and no scrollbars. An element in an iframe is pictured where it shows on the page, and only the part of an
 * element that shows: what an ancestor (or its iframe) clips off isn't pictured. Throws when the page can't be read,
 * as mid-navigation.
 */
async function shootOnce(frames: FrameTracker, t: Target, scroll?: { x: number; y: number }, recording = false): Promise<Shot> {
  const top = frames.session
  const sessions = [top, ...new Set(frames.iframes().map((f) => f.session))]
  // A cross-site iframe keeps its own hover until it hears the mouse left it too.
  await unhover(sessions).catch(() => undefined)
  // A recording's page is in a window the user has left for Retora, and a replay's isn't: both show as focused.
  await Promise.all(sessions.map((s) => s.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)))
  // A headless browser draws no scrollbars, and a window does, so neither does for a picture: they'd narrow the page.
  // Nor a text caret, which blinks.
  const all = frames.frames()
  await shotStyle(all, true)
  await frames.everywhere(SHADOW_STYLE_ON)
  // Each frame draws what changed (hover, scrollbars) before it's pictured; one that doesn't draw (hidden) isn't waited for.
  await frames.everywhere(NEXT_FRAME)
  try {
    if (t.selector === PAGE && !t.frame?.length) {
      t.tried = true // the page itself: there's nothing to look for
      const clip = await pageClip(top, scroll)
      return { png: await capture(top, clip), scroll: { x: clip.x, y: clip.y } }
    }
    return await shootElement(frames, t)
  } finally {
    await shotStyle(all, false)
    await frames.everywhere(SHADOW_STYLE_OFF)
    // A recording's page goes back to knowing it's in a window the user has left, as it would without the picture.
    if (recording) await Promise.all(sessions.map((s) => s.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined)))
  }
}

async function shootElement(frames: FrameTracker, t: Target): Promise<Shot> {
  const top = frames.session
  const name = capitalize(named(t))
  const { value: box, shown } = await evaluateWithFrame<ElementBox | { hidden: true } | null>(frames, t, (t) => SHOWN_BOX(lookup(t), !!t.frame?.length))
  if (!box) return { missing: `${name} was not found, so no picture was taken.` }
  if ('hidden' in box || !shown) return { missing: `${name} is hidden, so no picture was taken.` }
  // Where the iframe is now that the element has been scrolled into view, which may have scrolled the page too.
  const place = t.frame?.length ? await frames.find(t.frame) : { offset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, plain: true }
  if (!place) return { missing: `${name} was not found, so no picture was taken.` }
  if (!place.plain) return { missing: `${name} is in a rotated, mirrored or skewed iframe, so no picture could be taken.` }
  // In the top page's viewport, less what cuts off each iframe on the way in the page it's in.
  const shownBox = {
    left: place.offset.x + place.scale.x * box.left,
    top: place.offset.y + place.scale.y * box.top,
    right: place.offset.x + place.scale.x * box.right,
    bottom: place.offset.y + place.scale.y * box.bottom
  }
  const path = t.frame ?? []
  for (let k = 0; k < path.length; k++) {
    const parent = k === 0 ? { session: top, contextId: undefined, offset: { x: 0, y: 0 }, scale: { x: 1, y: 1 } } : await frames.find(path.slice(0, k))
    if (!parent) return { missing: `${name} was not found, so no picture was taken.` }
    const iframe = await evaluate<{ left: number; top: number; right: number; bottom: number } | null>(
      parent.session,
      `(() => { const el = (${FIND_IFRAME})(${JSON.stringify(path[k])}); if (!el) return null; const r = el.getBoundingClientRect(); return (${CLIP_SOURCE})(el, { left: r.left, top: r.top, right: r.right, bottom: r.bottom }); })()`,
      parent.contextId
    )
    if (!iframe) return { missing: `${name} was not found, so no picture was taken.` }
    shownBox.left = Math.max(shownBox.left, parent.offset.x + parent.scale.x * iframe.left)
    shownBox.top = Math.max(shownBox.top, parent.offset.y + parent.scale.y * iframe.top)
    shownBox.right = Math.min(shownBox.right, parent.offset.x + parent.scale.x * iframe.right)
    shownBox.bottom = Math.min(shownBox.bottom, parent.offset.y + parent.scale.y * iframe.bottom)
  }
  const view = await evaluate<{ x: number; y: number; width: number; height: number }>(top, '({ x: scrollX, y: scrollY, width: innerWidth, height: innerHeight })')
  // Whole pixels, so a picture of an element at a fractional position lines up from run to run.
  const left = Math.round(shownBox.left)
  const topY = Math.round(shownBox.top)
  const width = Math.round(shownBox.right) - left
  const height = Math.round(shownBox.bottom) - topY
  if (width < 1 || height < 1) return { missing: `${name} has no size, or doesn’t show, so no picture was taken.` }
  const beyond = left < 0 || topY < 0 || left + width > view.width || topY + height > view.height
  const clip: ShotClip = { x: left + view.x, y: topY + view.y, width, height }
  return { png: await capture(top, clip, beyond), hit: box.via === undefined ? undefined : { via: box.via, selector: box.selector } }
}

const NEXT_FRAME = 'new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 200) })'

/**
 * Puts the picture style (see shotStyle) in the page's open shadow roots too, which a document's style sheets don't
 * reach, as a constructed style sheet (which a Content-Security-Policy doesn't block); SHADOW_STYLE_OFF takes it out.
 */
const SHADOW_STYLE_ON = `(() => {
  const key = Symbol.for('retora.shotStyle');
  const sheet = (window[key] ||= (() => { const s = new CSSStyleSheet(); s.replaceSync(${JSON.stringify(SHOT_STYLE)}); return s; })());
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      const r = el.shadowRoot;
      if (!r) continue;
      if (!r.adoptedStyleSheets.includes(sheet)) r.adoptedStyleSheets = [...r.adoptedStyleSheets, sheet];
      walk(r);
    }
  };
  walk(document);
})()`
const SHADOW_STYLE_OFF = `(() => {
  const sheet = window[Symbol.for('retora.shotStyle')];
  if (!sheet) return;
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      const r = el.shadowRoot;
      if (!r) continue;
      if (r.adoptedStyleSheets.includes(sheet)) r.adoptedStyleSheets = r.adoptedStyleSheets.filter((s) => s !== sheet);
      walk(r);
    }
  };
  walk(document);
})()`

/**
 * Runs in a page: `box` (in the viewport) less what the boxes of `el`'s containing-block chain that clip their content
 * (overflow other than visible) cut off, and for an element fixed to the viewport, what's outside it.
 */
const CLIP_SOURCE = `(el, box) => {
  const up = (e) => e.parentElement || (e.getRootNode() instanceof ShadowRoot ? e.getRootNode().host : null);
  // Whether a box is a containing block for what's absolutely positioned (when positioned) or fixed in it.
  const holdsFixed = (cs) =>
    cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none' || /paint|layout|strict|content/.test(cs.contain) || /transform|filter|perspective/.test(cs.willChange);
  // Only boxes on the element's containing-block chain clip it: an absolutely positioned menu shows outside an
  // overflow: hidden wrapper that isn't positioned, and a fixed element outside everything but the viewport.
  const modeOf = (cs) => (cs.position === 'absolute' || cs.position === 'fixed' ? cs.position : 'flow');
  let mode = modeOf(getComputedStyle(el));
  for (let a = up(el); a && a !== document.body && a !== document.documentElement; a = up(a)) {
    const cs = getComputedStyle(a);
    // A box that isn't one (display: contents) or an inline one doesn't clip, whatever its overflow says.
    if (cs.display === 'contents' || cs.display === 'inline') continue;
    const contains = mode === 'flow' || (mode === 'absolute' && (cs.position !== 'static' || holdsFixed(cs))) || (mode === 'fixed' && holdsFixed(cs));
    if (!contains) continue;
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
      const c = a.getBoundingClientRect();
      // A scaled box (a CSS transform) clips at its drawn size, not its laid-out one.
      const sx = a.offsetWidth ? c.width / a.offsetWidth : 1, sy = a.offsetHeight ? c.height / a.offsetHeight : 1;
      const left = c.left + a.clientLeft * sx, top = c.top + a.clientTop * sy;
      // overflow: clip lets content show overflow-clip-margin beyond the box.
      const margin = (axis) => (axis === 'clip' ? parseFloat((/(-?[0-9.]+)px/.exec(cs.overflowClipMargin || '') || [])[1]) || 0 : 0);
      const mx = margin(cs.overflowX) * sx, my = margin(cs.overflowY) * sy;
      if (cs.overflowX !== 'visible') { box.left = Math.max(box.left, left - mx); box.right = Math.min(box.right, left + a.clientWidth * sx + mx); }
      if (cs.overflowY !== 'visible') { box.top = Math.max(box.top, top - my); box.bottom = Math.min(box.bottom, top + a.clientHeight * sy + my); }
    }
    mode = modeOf(cs);
  }
  // What's fixed to the viewport shows only in it.
  if (mode === 'fixed') {
    box.left = Math.max(box.left, 0); box.top = Math.max(box.top, 0);
    box.right = Math.min(box.right, innerWidth); box.bottom = Math.min(box.bottom, innerHeight);
  }
  return box;
}`

/**
 * An expression for where the element `find` finds shows in its frame's viewport, scrolled into view, as an
 * ElementBox: its box, less what clipping ancestors cut off (see CLIP_SOURCE), and for an element in an iframe
 * (`inFrame`), what's outside the iframe's viewport. `{ hidden: true }` for an element that doesn't show (hidden, or
 * see-through); null if nothing is found.
 */
const SHOWN_BOX = (find: string, inFrame: boolean): string => `(() => {
  const found = ${find};
  if (!found) return null;
  const el = found.el;
  if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return { hidden: true };
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const box = (${CLIP_SOURCE})(el, { left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  if (${inFrame}) {
    box.left = Math.max(box.left, 0); box.top = Math.max(box.top, 0);
    box.right = Math.min(box.right, innerWidth); box.bottom = Math.min(box.bottom, innerHeight);
  }
  return { ...box, via: found.via, selector: found.selector };
})()`

/** Whether two pictures are the same size and differ nowhere. */
const sameShot = (a: Buffer, b: Buffer): boolean => {
  const c = compareShots(a, b)
  return c.diff === 0 && !c.resized
}

const capitalize = (v: string): string => v.charAt(0).toUpperCase() + v.slice(1)

/**
 * A picture of an element (found by its selector, then its backups) or the visible page, taken now, as while
 * recording; or why none could be taken.
 */
export async function takeShot(
  frames: FrameTracker,
  el: { selector: string; frame?: string[]; fallbacks?: Locator[] }
): Promise<{ png: Buffer; scroll?: { x: number; y: number } } | string> {
  return keepingScroll(frames, el, () => takeSteady(frames, el))
}

/**
 * Runs `pictures`, then scrolls the page back to where it was: picturing an element scrolls it into view, and no step
 * scrolled it there, so the steps after go on from the page as it was, while recording and on replay alike. A check
 * on the page itself scrolls it as recorded, and leaves it so.
 */
async function keepingScroll<T>(frames: FrameTracker, el: { selector: string; frame?: string[] }, pictures: () => Promise<T>): Promise<T> {
  const page = el.selector === PAGE && !el.frame?.length
  const at = page ? undefined : await evaluate<{ x: number; y: number }>(frames.session, '({ x: scrollX, y: scrollY })').catch(() => undefined)
  try {
    return await pictures()
  } finally {
    if (at) await evaluate(frames.session, `scrollTo({ left: ${at.x}, top: ${at.y}, behavior: 'instant' })`).catch(() => undefined)
  }
}

/** Takes the picture until two in a row are the same, up to a few times, so a page still settling doesn't become the baseline. */
async function takeSteady(
  frames: FrameTracker,
  el: { selector: string; frame?: string[]; fallbacks?: Locator[] }
): Promise<{ png: Buffer; scroll?: { x: number; y: number } } | string> {
  let last: Exclude<Shot, { missing: string }> | undefined
  for (let i = 0; i < 5; i++) {
    const shot = await shootOnce(frames, target(el, 0), undefined, true)
    if (!('png' in shot)) return shot.missing
    if (last && sameShot(last.png, shot.png)) break
    last = shot
    await sleep(100)
  }
  return { png: last!.png, ...(last!.scroll ? { scroll: last!.scroll } : {}) }
}

/**
 * Takes the picture again until it matches the baseline or `timeoutMs` passes; the page may still be loading.
 * The page must already be shown at the baseline's size (see showAt). A pixel differs when its colour moved
 * noticeably, not counting anti-aliasing; the check fails when more than `threshold` of them do, or the size changed.
 * The step's ignored regions aren't compared.
 */
export async function runShot(
  frames: FrameTracker,
  step: ShotStep,
  baseline: Buffer,
  timeoutMs: number,
  found?: Found,
  closed?: () => boolean
): Promise<ShotOutcome> {
  let decoded: ReturnType<typeof readPng>
  try {
    decoded = readPng(baseline)
  } catch {
    throw new Definite('The baseline picture can’t be read. Record the screenshot check again.')
  }
  return keepingScroll(frames, step, () => compareUntil(frames, step, baseline, decoded, timeoutMs, found, closed))
}

async function compareUntil(
  frames: FrameTracker,
  step: ShotStep,
  baseline: Buffer,
  decoded: ReturnType<typeof readPng>,
  timeoutMs: number,
  found?: Found,
  closed?: () => boolean
): Promise<ShotOutcome> {
  const deadline = Date.now() + timeoutMs
  const t = target(step, timeoutMs)
  let last: Buffer | undefined
  let missing: string | undefined
  let errors = 0
  for (;;) {
    if (closed?.()) throw tabClosedBefore(`${named(step)} could be pictured`)
    const shot = await shootOnce(frames, t, step.scroll).catch(() => {
      // Mid-navigation, say; a picture that keeps failing (an invalid selector) doesn't hold up the step.
      if (++errors >= 3) t.tried = true
      return undefined
    })
    if (shot && 'png' in shot) {
      found?.(shot.hit)
      ;[last, missing] = [shot.png, undefined]
      const { diff, resized } = compareShots(decoded, shot.png, { ignore: step.ignore })
      if (!resized && diff <= step.threshold) return { result: { ok: true, diff }, baseline, actual: shot.png }
    } else if (shot) {
      ;[last, missing] = [undefined, shot.missing]
    }
    if (Date.now() >= deadline && t.tried) break
    await sleep(250)
  }
  const unread = step.selector === PAGE && !step.frame?.length ? 'Couldn’t picture the page: it didn’t settle.' : `Couldn’t picture ${named(step)}: the page didn’t settle, or the selector isn’t valid CSS.`
  if (!last) return { result: { ok: false, note: missing ?? unread }, baseline }
  const { diff, resized, image } = compareShots(decoded, last, { withImage: true, ignore: step.ignore })
  const note = resized && `The picture is ${resized.to} pixels, but the baseline is ${resized.from}.`
  return { result: { ok: false, diff, ...(note ? { note } : {}) }, baseline, actual: last, ...(image ? { diffImage: image } : {}) }
}

/** `{ text, via, selector }` for the element, or null if nothing matches; for a URL check, the page's URL. */
const TEXT_OF = (t: Target): string =>
  t.selector === PAGE_URL
    ? `({ text: (${TEXT_OF_SOURCE})(${JSON.stringify(PAGE_URL)}) })`
    : `(() => {
    const found = ${lookup(t)};
    if (!found) return null;
    return { text: (${ELEMENT_TEXT_SOURCE})(found.el), via: found.via, selector: found.selector };
  })()`

/**
 * The element's text (or a field's value) and the backup that found it; text null if it's missing.
 * Undefined if the page is mid-navigation.
 */
async function readOnce(frames: FrameTracker, t: Target): Promise<({ text: string | null } & Hit) | undefined> {
  try {
    const v = await evaluateLookup<({ text: string } & Hit) | null>(frames, t, TEXT_OF)
    return v === null ? { text: null } : { text: normalizeText(v.text), via: v.via, selector: v.selector }
  } catch {
    return undefined
  }
}

/** Reads what the element shows now, in the page (not an iframe). */
export async function readTextNow(s: CdpSession, selector: string): Promise<string> {
  return normalizeText((await evaluate<{ text: string } | null>(s, TEXT_OF({ selector, fallbacks: [], backupsFrom: 0, tried: true, failures: 0 })))?.text ?? '')
}

class ReadTimeout extends Error {
  constructor(
    message: string,
    readonly last?: string
  ) {
    super(message)
  }
}

/** Polls the element's text until `accept` returns true. Throws ReadTimeout with the last text seen. */
async function readText(
  frames: FrameTracker,
  t: Target,
  timeoutMs: number,
  accept: (text: string) => boolean,
  found: Found,
  closed: () => boolean
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last: string | undefined
  do {
    if (closed()) throw tabClosedBefore(`${where(t)} was read`)
    const v = await readOnce(frames, t)
    if (typeof v?.text === 'string') {
      last = v.text
      found(v)
      if (accept(v.text)) return v.text
    }
    await sleep(100)
  } while (Date.now() < deadline || !t.tried)
  throw new ReadTimeout(last === undefined ? `Element not found: ${where(t)}` : `Unexpected text in ${where(t)}`, last)
}

/** The frame of the step's element, to act on it there; throws if an iframe on the way isn't there. */
async function frameOf(frames: FrameTracker, t: Target): Promise<FoundFrame> {
  const f = await frames.find(t.frame)
  if (!f) throw new Error(`Element not found: ${where(t)}`)
  return f
}

/**
 * Runs an action. `acted.done` is set once it starts acting on the page, after its element is found;
 * `closed` says whether its tab has closed, so it stops looking for the element.
 */
async function runStep(
  frames: FrameTracker,
  step: Step,
  timeoutMs: number,
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  const s = frames.session
  switch (step.type) {
    case 'navigate': {
      acted.done = true
      const res = await s.send('Page.navigate', { url: step.url })
      if (res.errorText) throw new Error(`Navigation to ${step.url} failed: ${res.errorText}`)
      return
    }
    case 'hover': {
      // Rests the pointer on the element where it was when recorded, say to open the menu the next step clicks in.
      // A disabled one can be hovered.
      const box = await waitFor<{ x: number; y: number } & Hit>(frames, target(step, timeoutMs), timeoutMs, 'hover', closed, step.point)
      found(box)
      acted.done = true
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
      return
    }
    case 'click': {
      const t = target(step, timeoutMs)
      const hover = await waitFor<{ x: number; y: number } & Hit>(frames, t, timeoutMs, 'center', closed)
      found(hover)
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y })
      // hovering can open overlays; check the target is still the one on top
      const box = await waitFor<{ x: number; y: number } & Hit>(frames, t, timeoutMs, 'center', closed)
      found(box)
      acted.done = true
      await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      return
    }
    case 'fill':
    case 'select': {
      const t = target(step, timeoutMs, step.type === 'select' ? 'select' : 'field')
      await waitFor(frames, t, timeoutMs, 'exists', closed)
      const f = await frameOf(frames, t)
      acted.done = true
      // The element is looked up again to act on; report what found it then.
      found(
        await evaluate<Hit>(
          f.session,
          `(() => {
          const found = ${lookup(t)}, el = found.el;
          el.focus();
          const proto = Object.getPrototypeOf(el);
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          setter ? setter.call(el, ${JSON.stringify(step.value)}) : (el.value = ${JSON.stringify(step.value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { via: found.via, selector: found.selector };
        })()`,
          f.contextId
        )
      )
      return
    }
    case 'press': {
      const t = target(step, timeoutMs, 'line')
      await waitFor(frames, t, timeoutMs, 'exists', closed)
      const f = await frameOf(frames, t)
      acted.done = true
      found(
        await evaluate<Hit>(
          f.session,
          `(() => { const found = ${lookup(t)}; found.el.focus(); return { via: found.via, selector: found.selector }; })()`,
          f.contextId
        )
      )
      await s.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: '\r'
      })
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      return
    }
    case 'drag':
      return drag(frames, step, timeoutMs, found, acted, closed)
    case 'scroll':
      await scrollTo(frames, step, timeoutMs, found, acted, closed)
      return
    case 'upload':
    case 'capture':
    case 'check':
    case 'request':
    case 'query':
    case 'dialog':
    case 'screenshot':
      return // handled by replay()
  }
}

/** Chooses the step's files in its file input, as if the user had picked them. */
async function setFiles(
  frames: FrameTracker,
  step: Extract<Step, { type: 'upload' }>,
  timeoutMs: number,
  uploadPath: ReplayOptions['uploadPath'],
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  const files: string[] = []
  for (const f of step.files) {
    const path = f.sha256 ? await uploadPath?.(f).catch(() => undefined) : undefined
    // A retry can't bring the copy back.
    if (!path) throw new Definite(`No copy of “${f.name}” is kept with the test. Choose the file again in the test editor.`)
    files.push(path)
  }
  // A file input is often hidden behind a styled button, so it need only exist; a backup must find a file input.
  const t = target(step, timeoutMs, 'file')
  await waitFor(frames, t, timeoutMs, 'exists', closed)
  const { session: s, contextId } = await frameOf(frames, t)
  // The element is looked up again to act on, by reference, as DOM.setFileInputFiles needs a node; report what found it then.
  const objectGroup = 'retora-upload'
  try {
    const res = await s.send('Runtime.evaluate', { expression: lookup(t), objectGroup, ...(contextId === undefined ? {} : { contextId }) })
    if (res.exceptionDetails || !res.result?.objectId) throw new Error(`Element not found: ${where(step)}`)
    const call = (fn: string, returnByValue: boolean): Promise<{ result?: { value?: unknown; objectId?: string } }> =>
      s.send('Runtime.callFunctionOn', { functionDeclaration: fn, objectId: res.result.objectId, objectGroup, returnByValue })
    const hit = (await call('function () { return { via: this.via, selector: this.selector } }', true)).result?.value as Hit | undefined
    const el = (await call('function () { return this.el }', false)).result?.objectId
    if (!el) throw new Error(`Element not found: ${where(step)}`)
    found(hit)
    try {
      acted.done = true
      await s.send('DOM.setFileInputFiles', { files, objectId: el })
    } catch (err) {
      throw new Error(`Couldn’t choose files in ${where(step)}: ${(err as Error).message}`)
    }
  } finally {
    await s.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined)
  }
}

/**
 * Presses the mouse where the source was pressed, moves it in steps to where it was let go on the target and releases
 * it there, as a person would. Pointer-event drag libraries see the moves. If the page starts an HTML5 drag, Chrome
 * hands it to us (Input.setInterceptDrags) and we finish it with drag events, since a headless browser has no OS drag
 * to run it. Both elements are found as other steps' elements are, backups included. Drags are in the page itself
 * (not an iframe), so its own context is used.
 */
async function drag(
  frames: FrameTracker,
  step: Extract<Step, { type: 'drag' }>,
  timeoutMs: number,
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  // Made once, so looking again after hovering doesn't wait for backups again.
  const source = target(step, timeoutMs)
  const onto = target({ selector: step.target, fallbacks: step.targetFallbacks }, timeoutMs)
  const s = frames.session
  const ends = (): Promise<DragEnds> => waitForDragEnds(frames, step, source, onto, timeoutMs, closed)
  const first = await ends()
  found(first)
  await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.from.x, y: first.from.y })
  // Hovering can open overlays or move things.
  const { from, to: before, ...hit } = await ends()
  found(hit)
  let to = before ?? from
  let watch = intercepted.get(s)
  if (!watch) {
    const w: { data?: unknown } = {}
    s.on('Input.dragIntercepted', (p) => (w.data = p.data))
    intercepted.set(s, (watch = w))
  }
  watch.data = undefined
  const intercepting = await s
    .send('Input.setInterceptDrags', { enabled: true })
    .then(() => true)
    .catch(() => false)
  let pressed = false
  let released = false
  let data: unknown
  try {
    // Whether the page started an HTML5 drag, and didn't cancel it.
    await evaluate(
      s,
      `(() => {
        window.__retoraDragStarted = false;
        removeEventListener('dragstart', window.__retoraDragWatch, true);
        window.__retoraDragWatch = (e) => setTimeout(() => (window.__retoraDragStarted = !e.defaultPrevented), 0);
        addEventListener('dragstart', window.__retoraDragWatch, { once: true, capture: true });
      })()`
    )
    acted.done = true
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
    pressed = true
    // The page may show the target, or move it, when the press begins; aim where it is now.
    await sleep(16)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const now = await evaluate<{ x: number; y: number } | null>(s, dropPoint(step, onto)).catch(() => null)
      if (now || before) {
        to = now ?? to
        break
      }
      if (closed() || Date.now() >= deadline) throw new Error(`Can’t drag ${step.selector} onto ${step.target}: it isn’t shown`)
      await sleep(100)
    }
    const STEPS = 10
    for (let i = 1; i <= STEPS; i++) {
      const x = from.x + ((to.x - from.x) * i) / STEPS
      const y = from.y + ((to.y - from.y) * i) / STEPS
      if (data) {
        await s.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data })
      } else {
        await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
        if (intercepting && (await evaluate<boolean>(s, DRAG_STARTED).catch(() => false))) {
          data = await waitForIntercepted(watch)
          await s.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data })
          // Lets the target accept a drag that started on the last move.
          await s.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data })
        }
      }
      await sleep(16) // a frame, for libraries that move things on requestAnimationFrame
    }
    if (data) await s.send('Input.dispatchDragEvent', { type: 'drop', x: to.x, y: to.y, data })
    else await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
    released = true
  } finally {
    // A drag that failed partway lets go, so the button isn't still down when the step is tried again.
    if (pressed && !released) {
      if (data) await s.send('Input.dispatchDragEvent', { type: 'dragCancel', x: to.x, y: to.y, data }).catch(() => undefined)
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 }).catch(() => undefined)
    }
    if (intercepting) await s.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined)
    // A pointer drag never started an HTML5 one; stop listening for it, and let go of the target.
    await evaluate(s, `removeEventListener('dragstart', window.__retoraDragWatch, true); window.__retoraDropOn = undefined`).catch(() => undefined)
  }
}

/** The latest HTML5 drag Chrome held back for us, per session (CdpSession has no way to remove a listener). */
const intercepted = new WeakMap<CdpSession, { data?: unknown }>()

/** Read after the page's own dragstart handlers have run. */
const DRAG_STARTED = 'new Promise((r) => setTimeout(() => r(window.__retoraDragStarted === true), 0))'

async function waitForIntercepted(watch: { data?: unknown }): Promise<unknown> {
  const deadline = Date.now() + 2000
  while (!watch.data) {
    if (Date.now() >= deadline) throw new Error('The page started dragging, but the browser didn’t hand over the drag.')
    await sleep(10)
  }
  return watch.data
}

/** `to` is null while the target isn't shown: the page may show it once the drag begins. */
type DragEnds = { from: { x: number; y: number }; to: { x: number; y: number } | null } & Hit

/**
 * Where on the target to let go, if it's found and that's on screen: the element found before the press, as a page that
 * adds a sibling on press could shift its selector's path, or failing that, the selector's.
 */
const dropPoint = (step: Extract<Step, { type: 'drag' }>, onto: Target): string => `(() => {
  const kept = window.__retoraDropOn;
  const el = kept && kept.isConnected ? kept : ${lookup({ ...onto, backupsFrom: 0 })}?.el;
  if (!el) return null;
  const rb = el.getBoundingClientRect(), p = ${JSON.stringify(cleanBoxPoint(step.targetAt) ?? { x: 0.5, y: 0.5 })};
  const to = { x: rb.left + rb.width * p.x, y: rb.top + rb.height * p.y };
  return rb.width && rb.height && to.x >= 0 && to.y >= 0 && to.x < innerWidth && to.y < innerHeight ? to : null;
})()`

/**
 * Polls until the source can be pressed (visible, enabled and on top where it was pressed) and the target is in the
 * page, with the point to let go on screen if it's shown, scrolling both into view. The target isn't hit-tested: what
 * covers it may be what accepts the drop. `via` and `selector` say what found the source.
 */
async function waitForDragEnds(
  frames: FrameTracker,
  step: Extract<Step, { type: 'drag' }>,
  source: Target,
  onto: Target,
  timeoutMs: number,
  closed: () => boolean
): Promise<DragEnds> {
  const point = (p: unknown): string => JSON.stringify(cleanBoxPoint(p) ?? { x: 0.5, y: 0.5 })
  const expr = (t: Target): string => `(() => {
    const found = ${lookup(t)};
    const into = ${lookup({ ...onto, backupsFrom: t.backupsFrom })};
    if (!found || !into) return null;
    const a = found.el, b = into.el;
    if (a.matches(':disabled')) return null;
    a.scrollIntoView({ block: 'center', inline: 'center' });
    const shown = (r) => r.width > 0 && r.height > 0;
    if (shown(b.getBoundingClientRect())) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    if (!shown(ra)) return null;
    const pa = ${point(step.sourceAt)}, pb = ${point(step.targetAt)};
    const from = { x: ra.left + ra.width * pa.x, y: ra.top + ra.height * pa.y };
    const to = shown(rb) ? { x: rb.left + rb.width * pb.x, y: rb.top + rb.height * pb.y } : null;
    const onScreen = (p) => p.x >= 0 && p.y >= 0 && p.x < innerWidth && p.y < innerHeight;
    if (!onScreen(from) || (to && !onScreen(to))) return null;
    const hit = document.elementFromPoint(from.x, from.y);
    if (!hit || !(hit === a || a.contains(hit))) return null;
    window.__retoraDropOn = b;
    return { from, to, via: found.via, selector: found.selector };
  })()`
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  // Both are looked up together, so the target's backups have been tried once the source's could be.
  onto.tried ||= !onto.fallbacks.length
  while (Date.now() < deadline || !source.tried || !onto.tried) {
    if (closed()) throw tabClosedBefore(`${source.selector} was dragged`)
    const due = Date.now() >= source.backupsFrom
    try {
      const v = await evaluateLookup<DragEnds | null>(frames, source, expr)
      if (due) onto.tried = true
      if (v) return v
    } catch (err) {
      lastError = (err as Error).message // usually the page is mid-navigation
      if (due && source.failures >= 3) onto.tried = true
    }
    await sleep(100)
  }
  throw new Error(`Can’t drag ${source.selector} onto ${onto.selector}: not found, or not both on screen${lastError ? ` (${lastError})` : ''}`)
}

/**
 * Scrolls the step's element to its position. Setting the position again until it sticks lets an infinite list load
 * more on the way; if the element stops growing short of it, it stays scrolled as far as it goes (a replay's window
 * may be a different size than the recording's). In its iframe, if it's in one.
 */
async function scrollTo(
  frames: FrameTracker,
  step: Extract<Step, { type: 'scroll' }>,
  timeoutMs: number,
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  const t = target(step, timeoutMs)
  found(await waitFor(frames, t, timeoutMs, 'exists', closed))
  acted.done = true
  /** The frame scrolled in last, to let go of the element there. */
  let last: FoundFrame | undefined
  const deadline = Date.now() + timeoutMs
  let size = ''
  let grewAt = Date.now()
  let lastError = ''
  // The element found is kept in the page while it's there, as scrolling may change what finds it (say, its id).
  const held = `window[Symbol.for('retora.scrolling')]`
  const key = JSON.stringify(`${Date.now()}:${Math.random()}`)
  try {
    for (;;) {
      if (closed()) throw tabClosedBefore(`${where(step)} was scrolled`)
      const f = await frames.find(t.frame).catch((err: Error) => {
        lastError = err.message // usually the page is mid-navigation
        return undefined
      })
      if (f) last = f
      // An iframe on the way that isn't there: neither is the element, for now.
      const v = !f ? (f === null ? null : undefined) : await evaluate<({ reached: boolean; shown: boolean; scrolls: boolean; size: string } & Hit) | null>(
        f.session,
        `(() => {
          let found = ${held};
          if (!found || found.key !== ${key} || !found.el.isConnected) {
            const f = ${lookup(t)};
            if (!f) return null;
            found = ${held} = { key: ${key}, el: f.el, via: f.via, selector: f.selector };
          }
          return { ...(${SCROLL_ONCE_SOURCE})(found.el, ${JSON.stringify(step.x)}, ${JSON.stringify(step.y)}), via: found.via, selector: found.selector };
        })()`,
        f.contextId
      ).catch((err: Error) => {
        lastError = err.message // usually the page is mid-navigation
        return undefined
      })
      if (v) {
        found(v)
        if (v.reached) return
        // Until it's shown (say, a panel still opening) and lets itself scroll, it can't get there, nor grow.
        if (!v.shown || !v.scrolls) (size = ''), (grewAt = Date.now())
        else if (v.size !== size) (size = v.size), (grewAt = Date.now())
        else if (Date.now() - grewAt >= SCROLL_GROWTH_WAIT_MS) return
      }
      if (Date.now() >= deadline) {
        if (v?.shown && v.scrolls) return
        if (v?.shown) throw new Error(`Element doesn’t scroll that way (its overflow is visible or clipped): ${where(step)}`)
        if (v) throw new Error(`Element not shown, so it can’t scroll: ${where(step)}`)
        throw new Error(`Element not found: ${where(step)}${lastError && v === undefined ? ` (${lastError})` : ''}`)
      }
      await sleep(100)
    }
  } finally {
    if (last) await evaluate(last.session, `delete ${held}`, last.contextId).catch(() => undefined)
  }
}

/**
 * Polls until the selector, or failing that a backup locator, matches an element, in its iframe if it's in one;
 * resolves with the backup's index as `via`. In 'center' mode the element must also be visible, enabled and the
 * topmost element at its centre, so the click reaches it; the point is in the page's viewport. 'hover' mode is the same
 * but for being enabled.
 * Survives navigations mid-poll.
 */
async function waitFor<T extends Hit>(
  frames: FrameTracker,
  t: Target,
  timeoutMs: number,
  mode: 'center' | 'hover' | 'exists',
  closed: () => boolean,
  point?: BoxPoint
): Promise<T> {
  // Where in the element to aim, as fractions of its box; the middle of what shows of it if not given.
  const aim = JSON.stringify(cleanBoxPoint(point) ?? null)
  const expr = (t: Target): string => `(() => {
    const found = ${lookup(t)};
    if (!found) return null;
    const el = found.el, via = found.via, selector = found.selector;
    if (${JSON.stringify(mode)} === 'exists') return { via, selector };
    if (${JSON.stringify(mode)} === 'center' && el.matches(':disabled')) return null;
    // The middle of the element or, when visible is set, of the part of it the window and the elements it's in let show.
    const hitAt = (visible) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
      if (visible) {
        for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
          const s = getComputedStyle(a);
          if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
          const ar = a.getBoundingClientRect();
          const l = ar.left + a.clientLeft, t = ar.top + a.clientTop;
          left = Math.max(left, l), top = Math.max(top, t), right = Math.min(right, l + a.clientWidth), bottom = Math.min(bottom, t + a.clientHeight);
        }
        left = Math.max(left, 0), top = Math.max(top, 0), right = Math.min(right, innerWidth), bottom = Math.min(bottom, innerHeight);
        if (right - left < 1 || bottom - top < 1) return null;
      }
      const p = ${aim};
      const x = p ? r.left + r.width * p.x : (left + right) / 2, y = p ? r.top + r.height * p.y : (top + bottom) / 2;
      if (p && visible && (x < left || x >= right || y < top || y >= bottom)) return null;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === el || el.contains(hit) || (el instanceof HTMLLabelElement && el.control === hit))) return null;
      return { x, y };
    };
    // Already clickable where it is, even if only partly shown, it stays there, so a scroll step before it isn't undone.
    let at = hitAt(true);
    if (!at) {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      at = hitAt(false);
    }
    if (!at) return null;
    return { x: at.x, y: at.y, via, selector };
  })()`
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline || !t.tried) {
    if (closed()) throw tabClosedBefore(`${where(t)} was found`)
    try {
      const v = await evaluateLookup<(T & { x?: number; y?: number }) | null>(frames, t, expr)
      if (v && (!t.frame || v.x === undefined || v.y === undefined)) return v
      if (v) {
        // Scrolling the element into view scrolls the pages around its iframe too, a cross-site iframe's a moment
        // later, and the browser sends a click into a cross-site iframe only once it has drawn it there. So where the
        // iframe is is read once it has drawn, and the click waits until that holds still, the point is on the page
        // and nothing in a parent page covers the iframe there.
        const f = await frames.find(t.frame)
        if (f) {
          await evaluate(f.session, DRAWN, f.contextId).catch(() => undefined)
          const at = { x: f.offset.x + f.scale.x * v.x!, y: f.offset.y + f.scale.y * v.y! }
          const g = await frames.find(t.frame, at)
          const still = g && [g.offset.x, g.offset.y, g.scale.x, g.scale.y].join() === [f.offset.x, f.offset.y, f.scale.x, f.scale.y].join()
          if (!f.plain) lastError = 'its iframe is mirrored, rotated or skewed, which Retora can’t click into yet'
          else if (g && still && !g.covered) return { ...v, ...at }
          // Clickable in its iframe, but the iframe is off the page's view: scroll it there from inside, which the
          // parent pages follow. (One on the page that something covers is left where it is.)
          const size = await evaluate<[number, number]>(frames.session, '[innerWidth, innerHeight]').catch(() => undefined)
          if (size && (at.x < 0 || at.y < 0 || at.x >= size[0] || at.y >= size[1])) {
            await evaluate(f.session, `(() => { const found = ${lookup({ ...t, backupsFrom: 0 })}; found && found.el.scrollIntoView({ block: 'center', inline: 'center' }); })()`, f.contextId).catch(
              () => undefined
            )
          }
        }
      }
    } catch (err) {
      lastError = (err as Error).message // usually the page is mid-navigation
    }
    await sleep(100)
  }
  const what = mode === 'center' ? 'Element not found or not clickable' : mode === 'hover' ? 'Element not found or not shown' : 'Element not found'
  throw new Error(`${what}: ${where(t)}${lastError ? ` (${lastError})` : ''}`)
}

/** Resolves once the frame has drawn twice, or after 100 ms, as a page that isn't shown doesn't draw. */
const DRAWN = `new Promise((done) => {
  setTimeout(done, 100);
  requestAnimationFrame(() => requestAnimationFrame(() => done()));
})`

/** Gives any navigation started by the last step time to begin, then waits for it to load. */
async function settle(s: CdpSession, timeoutMs: number, closed: () => boolean): Promise<void> {
  await sleep(300)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !closed()) {
    try {
      if ((await evaluate<string>(s, 'document.readyState')) === 'complete') return
    } catch {
      // context replaced during navigation; retry
    }
    await sleep(100)
  }
}
