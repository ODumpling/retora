import { useEffect, useState } from 'react'
import { CircleAlert, ExternalLink, X } from 'lucide-react'
import type { ReportSummary } from '../../../shared/types'
import { api, formatDate, plural } from '@/lib/app'
import { markSeen } from '@/lib/utils'
import { Field, FormDialog, PageHead, useConfirm } from '@/components/common'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

type Filter = 'all' | 'replay' | 'recording'

/** GitHub turns away larger attachments. */
const GITHUB_ATTACHMENT_LIMIT = 25 * 1024 * 1024

/** A report being filed as a GitHub issue: the repository typed, and the suite it will be remembered for. */
interface Filing {
  report: ReportSummary
  repo: string
  /** Whether the suite's remembered repository has been looked up. */
  loaded: boolean
  suite?: string
}

/** Labels for what a report holds. */
function contents(r: ReportSummary): string[] {
  return [
    plural(r.steps, 'step'),
    ...(r.unmetChecks ? [plural(r.unmetChecks, 'unmet check')] : []),
    r.video ? 'Step-by-step + Video' : 'Step-by-step',
    ...(r.requests !== undefined ? [`Network (${r.requests})`] : []),
    ...(r.database ? ['DB snapshot'] : [])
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
  const [filing, setFiling] = useState<Filing | null>(null)
  const [filed, setFiled] = useState<{ repo: string; zipName: string; zipBytes: number } | null>(null)
  const startFiling = async (report: ReportSummary): Promise<void> => {
    setFiling({ report, repo: '', loaded: false })
    const target = await api.invoke<{ repo?: string; suite?: string }>('reports:issue-target', report.id).catch(() => ({}) as { repo?: string; suite?: string })
    // Keep what was typed meanwhile, and leave a dialog since opened for another report alone.
    setFiling((f) => (f?.report.id === report.id ? { ...f, repo: f.repo || target.repo || '', loaded: true, suite: target.suite } : f))
  }
  const count = (f: Filter): number => (f === 'all' ? reports.length : reports.filter((r) => r.source === f).length)
  const shown = filter === 'all' ? reports : reports.filter((r) => r.source === filter)

  return (
    <div className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      <PageHead title="Reports" sub="Failure reports from recordings and replays. Each opens as a self-contained HTML file.">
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
      {filed && (
        <div role="status" className="mb-4 flex items-start gap-3 rounded-xl border bg-card p-4 text-sm shadow-xs">
          <ExternalLink className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            Opened a new issue in <span className="font-semibold">{filed.repo}</span> in your browser. Drag <span className="font-mono text-[13px]">{filed.zipName}</span>, shown in its
            folder, into the issue to attach the report.
            {filed.zipBytes > GITHUB_ATTACHMENT_LIMIT && (
              <span className="mt-1 block text-destructive">The zip is over GitHub’s 25 MB attachment limit, so share it another way.</span>
            )}
          </p>
          <Button variant="ghost" size="icon-sm" aria-label="Dismiss" title="Dismiss" onClick={() => setFiled(null)}>
            <X />
          </Button>
        </div>
      )}
      {reports.length === 0 ? (
        <p className="py-8 text-muted-foreground">No reports. Failed runs create one here.</p>
      ) : shown.length === 0 ? (
        <p className="py-8 text-muted-foreground">No {filter === 'replay' ? 'replay' : 'recording'} reports.</p>
      ) : (
        <ul className="list flex flex-col gap-2.5">
          {shown.map((r) => (
            <li key={r.id} className="flex items-start gap-3.5 rounded-xl border bg-card p-4 shadow-xs">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-danger-border bg-danger-soft text-destructive" aria-hidden>
                <CircleAlert className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="title font-semibold">{r.testName}</span>
                  <Badge variant={r.source === 'replay' ? 'brand' : 'muted'}>{r.source === 'replay' ? 'Replay' : 'Recording'}</Badge>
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
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" onClick={() => api.invoke('reports:open', r.id)}>
                  Open
                </Button>
                <Button variant="outline" size="sm" onClick={() => api.invoke('reports:reveal', r.id)}>
                  Show file
                </Button>
                <Button variant="outline" size="sm" onClick={() => startFiling(r)}>
                  File issue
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
      <FormDialog
        open={filing !== null}
        onOpenChange={(o) => !o && setFiling(null)}
        title="File a GitHub issue"
        description="Opens a new issue in your browser with the QA note, failing step and environment filled in, and shows the report zipped up so you can attach it."
        submit="Open in GitHub"
        canSubmit={!!filing?.repo.trim()}
        onSubmit={async () => {
          const f = filing!
          setFiled(await api.invoke<{ repo: string; zipName: string; zipBytes: number }>('reports:file-issue', { id: f.report.id, repo: f.repo }))
          setFiling(null)
        }}
      >
        <Field label="Repository" hint={!filing?.loaded ? undefined : filing.suite ? `Remembered for the “${filing.suite}” suite when you open the issue.` : 'The test isn’t in a suite, so this isn’t remembered.'}>
          <Input
            autoFocus
            required
            className="font-mono text-[13px]"
            value={filing?.repo ?? ''}
            onChange={(e) => {
              const repo = e.target.value
              setFiling((f) => f && { ...f, repo })
            }}
            placeholder="acme/shop"
          />
        </Field>
      </FormDialog>
    </div>
  )
}
