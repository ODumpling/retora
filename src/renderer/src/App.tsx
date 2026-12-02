import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { CircleDot, FileText, Folder, Layers, List, Plus } from 'lucide-react'
import icon from '../icon.svg'
import type { RecordStartRequest, ReportSummary, SharedSteps, Step, SuiteRunState, TestCase, TestSuite } from '../../shared/types'
import { api, findPlace, type FoundPlace } from '@/lib/app'
import { cn } from '@/lib/utils'
import { FormDialog, Field } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NewRecordingDialog } from '@/views/NewRecording'
import { RecordingView } from '@/views/Recording'
import { ReportsView } from '@/views/Reports'
import { SharedView } from '@/views/Shared'
import { TestsView, type Scope } from '@/views/Tests'

type View = 'tests' | 'recording' | 'reports' | 'shared'

export function App() {
  const [view, setView] = useState<View>('tests')
  const [pickedScope, setScope] = useState<Scope>({ kind: 'all' })
  /** Set by the Tests tab: leaves the test editor if it's open, after asking about unsaved changes (or, if `quiet`, staying without asking). False to stay. */
  const leaveEditor = useRef<(quiet?: boolean) => Promise<boolean>>(async () => true)
  const [tests, setTests] = useState<TestCase[]>([])
  const [reports, setReports] = useState<ReportSummary[]>([])
  const [suites, setSuites] = useState<TestSuite[]>([])
  const [shared, setShared] = useState<SharedSteps[]>([])
  /** Shared steps files that can't be read, by path. */
  const [damaged, setDamaged] = useState<string[]>([])
  const [newRecording, setNewRecording] = useState(false)
  const [newSuite, setNewSuite] = useState<string | null>(null)

  /** The recording under way, if any, and what it has recorded so far. */
  const [session, setSession] = useState<RecordStartRequest | null>(null)
  const [steps, setSteps] = useState<Step[]>([])
  const [browserClosed, setBrowserClosed] = useState(false)
  const [paused, setPaused] = useState(false)
  /** A suite run its schedule started, while it runs. */
  const [scheduledRun, setScheduledRun] = useState<SuiteRunState | null>(null)

  /** Reloads everything; returns the suites for callers that need them before the next render. */
  const refresh = useCallback(async (): Promise<TestSuite[]> => {
    const s = await api.invoke<TestSuite[]>('suites:list')
    setSuites(s)
    // Shared steps that can't be read don't keep the tests from listing.
    setShared(await api.invoke<SharedSteps[]>('shared:list').catch(() => []))
    setDamaged(await api.invoke<string[]>('shared:damaged').catch(() => []))
    setTests(await api.invoke<TestCase[]>('tests:list'))
    setReports(await api.invoke<ReportSummary[]>('reports:list'))
    return s
  }, [])
  useEffect(() => void refresh(), [refresh])

  // Each test a scheduled run finishes saves its result, and a failure adds a report.
  useEffect(() => {
    let heard = false
    // One reload at a time, so an older list can't replace a newer one.
    let reloads: Promise<unknown> = Promise.resolve()
    /** Whether a reload is waiting for the one before it; one is enough. */
    let queued = false
    let done = -1
    const off = api.on('suite-run:scheduled', (state: SuiteRunState | null) => {
      heard = true
      setScheduledRun(state)
      // When a test finishes, and when the run ends.
      if (state && state.done === done) return
      done = state?.done ?? -1
      if (queued) return
      queued = true
      reloads = reloads
        .catch(() => undefined)
        .then(() => {
          queued = false
          return refresh()
        })
    })
    // A run may be under way already, if the window was closed and opened again.
    void api.invoke<SuiteRunState | null>('suites:scheduled-run').then((state) => !heard && setScheduledRun(state))
    return off
  }, [refresh])

  useEffect(() => {
    const offStep = api.on('record:step', (s: Step) => setSteps((prev) => [...prev, s]))
    const offUpdated = api.on('record:step-updated', ({ index, step }: { index: number; step: Step }) =>
      setSteps((prev) => prev.map((s, i) => (i === index ? step : s)))
    )
    const offClosed = api.on('record:closed', () => setBrowserClosed(true))
    return () => {
      offStep()
      offUpdated()
      offClosed()
    }
  }, [])

  const startRecording = async (req: RecordStartRequest): Promise<void> => {
    setSteps([])
    setBrowserClosed(false)
    setPaused(false)
    await api.invoke('record:start', req)
    setSession(req)
    setNewRecording(false)
    setView('recording')
  }

  const showTests = async (s: Scope): Promise<void> => {
    if (!(await leaveEditor.current())) return
    setScope(s)
    setView('tests')
  }
  const inSuite = (suiteId: string): number => tests.filter((t) => findPlace(suites, t)?.suite.id === suiteId).length
  const inGroup = (groupId: string): number => tests.filter((t) => findPlace(suites, t)?.group?.id === groupId).length
  const noSuite = tests.filter((t) => !findPlace(suites, t)).length
  const scope = resolveScope(pickedScope, suites, noSuite)
  const isScope = (s: Scope): boolean => view === 'tests' && JSON.stringify(s) === JSON.stringify(scope)

  return (
    <div className="flex h-full">
      <aside className="flex w-60 shrink-0 flex-col gap-1 border-r bg-sidebar px-3 pt-4 pb-3">
        <div className="flex items-center gap-2.5 px-2 pb-4 text-base font-bold">
          <img src={icon} alt="" width={26} height={26} className="rounded-md" />
          Retora
        </div>
        <Button className="mb-3 w-full font-semibold" onClick={() => (session ? setView('recording') : setNewRecording(true))}>
          <span className="size-2 rounded-full bg-current" aria-hidden />
          {session ? 'Back to recording' : 'New recording'}
        </Button>
        <nav aria-label="Sections" className="flex flex-col gap-0.5">
          <NavItem
            icon={<List />}
            active={view === 'tests'}
            // From another tab, come back to what was open, editor included; on the tab, go back to the list.
            onClick={() => (view === 'tests' ? showTests(scope) : setView('tests'))}
            aside={<Count n={tests.length} />}>
            Tests
          </NavItem>
          {session && (
            <NavItem
              icon={<CircleDot />}
              active={view === 'recording'}
              onClick={() => setView('recording')}
              aside={
                browserClosed ? (
                  <span className="rounded-full border bg-secondary px-1.5 text-[11px] font-semibold text-muted-foreground">Closed</span>
                ) : paused ? (
                  <span className="rounded-full border border-warning-border bg-warning-soft px-1.5 text-[11px] font-semibold text-warning">Paused</span>
                ) : (
                  <span className="flex items-center gap-1 rounded-full border border-danger-border bg-danger-soft px-1.5 text-[11px] font-semibold text-destructive">
                    <span className="rec-dot size-1.5 rounded-full bg-destructive" aria-hidden />
                    Live
                  </span>
                )
              }
            >
              Recording
            </NavItem>
          )}
          <NavItem icon={<Layers />} active={view === 'shared'} onClick={() => setView('shared')} aside={<Count n={shared.length} />}>
            Shared steps
          </NavItem>
          <NavItem icon={<FileText />} active={view === 'reports'} onClick={() => setView('reports')} aside={<Count n={reports.length} />}>
            Reports
          </NavItem>
        </nav>
        <div className="my-3 border-t" />
        <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Suites
          <Button variant="ghost" size="icon-xs" aria-label="New suite" title="New suite" onClick={() => setNewSuite('')}>
            <Plus />
          </Button>
        </div>
        <nav aria-label="Suites" className="-mx-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto px-1">
          <TreeItem active={isScope({ kind: 'all' })} onClick={() => showTests({ kind: 'all' })} count={tests.length}>
            All tests
          </TreeItem>
          {suites.map((suite) => (
            <div key={suite.id} className="flex flex-col gap-0.5">
              <TreeItem
                icon={<Folder />}
                active={isScope({ kind: 'suite', suiteId: suite.id })}
                onClick={() => showTests({ kind: 'suite', suiteId: suite.id })}
                count={inSuite(suite.id)}
              >
                {suite.name}
              </TreeItem>
              {suite.groups.map((group) => (
                <TreeItem
                  key={group.id}
                  indent
                  active={isScope({ kind: 'group', suiteId: suite.id, groupId: group.id })}
                  onClick={() => showTests({ kind: 'group', suiteId: suite.id, groupId: group.id })}
                  count={inGroup(group.id)}
                >
                  {group.name}
                </TreeItem>
              ))}
            </div>
          ))}
          {suites.length > 0 && noSuite > 0 && (
            <TreeItem active={isScope({ kind: 'none' })} onClick={() => showTests({ kind: 'none' })} count={noSuite}>
              No suite
            </TreeItem>
          )}
        </nav>
      </aside>
      <main className="@container min-w-0 flex-1 overflow-auto">
        {/* Views stay mounted so an active recording or replay survives switching tabs. */}
        <div hidden={view !== 'recording'}>
          {session && (
            <RecordingView
              session={session}
              suites={suites}
              steps={steps}
              setSteps={setSteps}
              browserClosed={browserClosed}
              paused={paused}
              setPaused={setPaused}
              onDiscarded={() => {
                setSession(null)
                setView('tests')
              }}
              onFinished={async (r) => {
                setSession(null)
                const fresh = await refresh()
                // Show the list and where a saved test went, unless every test is in view anyway.
                // An editor with unsaved changes stays open: this isn't the place to ask about it.
                if (r.test && (await leaveEditor.current(true)) && scope.kind !== 'all') setScope(scopeOf(findPlace(fresh, r.test)))
                setView(r.kind === 'test' ? 'tests' : 'reports')
              }}
            />
          )}
        </div>
        <div hidden={view !== 'tests'}>
          <TestsView suites={suites} tests={tests} reports={reports} scope={scope} setScope={setScope} leaveEditor={leaveEditor} scheduledRun={scheduledRun} shared={shared} onChange={refresh} />
        </div>
        <div hidden={view !== 'shared'}>
          <SharedView shared={shared} damaged={damaged} tests={tests} onChange={refresh} />
        </div>
        <div hidden={view !== 'reports'}>
          <ReportsView reports={reports} onChange={refresh} />
        </div>
      </main>
      <NewRecordingDialog open={newRecording} onOpenChange={setNewRecording} suites={suites} scope={scope} onStart={startRecording} />
      <FormDialog
        open={newSuite !== null}
        onOpenChange={(o) => !o && setNewSuite(null)}
        title="New suite"
        description="A suite holds tests for one site, such as “Farm House”. Add groups to it to sort its tests."
        submit="Create suite"
        canSubmit={!!newSuite?.trim()}
        onSubmit={async () => {
          const created = await api.invoke<TestSuite>('suites:create', newSuite)
          setNewSuite(null)
          await refresh()
          if (created?.id) showTests({ kind: 'suite', suiteId: created.id })
        }}
      >
        <Field label="Suite name">
          <Input autoFocus required value={newSuite ?? ''} onChange={(e) => setNewSuite(e.target.value)} placeholder="Farm House" />
        </Field>
      </FormDialog>
    </div>
  )
}

