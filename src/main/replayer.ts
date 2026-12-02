import { comparedUrl, excerpt, fillTemplate, normalizeText, PAGE_URL, targetName, TEXT_OF_SOURCE, textMatches, type Vars } from '../shared/checks'
import { DEFAULT_CHECK_WAIT_MS, DEFAULT_WAIT_MS } from '../shared/steps'
import type { CheckResult, Step } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'

/** What a capture read, or how a check went. */
export type StepOutcome = { value: string } | { result: CheckResult }

export interface ReplayOptions {
  /** How long to wait for an element to appear. A step's own `waitMs` overrides it. */
  timeoutMs?: number
  /** How long a check waits for the page to show the expected text. A check's own `waitMs` overrides it. */
  checkTimeoutMs?: number
  onStep?: (index: number, step: Step) => void
  /** Called for each capture and check, including a check that fails. */
  onOutcome?: (index: number, outcome: StepOutcome) => void
  /** Tries a failing step once more before the replay fails, for flaky pages. */
  retryFailedSteps?: boolean
  /** Called when a step failed, just before it's tried again, with why it failed. */
  onRetry?: (index: number, error: string) => void
}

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** How long a retried step waits before its second try, giving a flaky page a moment. */
export const RETRY_DELAY_MS = 500

/**
 * Replays recorded steps through CDP. Throws StepError on the first failing step;
 * with `retryFailedSteps`, a step fails only if its second try fails too, unless a retry can't change it.
 */
export async function replay(session: CdpSession, steps: Step[], opts: ReplayOptions = {}): Promise<void> {
  const defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_MS
  const defaultCheckTimeoutMs = opts.checkTimeoutMs ?? DEFAULT_CHECK_WAIT_MS
  const vars: Vars = {}
  await session.send('Page.enable')
  await session.send('Runtime.enable')
  const attempt = async (i: number, step: Step): Promise<void> => {
    const timeoutMs = step.waitMs ?? defaultTimeoutMs
    if (step.type === 'capture') {
      const value = await readText(session, step.selector, timeoutMs, (t) => t !== '').catch((err) => {
        if (!(err instanceof ReadTimeout)) throw err
        throw new Error(`Nothing to capture as {{${step.name}}}: ${step.selector} was ${err.last === undefined ? 'not found' : 'empty'}.`)
      })
      vars[step.name] = value
      opts.onOutcome?.(i, { value })
      return
    }
    if (step.type === 'check') {
      const result = await runCheck(session, step, vars, step.waitMs ?? defaultCheckTimeoutMs)
      opts.onOutcome?.(i, { result })
      // Unwanted text that showed was really there, even if a retry would no longer see it.
      // (An excludes check also fails when the page stayed unreadable; a retry can help then.)
      const sawUnwanted = step.match === 'excludes' && !textMatches(result.actual, result.expected, 'excludes')
      if (!result.ok) throw sawUnwanted ? new Definite(checkFailure(step, result)) : new Error(checkFailure(step, result))
      return
    }
    await runStep(session, step, timeoutMs)
    await settle(session, timeoutMs)
  }
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    opts.onStep?.(i, step)
    try {
      await attempt(i, step)
    } catch (err) {
      if (!opts.retryFailedSteps || err instanceof Definite) throw new StepError(i, (err as Error).message)
      await sleep(RETRY_DELAY_MS)
      opts.onRetry?.(i, (err as Error).message)
      try {
        await attempt(i, step)
      } catch (again) {
        throw new StepError(i, (again as Error).message)
      }
    }
  }
}

type CheckStep = Extract<Step, { type: 'check' }>

/** How long unwanted text must stay away for an `excludes` check to pass; errors often arrive a moment after the action. */
export const EXCLUDES_QUIET_MS = 1500

/**
 * Waits up to `timeoutMs` for the element to show the expected text; the page may still be updating.
 * An `excludes` check passes once the text has stayed away for EXCLUDES_QUIET_MS; a missing element counts as not showing it.
 */
export async function runCheck(s: CdpSession, step: CheckStep, vars: Vars, timeoutMs: number): Promise<CheckResult> {
  const { text: expected, missing } = fillTemplate(step.expected, vars)
  if (missing.length) throw new Definite(`No value was captured as ${missing.map((n) => `{{${n}}}`).join(', ')} before this check.`)
  const result = (ok: boolean, actual: string | undefined): CheckResult => ({
    ok,
    expected,
    actual: excerpt(actual ?? '', expected, step.match)
  })
  const deadline = Date.now() + timeoutMs
  let last: string | undefined
  let quietSince: number | undefined
  for (;;) {
    const read = await readOnce(s, step.selector)
    const text = step.selector === PAGE_URL && read ? comparedUrl(read, expected) : read
    if (text !== undefined) {
      if (step.match === 'excludes') {
        if (textMatches(text ?? '', expected, 'excludes')) {
          quietSince ??= Date.now()
          if (Date.now() - quietSince >= EXCLUDES_QUIET_MS) return result(true, text ?? '')
        } else {
          quietSince = undefined
          last = text ?? ''
        }
      } else if (text !== null) {
        last = text
        if (textMatches(text, expected, step.match)) return result(true, text)
      }
    }
    if (Date.now() >= deadline) return result(false, last)
    await sleep(100)
  }
}

