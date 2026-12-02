import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { Bell, Braces, CalendarClock, Ellipsis, Eye, Globe, Pencil, Play, Plus, Search, Tag, Trash2, X } from 'lucide-react'
import { highlightParts, searchedUrl, searchTest, type TestMatch } from '../../../shared/search'
import { screenLabel } from '../../../shared/screens'
import { passedOnRetry, stepList } from '../../../shared/steps'
import { generatedSummary } from '../../../shared/generated'
import { dayName, describeSchedule, WEEK } from '../../../shared/schedule'
import { parallelOf, type PoolProgress, runPool, SCHEDULED_RUN_BUSY, suiteRunResult, suiteTests } from '../../../shared/suiteRun'
import { usesShared } from '../../../shared/sharedSteps'
import { MAX_PARALLEL, type ReplayResult, type SharedSteps, type ReportSummary, type RowResult, type SuiteRunState, type SuiteRunTestResult, type SuiteSchedule, type SuiteVariable, type TestCase, type TestEnvironment, type TestSuite } from '../../../shared/types'
import { rowsOutcome, rowSummary, valuesOf } from '../../../shared/data'
import { foundBySummary, selectorUpdates } from '../../../shared/locators'
import {
  allPlaces,
  api,
  browserLabel,
  checkCount,
  errorText,
  findPlace,
  formatDate,
  NO_SUITE,
  placeFromValue,
  placePath,
  placeValueOf,
  plural,
  SCRIPT_LANGUAGES
} from '@/lib/app'
import { cn } from '@/lib/utils'
import { ErrorText, Field, FormDialog, PageHead, useConfirm } from '@/components/common'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { TestEditor } from './TestEditor'
import { FlakyBadge, RECENT, ReplayStrip, TestHistory } from './TestHistory'

/** The part of the Tests tab in view, picked in the sidebar. */
export type Scope = { kind: 'all' } | { kind: 'suite'; suiteId: string } | { kind: 'group'; suiteId: string; groupId: string } | { kind: 'none' }

type RunOutcome = (ReplayResult | { ok: false; error: string }) & { env?: string; at?: number }

/**
 * How a replay went, after “Passed” or “Failed”: after which retries and with how many checks met, or the step it
 * failed at and why; for a test with data, in how many rows.
 */
function outcomeDetail(outcome: RunOutcome | RowResult): string {
  const r = outcome as ReplayResult
  if (r.rows) return rowsOutcome(r.rows)
  if (r.ok) return `${r.retried?.length ? ` after retrying ${stepList(r.retried)}` : ''}${r.checks ? ` · ${r.checks.passed} of ${r.checks.total} checks met` : ''}`
  const at = r.failedStepIndex !== undefined ? ` at step ${r.failedStepIndex + 1}${r.retried?.includes(r.failedStepIndex) ? ' after a retry' : ''}` : ''
  return `${at}: ${r.error}${passedOnRetry(r.retried, r.failedStepIndex)}`
}
interface SuiteResult {
  passed: number
  total: number
  env?: string
  stopped: boolean
  /** Orders results, so a page showing a suite and a group shows the later one. */
  seq: number
}
/** The Run against value for the site each test was recorded on. */
const RECORDED = 'recorded'
/** A suite or group run under way: tests begun, finished, and in the run, and how many run at once. */
interface SuiteRun extends PoolProgress {
  runId: string
}
/** The tag filter value showing tests with any tags or none. No tag has a comma, so none can be this. */
const ANY_TAG = ','
/** Starts the id of a run by tag, which no suite or group id does. */
const TAG_RUN = 'tag:'
/** How many of a test's matching steps a search lists before offering to show the rest. */
const SHOWN_STEP_MATCHES = 3

/** Each row of a replay of a test with data: the failed ones listed, the passed ones folded under a line. */
function RowResults(props: { name: string; rows: RowResult[]; data: TestCase['data']; reports: ReportSummary[] }) {
  const line = (row: RowResult) => (
    <li key={row.row} className={cn('text-[12.5px]', row.ok ? 'ok text-success' : 'error text-destructive')}>
      Row {row.row} ({rowSummary(valuesOf(row, props.data))}): {row.ok ? 'Passed' : 'Failed'}
      {outcomeDetail(row)}
      {row.generated?.length ? ` · Generated ${generatedSummary(row.generated)}.` : ''}
      {row.reportId && props.reports.some((p) => p.id === row.reportId) && (
        <Button
          variant="link"
          size="xs"
          className="h-auto py-0"
          aria-label={`Open row ${row.row}’s report`}
          onClick={() => api.invoke('reports:open', row.reportId)}
        >
          Open report
        </Button>
      )}
    </li>
  )
  const failed = props.rows.filter((row) => !row.ok)
  const passed = props.rows.filter((row) => row.ok)
  return (
    <>
      {failed.length > 0 && (
        <ul aria-label={`Failed rows of ${props.name}`} className="flex flex-col gap-0.5">
          {failed.map(line)}
        </ul>
      )}
      {passed.length > 0 && (
        <details className="text-[12.5px]">
          <summary className="cursor-pointer text-muted-foreground">{passed.length === 1 ? '1 row passed' : `${passed.length} rows passed`}</summary>
          <ul aria-label={`Passed rows of ${props.name}`} className="flex flex-col gap-0.5">
            {passed.map(line)}
          </ul>
        </details>
      )}
    </>
  )
}

