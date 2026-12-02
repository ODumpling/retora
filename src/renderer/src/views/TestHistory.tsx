import { useEffect, useRef } from 'react'
import { ArrowLeft } from 'lucide-react'
import { flakiness, HISTORY_LIMIT, isFlaky } from '../../../shared/replays'
import { stepList } from '../../../shared/steps'
import { rowsOutcome, rowSummary, valuesOf } from '../../../shared/data'
import type { PastReplay, ReportSummary, TestCase } from '../../../shared/types'
import { api, formatDate, plural } from '@/lib/app'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

/** Replays the Tests tab shows for each test. */
export const RECENT = 10

/** How a replay went, in a few words. */
const replayLabel = (r: PastReplay): string => `${r.ok ? 'Passed' : 'Failed'}${r.env ? ` on ${r.env}` : ''} · ${formatDate(r.at)}`

/** Whether a replay passed or where it failed, and any step it retried, as the Tests tab says it; for a test with data, in how many rows. */
function outcome(r: PastReplay): string {
  if (r.rows) return `${r.ok ? 'Passed' : 'Failed'}${rowsOutcome(r.rows)}`
  if (r.ok) return `Passed${r.retried?.length ? ` after retrying ${stepList(r.retried)}` : ''}`
  if (r.failedStepIndex === undefined) return 'Failed'
  return `Failed at step ${r.failedStepIndex + 1}${r.retried?.includes(r.failedStepIndex) ? ' after a retry' : ''}`
}

/** How often the recent replays changed between pass and fail, in words. */
const flipsText = (f: { flips: number; chances: number }): string =>
  `Changed between pass and fail ${plural(f.flips, 'time')} in the last ${f.chances + 1} replays`

/**
 * A test's replays as a pass/fail strip, oldest on the left; only the last `limit` if given.
 * Shows a hollow dot when it hasn't been replayed.
 */
export function ReplayStrip({ replays = [], limit, size = 'sm' }: { replays?: PastReplay[]; limit?: number; size?: 'sm' | 'lg' }) {
  if (!replays.length) return <span className="size-2 shrink-0 rounded-full bg-border" aria-hidden title="Not replayed yet" />
  const shown = limit ? replays.slice(-limit) : replays
  return (
    <span
      className={cn('flex shrink-0 items-center', size === 'sm' ? 'gap-0.5' : 'flex-wrap gap-1')}
      role="img"
      aria-label={`${shown.length < replays.length ? 'Last ' : ''}${plural(shown.length, 'replay')}, oldest first: ${shown.map((r) => (r.ok ? 'passed' : 'failed')).join(', ')}`}
      title={`Last replayed ${formatDate(replays.at(-1)!.at)}`}
    >
      {shown.map((r, i) => (
        <span
          key={`${r.at}-${i}`}
          // Failures are shorter too, so they stand out without color.
          className={cn('rounded-[2px]', size === 'sm' ? 'w-1' : 'w-2', r.ok ? 'bg-success' : 'bg-destructive', {
            'h-3.5': size === 'sm' && r.ok,
            'h-2': size === 'sm' && !r.ok,
            'h-5': size === 'lg' && r.ok,
            'h-3': size === 'lg' && !r.ok
          })}
          title={replayLabel(r)}
        />
      ))}
    </span>
  )
}

/** Marks a test that flips between passing and failing. */
export function FlakyBadge({ replays }: { replays: PastReplay[] | undefined }) {
  const f = flakiness(replays)
  if (!f || !isFlaky(replays)) return null
  return (
    <Badge variant="warning" title={flipsText(f)}>
      Flaky
    </Badge>
  )
}

/** A test's page: its replays, newest first, with links to their reports. */
export function TestHistory(props: { test: TestCase; reports: ReportSummary[]; onBack: () => void }) {
  const { test } = props
  const replays = test.replays ?? []
  const f = flakiness(replays)
  const heading = useRef<HTMLHeadingElement>(null)
  // Keyboard and screen reader users start at the page they opened.
  useEffect(() => heading.current?.focus(), [])
  return (
    <section aria-labelledby="history-title">
      <Button variant="ghost" size="xs" className="-ml-2 mb-1 text-muted-foreground" onClick={props.onBack}>
        <ArrowLeft />
        Back to tests
      </Button>
      <header className="mb-5">
        <div className="flex flex-wrap items-center gap-2">
          <h1 id="history-title" ref={heading} tabIndex={-1} className="text-xl font-bold tracking-tight outline-none">
            {test.name}
          </h1>
          <FlakyBadge replays={replays} />
        </div>
        <p className="sub mt-1 text-muted-foreground">
          {replays.length
            ? `${plural(replays.length, 'replay')} kept, up to the last ${HISTORY_LIMIT}.${f ? ` Flakiness ${Math.round(f.score * 100)}%: ${flipsText(f).toLowerCase()}.` : ''}`
            : 'No replays yet. They show here, so you can see whether the test passes reliably. Editing its steps clears them.'}
        </p>
      </header>
      {replays.length > 0 && (
        <>
          <div className="mb-5 rounded-xl border bg-card px-4 py-3 shadow-xs">
            <ReplayStrip replays={replays} size="lg" />
          </div>
          <ol className="history overflow-hidden rounded-xl border bg-card shadow-xs" aria-label="Replays, newest first">
            {[...replays].reverse().map((r, i) => (
              <li key={`${r.at}-${i}`} className="flex items-center gap-3 border-t px-4 py-2.5 first:border-t-0">
                <span className={cn('size-2 shrink-0 rounded-full', r.ok ? 'bg-success' : 'bg-destructive')} aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className={cn('font-semibold', r.ok ? 'text-success' : 'text-destructive')}>
                    {outcome(r)}
                    <span className="font-normal text-muted-foreground">
                      {r.env ? ` on ${r.env}` : ''}
                      {r.checks ? ` · ${r.checks.passed} of ${r.checks.total} checks met` : ''}
                    </span>
                  </div>
                  {!r.ok && r.error && !r.rows && <div className="text-[12.5px] break-words text-muted-foreground">{r.error}</div>}
                  {r.rows
                    // Failed rows, and passed ones that needed a retry, which have a report too.
                    ?.filter((row) => !row.ok || row.retried?.length || row.reportId)
                    .map((row) => (
                      <div key={row.row} className="text-[12.5px] break-words text-muted-foreground">
                        Row {row.row} ({rowSummary(valuesOf(row, test.data))})
                        {row.ok
                          ? `: passed${row.retried?.length ? ` after retrying ${stepList(row.retried)}` : ''}`
                          : `${row.failedStepIndex !== undefined ? ` at step ${row.failedStepIndex + 1}` : ''}: ${row.error}`}
                        {row.reportId && props.reports.some((p) => p.id === row.reportId) && (
                          <Button
                            variant="link"
                            size="xs"
                            className="h-auto py-0"
                            aria-label={`Open row ${row.row}’s report from ${formatDate(r.at)}`}
                            onClick={() => api.invoke('reports:open', row.reportId)}
                          >
                            Open report
                          </Button>
                        )}
                      </div>
                    ))}
                </div>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatDate(r.at)}</span>
                {r.reportId && props.reports.some((p) => p.id === r.reportId) ? (
                  <Button
                    variant="link"
                    size="xs"
                    className="h-auto shrink-0 py-0"
                    aria-label={`Open report from ${formatDate(r.at)}`}
                    onClick={() => api.invoke('reports:open', r.reportId)}
                  >
                    Open report
                  </Button>
                ) : null}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  )
}
