import { useEffect, useState } from 'react'
import { CircleAlert, RotateCw, X } from 'lucide-react'
import type { ReportSummary } from '../../../shared/types'
import { api, errorText, formatDate, plural } from '@/lib/app'
import { markSeen } from '@/lib/utils'
import { ErrorText, PageHead, useConfirm } from '@/components/common'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

type Filter = 'all' | 'replay' | 'recording'

/** Labels for what a report holds. */
function contents(r: ReportSummary): string[] {
  return [
    plural(r.steps, 'step'),
    ...(r.unmetChecks ? [plural(r.unmetChecks, 'unmet check')] : []),
    ...(r.retried ? [plural(r.retried, 'retried step')] : []),
    r.video ? 'Step-by-step + Video' : 'Step-by-step',
    ...(r.requests !== undefined ? [`Network (${r.requests})`] : []),
    ...(r.database ? ['DB snapshot'] : []),
    ...(r.mocked !== undefined ? [`Mocked (${r.mocked})`] : [])
  ]
}

export function ReportsView({ reports, onChange }: { reports: ReportSummary[]; onChange: () => Promise<unknown> }) {
  const [filter, setFilter] = useState<Filter>('all')
  // A new report shows even if a filter would hide it.
  const [seen] = useState(() => new Set(reports.map((r) => r.id)))
  useEffect(() => {
    if (markSeen(seen, reports.map((r) => r.id))) setFilter('all')
  }, [seen, reports])
  const [confirmDialog, confirm] = useConfirm()
  /** Screenshot checks whose new picture was made the baseline, as `reportId/step`. */
  const [accepted, setAccepted] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState('')
  /** The picture being accepted, as `reportId/step`, so a second click doesn't send it again. */
  const [accepting, setAccepting] = useState<string | null>(null)
  const accept = async (r: ReportSummary, index: number): Promise<void> => {
    if (accepting) return
    setError('')
    setAccepting(`${r.id}/${index}`)
    try {
      await api.invoke('reports:accept-baseline', { id: r.id, index })
      setAccepted((prev) => new Set(prev).add(`${r.id}/${index}`))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setAccepting(null)
    }
  }
  const count = (f: Filter): number => (f === 'all' ? reports.length : reports.filter((r) => r.source === f).length)
  const shown = filter === 'all' ? reports : reports.filter((r) => r.source === filter)

  return (
    <div className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      <PageHead title="Reports" sub="Failure reports from recordings and replays, and replays that passed only after a retry. Each opens as a self-contained HTML file.">
        {reports.length > 0 && (
          <ToggleGroup type="single" variant="outline" size="sm" aria-label="Show" value={filter} onValueChange={(v) => v && setFilter(v as Filter)} className="bg-card">
            {(
              [
                ['all', 'All'],
                ['replay', 'Replays'],
                ['recording', 'Recordings']
              ] as const
            ).map(([f, label]) => (
              <ToggleGroupItem key={f} value={f} className="data-[state=on]:bg-secondary data-[state=on]:font-semibold">
                {label} ({count(f)})
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
      </PageHead>
      <ErrorText>{error}</ErrorText>
      {reports.length === 0 ? (
        <p className="py-8 text-muted-foreground">No reports. Failed runs, and replays that pass only after a retry, create one here.</p>
      ) : shown.length === 0 ? (
        <p className="py-8 text-muted-foreground">No {filter === 'replay' ? 'replay' : 'recording'} reports.</p>
      ) : (
        <ul className="list flex flex-col gap-2.5">
          {shown.map((r) => (
            <li key={r.id} className="flex items-start gap-3.5 rounded-xl border bg-card p-4 shadow-xs">
              {r.passed ? (
                <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-warning-border bg-warning-soft text-warning" aria-hidden>
                  <RotateCw className="size-4" />
                </span>
              ) : (
                <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-danger-border bg-danger-soft text-destructive" aria-hidden>
                  <CircleAlert className="size-4" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="title font-semibold">{r.testName}</span>
                  <Badge variant={r.source === 'replay' ? 'brand' : 'muted'}>{r.source === 'replay' ? 'Replay' : 'Recording'}</Badge>
                  {r.passed && <Badge variant="warning">Passed after a retry</Badge>}
                  {r.environment && (
                    <Badge variant="muted" className="max-w-full" title={r.environment}>
                      <span className="truncate">{r.environment}</span>
                    </Badge>
                  )}
                  <span className="ml-auto text-xs text-muted-foreground">{formatDate(r.createdAt)}</span>
                </div>
                <p className="note mt-1 line-clamp-2 text-muted-foreground">{r.qaNote}</p>
                <ul className="contents-list mt-2 flex flex-wrap gap-1.5" aria-label="Report contents">
                  {contents(r).map((label) => (
                    <li key={label}>
                      <Badge variant="muted">{label}</Badge>
                    </li>
                  ))}
                </ul>
                {r.newBaselines?.map((index) =>
                  accepted.has(`${r.id}/${index}`) ? (
                    <p key={index} className="mt-2 text-xs text-success" role="status">
                      The picture from step {index + 1} is now the baseline.
                    </p>
                  ) : (
                    <Button
                      key={index}
                      variant="outline"
                      size="xs"
                      className="mt-2 mr-1.5"
                      title="The screenshot check compares with this run’s picture from now on"
                      disabled={accepting !== null}
                      onClick={() => void accept(r, index)}
                    >
                      Accept step {index + 1} as new baseline
                    </Button>
                  )
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" onClick={() => api.invoke('reports:open', r.id)}>
                  Open
                </Button>
                <Button variant="outline" size="sm" onClick={() => api.invoke('reports:reveal', r.id)}>
                  Show file
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Delete report for ${r.testName}`}
                  title="Delete report"
                  onClick={async () => {
                    if (!(await confirm({ title: 'Delete this report?', description: `The report for “${r.testName}” is removed from disk.`, action: 'Delete report' }))) return
                    await api.invoke('reports:delete', r.id)
                    await onChange()
                  }}
                >
                  <X />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {confirmDialog}
    </div>
  )
}
