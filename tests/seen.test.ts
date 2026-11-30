import { describe, expect, it } from 'vitest'
import { markSeen } from '../src/renderer/src/lib/utils'

describe('markSeen', () => {
  it('reports an unseen id even when its timestamp is not newer', () => {
    const seen = new Set(['a'])
    // a new report with the same createdAt as the newest seen one
    expect(markSeen(seen, ['b', 'a'])).toBe(true)
    expect(markSeen(seen, ['b', 'a'])).toBe(false)
  })

  it('ignores deletions', () => {
    const seen = new Set(['a', 'b'])
    expect(markSeen(seen, ['a'])).toBe(false)
  })
})
