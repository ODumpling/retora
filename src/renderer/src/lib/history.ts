/** An undo history: the current value, the values before it, and the undone values to redo. */
export interface History<T> {
  past: T[]
  present: T
  future: T[]
  /** What the last change was to, so typing into one field undoes as one edit. Null after an undo or redo. */
  group: string | null
}

export const startHistory = <T>(present: T): History<T> => ({ past: [], present, future: [], group: null })

/** Records a change, dropping anything to redo. Changes in a row to the same `group` merge into one edit. */
export function record<T>(h: History<T>, next: T, group: string | null = null): History<T> {
  if (Object.is(next, h.present)) return h
  if (group !== null && group === h.group) return { ...h, present: next }
  return { past: [...h.past, h.present], present: next, future: [], group }
}

/** Ends the current group, so the next change undoes on its own (as when leaving a field). */
export const endGroup = <T>(h: History<T>): History<T> => (h.group === null ? h : { ...h, group: null })

export function undo<T>(h: History<T>): History<T> {
  if (h.past.length === 0) return h
  return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future], group: null }
}

export function redo<T>(h: History<T>): History<T> {
  if (h.future.length === 0) return h
  return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1), group: null }
}

/** Whether a key press asks to undo or redo: ⌘Z and ⇧⌘Z on a Mac, Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y elsewhere. */
export function historyKey(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  mac: boolean
): 'undo' | 'redo' | null {
  if (e.altKey || (mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return null
  const key = e.key.toLowerCase()
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo'
  if (key === 'y' && !mac && !e.shiftKey) return 'redo'
  return null
}