export function TestsView(props: {
  suites: TestSuite[]
  tests: TestCase[]
  /** To link a result to its report only while the report exists. */
  reports: ReportSummary[]
  /** Resolved by App, so it always names a suite or group that exists. */
  scope: Scope
  setScope: (s: Scope) => void
  /** Set here so App can leave the editor before showing other tests. */
  leaveEditor: MutableRefObject<(quiet?: boolean) => Promise<boolean>>
  /** A suite run its schedule started, while it runs. */
  scheduledRun: SuiteRunState | null
  /** Every set of shared steps, which tests may run. */
  shared: SharedSteps[]
  onChange: () => Promise<unknown>
}) {
  const { suites, tests, shared, onChange } = props
  /** Tests replaying now, by id. A suite runs several at once. */
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set())
  /** The step each replaying test is on, by test id. */
  const [progress, setProgress] = useState<Record<string, { index: number; total: number; row?: number; rows?: number }>>({})
  /** Results of replays run since the app started, by test id; null once an edit clears one. Others come from the test's last saved replay. */
  const [results, setResults] = useState<Record<string, RunOutcome | null>>({})
  // A change to shared steps clears the replays of the tests that run them, as it does their saved ones.
  const sharedBefore = useRef(shared)
  useEffect(() => {
    const before = new Map(sharedBefore.current.map((s) => [s.id, JSON.stringify(s.steps)]))
    sharedBefore.current = shared
    const changed = shared.filter((s) => before.has(s.id) && before.get(s.id) !== JSON.stringify(s.steps))
    if (!changed.length) return
    const users = new Set(tests.filter((t) => changed.some((s) => usesShared(t.steps, s.id))).map((t) => t.id))
    if (users.size) setResults((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !users.has(id))))
  }, [shared, tests])
  /** The environment picked in each suite, by suite id. Unset: the site each test was recorded on. */
  const [envChoice, setEnvChoice] = useState<Record<string, string>>({})
  /** Suites whose environment list is open. */
  const [showEnvs, setShowEnvs] = useState<Record<string, boolean>>({})
  /** Suites whose variable list is open. */
  const [showVars, setShowVars] = useState<Record<string, boolean>>({})
  /** The suite or group being run, by its id; `started` counts tests begun, `done` those finished. */
  const [suiteRun, setSuiteRun] = useState<SuiteRun | null>(null)
  /** The last run of each suite or group, by its id. */
  const [suiteResults, setSuiteResults] = useState<Record<string, SuiteResult>>({})
  const stopSuite = useRef(false)
  /** Whether a suite run is asking to start. */
  const suiteStarting = useRef(false)
  /** Tests at once picked in each suite, by suite id, used before the saved setting reloads. */
  const [parallelPick, setParallelPick] = useState<Record<string, number>>({})
  const atOnceFor = (suite: TestSuite): number => parallelPick[suite.id] ?? parallelOf(suite)
  /** Reloads after a report is saved, one reload at a time, so an older list can't replace a newer one. */
  const reloads = useRef<Promise<unknown>>(Promise.resolve())
  const reload = (): Promise<unknown> => (reloads.current = reloads.current.catch(() => undefined).then(onChange))
  const resultSeq = useRef(0)
  const [editing, setEditing] = useState<TestCase | null>(null)
  /** The test whose page, with its replay history, is open. */
  const [viewing, setViewing] = useState<string | null>(null)
  /** Whether the editor has unsaved changes, and is saving them. */
  const editorState = useRef({ dirty: false, saving: false })
  const [error, setError] = useState('')
  /** Filters the tests on the page by name, start URL or step text. */
  const [query, setQuery] = useState('')
  const searching = query.trim() !== ''
  /** Tests whose matching steps are all listed, not just the first few. */
  const [allStepMatches, setAllStepMatches] = useState<ReadonlySet<string>>(new Set())
  /** Each test's match for the last query it was searched for, so re-renders (say, during a replay) don't search again. */
  const searchCache = useRef(new WeakMap<TestCase, { query: string; match: TestMatch | null }>())
  const [confirmDialog, confirm] = useConfirm()
  /** The ⋯ button of the last menu opened, to return focus to after a dialog it opened. */
  const menuTrigger = useRef<HTMLButtonElement | null>(null)

  /** Leaves the editor, asking first if it has unsaved changes, or if `quiet` staying without asking. Stays while it's saving. */
  const leaveEditor = async (quiet = false): Promise<boolean> => {
    setViewing(null)
    if (!editing) return true
    if (editorState.current.saving) return false
    if (editorState.current.dirty && (quiet || !(await confirm({ title: 'Discard your changes to this test?', action: 'Discard changes' })))) return false
    editorState.current = { dirty: false, saving: false }
    setEditing(null)
    return true
  }
  props.leaveEditor.current = leaveEditor

  // Dialogs
  const [newGroup, setNewGroup] = useState<{ suiteId: string; name: string } | null>(null)
  const [envForm, setEnvForm] = useState<{ suiteId: string; env?: TestEnvironment; name: string; baseUrl: string } | null>(null)
  const [varForm, setVarForm] = useState<{ suiteId: string; variable?: SuiteVariable; name: string; value: string; byEnv: Record<string, string> } | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [scheduleForm, setScheduleForm] = useState<{ suite: TestSuite; time: string; days: string[]; envId: string } | null>(null)
  const [tagging, setTagging] = useState<{ id: string; name: string; text: string } | null>(null)
  /** The tag the list is filtered by. */
  const [tagFilter, setTagFilter] = useState<string | null>(null)
  const [slackForm, setSlackForm] = useState<{ suite: TestSuite; webhookUrl: string; notifyOnPass: boolean } | null>(null)
  const [turningOffSlack, setTurningOffSlack] = useState(false)

  useEffect(
    () =>
      api.on('replay:progress', (p: { testId: string; index: number; total: number; row?: number; rows?: number }) =>
        setProgress((prev) => ({ ...prev, [p.testId]: { index: p.index, total: p.total, row: p.row, rows: p.rows } }))
      ),
    []
  )

  const placed = tests.map((t) => ({ test: t, place: findPlace(suites, t) }))
  const inGroup = (groupId: string): TestCase[] => placed.filter(({ place }) => place?.group?.id === groupId).map(({ test }) => test)
  const inSuiteOnly = (suiteId: string): TestCase[] => placed.filter(({ place }) => place?.suite.id === suiteId && !place.group).map(({ test }) => test)
  const noSuite = placed.filter(({ place }) => !place).map(({ test }) => test)
  /** The suite's tests in the order they're listed: its own, then each group's. */
  const inSuite = (suite: TestSuite): TestCase[] => suiteTests(suites, tests, suite)

  /** Every tag a test has, and the one picked if a test still has it. */
  const allTags = [...new Set(tests.flatMap((t) => t.tags ?? []))].sort()
  const tag = tagFilter !== null && allTags.includes(tagFilter) ? tagFilter : null
  // Once no test has the picked tag, forget it, so tagging a test with it later doesn't filter the list unasked.
  useEffect(() => {
    if (tagFilter !== null && tag === null) setTagFilter(null)
  }, [tagFilter, tag])
  /** The tests shown with the tag filter. */
  const tagged = (items: TestCase[]): TestCase[] => (tag === null ? items : items.filter((t) => t.tags?.includes(tag)))

  /** The environment picked for the suite, if any. */
  const envFor = (suite: TestSuite | undefined): TestEnvironment | undefined => suite?.environments?.find((e) => e.id === envChoice[suite.id])
  /** The environment picked for the test's suite, if any. */
  const envOf = (t: TestCase): TestEnvironment | undefined => envFor(findPlace(suites, t)?.suite)

  /**
   * Runs headless unless `visible`, which shows the browser so you can watch. Uses the environment picked for its suite.
   * Resolves with the result, or null if a scheduled run kept it from starting.
   */
  const runTest = async (t: TestCase, visible: boolean): Promise<ReplayResult | null> => {
    const env = envOf(t)
    setRunning((prev) => new Set(prev).add(t.id))
    setProgress(({ [t.id]: _old, ...rest }) => rest)
    try {
      const r = await api.invoke<ReplayResult>('replay:run', { id: t.id, visible, ...(env ? { environmentId: env.id } : {}) })
      setResults((prev) => ({ ...prev, [t.id]: { ...r, env: env?.name, at: Date.now() } }))
      // The replay was added to the test's history. A failed refresh doesn't change how the replay went.
      await reload().catch(() => undefined)
      return r
    } catch (err) {
      // Refused as a scheduled run began, before this window heard of it: not the test's result.
      if (errorText(err).includes(SCHEDULED_RUN_BUSY)) {
        setError(SCHEDULED_RUN_BUSY)
        return null
      }
      const failed: ReplayResult = { ok: false, error: errorText(err) }
      setResults((prev) => ({ ...prev, [t.id]: { ...failed, env: env?.name, at: Date.now() } }))
      return failed
    } finally {
      setRunning((prev) => {
        const next = new Set(prev)
        next.delete(t.id)
        return next
      })
    }
  }

  /**
   * Replays every test in the suite, or only those in `group`, headless, as many at once as the suite's setting allows,
   * each in its own browser. In-app browser tests still run one at a time.
   * Uses the environment picked for the suite. Then posts the run to Slack, if the suite has alerts set up.
   */
  const runSuite = (suite: TestSuite, group?: TestSuite['groups'][number]): Promise<void> =>
    runMany(group?.id ?? suite.id, group ? inGroup(group.id) : inSuite(suite), atOnceFor(suite), envFor(suite), { suiteId: suite.id, groupId: group?.id })

  /**
   * Replays `items` headless, up to `atOnce` at a time, each on the environment picked for its suite, and keeps the tally under `runId`.
   * `env` names the environment in the tally. A run of a suite or group gives `alert`, so it's posted to the suite's Slack webhook, if any.
   */
  const runMany = async (runId: string, items: TestCase[], atOnce: number, env?: TestEnvironment, alert?: { suiteId: string; groupId?: string }): Promise<void> => {
    // Marked running at once, so a second click can't start another run while the hold is asked for.
    if (suiteStarting.current) return
    suiteStarting.current = true
    setSuiteRun({ runId, started: 0, done: 0, total: items.length, atOnce: Math.min(atOnce, items.length) })
    setError('')
    // So a scheduled run waits for the whole suite, not only the test running now. Refused while one runs.
    try {
      await api.invoke('suites:hold', true)
    } catch (err) {
      setError(errorText(err))
      setSuiteRun(null)
      return
    } finally {
      suiteStarting.current = false
    }
    stopSuite.current = false
    setSuiteResults(({ [runId]: _old, ...rest }) => rest)
    let passed = 0
    let done = 0
    /** Each test's result, by test id; tests run at once finish in any order. */
    const ran = new Map<string, SuiteRunTestResult>()
    try {
      done = await runPool(
        items,
        atOnce,
        async (t) => {
          const r = await runTest(t, false)
          if (r?.ok) passed++
          if (r) ran.set(t.id, suiteRunResult(t.id, r))
        },
        {
        stopped: () => stopSuite.current,
          progress: (p) => setSuiteRun({ runId, ...p })
        }
      )
    } finally {
      void api.invoke('suites:hold', false).catch(() => undefined)
      setSuiteRun(null)
      const seq = ++resultSeq.current
      setSuiteResults((prev) => ({ ...prev, [runId]: { passed, total: done, env: env?.name, stopped: done < items.length, seq } }))
    }
    // In the order the suite lists them. Main checks whether the suite has alerts, as they may have been set up during the run.
    const results = items.flatMap((t) => ran.get(t.id) ?? [])
    if (alert && results.length) {
      api
        .invoke('suites:run-done', { ...alert, environmentId: env?.id, total: items.length, results })
        // After any error the run showed, not instead of it.
        .catch((err) => setError((prev) => [prev, `The Slack alert wasn’t sent. ${errorText(err)}`].filter(Boolean).join(' ')))
    }
  }
  /** Whether a suite's retry setting is being saved; a replay waits for it, so it runs with the new setting. */
  const [savingRetry, setSavingRetry] = useState(false)
  /** Whether a test's selectors are being updated; until the list shows them, editing it would start from the old ones. */
  const [updatingSelectors, setUpdatingSelectors] = useState(false)
  const scheduled = props.scheduledRun
  /** Whether a run by tag is under way. */
  const tagRunning = suiteRun?.runId.startsWith(TAG_RUN) ?? false
  const busy = running.size > 0 || suiteRun !== null || scheduled !== null || savingRetry || updatingSelectors

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    }
    await onChange()
  }

  if (editing) {
    return (
      <>
        <TestEditor
          key={editing.id}
          test={editing}
          variables={(findPlace(suites, editing)?.suite.variables ?? []).map((v) => v.name)}
          suites={suites}
          shared={shared}
          onSharedChange={onChange}
          onState={(s) => void (editorState.current = s)}
          onClose={() => void leaveEditor()}
          onSaved={async (t) => {
            // The last result is the saved one, or gone if the edit changed what a replay runs.
            setResults((prev) => ({ ...prev, [t.id]: t.replays?.at(-1) ?? null }))
            editorState.current = { dirty: false, saving: false }
            setEditing(null)
            await onChange()
          }}
        />
        {confirmDialog}
      </>
    )
  }

  /** The query's matches in `text`, marked. */
  const marked = (text: string) =>
    highlightParts(text, query).map((p, i) => (p.match ? <mark key={i} className="rounded-sm bg-warning/25 text-inherit">{p.text}</mark> : p.text))

  /** A test's row; `match`, in search results, marks what matched and lists its matching steps. */
  const row = (t: TestCase, match?: TestMatch) => {
    // This session's result, unless a scheduled run saved a later one.
    const mine = results[t.id]
    const saved = t.replays?.at(-1)
    const r = !(t.id in results) ? saved : mine && saved && saved.at > (mine.at ?? 0) ? saved : (mine ?? saved)
    const where = findPlace(suites, t)
    // Search results are one flat list, so they say where each test is.
    const placeText = match ? (props.scope.kind === 'all' ? where && placePath(where) : props.scope.kind === 'suite' && where?.group?.name) : props.scope.kind === 'all' && where?.group?.name
    const stepsShown = match && (allStepMatches.has(t.id) ? match.steps : match.steps.slice(0, SHOWN_STEP_MATCHES))
    return (
      <li key={t.id} className="flex items-center gap-3 border-t px-4 py-3 first:border-t-0">
        <span className="flex w-[58px] shrink-0 justify-end">
          <ReplayStrip replays={t.replays} limit={RECENT} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <button
              id={`test-name-${t.id}`}
              // With tags, keeps room for them, which wrap beside it.
              className={cn('title truncate text-left font-semibold hover:underline', t.tags?.length && 'max-w-[65%] shrink-0')}
              title="Show replay history"
              onClick={() => setViewing(t.id)}
            >
              {match?.name ? marked(t.name) : t.name}
            </button>
            <FlakyBadge replays={t.replays} />
            {t.tags?.length ? (
              <span role="list" className="flex min-w-0 flex-wrap gap-1" aria-label={`Tags of ${t.name}`}>
                {t.tags.map((x) => (
                  // A long tag shrinks to fit the row, with its full text on hover.
                  <Badge key={x} role="listitem" variant="muted" className="max-w-full min-w-0 shrink" title={x}>
                    <span className="truncate">{x}</span>
                  </Badge>
                ))}
              </span>
            ) : null}
          </div>
          <div className="text-xs text-muted-foreground">
            {placeText ? `${placeText} · ` : ''}
            {plural(t.steps.length, 'step')}
            {checkCount(t, shared) ? ` · ${plural(checkCount(t, shared), 'check')}` : ''}
            {t.data ? ` · ${plural(t.data.rows.length, 'data row')}` : ''} · {browserLabel(t.browser)}
            {t.screen ? ` · ${screenLabel(t.screen)}` : ''} · {formatDate(t.createdAt)}
          </div>
          {match?.url && (
            <div className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
              Starts at <span className="font-mono">{marked(searchedUrl(t, shared))}</span>
            </div>
          )}
          {match && stepsShown && stepsShown.length > 0 && (
            <>
              <ul className="step-matches mt-1 flex flex-col gap-0.5 text-xs" aria-label={`Matching steps in ${t.name}`}>
                {stepsShown.map((s) => (
                  // Wraps, so a match at the end of a long step still shows.
                  <li key={s.index} id={`step-match-${t.id}-${s.index}`} tabIndex={-1} className="[overflow-wrap:anywhere] outline-none">
                    <span className="text-muted-foreground">Step {s.index + 1}:</span> {marked(s.text)}
                    {s.also && <span className="text-muted-foreground"> · matches {marked(s.also)}</span>}
                  </li>
                ))}
              </ul>
              {match.steps.length > stepsShown.length && (
                <Button
                  variant="link"
                  size="xs"
                  className="h-auto p-0 text-xs"
                  onClick={() => {
                    // The button goes, so focus moves to the first step it showed.
                    const first = match.steps[stepsShown.length]
                    setAllStepMatches((prev) => new Set(prev).add(t.id))
                    requestAnimationFrame(() => document.getElementById(`step-match-${t.id}-${first.index}`)?.focus())
                  }}
                >
                  Show {plural(match.steps.length - stepsShown.length, 'more matching step')}
                </Button>
              )}
            </>
          )}
          {running.has(t.id) && progress[t.id] && (
            <div className="text-xs text-muted-foreground" aria-live="polite">
              {progress[t.id].row !== undefined && `Row ${progress[t.id].row} of ${progress[t.id].rows} · `}
              Step {progress[t.id].index + 1} of {progress[t.id].total}
            </div>
          )}
          {r && !running.has(t.id) && (
            <div className={cn('text-[12.5px]', r.ok ? 'ok text-success' : 'error text-destructive')} role="status">
              {r.ok ? 'Passed' : 'Failed'}
              {r.env ? ` on ${r.env}` : ''}
              {outcomeDetail(r)}
              {'foundBy' in r && r.foundBy?.length ? ` · ${foundBySummary(r.foundBy)}.` : ''}
              {'generated' in r && r.generated?.length ? ` · Generated ${generatedSummary(r.generated)}.` : ''}
              {'foundBy' in r && selectorUpdates(r).length > 0 && (
                <Button
                  variant="link"
                  size="xs"
                  className="h-auto py-0"
                  disabled={busy}
                  title="Find these steps’ elements by the selectors that match them now, keeping their backups"
                  onClick={async () => {
                    setUpdatingSelectors(true)
                    try {
                      await act(async () => {
                        const shown = selectorUpdates(r).map(({ stepIndex, selector }) => ({ stepIndex, selector }))
                        const updated = await api.invoke<TestCase>('tests:update-selectors', { id: t.id, shown }).catch((err) => {
                          // The saved last replay differs from this result: show that one, as the refreshed list has it.
                          setResults(({ [t.id]: _stale, ...rest }) => rest)
                          throw err
                        })
                        setResults((prev) => ({ ...prev, [t.id]: updated.replays?.at(-1) ?? null }))
                      })
                    } finally {
                      setUpdatingSelectors(false)
                    }
                  }}
                >
                  Update selectors
                </Button>
              )}
              {'reportId' in r && r.reportId && props.reports.some((p) => p.id === r.reportId) && (
                <Button variant="link" size="xs" className="h-auto py-0" onClick={() => api.invoke('reports:open', r.reportId)}>
                  Open report
                </Button>
              )}
            </div>
          )}
          {r && !running.has(t.id) && 'rows' in r && r.rows && (
            // Failed rows show; passed ones fold away, so a test with many rows doesn't fill the list.
            <RowResults name={t.name} rows={r.rows} data={t.data} reports={props.reports} />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" disabled={busy} onClick={() => runTest(t, false)} title={envOf(t) ? `Replay on ${envOf(t)!.name}` : 'Replay without showing the browser'}>
            <Play />
            {running.has(t.id) ? 'Replaying…' : 'Replay'}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} title="Replay with the browser showing" onClick={() => runTest(t, true)}>
            <Eye />
            Watch
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(t)}>
            Edit
          </Button>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon-sm" aria-label={`More actions for ${t.name}`} onPointerDown={(e) => (menuTrigger.current = e.currentTarget)}
                onKeyDown={(e) => (menuTrigger.current = e.currentTarget)}>
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onSelect={() => setRenaming({ id: t.id, name: t.name })}>Rename…</DropdownMenuItem>
              {/* Not during a run by tag, which would lose the tag it's showing. */}
              <DropdownMenuItem disabled={tagRunning} onSelect={() => setTagging({ id: t.id, name: t.name, text: (t.tags ?? []).join(', ') })}>
                Tags…
              </DropdownMenuItem>
              {suites.length > 0 && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={running.has(t.id) || suiteRun !== null}>Move to</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuRadioGroup
                      value={placeValueOf(where)}
                      onValueChange={(value) => act(() => api.invoke('tests:move', { testId: t.id, place: placeFromValue(suites, value) }))}
                    >
                      <DropdownMenuRadioItem value={NO_SUITE}>No suite</DropdownMenuRadioItem>
                      {allPlaces(suites).map((p) => (
                        <DropdownMenuRadioItem key={placeValueOf(p)} value={placeValueOf(p)}>
                          {placePath(p)}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Export as script</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {SCRIPT_LANGUAGES.map((l) => (
                    <DropdownMenuItem key={l.value} onSelect={() => act(() => api.invoke('tests:export', { id: t.id, lang: l.value }))}>
                      {l.label}…
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={busy}
                onSelect={async () => {
                  if (
                    await confirm({
                      title: `Delete “${t.name}”?`,
                      description: 'The test is removed. Its reports stay.',
                      action: 'Delete test',
                      returnFocus: menuTrigger.current
                    })
                  )
                    await act(() => api.invoke('tests:delete', t.id))
                }}
              >
                Delete…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </li>
    )
  }

  /** The tests with the picked tag, if any; nothing when none has it. */
  const list = (items: TestCase[]) => {
    const shown = tagged(items)
    return shown.length ? <ul className="list overflow-hidden rounded-xl border bg-card shadow-xs">{shown.map((t) => row(t))}</ul> : null
  }

  const searchBox = (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <Input
        type="search"
        aria-label="Search tests"
        placeholder="Search by name, URL or step"
        className="pl-9"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setAllStepMatches(new Set())
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && query) {
            e.preventDefault()
            setQuery('')
          }
        }}
      />
    </div>
  )

  /** The test's match for the query, from the cache if it was searched for it before. */
  const matchOf = (t: TestCase): TestMatch | null => {
    const cached = searchCache.current.get(t)
    if (cached?.query === query) return cached.match
    const match = searchTest(t, query, shared)
    searchCache.current.set(t, { query, match })
    return match
  }

  /** The search results: the tests in view, with the picked tag, that match, and what matched. */
  const searchResults = () => (
    <section className="flex flex-col gap-2.5" aria-label="Search results">
      <p className="px-1 [overflow-wrap:anywhere] text-muted-foreground">{searchSummary}</p>
      {hits.length > 0 && <ul className="list overflow-hidden rounded-xl border bg-card shadow-xs">{hits.map(({ t, match }) => row(t, match))}</ul>}
    </section>
  )

  /** A titled block of tests, such as a group. Left out when a tag is picked and none of its tests has it; an empty one still shows. */
  const block = (id: string, title: string, items: TestCase[], opts: { empty?: string; action?: ReactNode; onTitle?: () => void } = {}) => {
    const shown = tagged(items)
    if (tag !== null && items.length && !shown.length) return null
    return (
      <section key={id} className="flex flex-col gap-2.5" aria-labelledby={id}>
        <header className="flex items-center gap-2 px-1">
          <h2 id={id} className="text-xs font-bold tracking-wider text-muted-foreground uppercase">
            {opts.onTitle ? (
              <button className="uppercase hover:text-foreground" onClick={opts.onTitle}>
                {title}
              </button>
            ) : (
              title
            )}
            <span className="ml-2 font-semibold tabular-nums">{shown.length}</span>
          </h2>
          <span className="ml-auto">{opts.action}</span>
        </header>
        {shown.length ? list(shown) : opts.empty && <p className="px-1 text-muted-foreground">{opts.empty}</p>}
      </section>
    )
  }

  const deleteGroupButton = (suite: TestSuite, group: TestSuite['groups'][number]) => (
    <Button
      variant="ghost"
      size="xs"
      className="text-muted-foreground"
      aria-label={`Delete group ${group.name}`}
      onClick={() => act(() => api.invoke('groups:delete', { suiteId: suite.id, groupId: group.id }))}
    >
      Delete group
    </Button>
  )

  const { scope } = props
  const found = scope.kind === 'suite' || scope.kind === 'group' ? findPlace(suites, scope) : undefined

  const viewed = viewing ? tests.find((t) => t.id === viewing) : undefined
  /** The tests on this page, in the order they're listed. */
  const pageTests = found ? (found.group ? inGroup(found.group.id) : inSuite(found.suite)) : scope.kind === 'none' ? noSuite : [...suites.flatMap(inSuite), ...noSuite]
  const tagRunId = `${TAG_RUN}${found ? (found.group?.id ?? found.suite.id) : scope.kind}:${tag}`
  const tagBar = allTags.length > 0 && (
    <TagBar
      tags={allTags}
      tag={tag}
      onPick={setTagFilter}
      count={tag === null ? 0 : tagged(pageTests).length}
      busy={busy}
      // The pick stays during a run by tag, so it keeps showing with its Stop button.
      locked={tagRunning}
      run={suiteRun?.runId === tagRunId ? suiteRun : null}
      result={tag === null ? undefined : suiteResults[tagRunId]}
      // On a suite or group page, as many at once as the suite allows, on its picked environment; elsewhere one at a time,
      // as tests from different suites may share data.
      onRun={() => runMany(tagRunId, tagged(pageTests), found ? atOnceFor(found.suite) : 1, found ? envFor(found.suite) : undefined)}
      onStop={() => (stopSuite.current = true)}
      searching={searching}
    />
  )
  const hits = searching
    ? tagged(pageTests).flatMap((t) => {
        const match = matchOf(t)
        return match ? [{ t, match }] : []
      })
    : []
  const among = tag === null ? 'tests' : `tests tagged “${tag}”`
  const searchSummary = !searching
    ? ''
    : hits.length
      ? `${hits.length} ${hits.length === 1 ? among.replace('tests', 'test') : among} ${hits.length === 1 ? 'matches' : 'match'} “${query.trim()}”`
      : `No ${among} match “${query.trim()}”. Search looks in names, start URLs and steps.`
  /** Search, once the page has tests to find, and the tag filter. */
  const filters = (pageTests.length > 0 || searching || tagBar) && (
    <div className="flex flex-col gap-3">
      {(pageTests.length > 0 || searching) && searchBox}
      {/* Mounted before the search starts, so screen readers announce the first count too. */}
      <p className="sr-only" role="status">
        {searchSummary}
      </p>
      {tagBar}
    </div>
  )

  let page: ReactNode
  if (viewed) {
    page = (
      <TestHistory
        test={viewed}
        reports={props.reports}
        onBack={() => {
          setViewing(null)
          // Back to the test's name, where the page was opened from.
          requestAnimationFrame(() => document.getElementById(`test-name-${viewed.id}`)?.focus())
        }}
      />
    )
  } else if (found && (scope.kind === 'suite' || scope.kind === 'group')) {
    const { suite, group } = found
    const all = inSuite(suite)
    const groupTests = group ? inGroup(group.id) : []
    // On a group page, show the group's run or the suite's, whichever is running or ran last.
    const suiteResult = suiteResults[suite.id]
    const groupResult = group ? suiteResults[group.id] : undefined
    const shownResult = groupResult && (!suiteResult || groupResult.seq > suiteResult.seq) ? groupResult : suiteResult
    page = (
      <section aria-labelledby="suite-title" className="flex flex-col">
        <PageHead
          title={<span id="suite-title">{group ? group.name : suite.name}</span>}
          sub={
            group
              ? `A group in ${suite.name} · ${plural(groupTests.length, 'test')}`
              : `${plural(all.length, 'test')}${suite.groups.length ? ` across ${plural(suite.groups.length, 'group')}` : ''} · Replays run headless; watch one to see the browser.`
          }
        >
          {group ? (
            deleteGroupButton(suite, group)
          ) : (
            <>
              <Button variant="outline" size="sm" aria-label={`New group in ${suite.name}`} onClick={() => setNewGroup({ suiteId: suite.id, name: '' })}>
                <Plus />
                New group
              </Button>
              <Button
                variant="outline"
                size="sm"
                aria-label={`Slack alerts for ${suite.name}`}
                onClick={() => setSlackForm({ suite, webhookUrl: suite.slack?.webhookUrl ?? '', notifyOnPass: suite.slack?.notifyOnPass ?? false })}
              >
                <Bell />
                {suite.slack ? 'Slack alerts on' : 'Slack alerts'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                aria-label={`Delete suite ${suite.name}`}
                // Only an empty suite is deleted, so there's nothing to confirm.
                onClick={() => act(() => api.invoke('suites:delete', suite.id))}
              >
                Delete suite
              </Button>
            </>
          )}
        </PageHead>
        <ErrorText>{error}</ErrorText>
        <SuiteRunBar
          suite={suite}
          testCount={group ? groupTests.length : all.length}
          envId={suite.environments?.some((e) => e.id === envChoice[suite.id]) ? envChoice[suite.id] : RECORDED}
          onPickEnv={(id) => setEnvChoice((prev) => ({ ...prev, [suite.id]: id }))}
          parallel={atOnceFor(suite)}
          onPickParallel={(n) => {
            setParallelPick((prev) => ({ ...prev, [suite.id]: n }))
            void act(() =>
              api.invoke('suites:set-parallel', { suiteId: suite.id, parallel: n }).catch((err) => {
                // Unless a newer pick replaced it.
                setParallelPick(({ [suite.id]: picked, ...rest }) => (picked === n ? rest : { ...rest, [suite.id]: picked }))
                throw err
              })
            )
          }}
          busy={busy}
          run={suiteRun && (suiteRun.runId === suite.id || suiteRun.runId === group?.id) ? suiteRun : null}
          result={shownResult && group && shownResult === suiteResult ? { ...shownResult, of: suite.name } : shownResult}
          onRun={() => runSuite(suite, group)}
          onStop={() => (stopSuite.current = true)}
          showEnvs={!!showEnvs[suite.id]}
          onToggleEnvs={() => setShowEnvs((prev) => ({ ...prev, [suite.id]: !prev[suite.id] }))}
          runLabel={group ? 'Run group' : 'Run suite'}
          scheduled={scheduled?.suiteId === suite.id ? scheduled : null}
          onStopScheduled={() => act(() => api.invoke('suites:stop-scheduled-run'))}
          schedule={
            group
              ? undefined
              : {
                  onEdit: () =>
                    setScheduleForm({
                      suite,
                      time: suite.schedule?.time ?? '07:00',
                      days: (suite.schedule?.days ?? [1, 2, 3, 4, 5]).map(String),
                      envId: suite.schedule?.environmentId ?? RECORDED
                    }),
                  onRemove: () => act(() => api.invoke('suites:schedule', { suiteId: suite.id, schedule: null }))
                }
          }
          runAll={group ? { label: `Run all ${all.length} in ${suite.name}`, count: all.length, onRun: () => runSuite(suite) } : undefined}
          onAddEnv={() => setEnvForm({ suiteId: suite.id, name: '', baseUrl: '' })}
          onEditEnv={(env) => setEnvForm({ suiteId: suite.id, env, name: env.name, baseUrl: env.baseUrl })}
          onRetryChange={async (on) => {
            setSavingRetry(true)
            try {
              await act(() => api.invoke('suites:retry', { suiteId: suite.id, on }))
            } finally {
              setSavingRetry(false)
            }
          }}
          onDeleteEnv={async (env) => {
            const toggle = document.getElementById(`envs-${suite.id}`)
            if (await confirm({ title: `Delete the “${env.name}” environment?`, action: 'Delete environment', returnFocus: toggle }))
              await act(() => api.invoke('environments:delete', { suiteId: suite.id, id: env.id }))
          }}
          showVars={!!showVars[suite.id]}
          onToggleVars={() => setShowVars((prev) => ({ ...prev, [suite.id]: !prev[suite.id] }))}
          onAddVar={() => setVarForm({ suiteId: suite.id, name: '', value: '', byEnv: {} })}
          onEditVar={(v) => setVarForm({ suiteId: suite.id, variable: v, name: v.name, value: v.value, byEnv: { ...v.byEnv } })}
          onDeleteVar={async (v) => {
            const toggle = document.getElementById(`vars-${suite.id}`)
            if (await confirm({ title: `Delete the {{${v.name}}} variable?`, description: 'Steps that use it will fail on replay.', action: 'Delete variable', returnFocus: toggle }))
              await act(() => api.invoke('variables:delete', { suiteId: suite.id, id: v.id }))
          }}
        />
        {filters && <div className="mt-3">{filters}</div>}
        <div className="mt-5 flex flex-col gap-6">
          {searching ? (
            searchResults()
          ) : group ? (
            block(`group-${group.id}`, group.name, groupTests, { empty: 'No tests in this group. Pick it when you record, or move a test here.' })
          ) : (
            <>
              {inSuiteOnly(suite.id).length > 0 && block(`direct-${suite.id}`, 'Not in a group', inSuiteOnly(suite.id))}
              {all.length === 0 && suite.groups.length === 0 && (
                <p className="text-muted-foreground">No tests yet. Pick this suite when you record, or move a test here. Add groups, such as “Eggs”, to sort its tests.</p>
              )}
              {suite.groups.map((g) =>
                block(`group-${g.id}`, g.name, inGroup(g.id), {
                  empty: 'No tests in this group. Pick it when you record, or move a test here.',
                  action: deleteGroupButton(suite, g),
                  onTitle: () => props.setScope({ kind: 'group', suiteId: suite.id, groupId: g.id })
                })
              )}
            </>
          )}
        </div>
      </section>
    )
  } else if (scope.kind === 'none') {
    page = (
      <>
        <PageHead title="No suite" sub="Tests that aren’t in a suite. Move one into a suite from its ⋯ menu." />
        <ErrorText>{error}</ErrorText>
        {filters && <div className="mb-5">{filters}</div>}
        {searching ? searchResults() : noSuite.length ? list(noSuite) : <p className="text-muted-foreground">Every test is in a suite.</p>}
      </>
    )
  } else {
    page = (
      <>
        <PageHead title="All tests" sub="Passed recordings you can replay. Replays run headless; watch one to see the browser." />
        <ErrorText>{error}</ErrorText>
        {tests.length === 0 && !searching && (
          <p className="py-8 text-muted-foreground">No tests yet. Record a run and mark it passed to save it here. Create a suite in the sidebar to group your tests.</p>
        )}
        {filters && <div className="mb-5">{filters}</div>}
        {searching ? (
          searchResults()
        ) : (
          <div className="flex flex-col gap-6">
            {suites.map((suite) =>
              inSuite(suite).length ? block(`suite-${suite.id}`, suite.name, inSuite(suite), { onTitle: () => props.setScope({ kind: 'suite', suiteId: suite.id }) }) : null
            )}
            {noSuite.length > 0 && (suites.length > 0 ? block('no-suite', 'No suite', noSuite) : list(noSuite))}
          </div>
        )}
      </>
    )
  }

  const scheduledSuite = scheduled && suites.find((s) => s.id === scheduled.suiteId)
  return (
    <div className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      {scheduledSuite && found?.suite.id !== scheduledSuite.id && (
        <p role="status" className="mb-4 flex items-center gap-2 rounded-lg border bg-muted px-3 py-2 text-[13px]">
          <CalendarClock className="size-4 shrink-0" aria-hidden />
          <span>
            A scheduled run of {scheduledSuite.name} is under way{scheduled.total ? `: ${scheduled.done} of ${scheduled.total} done` : ''}. Replays can start when it ends.
          </span>
        </p>
      )}
      {page}
      {!viewed && !searching && tag !== null && pageTests.length > 0 && tagged(pageTests).length === 0 && (
        <p className="mt-5 text-muted-foreground" role="status">No tests here are tagged “{tag}”.</p>
      )}
      {confirmDialog}
      <FormDialog
        open={scheduleForm !== null}
        onOpenChange={(o) => !o && setScheduleForm(null)}
        title={`Schedule ${scheduleForm?.suite.name ?? ''}`}
        description="While Retora is open, the suite runs headless at this time, as Run suite does. If a test fails, a desktop notification opens its report."
        submit="Save schedule"
        canSubmit={!!scheduleForm?.time && scheduleForm.days.length > 0}
        onSubmit={async () => {
          const f = scheduleForm!
          const schedule: SuiteSchedule = { time: f.time, days: f.days.map(Number), ...(f.envId !== RECORDED ? { environmentId: f.envId } : {}) }
          await api.invoke('suites:schedule', { suiteId: f.suite.id, schedule })
          setScheduleForm(null)
          await onChange()
        }}
      >
        <Field label="Time" htmlFor="schedule-time">
          <Input id="schedule-time" type="time" required className="w-32" value={scheduleForm?.time ?? ''} onChange={(e) => setScheduleForm({ ...scheduleForm!, time: e.target.value })} />
        </Field>
        <div className="flex flex-col gap-1.5">
          <span id="schedule-days" className="text-[13px] font-semibold">
            Days
          </span>
          <ToggleGroup
            type="multiple"
            variant="outline"
            size="sm"
            aria-labelledby="schedule-days"
            value={scheduleForm?.days ?? []}
            onValueChange={(days) => setScheduleForm({ ...scheduleForm!, days })}
          >
            {WEEK.map((d) => (
              <ToggleGroupItem key={d} value={String(d)} className="data-[state=on]:bg-brand-soft data-[state=on]:font-semibold data-[state=on]:text-primary">
                {dayName(d)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        {(scheduleForm?.suite.environments?.length ?? 0) > 0 && (
          <Field label="Run against" htmlFor="schedule-env">
            <Select value={scheduleForm?.envId ?? RECORDED} onValueChange={(envId) => setScheduleForm({ ...scheduleForm!, envId })}>
              <SelectTrigger id="schedule-env" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={RECORDED}>Recorded site</SelectItem>
                {scheduleForm!.suite.environments!.map((e) => (
                  <SelectItem key={e.id} value={e.id} title={e.baseUrl}>
                    {e.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
      </FormDialog>
      <FormDialog
        open={slackForm !== null}
        onOpenChange={(o) => !o && !turningOffSlack && setSlackForm(null)}
        title={`Slack alerts for ${slackForm?.suite.name ?? ''}`}
        description="When a run of this suite, or of one of its groups, has failures, Retora posts the failed tests, the environment and their reports to a Slack channel. Runs from the window, on a schedule and from the command line all post."
        submit="Save alerts"
        canSubmit={!!slackForm?.webhookUrl.trim() && !turningOffSlack}
        onSubmit={async () => {
          const f = slackForm!
          await api.invoke('suites:slack', { suiteId: f.suite.id, slack: { webhookUrl: f.webhookUrl, notifyOnPass: f.notifyOnPass } })
          setSlackForm(null)
          await onChange()
        }}
      >
        <Field
          label="Webhook URL"
          hint="Create an incoming webhook for the channel in Slack, then paste its URL. Keep it private: anyone with it can post there."
        >
          <Input
            autoFocus
            required
            type="password"
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-[13px]"
            value={slackForm?.webhookUrl ?? ''}
            onChange={(e) => setSlackForm({ ...slackForm!, webhookUrl: e.target.value })}
            placeholder="https://hooks.slack.com/services/…"
          />
        </Field>
        <Label className="flex items-center gap-2 font-normal">
          <Checkbox checked={slackForm?.notifyOnPass ?? false} onCheckedChange={(c) => setSlackForm({ ...slackForm!, notifyOnPass: c === true })} />
          Also post a short summary when every test passes
        </Label>
        {slackForm?.suite.slack && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="self-start text-muted-foreground"
            disabled={turningOffSlack}
            onClick={async () => {
              setTurningOffSlack(true)
              try {
                await act(() => api.invoke('suites:slack', { suiteId: slackForm.suite.id, slack: null }))
              } finally {
                setTurningOffSlack(false)
              }
              setSlackForm(null)
            }}
          >
            Turn off Slack alerts
          </Button>
        )}
      </FormDialog>
      <FormDialog
        open={newGroup !== null}
        onOpenChange={(o) => !o && setNewGroup(null)}
        title="New group"
        description="Groups sort a suite’s tests, such as “Eggs” in “Farm House”."
        submit="Create group"
        canSubmit={!!newGroup?.name.trim()}
        onSubmit={async () => {
          await api.invoke('groups:create', { suiteId: newGroup!.suiteId, name: newGroup!.name })
          setNewGroup(null)
          await onChange()
        }}
      >
        <Field label="Group name">
          <Input autoFocus required value={newGroup?.name ?? ''} onChange={(e) => setNewGroup({ ...newGroup!, name: e.target.value })} placeholder="Eggs" />
        </Field>
      </FormDialog>
      <FormDialog
        open={envForm !== null}
        onOpenChange={(o) => !o && setEnvForm(null)}
        title={envForm?.env ? 'Edit environment' : 'New environment'}
        description="On replay, pages of the site a test was recorded on open at this address instead. Other sites stay as recorded."
        submit={envForm?.env ? 'Save environment' : 'Add environment'}
        canSubmit={!!envForm?.name.trim() && !!envForm.baseUrl.trim()}
        onSubmit={async () => {
          const f = envForm!
          if (f.env) await api.invoke('environments:update', { suiteId: f.suiteId, id: f.env.id, name: f.name, baseUrl: f.baseUrl })
          else {
            const created = await api.invoke<TestEnvironment>('environments:create', { suiteId: f.suiteId, name: f.name, baseUrl: f.baseUrl })
            setEnvChoice((prev) => ({ ...prev, [f.suiteId]: created.id }))
            setShowEnvs((prev) => ({ ...prev, [f.suiteId]: true }))
          }
          setEnvForm(null)
          await onChange()
        }}
      >
        <Field label="Environment name">
          <Input autoFocus required value={envForm?.name ?? ''} onChange={(e) => setEnvForm({ ...envForm!, name: e.target.value })} placeholder="Staging" />
        </Field>
        <Field label="Address">
          <Input
            required
            className="font-mono text-[13px]"
            value={envForm?.baseUrl ?? ''}
            onChange={(e) => setEnvForm({ ...envForm!, baseUrl: e.target.value })}
            placeholder="https://staging.farm.example"
          />
        </Field>
      </FormDialog>
      <FormDialog
        open={varForm !== null}
        onOpenChange={(o) => !o && setVarForm(null)}
        title={varForm?.variable ? 'Edit variable' : 'New variable'}
        description="Typed text and checks in the suite’s tests can use it as {{name}}. A replay takes its value for the environment it runs against."
        submit={varForm?.variable ? 'Save variable' : 'Add variable'}
        canSubmit={!!varForm?.name.trim()}
        onSubmit={async () => {
          const f = varForm!
          const req = { suiteId: f.suiteId, name: f.name, value: f.value, byEnv: f.byEnv }
          if (f.variable) await api.invoke('variables:update', { ...req, id: f.variable.id })
          else {
            await api.invoke('variables:create', req)
            setShowVars((prev) => ({ ...prev, [f.suiteId]: true }))
          }
          setVarForm(null)
          await onChange()
        }}
      >
        <Field label="Name">
          <Input
            autoFocus
            required
            className="font-mono text-[13px]"
            value={varForm?.name ?? ''}
            onChange={(e) => setVarForm({ ...varForm!, name: e.target.value })}
            placeholder="email"
          />
          {varForm?.variable && varForm.name.trim() !== varForm.variable.name && (
            <p className="text-xs text-muted-foreground">Steps that use {`{{${varForm.variable.name}}}`} won’t find it after the rename. Edit them to use the new name.</p>
          )}
        </Field>
        <Field label="Value on the recorded site">
          <Input value={varForm?.value ?? ''} onChange={(e) => setVarForm({ ...varForm!, value: e.target.value })} placeholder="qa@farm.example" />
        </Field>
        {(suites.find((x) => x.id === varForm?.suiteId)?.environments ?? []).map((env) => (
          <Field key={env.id} label={`Value on ${env.name}`}>
            <Input
              value={varForm?.byEnv[env.id] ?? ''}
              onChange={(e) => setVarForm({ ...varForm!, byEnv: { ...varForm!.byEnv, [env.id]: e.target.value } })}
              placeholder="Same as the recorded site"
            />
          </Field>
        ))}
      </FormDialog>
      <FormDialog
        open={tagging !== null}
        onOpenChange={(o) => !o && setTagging(null)}
        title={`Tags of “${tagging?.name ?? ''}”`}
        description="Separate tags with commas, such as smoke, checkout. Leave it empty to remove them."
        returnFocus={menuTrigger.current}
        submit="Save tags"
        canSubmit
        onSubmit={async () => {
          await api.invoke('tests:tags', { id: tagging!.id, tags: tagging!.text.split(',') })
          setTagging(null)
          await onChange()
        }}
      >
        <Field label="Tags">
          <Input autoFocus value={tagging?.text ?? ''} onChange={(e) => setTagging({ ...tagging!, text: e.target.value })} placeholder="smoke, checkout" />
        </Field>
        {allTags.length > 0 && <p className="text-xs text-muted-foreground">In use: {allTags.join(', ')}</p>}
      </FormDialog>
      <FormDialog
        open={renaming !== null}
        onOpenChange={(o) => !o && setRenaming(null)}
        title="Rename test"
        returnFocus={menuTrigger.current}
        submit="Save"
        canSubmit={!!renaming?.name.trim()}
        onSubmit={async () => {
          await api.invoke('tests:rename', { id: renaming!.id, name: renaming!.name })
          setRenaming(null)
          await onChange()
        }}
      >
        <Field label="Test name">
          <Input autoFocus required value={renaming?.name ?? ''} onChange={(e) => setRenaming({ ...renaming!, name: e.target.value })} />
        </Field>
      </FormDialog>
    </div>
  )
}

/** Picks where a suite's tests run, runs them (all, or a group's), and manages the suite's environments. */
function SuiteRunBar(props: {
  suite: TestSuite
  testCount: number
  envId: string
  onPickEnv: (id: string) => void
  /** Tests at once. */
  parallel: number
  onPickParallel: (n: number) => void
  busy: boolean
  run: SuiteRun | null
  /** `of` names the suite when a group page shows the whole suite's result. */
  result?: SuiteResult & { of?: string }
  onRun: () => void
  onStop: () => void
  showEnvs: boolean
  onToggleEnvs: () => void
  runLabel: string
  /** A run of this suite its schedule started, while it runs. */
  scheduled: SuiteRunState | null
  onStopScheduled: () => void
  /** Sets or removes the suite's schedule, on the suite's page. */
  schedule?: { onEdit: () => void; onRemove: () => void }
  /** On a group page, runs the whole suite. */
  runAll?: { label: string; count: number; onRun: () => void }
  onAddEnv: () => void
  onEditEnv: (env: TestEnvironment) => void
  onDeleteEnv: (env: TestEnvironment) => void
  onRetryChange: (on: boolean) => void
  showVars: boolean
  onToggleVars: () => void
  onAddVar: () => void
  onEditVar: (v: SuiteVariable) => void
  onDeleteVar: (v: SuiteVariable) => void
}) {
  const envs = props.suite.environments ?? []
  const vars = props.suite.variables ?? []
  const r = props.result
  const pickId = `run-against-${props.suite.id}`
  const parallelId = `parallel-${props.suite.id}`
  const run = props.run
  const current = props.suite.schedule
  /** The schedule, with the environment it runs against. */
  const scheduleText = (s: SuiteSchedule): string => {
    const env = envs.find((e) => e.id === s.environmentId)
    return `${describeSchedule(s)}${env ? ` on ${env.name}` : ''}`
  }
  return (
    <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        {envs.length > 0 && (
          <div className="flex items-center gap-2">
            <Label htmlFor={pickId} className="text-[13px] font-semibold">
              Run against
            </Label>
            <Select value={props.envId} disabled={props.busy} onValueChange={props.onPickEnv}>
              <SelectTrigger id={pickId} size="sm" className="min-w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={RECORDED}>Recorded site</SelectItem>
                {envs.map((e) => (
                  <SelectItem key={e.id} value={e.id} title={e.baseUrl}>
                    {e.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="flex items-center gap-2">
          <Label htmlFor={parallelId} className="text-[13px] font-semibold">
            Tests at once
          </Label>
          <Select value={String(props.parallel)} disabled={props.busy} onValueChange={(v) => props.onPickParallel(Number(v))}>
            <SelectTrigger id={parallelId} size="sm" title="Each test runs in its own headless browser. In-app browser tests run one at a time. Tests run at once shouldn’t depend on each other’s data.">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Array.from({ length: MAX_PARALLEL }, (_, i) => i + 1).map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button id={`envs-${props.suite.id}`} variant="ghost" size="sm" aria-expanded={envs.length ? props.showEnvs : undefined} onClick={envs.length ? props.onToggleEnvs : props.onAddEnv}>
          <Globe />
          {envs.length ? `Environments (${envs.length})` : 'Add environment'}
        </Button>
        <Button id={`vars-${props.suite.id}`} variant="ghost" size="sm" aria-expanded={vars.length ? props.showVars : undefined} onClick={vars.length ? props.onToggleVars : props.onAddVar}>
          <Braces />
          {vars.length ? `Variables (${vars.length})` : 'Add variable'}
        </Button>
        <Label
          className="text-[13px] font-normal"
          title="For flaky pages: a step that fails is tried once more before the replay fails; a check waits for its text a second time, but unwanted text that showed fails at once. Applies to every test in the suite."
        >
          <Checkbox checked={props.suite.retryFailedSteps === true} disabled={props.busy} onCheckedChange={(c) => props.onRetryChange(c === true)} />
          Retry failed steps once
        </Label>
        {props.schedule && (
          <div className="flex items-center">
            <Button
              variant="ghost"
              size="sm"
              onClick={props.schedule.onEdit}
              aria-label={current ? `Edit schedule: ${scheduleText(current)}` : undefined}
              title="Run the suite by itself at a time of day while Retora is open"
            >
              <CalendarClock />
              {current ? scheduleText(current) : 'Schedule'}
            </Button>
            {current && (
              <Button variant="ghost" size="icon-xs" aria-label="Remove schedule" title="Remove schedule" onClick={props.schedule.onRemove}>
                <X />
              </Button>
            )}
          </div>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {props.scheduled ? (
            <>
              <span className="text-muted-foreground" aria-live="polite">
                Scheduled run: {props.scheduled.total ? `${props.scheduled.done} of ${props.scheduled.total} done…` : 'starting…'}
              </span>
              <Button variant="outline" size="sm" onClick={props.onStopScheduled}>
                {props.scheduled.atOnce === 1 ? 'Stop after this test' : 'Stop after these tests'}
              </Button>
            </>
          ) : run ? (
            <>
              <span className="text-muted-foreground" aria-live="polite">
                {run.atOnce === 1
                  ? `Running test ${run.started} of ${run.total}…`
                  : `${run.started - run.done} running · ${run.done} of ${run.total} done…`}
              </span>
              <Button variant="outline" size="sm" onClick={props.onStop}>
                {run.atOnce === 1 ? 'Stop after this test' : 'Stop after these tests'}
              </Button>
            </>
          ) : (
            <>
              {r && (
                <Badge variant={r.passed === r.total && !r.stopped ? 'success' : 'danger'} role="status">
                  {r.passed} of {r.total} passed{r.of ? ` in ${r.of}` : ''}{r.env ? ` on ${r.env}` : ''}
                  {r.stopped ? ' · stopped' : ''}
                </Badge>
              )}
              {props.runAll && (
                <Button variant="outline" size="sm" disabled={props.busy || props.runAll.count === 0} onClick={props.runAll.onRun}>
                  {props.runAll.label}
                </Button>
              )}
              <Button size="sm" disabled={props.busy || props.testCount === 0} onClick={props.onRun}>
                <Play />
                {props.runLabel}
              </Button>
            </>
          )}
        </div>
      </div>
      {props.showEnvs && envs.length > 0 && (
        <div className="border-t bg-muted px-4 py-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Pages of the recorded site open at an environment’s address instead. Other sites stay as recorded.</p>
            <Button variant="outline" size="xs" onClick={props.onAddEnv}>
              <Plus />
              Add environment
            </Button>
          </div>
          <ul className="flex flex-col gap-1.5" aria-label={`Environments of ${props.suite.name}`}>
            {envs.map((e) => (
              <li key={e.id} className="flex items-center gap-3 rounded-lg border bg-card px-3 py-1.5">
                <span className="font-semibold">{e.name}</span>
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{e.baseUrl}</code>
                <Button variant="ghost" size="icon-xs" aria-label={`Edit environment ${e.name}`} onClick={() => props.onEditEnv(e)}>
                  <Pencil />
                </Button>
                <Button variant="ghost" size="icon-xs" aria-label={`Delete environment ${e.name}`} disabled={props.busy} onClick={() => props.onDeleteEnv(e)}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {props.showVars && vars.length > 0 && (
        <div className="border-t bg-muted px-4 py-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Typed text and checks can use a variable as {'{{name}}'}, with its value for the environment a replay runs against.</p>
            <Button variant="outline" size="xs" onClick={props.onAddVar}>
              <Plus />
              Add variable
            </Button>
          </div>
          <ul className="flex flex-col gap-1.5" aria-label={`Variables of ${props.suite.name}`}>
            {vars.map((v) => {
              const values = [v.value || '(empty)', ...envs.flatMap((e) => (v.byEnv[e.id] ? [`${e.name}: ${v.byEnv[e.id]}`] : []))].join(' · ')
              return (
                <li key={v.id} className="flex items-center gap-3 rounded-lg border bg-card px-3 py-1.5">
                  <code className="font-mono text-xs font-semibold">{`{{${v.name}}}`}</code>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={values}>
                    {values}
                  </span>
                  <Button variant="ghost" size="icon-xs" aria-label={`Edit variable ${v.name}`} onClick={() => props.onEditVar(v)}>
                    <Pencil />
                  </Button>
                  <Button variant="ghost" size="icon-xs" aria-label={`Delete variable ${v.name}`} disabled={props.busy} onClick={() => props.onDeleteVar(v)}>
                    <Trash2 />
                  </Button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}

/** Filters the list by tag and runs every test on the page with it. */
function TagBar(props: {
  tags: string[]
  tag: string | null
  onPick: (tag: string | null) => void
  /** Tests on the page with the tag. */
  count: number
  busy: boolean
  /** Whether the pick can't change now. */
  locked: boolean
  run: SuiteRun | null
  result?: SuiteResult
  onRun: () => void
  onStop: () => void
  /** Whether a search narrows the list, while Run tagged still runs every test with the tag. */
  searching: boolean
}) {
  const r = props.result
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3 shadow-xs">
      <div className="flex items-center gap-2">
        <Label htmlFor="tag-filter" className="text-[13px] font-semibold">
          <Tag className="size-4 text-muted-foreground" aria-hidden />
          Tag
        </Label>
        <Select value={props.tag ?? ANY_TAG} disabled={props.locked} onValueChange={(v) => props.onPick(v === ANY_TAG ? null : v)}>
          <SelectTrigger id="tag-filter" size="sm" className="min-w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY_TAG}>Any or none</SelectItem>
            {props.tags.map((t) => (
              <SelectItem key={t} value={t}>
                {t}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {props.tag !== null && (
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {props.run ? (
            <>
              <span className="text-muted-foreground" aria-live="polite">
                {props.run.atOnce === 1
                  ? `Running test ${props.run.started} of ${props.run.total}…`
                  : `${props.run.started - props.run.done} running · ${props.run.done} of ${props.run.total} done…`}
              </span>
              <Button variant="outline" size="sm" onClick={props.onStop}>
                {props.run.atOnce === 1 ? 'Stop after this test' : 'Stop after these tests'}
              </Button>
            </>
          ) : (
            <>
              {r && (
                <Badge variant={r.passed === r.total && !r.stopped ? 'success' : 'danger'} role="status">
                  {r.passed} of {r.total} tagged “{props.tag}” passed{r.env ? ` on ${r.env}` : ''}
                  {r.stopped ? ' · stopped' : ''}
                </Badge>
              )}
              <Button size="sm" disabled={props.busy || props.count === 0} title={`Replay the ${plural(props.count, 'test')} here tagged “${props.tag}”`} onClick={props.onRun}>
                <Play />
                {/* While a search hides some, says it runs them all. */}
                {props.searching && props.count > 1 ? `Run all ${props.count} tagged` : 'Run tagged'}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
