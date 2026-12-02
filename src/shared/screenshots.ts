/**
 * Screenshot checks: a picture of an element, or of the visible page, taken while recording is the baseline. A
 * replay takes the picture again and compares it pixel by pixel, ignoring anti-aliasing: a pixel counts as
 * different when its colour moved noticeably. The check fails when more than its threshold of pixels differ
 * (1% unless set on the check), or when the picture's size changed.
 */

import { PAGE, targetName } from './checks'
import type { ScreenshotResult, Step } from './types'

export type ShotStep = Extract<Step, { type: 'screenshot' }>

/** Share of pixels a new screenshot check lets differ from its baseline. */
export const SHOT_THRESHOLD = 0.01

/** A share (0–1) as a percentage, such as "1.5%". */
export const percent = (v: number): string => `${Math.round(v * 10000) / 100}%`

/** What is pictured: "the page" (its visible part) or the element's selector. */
export const shotTarget = (selector: string): string => (selector === PAGE ? 'the page' : targetName(selector))

/** The check as a sentence: "#card looks like its baseline screenshot (up to 1% different)". */
export const shotSummary = (step: Pick<ShotStep, 'selector' | 'threshold'>): string =>
  // While being edited, the threshold may be the percentage as typed, such as "1.".
  `${shotTarget(step.selector)} looks like its baseline screenshot (up to ${typeof step.threshold === 'number' ? percent(step.threshold) : `${String(step.threshold)}%`} different)`

/** One line on how a screenshot check went. */
export function shotResultText(r: ScreenshotResult, threshold: number): string {
  if (r.note) return r.note
  const diff = percent(r.diff ?? 0)
  return r.ok
    ? `Looks like the baseline (${diff} of pixels differ, up to ${percent(threshold)} allowed)`
    : `${diff} of pixels differ from the baseline, more than the ${percent(threshold)} allowed`
}

/** A screenshot check's threshold, if `v` is a valid one: a share of pixels from 0 to 1. */
export function validThreshold(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error('Allow between 0% and 100% of pixels to differ.')
  return v
}

/** A baseline picture's id, as stored: letters, digits, `-` and `_` only, so it is safe as a file name. */
export const isBaselineId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)

/** Ids of the baseline pictures the steps use. */
export const baselineIds = (steps: Step[]): string[] => steps.flatMap((s) => (s.type === 'screenshot' ? [s.baseline] : []))
