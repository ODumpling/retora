import type { Step } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'

export interface ReplayOptions {
  /** How long to wait for an element to appear. */
  timeoutMs?: number
  onStep?: (index: number, step: Step) => void
}

export class StepError extends Error {
  constructor(
    readonly stepIndex: number,
    message: string
  ) {
    super(message)
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Replays recorded steps through CDP. Throws StepError on the first failing step. */
export async function replay(session: CdpSession, steps: Step[], opts: ReplayOptions = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  await session.send('Page.enable')
  await session.send('Runtime.enable')
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    opts.onStep?.(i, step)
    try {
      await runStep(session, step, timeoutMs)
      await settle(session, timeoutMs)
    } catch (err) {
      throw new StepError(i, (err as Error).message)
    }
  }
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