export function checkFailure(step: CheckStep, r: CheckResult): string {
  const target = targetName(step.selector)
  if (step.selector === PAGE_URL) {
    const how = { contains: 'to contain', equals: 'to be', excludes: 'not to contain' }[step.match]
    return `Expected the URL ${how} “${r.expected}”, but it was “${r.actual}”.`
  }
  if (step.match === 'excludes') return `Expected ${target} not to show “${r.expected}”, but it showed “${r.actual}”.`
  const how = step.match === 'equals' ? 'to be exactly' : 'to show'
  return r.actual === ''
    ? `Expected ${target} ${how} “${r.expected}”, but it was empty or missing.`
    : `Expected ${target} ${how} “${r.expected}”, but it showed “${r.actual}”.`
}

const TEXT_OF = (selector: string): string => `(${TEXT_OF_SOURCE})(${JSON.stringify(selector)})`

/** The element's text (or a field's value), null if it's missing, undefined if the page is mid-navigation. */
async function readOnce(s: CdpSession, selector: string): Promise<string | null | undefined> {
  try {
    const v = await evaluate<string | null>(s, TEXT_OF(selector))
    return v === null ? null : normalizeText(v)
  } catch {
    return undefined
  }
}

/** Reads what the element shows now. */
export async function readTextNow(s: CdpSession, selector: string): Promise<string> {
  return normalizeText((await evaluate<string | null>(s, TEXT_OF(selector))) ?? '')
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
async function readText(s: CdpSession, selector: string, timeoutMs: number, accept: (text: string) => boolean): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last: string | undefined
  do {
    const v = await readOnce(s, selector)
    if (typeof v === 'string') {
      last = v
      if (accept(v)) return v
    }
    await sleep(100)
  } while (Date.now() < deadline)
  throw new ReadTimeout(last === undefined ? `Element not found: ${selector}` : `Unexpected text in ${selector}`, last)
}

async function runStep(s: CdpSession, step: Step, timeoutMs: number): Promise<void> {
  switch (step.type) {
    case 'navigate': {
      const res = await s.send('Page.navigate', { url: step.url })
      if (res.errorText) throw new Error(`Navigation to ${step.url} failed: ${res.errorText}`)
      return
    }
    case 'click': {
      const hover = await waitFor<{ x: number; y: number }>(s, step.selector, timeoutMs, 'center')
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y })
      // hovering can open overlays; check the target is still the one on top
      const box = await waitFor<{ x: number; y: number }>(s, step.selector, timeoutMs, 'center')
      await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      return
    }
    case 'fill':
    case 'select':
      await waitFor(s, step.selector, timeoutMs, 'exists')
      await evaluate(
        s,
        `(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          el.focus();
          const proto = Object.getPrototypeOf(el);
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          setter ? setter.call(el, ${JSON.stringify(step.value)}) : (el.value = ${JSON.stringify(step.value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })()`
      )
      return
    case 'press':
      await waitFor(s, step.selector, timeoutMs, 'exists')
      await evaluate(s, `document.querySelector(${JSON.stringify(step.selector)}).focus()`)
      await s.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: '\r'
      })
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      return
    case 'capture':
    case 'check':
      return // handled by replay()
  }
}

/**
 * Polls until the selector matches an element. In 'center' mode the element must also be
 * visible, enabled and the topmost element at its centre, so the click reaches it.
 * Survives navigations mid-poll.
 */
async function waitFor<T>(s: CdpSession, selector: string, timeoutMs: number, mode: 'center' | 'exists'): Promise<T> {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    if (${JSON.stringify(mode)} === 'exists') return true;
    if (el.matches(':disabled')) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(hit === el || el.contains(hit) || (el instanceof HTMLLabelElement && el.control === hit))) return null;
    return { x, y };
  })()`
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const v = await evaluate<T | null>(s, expr)
      if (v) return v
    } catch (err) {
      lastError = (err as Error).message // usually the page is mid-navigation
    }
    await sleep(100)
  }
  const what = mode === 'center' ? 'Element not found or not clickable' : 'Element not found'
  throw new Error(`${what}: ${selector}${lastError ? ` (${lastError})` : ''}`)
}

/** Gives any navigation started by the last step time to begin, then waits for it to load. */
async function settle(s: CdpSession, timeoutMs: number): Promise<void> {
  await sleep(300)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if ((await evaluate<string>(s, 'document.readyState')) === 'complete') return
    } catch {
      // context replaced during navigation; retry
    }
    await sleep(100)
  }
}
