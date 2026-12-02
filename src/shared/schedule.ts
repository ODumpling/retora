import type { SuiteSchedule } from './types'

/** Days of the week as Date#getDay numbers them, Monday first, as a schedule lists them. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0] as const
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const dayName = (d: number): string => DAY_NAMES[d]

/** A schedule as given, checked and tidied: a valid HH:MM time and at least one day, each once and in week order. */
export function validateSchedule(input: SuiteSchedule): SuiteSchedule {
  const time = String(input?.time ?? '').trim()
  const m = /^(\d{1,2}):(\d{2})$/.exec(time)
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error('Enter a time, such as 07:00.')
  const days = WEEK.filter((d) => Array.isArray(input.days) && input.days.includes(d))
  if (!days.length) throw new Error('Pick at least one day.')
  return {
    time: `${m[1].padStart(2, '0')}:${m[2]}`,
    days: [...days],
    ...(input.environmentId ? { environmentId: String(input.environmentId) } : {})
  }
}

/**
 * Whether the schedule falls due after `from` and no later than `to` (both ms since the epoch), in local time.
 * A span that crosses several due times (say the computer slept) counts once.
 */
export function dueBetween(s: SuiteSchedule, from: number, to: number): boolean {
  if (to <= from) return false
  const [h, min] = s.time.split(':').map(Number)
  const start = new Date(from)
  // Each day from `from`'s on, built from its date: a midnight that DST skips doesn't shift the days after it.
  // A week covers every weekday.
  for (let i = 0; i < 8; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    if (day.getTime() > to) break
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, min).getTime()
    if (at > from && at <= to && s.days.includes(day.getDay())) return true
  }
  return false
}

/** When the schedule runs, such as “Weekdays at 07:00” or “Mon, Thu at 18:30”. */
export function describeSchedule(s: SuiteSchedule): string {
  const set = new Set(s.days)
  const days =
    set.size === 7
      ? 'Every day'
      : set.size === 5 && [1, 2, 3, 4, 5].every((d) => set.has(d))
        ? 'Weekdays'
        : set.size === 2 && set.has(0) && set.has(6)
          ? 'Weekends'
          : WEEK.filter((d) => set.has(d)).map(dayName).join(', ')
  return `${days} at ${s.time}`
}
