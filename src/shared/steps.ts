import { checkSummary } from './checks'
import { describeQuery } from './queries'
import { describeRequest, isCriterion } from './requests'
import { shotSummary } from './screenshots'
import type { BoxPoint, Step } from './types'
import { fileNames } from './uploads'

/** A point in an element's box, if `raw` is a well-formed one: fractions from 0 to 1, rounded to thousandths, short of the far edges (outside the element). */
export function cleanBoxPoint(raw: unknown): BoxPoint | undefined {
  const { x, y } = (raw ?? {}) as { x?: unknown; y?: unknown }
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1
  const f = (v: number): number => Math.min(0.999, Math.round(v * 1000) / 1000)
  return ok(x) && ok(y) ? { x: f(x), y: f(y) } : undefined
}

/** How long a step waits for its element, or for the page to load, unless it has its own `waitMs`. */
export const DEFAULT_WAIT_MS = 10_000
/**
 * How long a check waits for the page to show the expected text, a network check for its request, or a database
 * check for its value, unless it has its own `waitMs`.
 */
export const DEFAULT_CHECK_WAIT_MS = 5_000
/** The longest a step may wait: ten minutes. */
export const MAX_WAIT_MS = 600_000

/** How long replay waits for the step, by default or as set on it. */
export function stepWaitMs(step: Step): number {
  return step.waitMs ?? (isCriterion(step) ? DEFAULT_CHECK_WAIT_MS : DEFAULT_WAIT_MS)
}

/** Whether the steps use more than one tab, so each step should say which tab it's in. */
export function usesTabs(steps: Step[]): boolean {
  return steps.some((s) => s.tab)
}

/** Whether the step acts on a page, so it runs in a tab. A network check watches every tab; a database check none. */
export function runsInTab(step: Step): boolean {
  return step.type !== 'request' && step.type !== 'query'
}

/**
 * What the step does, and the iframe it's in if it's in one. With `tabs` (or for a step in a tab the page opened) a
 * step on a page starts with its tab, numbered from 1 for the tab the test starts in.
 */
export function describeStep(step: Step, tabs = false): string {
  const what = describeAction(step)
  const text = step.frame?.length ? `${what} in iframe ${frameName(step.frame)}` : what
  return (tabs || step.tab) && runsInTab(step) ? `Tab ${(step.tab ?? 0) + 1} · ${text}` : text
}

/** An iframe path for people: its selectors from the top page down. */
export function frameName(frame: string[]): string {
  return frame.join(' › ')
}

function describeAction(step: Step): string {
  switch (step.type) {
    case 'navigate':
      return `Go to ${step.url}`
    case 'click':
      return `Click ${step.text ? `“${step.text}” ` : ''}(${step.selector})`
    case 'hover':
      return `Hover over ${step.text ? `“${step.text}” ` : ''}(${step.selector})`
    case 'fill':
      return `Type “${step.secret ? '••••••' : step.value}” into ${step.selector}`
    case 'select':
      return `Select “${step.value}” in ${step.selector}`
    case 'press':
      return `Press ${step.key} in ${step.selector}`
    case 'upload':
      return `Upload ${fileNames(step.files)} to ${step.selector}`
    case 'drag':
      return `Drag ${step.text ? `“${step.text}” ` : ''}(${step.selector}) onto ${step.targetText ? `“${step.targetText}” ` : ''}(${step.target})`
    case 'scroll':
      // While being edited, the offsets may be text, such as "0".
      return `Scroll ${step.selector} to ${Number(step.x) ? `${step.x}px across, ` : ''}${step.y}px down`
    case 'capture':
      return `Remember “${step.value}” from ${step.selector} as {{${step.name}}}`
    case 'check':
      return `Check ${checkSummary(step)}`
    case 'request':
      return `Check ${describeRequest(step)}`
    case 'query':
      return `Check ${describeQuery(step)}`
    case 'screenshot':
      return `Check ${shotSummary(step)}`
    case 'dialog': {
      const message = `“${dialogMessage(step.message)}”`
      if (step.dialog === 'alert') return `Close the alert ${message}`
      if (!step.accept) return `Click Cancel on the ${step.dialog} ${message}`
      if (step.dialog === 'prompt') return `Type “${step.text ?? ''}” into the prompt ${message} and click OK`
      return `Click OK on the confirm ${message}`
    }
  }
}

/** Text on one line, such as a dialog's message in an error. */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** A dialog's message on one line, shortened to fit a step list. */
export function dialogMessage(message: string): string {
  const line = oneLine(message)
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/**
 * The dialog step that answers a dialog opening while step `current` runs: the first unanswered one after it
 * (or at it), before the next action. Checks and captures only read the page, so a dialog can't be theirs: one that
 * opens late, after a check was added, still belongs to the action before. Undefined if the page wasn't expected to show one.
 */
export function nextDialogStep(
  steps: Step[],
  current: number,
  answered: { has(index: number): boolean },
  /** The tab that shows the dialog: dialog steps recorded in other tabs aren't its, and actions there don't end its run. */
  tab?: number
): number | undefined {
  for (let i = Math.max(0, current); i < steps.length; i++) {
    const step = steps[i]
    if (step.type === 'dialog') {
      if (!answered.has(i) && (tab === undefined || (step.tab ?? 0) === tab)) return i
    } else if (i !== current && !readsOnly(step) && (tab === undefined || (step.tab ?? 0) === tab)) {
      return undefined
    }
  }
  return undefined
}

/** Steps that only read the page: captures and checks. */
export const readsOnly = (step: Step): boolean => step.type === 'capture' || isCriterion(step)

/** What a screen reader hears when a step is recorded: its number, what it does, and for a check, how it went. */
export function announceStep(n: number, step: Step, tabs = false): string {
  const text = `Step ${n}: ${describeStep(step, tabs)}`
  if (!isCriterion(step) || !step.result) return text
  return `${text}. Check ${step.result.ok ? 'met' : 'not met'}`
}

/** "step 2", "steps 2 and 5", "steps 2, 3 and 5", from step indexes. */
export function stepList(indexes: number[]): string {
  const n = [...indexes].sort((a, b) => a - b).map((i) => String(i + 1))
  if (n.length === 0) return 'no steps'
  return n.length === 1 ? `step ${n[0]}` : `steps ${n.slice(0, -1).join(', ')} and ${n.at(-1)}`
}

/** For a failed replay, the other steps that passed on a retry, as " · step 2 passed on a retry". */
export function passedOnRetry(retried: number[] | undefined, failedStepIndex: number | undefined): string {
  const passed = (retried ?? []).filter((i) => i !== failedStepIndex)
  return passed.length ? ` · ${stepList(passed)} passed on a retry` : ''
}
