import {
  comparedUrl,
  ELEMENT_TEXT_SOURCE,
  excerpt,
  fillTemplate,
  isStateMatch,
  normalizeText,
  NOT_FOUND,
  PAGE_URL,
  STATE_OF_SOURCE,
  STATE_PROBE,
  targetName,
  TEXT_OF_SOURCE,
  textMatches,
  unknownNamesText,
  type Vars
} from '../shared/checks'
import { cleanBoxPoint, DEFAULT_CHECK_WAIT_MS, DEFAULT_WAIT_MS, nextDialogStep, oneLine, readsOnly, runsInTab } from '../shared/steps'
import { queryResultText, type QueryStep } from '../shared/queries'
import { isCriterion, judgeRequest, requestResultText, type RequestStep } from '../shared/requests'
import type { CheckResult, ConsoleError, Locator, QueryResult, RequestResult, Step, TextMatch, UploadFile } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'
import { consoleFailure } from './console'
import { findExpression, type Control } from './locatorKit'
import { RequestLog } from './network'
import { SCROLL_GROWTH_WAIT_MS, SCROLL_ONCE_SOURCE } from '../shared/scroll'

/** What a capture read, or how a check or network check went. */
export type StepOutcome = { value: string } | { result: CheckResult } | { result: RequestResult }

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
  const ready = new Set<CdpSession>()
  /** The tab the replay is in, and the tabs it has been in. */
  let current: number | undefined
  const entered = new Set<number>()
  /** Moves the replay to the tab, once the page has opened it, and brings it to the front. */
  const enter = async (tab: number, timeoutMs: number): Promise<CdpSession> => {
    const session = await tabs.get(tab, timeoutMs).catch((err: Error) => {
      // A closed tab or browser stays closed: a retry can't help.
      throw tabs.isClosed(tab) || tabs.isClosed(0) ? new Definite(err.message) : err
    })
    if (!ready.has(session)) {
      await session.send('Page.enable')
      await session.send('Runtime.enable')
      // A click that opens a file chooser mustn't show a dialog; upload steps set the files instead.
      await session.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => undefined)
      ready.add(session)
    }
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
    if (step.type === 'capture') {
      const value = await readText(session, target(step, timeoutMs), timeoutMs, (t) => t !== '', found, closed).catch((err) => {
        if (!(err instanceof ReadTimeout)) throw err
        throw new Error(`Nothing to capture as {{${step.name}}}: ${step.selector} was ${err.last === undefined ? 'not found' : 'empty'}.`)
      })
      vars[step.name] = value
      opts.onOutcome?.(i, { value })
      return
    }
    if (step.type === 'check' && isStateMatch(step.match)) {
      const { result, failure, definite } = await runStateCheck(session, step, vars, step.waitMs ?? defaultCheckTimeoutMs, found, closed)
      opts.onOutcome?.(i, { result })
      if (!result.ok) throw definite ? new Definite(failure) : new Error(failure)
      return
    }
    if (step.type === 'check') {
      const result = await runCheck(session, step, vars, step.waitMs ?? defaultCheckTimeoutMs, found, closed)
      opts.onOutcome?.(i, { result })
      // Unwanted text that showed was really there, even if a retry would no longer see it.
      // (An excludes check also fails when the page stayed unreadable; a retry can help then.)
      const sawUnwanted = step.match === 'excludes' && !textMatches(result.actual, result.expected, 'excludes')
      if (!result.ok) throw sawUnwanted ? new Definite(checkFailure(step, result)) : new Error(checkFailure(step, result))
      return
    }
    const acted = { done: false }
    try {
      if (step.type === 'upload') await setFiles(session, step, timeoutMs, opts.uploadPath, found, acted, closed)
      else await runStep(session, step.type === 'fill' && !step.secret ? { ...step, value: fillValues(step.value, vars) } : step, timeoutMs, found, acted, closed)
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

/** How to find a step's element: its selector, then its backups. */
interface Target {
  selector: string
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
  step: { selector: string; fallbacks?: Locator[] },
  timeoutMs: number,
  control?: Control,
  graceMs = Math.min(BACKUP_GRACE_MS, timeoutMs / 2)
): Target => ({
  selector: step.selector,
  fallbacks: step.fallbacks ?? [],
  backupsFrom: Date.now() + graceMs,
  control,
  tried: !step.fallbacks?.length,
  failures: 0
})

/** An expression for `{ el, via, selector }`, trying backups only once the grace period is over. */
const lookup = (t: Target): string => findExpression(t.selector, Date.now() >= t.backupsFrom ? t.fallbacks : [], t.control)

/** Evaluates an expression `build` makes with lookup(), noting when one that tried the backups has run. */
async function evaluateLookup<T>(s: CdpSession, t: Target, build: (t: Target) => string): Promise<T> {
  const due = Date.now() >= t.backupsFrom
  try {
    const v = await evaluate<T>(s, build({ ...t, backupsFrom: due ? 0 : Infinity }))
    if (due) t.tried = true
    return v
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
  s: CdpSession,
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
    if (closed?.()) throw tabClosedBefore(`${targetName(step.selector)} could be checked`)
    const read = await readOnce(s, t)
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
  s: CdpSession,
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
  const t = target(count ? { selector: step.selector } : step, timeoutMs, undefined, grace)
  const expr = (t: Target): string =>
    count
      ? `(${STATE_PROBE})(${JSON.stringify({ ...args, selector: t.selector })})`
      : `(() => {
    const found = ${lookup(t)};
    return { ...(${STATE_OF_SOURCE})(found ? found.el : null, ${JSON.stringify({ ...args, target: targetName(step.selector) })}), via: found ? found.via : undefined, selector: found ? found.selector : undefined };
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
    if (closed?.()) throw tabClosedBefore(`${targetName(step.selector)} could be checked`)
    const now = await evaluateLookup<StateNow>(s, t, expr).catch(() => undefined) // undefined mid-navigation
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
      const target = targetName(step.selector)
      // Hidden, but not yet for the whole quiet time: the step's wait is shorter than it.
      if (hidden && quietSince !== undefined && now?.ok) {
        return done({ ok: false, actual: now.actual, failure: `Expected ${target} to stay hidden for ${EXCLUDES_QUIET_MS / 1000} seconds, but the check’s wait ran out first.` })
      }
      return done(last ?? { ok: false, actual: '', failure: `Couldn’t check ${target}: the page didn’t settle, or the selector isn’t valid CSS.` })
    }
    await sleep(100)
  }
}

/** How a state check stands now, by its selector alone, as recording shows it; undefined while the page is between documents or the selector is invalid. */
export async function probeState(
  s: CdpSession,
  check: { selector: string; match: string; attribute?: string; expected: string }
): Promise<{ ok: boolean; actual: string } | undefined> {
  const args = { selector: check.selector, match: check.match, attribute: check.attribute ?? '', expected: check.expected }
  try {
    const { ok, actual } = await evaluate<StateNow>(s, `(${STATE_PROBE})(${JSON.stringify(args)})`)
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
  const target = targetName(step.selector)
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
async function readOnce(s: CdpSession, t: Target): Promise<({ text: string | null } & Hit) | undefined> {
  try {
    const v = await evaluateLookup<({ text: string } & Hit) | null>(s, t, TEXT_OF)
    return v === null ? { text: null } : { text: normalizeText(v.text), via: v.via, selector: v.selector }
  } catch {
    return undefined
  }
}

/** Reads what the element shows now. */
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
  s: CdpSession,
  t: Target,
  timeoutMs: number,
  accept: (text: string) => boolean,
  found: Found,
  closed: () => boolean
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last: string | undefined
  do {
    if (closed()) throw tabClosedBefore(`${t.selector} was read`)
    const v = await readOnce(s, t)
    if (typeof v?.text === 'string') {
      last = v.text
      found(v)
      if (accept(v.text)) return v.text
    }
    await sleep(100)
  } while (Date.now() < deadline || !t.tried)
  throw new ReadTimeout(last === undefined ? `Element not found: ${t.selector}` : `Unexpected text in ${t.selector}`, last)
}

/**
 * Runs an action. `acted.done` is set once it starts acting on the page, after its element is found;
 * `closed` says whether its tab has closed, so it stops looking for the element.
 */
async function runStep(
  s: CdpSession,
  step: Step,
  timeoutMs: number,
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  switch (step.type) {
    case 'navigate': {
      acted.done = true
      const res = await s.send('Page.navigate', { url: step.url })
      if (res.errorText) throw new Error(`Navigation to ${step.url} failed: ${res.errorText}`)
      return
    }
    case 'click': {
      const t = target(step, timeoutMs)
      const hover = await waitFor<{ x: number; y: number } & Hit>(s, t, timeoutMs, 'center', closed)
      found(hover)
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y })
      // hovering can open overlays; check the target is still the one on top
      const box = await waitFor<{ x: number; y: number } & Hit>(s, t, timeoutMs, 'center', closed)
      found(box)
      acted.done = true
      await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      return
    }
    case 'fill':
    case 'select': {
      const t = target(step, timeoutMs, step.type === 'select' ? 'select' : 'field')
      await waitFor(s, t, timeoutMs, 'exists', closed)
      acted.done = true
      // The element is looked up again to act on; report what found it then.
      found(
        await evaluate<Hit>(
          s,
          `(() => {
          const found = ${lookup(t)}, el = found.el;
          el.focus();
          const proto = Object.getPrototypeOf(el);
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          setter ? setter.call(el, ${JSON.stringify(step.value)}) : (el.value = ${JSON.stringify(step.value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { via: found.via, selector: found.selector };
        })()`
        )
      )
      return
    }
    case 'press': {
      const t = target(step, timeoutMs, 'line')
      await waitFor(s, t, timeoutMs, 'exists', closed)
      acted.done = true
      found(await evaluate<Hit>(s, `(() => { const found = ${lookup(t)}; found.el.focus(); return { via: found.via, selector: found.selector }; })()`))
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
      return drag(s, step, timeoutMs, found, acted, closed)
    case 'scroll':
      await scrollTo(s, step, timeoutMs, found, acted, closed)
      return
    case 'upload':
    case 'capture':
    case 'check':
    case 'request':
    case 'query':
    case 'dialog':
      return // handled by replay()
  }
}

/** Chooses the step's files in its file input, as if the user had picked them. */
async function setFiles(
  s: CdpSession,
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
  await waitFor(s, t, timeoutMs, 'exists', closed)
  // The element is looked up again to act on, by reference, as DOM.setFileInputFiles needs a node; report what found it then.
  const objectGroup = 'retora-upload'
  try {
    const res = await s.send('Runtime.evaluate', { expression: lookup(t), objectGroup })
    if (res.exceptionDetails || !res.result?.objectId) throw new Error(`Element not found: ${step.selector}`)
    const call = (fn: string, returnByValue: boolean): Promise<{ result?: { value?: unknown; objectId?: string } }> =>
      s.send('Runtime.callFunctionOn', { functionDeclaration: fn, objectId: res.result.objectId, objectGroup, returnByValue })
    const hit = (await call('function () { return { via: this.via, selector: this.selector } }', true)).result?.value as Hit | undefined
    const el = (await call('function () { return this.el }', false)).result?.objectId
    if (!el) throw new Error(`Element not found: ${step.selector}`)
    found(hit)
    try {
      acted.done = true
      await s.send('DOM.setFileInputFiles', { files, objectId: el })
    } catch (err) {
      throw new Error(`Couldn’t choose files in ${step.selector}: ${(err as Error).message}`)
    }
  } finally {
    await s.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined)
  }
}

/**
 * Presses the mouse where the source was pressed, moves it in steps to where it was let go on the target and releases
 * it there, as a person would. Pointer-event drag libraries see the moves. If the page starts an HTML5 drag, Chrome
 * hands it to us (Input.setInterceptDrags) and we finish it with drag events, since a headless browser has no OS drag
 * to run it. Both elements are found as other steps' elements are, backups included.
 */
async function drag(
  s: CdpSession,
  step: Extract<Step, { type: 'drag' }>,
  timeoutMs: number,
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  // Made once, so looking again after hovering doesn't wait for backups again.
  const source = target(step, timeoutMs)
  const onto = target({ selector: step.target, fallbacks: step.targetFallbacks }, timeoutMs)
  const ends = (): Promise<DragEnds> => waitForDragEnds(s, step, source, onto, timeoutMs, closed)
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
  s: CdpSession,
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
      const v = await evaluateLookup<DragEnds | null>(s, source, expr)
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
 * may be a different size than the recording's).
 */
async function scrollTo(
  s: CdpSession,
  step: Extract<Step, { type: 'scroll' }>,
  timeoutMs: number,
  found: Found,
  acted: { done: boolean },
  closed: () => boolean
): Promise<void> {
  const t = target(step, timeoutMs)
  found(await waitFor(s, t, timeoutMs, 'exists', closed))
  acted.done = true
  const deadline = Date.now() + timeoutMs
  let size = ''
  let grewAt = Date.now()
  let lastError = ''
  // The element found is kept in the page while it's there, as scrolling may change what finds it (say, its id).
  const held = `window[Symbol.for('retora.scrolling')]`
  const key = JSON.stringify(`${Date.now()}:${Math.random()}`)
  try {
    for (;;) {
      if (closed()) throw tabClosedBefore(`${step.selector} was scrolled`)
      const v = await evaluate<({ reached: boolean; shown: boolean; scrolls: boolean; size: string } & Hit) | null>(
        s,
        `(() => {
          let found = ${held};
          if (!found || found.key !== ${key} || !found.el.isConnected) {
            const f = ${lookup(t)};
            if (!f) return null;
            found = ${held} = { key: ${key}, el: f.el, via: f.via, selector: f.selector };
          }
          return { ...(${SCROLL_ONCE_SOURCE})(found.el, ${JSON.stringify(step.x)}, ${JSON.stringify(step.y)}), via: found.via, selector: found.selector };
        })()`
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
        if (v?.shown) throw new Error(`Element doesn’t scroll that way (its overflow is visible or clipped): ${step.selector}`)
        if (v) throw new Error(`Element not shown, so it can’t scroll: ${step.selector}`)
        throw new Error(`Element not found: ${step.selector}${lastError && v === undefined ? ` (${lastError})` : ''}`)
      }
      await sleep(100)
    }
  } finally {
    await evaluate(s, `delete ${held}`).catch(() => undefined)
  }
}

/**
 * Polls until the selector, or failing that a backup locator, matches an element; resolves with the
 * backup's index as `via`. In 'center' mode the element must also be visible, enabled and the
 * topmost element at its centre, so the click reaches it. Survives navigations mid-poll.
 */
async function waitFor<T extends Hit>(
  s: CdpSession,
  t: Target,
  timeoutMs: number,
  mode: 'center' | 'exists',
  closed: () => boolean
): Promise<T> {
  const expr = (t: Target): string => `(() => {
    const found = ${lookup(t)};
    if (!found) return null;
    const el = found.el, via = found.via, selector = found.selector;
    if (${JSON.stringify(mode)} === 'exists') return { via, selector };
    if (el.matches(':disabled')) return null;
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
      const x = (left + right) / 2, y = (top + bottom) / 2;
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
    if (closed()) throw tabClosedBefore(`${t.selector} was found`)
    try {
      const v = await evaluateLookup<T | null>(s, t, expr)
      if (v) return v
    } catch (err) {
      lastError = (err as Error).message // usually the page is mid-navigation
    }
    await sleep(100)
  }
  const what = mode === 'center' ? 'Element not found or not clickable' : 'Element not found'
  throw new Error(`${what}: ${t.selector}${lastError ? ` (${lastError})` : ''}`)
}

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
