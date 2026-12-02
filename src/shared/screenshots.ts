/**
 * Screenshot checks: a picture of an element, or of the visible page, taken while recording is the baseline. A
 * replay takes the picture again and compares it pixel by pixel, ignoring anti-aliasing: a pixel counts as
 * different when its colour moved noticeably. The check fails when more than its threshold of pixels differ
 * (1% unless set on the check), or when the picture's size changed. Regions drawn on the baseline (a date, an ad)
 * are left out: what shows there doesn't count, and the share is of the pixels compared.
 */

import { PAGE, targetName } from './checks'
import type { ScreenshotResult, ShotRegion, Step, TestStep } from './types'

export type ShotStep = Extract<Step, { type: 'screenshot' }>

/** Share of pixels a new screenshot check lets differ from its baseline. */
export const SHOT_THRESHOLD = 0.01

/** A share (0–1) as a percentage, such as "1.5%". */
export const percent = (v: number): string => `${Math.round(v * 10000) / 100}%`

/** What is pictured: "the page" (its visible part) or the element's selector. */
export const shotTarget = (selector: string): string => (selector === PAGE ? 'the page' : targetName(selector))

/**
 * The check as a sentence: "#card looks like its baseline screenshot (up to 1% different)"; with ignored regions,
 * "… (up to 1% different, 2 regions ignored)".
 */
export const shotSummary = (step: Pick<ShotStep, 'selector' | 'threshold' | 'ignore'>): string =>
  // While being edited, the threshold may be the percentage as typed, such as "1.".
  `${shotTarget(step.selector)} looks like its baseline screenshot (up to ${typeof step.threshold === 'number' ? percent(step.threshold) : `${String(step.threshold)}%`} different${step.ignore?.length ? `, ${regionCount(step.ignore.length)} ignored` : ''})`

/** "1 region", "2 regions". */
export const regionCount = (n: number): string => `${n} region${n === 1 ? '' : 's'}`

/** How many regions one screenshot check can ignore. */
export const MAX_REGIONS = 50

/**
 * A screenshot check's ignored regions, if `raw` is a valid list of them: whole pixels, at least 1×1, from the
 * picture's top left. With the picture's `size`, each is cut to the picture, and one wholly outside it is refused.
 */
export function validRegions(raw: unknown, size?: { width: number; height: number }): ShotRegion[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('The ignored regions aren’t a list.')
  if (raw.length > MAX_REGIONS) throw new Error(`Ignore at most ${MAX_REGIONS} regions.`)
  const whole = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= 100_000
  return raw.map((r, i) => {
    const { x, y, width, height } = (r ?? {}) as Partial<Record<keyof ShotRegion, unknown>>
    if (!whole(x, 0) || !whole(y, 0) || !whole(width, 1) || !whole(height, 1)) throw new Error(`Ignored region ${i + 1} isn’t a rectangle on the picture.`)
    if (!size) return { x, y, width, height }
    const cut = clipRegion({ x, y, width, height }, size)
    if (!cut) throw new Error(`Ignored region ${i + 1} is outside the picture.`)
    return cut
  })
}

/** The part of a region inside a picture of `size`, or undefined if none is. */
export function clipRegion(r: ShotRegion, size: { width: number; height: number }): ShotRegion | undefined {
  const [x, y] = [Math.max(0, r.x), Math.max(0, r.y)]
  const [right, bottom] = [Math.min(size.width, r.x + r.width), Math.min(size.height, r.y + r.height)]
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined
}

/** One line on how a screenshot check went. With ignored regions, the share is of the pixels compared. */
export function shotResultText(r: ScreenshotResult, step: Pick<ShotStep, 'threshold' | 'ignore'>): string {
  if (r.note) return r.note
  const diff = percent(r.diff ?? 0)
  const pixels = step.ignore?.length ? 'the pixels compared' : 'pixels'
  return r.ok
    ? `Looks like the baseline (${diff} of ${pixels} differ, up to ${percent(step.threshold)} allowed)`
    : `${diff} of ${pixels} differ from the baseline, more than the ${percent(step.threshold)} allowed`
}

/** A screenshot check's threshold, if `v` is a valid one: a share of pixels from 0 to 1. */
export function validThreshold(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error('Allow between 0% and 100% of pixels to differ.')
  return v
}

/** A baseline picture's id, as stored: letters, digits, `-` and `_` only, so it is safe as a file name. */
export const isBaselineId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)

/** Ids of the baseline pictures the steps use. */
export const baselineIds = (steps: TestStep[]): string[] => steps.flatMap((s) => (s.type === 'screenshot' ? [s.baseline] : []))
