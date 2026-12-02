import type { PastReplay } from './types'

/** Replays kept per test; older ones are dropped. */
export const HISTORY_LIMIT = 50
/** Replays the flakiness score looks at: the most recent ones. */
export const FLAKY_WINDOW = 10

/** `history` with `replay` added, keeping only the newest `HISTORY_LIMIT`. */
export function addReplay(history: PastReplay[] | undefined, replay: PastReplay): PastReplay[] {
  return [...(history ?? []), replay].slice(-HISTORY_LIMIT)
}

/**
 * How often the recent replays flipped between pass and fail: `flips` of the `chances` they had to.
 * `score` is from 0 (never flips) to 1 (flips every time). Undefined with fewer than two replays.
 */
export function flakiness(history: PastReplay[] | undefined): { flips: number; chances: number; score: number } | undefined {
  const recent = (history ?? []).slice(-FLAKY_WINDOW)
  if (recent.length < 2) return undefined
  let flips = 0
  for (let i = 1; i < recent.length; i++) if (recent[i].ok !== recent[i - 1].ok) flips++
  const chances = recent.length - 1
  return { flips, chances, score: flips / chances }
}

/**
 * Whether the test passes and fails without a steady change: it flipped at least twice recently,
 * such as pass, fail, pass. A test that broke and was fixed flips once and isn't flaky.
 */
export function isFlaky(history: PastReplay[] | undefined): boolean {
  return (flakiness(history)?.flips ?? 0) >= 2
}
