import { describe, expect, it } from 'vitest'
import { addReplay, FLAKY_WINDOW, flakiness, HISTORY_LIMIT, isFlaky } from '../src/shared/replays'
import type { PastReplay } from '../src/shared/types'

const runs = (pattern: string): PastReplay[] => [...pattern].map((c, at) => ({ ok: c === 'P', at }))

describe('replay history', () => {
  it('adds a replay at the end and keeps the newest', () => {
    expect(addReplay(undefined, { ok: true, at: 1 })).toEqual([{ ok: true, at: 1 }])
    const full = runs('P'.repeat(HISTORY_LIMIT))
    const next = addReplay(full, { ok: false, at: 99 })
    expect(next).toHaveLength(HISTORY_LIMIT)
    expect(next[0]).toBe(full[1])
    expect(next.at(-1)).toEqual({ ok: false, at: 99 })
  })

  it('scores how often recent replays flip between pass and fail', () => {
    expect(flakiness(undefined)).toBeUndefined()
    expect(flakiness(runs('P'))).toBeUndefined()
    expect(flakiness(runs('PPPP'))).toEqual({ flips: 0, chances: 3, score: 0 })
    expect(flakiness(runs('PFPF'))).toEqual({ flips: 3, chances: 3, score: 1 })
    expect(flakiness(runs('PPFF'))).toEqual({ flips: 1, chances: 3, score: 1 / 3 })
    // only the most recent replays count
    expect(flakiness(runs('PFPFPF' + 'P'.repeat(FLAKY_WINDOW)))).toEqual({ flips: 0, chances: FLAKY_WINDOW - 1, score: 0 })
  })

  it('marks a test flaky when it flips back, not when it breaks or is fixed', () => {
    expect(isFlaky(undefined)).toBe(false)
    expect(isFlaky(runs('PPPFFF'))).toBe(false) // broke
    expect(isFlaky(runs('FFPPP'))).toBe(false) // fixed
    expect(isFlaky(runs('PPFP'))).toBe(true)
    expect(isFlaky(runs('FPF'))).toBe(true)
    expect(isFlaky(runs('PFP' + 'P'.repeat(FLAKY_WINDOW)))).toBe(false) // settled since
  })
})
