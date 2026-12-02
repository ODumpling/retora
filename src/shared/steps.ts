import { checkSummary } from './checks'
import { describeQuery } from './queries'
import { describeRequest, isCriterion } from './requests'
import type { Step } from './types'
import { fileNames } from './uploads'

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
 * What the step does. With `tabs` (or for a step in a tab the page opened) a step on a page starts with its tab,
 * numbered from 1 for the tab the test starts in.
 */
export function describeStep(step: Step, tabs = false): string {
  const text = describeAction(step)
  return (tabs || step.tab) && runsInTab(step) ? `Tab ${(step.tab ?? 0) + 1} · ${text}` : text
}

function describeAction(step: Step): string {
  switch (step.type) {
    case 'navigate':
      return `Go to ${step.url}`
    case 'click':
      return `Click ${step.text ? `“${step.text}” ` : ''}(${step.selector})`
    case 'fill':
      return `Type “${step.secret ? '••••••' : step.value}” into ${step.selector}`
    case 'select':
      return `Select “${step.value}” in ${step.selector}`
    case 'press':
      return `Press ${step.key} in ${step.selector}`
    case 'upload':
      return `Upload ${fileNames(step.files)} to ${step.selector}`
    case 'capture':
      return `Remember “${step.value}” from ${step.selector} as {{${step.name}}}`
    case 'check':
      return `Check ${checkSummary(step)}`
    case 'request':
      return `Check ${describeRequest(step)}`
    case 'query':
      return `Check ${describeQuery(step)}`
  }
}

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
