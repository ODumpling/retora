import { describe, expect, it } from 'vitest'
import { endGroup, historyKey, record, redo, startHistory, undo } from '../src/renderer/src/lib/history'

describe('undo history', () => {
  it('undoes and redoes edits in order', () => {
    let h = startHistory('a')
    h = record(h, 'b')
    h = record(h, 'c')
    h = undo(h)
    expect(h.present).toBe('b')
    h = undo(h)
    expect(h.present).toBe('a')
    expect(undo(h)).toBe(h) // nothing left to undo
    h = redo(h)
    expect(h.present).toBe('b')
    h = redo(h)
    expect(h.present).toBe('c')
    expect(redo(h)).toBe(h)
  })

  it('drops what could be redone when a new edit is made', () => {
    let h = record(record(startHistory('a'), 'b'), 'c')
    h = record(undo(h), 'x')
    expect(h.future).toEqual([])
    expect(undo(h).present).toBe('b')
  })

  it('undoes typing into one field as one edit', () => {
    let h = startHistory('')
    for (const v of ['A', 'Ad', 'Ada']) h = record(h, v, 'name')
    h = record(h, 'Ada!', 'url')
    expect(undo(h).present).toBe('Ada')
    expect(undo(undo(h)).present).toBe('')
  })

  it('starts a new edit when typing into a field again after an undo', () => {
    let h = record(record(startHistory(''), 'A', 'name'), 'Ad', 'name')
    h = record(undo(h), 'B', 'name')
    expect(h.past).toEqual([''])
    h = record(h, 'Bo', 'name')
    expect(undo(h).present).toBe('')
  })

  it('starts a new edit when typing into a field again after leaving it', () => {
    let h = record(startHistory(''), 'A', 'name')
    h = record(endGroup(h), 'AB', 'name')
    expect(undo(h).present).toBe('A')
  })

  it('ignores a change to the same value', () => {
    const h = startHistory('a')
    expect(record(h, 'a')).toBe(h)
  })
})

describe('undo and redo keys', () => {
  const press = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => ({
    key,
    metaKey: !!mods.meta,
    ctrlKey: !!mods.ctrl,
    shiftKey: !!mods.shift,
    altKey: !!mods.alt
  })

  it('uses ⌘Z and ⇧⌘Z on a Mac', () => {
    expect(historyKey(press('z', { meta: true }), true)).toBe('undo')
    expect(historyKey(press('Z', { meta: true, shift: true }), true)).toBe('redo')
    expect(historyKey(press('z', { ctrl: true }), true)).toBeNull()
    expect(historyKey(press('y', { meta: true }), true)).toBeNull()
  })

  it('uses Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z elsewhere', () => {
    expect(historyKey(press('z', { ctrl: true }), false)).toBe('undo')
    expect(historyKey(press('y', { ctrl: true }), false)).toBe('redo')
    expect(historyKey(press('Z', { ctrl: true, shift: true }), false)).toBe('redo')
    expect(historyKey(press('z', { meta: true }), false)).toBeNull()
  })

  it('ignores other keys and Alt', () => {
    expect(historyKey(press('z'), true)).toBeNull()
    expect(historyKey(press('x', { meta: true }), true)).toBeNull()
    expect(historyKey(press('z', { meta: true, alt: true }), true)).toBeNull()
  })
})
