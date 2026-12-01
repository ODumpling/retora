import { dueBetween } from '../shared/schedule'
import type { TestSuite } from '../shared/types'
import type { SuiteRunOutcome } from './controller'

/** How often the scheduler looks for suites that are due. */
export const TICK_MS = 30_000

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
  /** Suites due but not yet started, in the order they fell due. */
  private due: string[] = []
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
      for (const s of suites) {
        if (s.schedule && dueBetween(s.schedule, this.last, now) && !this.due.includes(s.id)) this.due.push(s.id)
      }
      this.last = now
      // A suite whose schedule was removed while it waited doesn't run.
      this.due = this.due.filter((id) => suites.some((s) => s.id === id && s.schedule))
      if (this.running || !this.due.length || this.deps.isBusy()) return
      const suite = suites.find((s) => s.id === this.due[0])!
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
  // The notification opens one report: the first failure's that has one.
  const first = failed.find((r) => r.result.reportId) ?? failed[0]
  const at = first.result.failedStepIndex !== undefined ? ` at step ${first.result.failedStepIndex + 1}` : ''
  const why = (first.result.error ?? 'it didn’t finish').replace(/\.$/, '')
  const more = failed.length > 1 ? ` ${failed.length - 1} more failed; see Reports.` : ''
  return {
    title: `${o.suite}${on}: ${failed.length} of ${o.results.length} ${o.results.length === 1 ? 'test' : 'tests'} failed`,
    body: `“${first.testName}” failed${at}: ${why}.${more}`,
    ...(first.result.reportId ? { reportId: first.result.reportId } : {})
  }
}
