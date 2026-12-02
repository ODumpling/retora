import { dueBetween } from '../shared/schedule'
import type { ReplayResult, TestSuite } from '../shared/types'
import type { SuiteRunOutcome } from './controller'

/** How often the scheduler looks for suites that are due. */
export const TICK_MS = 30_000
const DAY_MS = 24 * 60 * 60 * 1000

export interface SchedulerDeps {
  listSuites(): Promise<TestSuite[]>
  /** Whether a replay or recording is under way; a due suite waits until it ends. */
  isBusy(): boolean
  /** Runs the suite against the environment, if any. Must start it before its first await, while not busy. */
  run(suiteId: string, environmentId?: string): Promise<void>
  now?(): number
  /** How often to look for suites that are due; tests make it shorter. */
  tickMs?: number
}

/**
 * Runs suites at the times their schedules give, while the app is open. A suite that falls due
 * while a replay is under way runs once it ends; one that falls due again before it runs, runs once.
 */
export class Scheduler {
  /** When the last look ended; due times up to it are handled. */
  private last: number
  /** Suites due but not yet started, in the order they fell due, with the schedule that made them due. */
  private due: { id: string; schedule: string }[] = []
  private running?: Promise<void>
  private looking = false
  private timer?: ReturnType<typeof setInterval>

  constructor(private deps: SchedulerDeps) {
    this.last = this.now()
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick().catch(() => undefined), this.deps.tickMs ?? TICK_MS)
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** Notes suites that fell due since the last look, and starts the first waiting one if nothing is running. */
  async tick(): Promise<void> {
    if (this.looking) return
    this.looking = true
    try {
      const now = this.now()
      const suites = await this.deps.listSuites()
      // A suite whose schedule was removed or changed while it waited doesn't run; a changed one runs at its new time,
      // even one that has come since.
      this.due = this.due.filter((d) => suites.some((s) => s.id === d.id && s.schedule && JSON.stringify(s.schedule) === d.schedule))
      for (const s of suites) {
        if (s.schedule && dueBetween(s.schedule, this.last, now) && !this.due.some((d) => d.id === s.id)) this.due.push({ id: s.id, schedule: JSON.stringify(s.schedule) })
      }
      // A clock set back a little (say by a time sync) doesn't run a time it already ran again; one set back further
      // (a clock that was wrong) starts from now.
      this.last = now < this.last && this.last - now < DAY_MS ? this.last : now
      if (this.running || !this.due.length || this.deps.isBusy()) return
      const suite = suites.find((s) => s.id === this.due[0].id)!
      this.due.shift()
      this.running = this.deps
        .run(suite.id, suite.schedule!.environmentId)
        .catch(() => undefined)
        .finally(() => {
          this.running = undefined
          // A suite that fell due meanwhile starts now, not at the next look.
          if (this.timer && this.due.length) void this.tick().catch(() => undefined)
        })
    } finally {
      this.looking = false
    }
  }

  /** Resolves when the run under way, if any, ends. */
  async idle(): Promise<void> {
    await this.running
  }
}

/** The desktop notification for a scheduled run, or none when every test passed. Clicking it opens `reportId`. */
export function failureNotice(o: SuiteRunOutcome): { title: string; body: string; reportId?: string } | undefined {
  const failed = o.results.filter((r) => !r.result.ok)
  if (!failed.length) return undefined
  const on = o.env ? ` on ${o.env}` : ''
  // A test with data failed in its rows: its first failed row says where and why, and has the report.
  const detail = (r: (typeof failed)[number]): ReplayResult & { row?: number } =>
    r.result.rows?.find((row) => !row.ok && row.reportId) ?? r.result.rows?.find((row) => !row.ok) ?? r.result
  // The notification opens one report: the first failure's that has one.
  const firstFailed = failed.find((r) => detail(r).reportId) ?? failed[0]
  const first = detail(firstFailed)
  const inRow = first.row !== undefined ? ` in row ${first.row}` : ''
  const at = first.failedStepIndex !== undefined ? ` at step ${first.failedStepIndex + 1}` : ''
  const why = (first.error ?? 'it didn’t finish').replace(/\.$/, '')
  // Other rows of the same test that failed, then other tests.
  const rowsMore = (firstFailed.result.rows?.filter((row) => !row.ok).length ?? 1) - 1
  const more = [
    rowsMore ? ` ${rowsMore} more ${rowsMore === 1 ? 'row' : 'rows'} of it failed.` : '',
    failed.length > 1 ? ` ${failed.length - 1} more failed; see Reports.` : rowsMore ? ' See Reports.' : ''
  ].join('')
  return {
    title: `${o.suite}${on}: ${failed.length} of ${o.results.length} ${o.results.length === 1 ? 'test' : 'tests'} failed`,
    body: `“${firstFailed.testName}” failed${inRow}${at}: ${why}.${more}`,
    ...(first.reportId ? { reportId: first.reportId } : {})
  }
}

/** A Windows toast with a title and text; clicking it activates the app with `launch`. */
export function toastXml(title: string, body: string, launch: string): string {
  // Characters XML can't hold (an error quoting a terminal's colour codes, say) would stop the toast showing.
  const x = (s: string): string =>
    s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|\p{Cs}/gu, '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
  return `<toast launch="${x(launch)}" activationType="foreground"><visual><binding template="ToastGeneric"><text>${x(title)}</text><text>${x(body)}</text></binding></visual></toast>`
}