/** The picked scope, or the nearest one that still exists: a deleted group's suite, or all tests. */
function resolveScope(scope: Scope, suites: TestSuite[], noSuite: number): Scope {
  // The sidebar lists No suite only when there are suites and tests outside them.
  if (scope.kind === 'none') return suites.length && noSuite ? scope : { kind: 'all' }
  if (scope.kind === 'all') return scope
  const found = findPlace(suites, scope)
  if (!found) return { kind: 'all' }
  return scope.kind === 'group' && !found.group ? { kind: 'suite', suiteId: found.suite.id } : scope
}

const scopeOf = (found: FoundPlace | undefined): Scope =>
  !found ? { kind: 'none' } : found.group ? { kind: 'group', suiteId: found.suite.id, groupId: found.group.id } : { kind: 'suite', suiteId: found.suite.id }

function Count({ n }: { n: number }) {
  return <span className="ml-auto rounded-full bg-secondary px-1.5 text-[11px] font-semibold text-muted-foreground tabular-nums">{n}</span>
}

function NavItem(props: { icon: ReactNode; active: boolean; onClick: () => void; aside?: ReactNode; children: string }) {
  return (
    <button
      className={cn(
        'nav flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-4',
        props.active && 'bg-sidebar-active text-primary hover:bg-sidebar-active hover:text-primary'
      )}
      aria-current={props.active ? 'page' : undefined}
      onClick={props.onClick}
    >
      {props.icon}
      <span>{props.children}</span>
      <span className="ml-auto">{props.aside}</span>
    </button>
  )
}

function TreeItem(props: { icon?: ReactNode; indent?: boolean; active: boolean; onClick: () => void; count: number; children: string }) {
  return (
    <button
      className={cn(
        'flex items-center gap-2 rounded-md px-2.5 py-1 text-left text-[13px] text-foreground/80 transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
        props.indent && 'pl-8 text-muted-foreground',
        props.active && 'bg-accent font-semibold text-foreground'
      )}
      aria-current={props.active ? 'true' : undefined}
      onClick={props.onClick}
    >
      {props.icon}
      <span className="truncate">{props.children}</span>
      <span className="ml-auto pl-2 text-xs text-muted-foreground tabular-nums">{props.count}</span>
    </button>
  )
}
