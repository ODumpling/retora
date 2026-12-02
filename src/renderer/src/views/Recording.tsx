import { screenLabel } from '../../../shared/screens'
import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { ArrowLeft, ArrowRight, ArrowLeftRight, Check, CircleAlert, Database, FileText, Link, ScanLine, X } from 'lucide-react'
import {
  comparedUrl,
  fillTemplate,
  isStateMatch,
  linkValues,
  nextName,
  NO_ATTRIBUTE,
  NOT_FOUND,
  PAGE,
  PAGE_URL,
  resultText,
  suiteValues,
  textMatches,
  unknownNamesText
} from '../../../shared/checks'
import { queryResultText, queryVerb } from '../../../shared/queries'
import {
  describeRequest,
  isCriterion,
  isUnmet,
  isValidStatus,
  isValidUrlPattern,
  judgeRequest,
  METHODS,
  normalizeMethod,
  normalizeUrlPattern,
  patternFor,
  requestResultText,
  type Criterion
} from '../../../shared/requests'
import { announceStep, describeStep, frameName, usesTabs } from '../../../shared/steps'
import { clipRegion, percent, regionCount, SHOT_THRESHOLD, shotResultText } from '../../../shared/screenshots'
import { RegionEditor } from '@/components/RegionEditor'
import type {
  CheckMatch,
  NewCheckStep,
  PickedElement,
  RecentRequests,
  RecordFinishResult,
  RecordStartRequest,
  SeenRequest,
  SavedStateSummary,
  ShotPreview,
  ShotRegion,
  StateMatch,
  Step,
  SuiteVariable,
  TestSuite,
  TextMatch
} from '../../../shared/types'
import { api, browserLabel, errorText, findPlace, placePath, plural } from '@/lib/app'
import { cn } from '@/lib/utils'
import { ErrorText, Field, StepTag, Tokens } from '@/components/common'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'

type CheckStep = Extract<Step, { type: 'check' }>

/** What a check looks at, as picked in the form; visibility and enabled each cover two matches. A screenshot check compares a picture. */
type CheckKind = 'text' | 'visibility' | 'enabled' | 'attribute' | 'count' | 'screenshot'

const checkKind = (m: CheckMatch): CheckKind =>
  m === 'visible' || m === 'hidden' ? 'visibility' : m === 'enabled' || m === 'disabled' ? 'enabled' : m === 'attribute' || m === 'count' ? m : 'text'

/** What a check expects, before its expected text (if it has any). */
function expectedLabel(s: CheckStep): string {
  switch (s.match) {
    case 'excludes':
      return 'Doesn’t contain'
    case 'equals':
      return 'Is exactly'
    case 'contains':
      return 'Contains'
    case 'attribute':
      return `${s.attribute} is`
    case 'count':
      return `${s.expected} element${s.expected === '1' ? '' : 's'}`
    case 'hidden':
      return 'Hidden or gone'
    default:
      return s.match[0].toUpperCase() + s.match.slice(1)
  }
}

/** What the page showed for a check. */
function observedLabel(match: CheckMatch, actual: string): string {
  if (actual === NOT_FOUND) return 'Not found'
  if (match === 'attribute' && actual === NO_ATTRIBUTE) return 'No such attribute'
  if (match === 'count') return `${actual} element${actual === '1' ? '' : 's'}`
  if (isStateMatch(match) && match !== 'attribute') return actual ? actual[0].toUpperCase() + actual.slice(1) : 'Unreadable'
  return `“${actual}”`
}

/** Whether a state check is met now, in the form's words. */
function probeText(match: StateMatch, probe: { ok: boolean; actual: string } | null, error: string, expected: string, attribute: string): string {
  if (error) return error
  if (!probe) return 'Reading the page…'
  if (probe.ok) return `Matches the page now: ${resultText(match, { ok: true, expected, actual: probe.actual }, { attribute }).replace(/^\w/, (c) => c.toLowerCase())}.`
  return `Doesn’t match the page now: ${resultText(match, { ok: false, expected, actual: probe.actual }, { attribute }).replace(/^Expected/, 'expected')}. Add it anyway to record a failed criterion.`
}

export function RecordingView(props: {
  session: RecordStartRequest
  suites: TestSuite[]
  steps: Step[]
  setSteps: Dispatch<SetStateAction<Step[]>>
  browserClosed: boolean
  paused: boolean
  setPaused: (paused: boolean) => void
  onDiscarded: () => void
  onFinished: (r: RecordFinishResult) => void
}) {
  const { session, steps, browserClosed, paused, setPaused } = props
  const [judging, setJudging] = useState(false)
  /** Judging paused the recording, so going back resumes it. False if the user had paused it themselves. */
  const [pausedForJudge, setPausedForJudge] = useState(false)
  /** The QA note as typed, kept when going back to the recording. Null until edited. */
  const [qaDraft, setQaDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const place = session.place && findPlace(props.suites, session.place)
  const status = browserClosed ? 'closed' : paused ? 'paused' : 'recording'

  const header = (
    <header className="flex flex-wrap items-start justify-between gap-4 border-b bg-card px-7 py-4">
      <div className="min-w-0">
        <div className="mb-1 flex flex-wrap items-center gap-2.5">
          <Badge variant={status === 'recording' ? 'danger' : status === 'paused' ? 'warning' : 'muted'} className="gap-1.5 px-2.5 py-1">
            <span className={cn('size-1.5 rounded-full bg-current', status === 'recording' && 'rec-dot')} aria-hidden />
            {status === 'recording' ? 'Recording' : status === 'paused' ? 'Paused' : 'Browser closed'}
          </Badge>
          <h1 className="text-[17px] font-bold">{session.name}</h1>
          {place && (
            <Badge variant="muted" className="sub">
              {placePath(place)}
            </Badge>
          )}
        </div>
        <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          <span>{browserLabel(session.browser)}</span>·
          {session.screen && (
            <>
              <span>Screen: {screenLabel(session.screen)}</span>·
            </>
          )}
          <span>Network requests: {session.capture.network ? 'on' : 'off'}</span>·
          <span>Database snapshot: {session.capture.database ? 'on' : 'off'}</span>
          {session.startState && (
            <>
              ·<span>Started from: {session.startState}</span>
            </>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!browserClosed && !judging && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            title={paused ? 'Record your actions again' : 'Stop recording your actions for now, say to set something up the test shouldn’t repeat'}
            onClick={() =>
              run(async () => {
                await api.invoke(paused ? 'record:resume' : 'record:pause')
                setPaused(!paused)
              })
            }
          >
            {paused ? 'Resume recording' : 'Pause recording'}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await api.invoke('record:cancel')
              props.onDiscarded()
            })
          }
        >
          Discard
        </Button>
        {!judging && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              run(async () => {
                // What the user does while judging, like opening a tab to look, isn't part of the test. Pausing also ends a pick.
                const pause = !browserClosed && !paused
                if (pause) {
                  await api.invoke('record:pause')
                  setPaused(true)
                }
                setPausedForJudge(pause)
                setJudging(true)
              })
            }
          >
            Finish and judge
            <ArrowRight />
          </Button>
        )}
      </div>
    </header>
  )

  return (
    <section aria-label="Recording">
      <StepAnnouncer steps={steps} />
      {header}
      {browserClosed ? (
        <Banner tone="muted">The browser was closed. You can still mark the result.</Banner>
      ) : judging && pausedForJudge ? (
        <Banner tone="warning">
          <span>
            Paused while you judge. What you do in the browser isn’t added to the test. If you go back to recording from another page, the test goes
            straight there on replay.
          </span>
        </Banner>
      ) : paused ? (
        <Banner tone="warning">
          <span>
            Paused. What you do in the browser isn’t recorded until you resume. If you move to another page while paused, the test goes straight
            there on replay.
          </span>
        </Banner>
      ) : null}
      <div className="mx-auto max-w-[1160px] px-7 pt-6 pb-12">
        <ErrorText>{error}</ErrorText>
        {judging ? (
          <Judge
            qaDraft={qaDraft}
            setQaDraft={setQaDraft}
            session={session}
            steps={steps}
            onBack={() =>
              run(async () => {
                if (pausedForJudge && !browserClosed) {
                  await api.invoke('record:resume')
                  setPaused(false)
                }
                setPausedForJudge(false)
                setJudging(false)
              })
            }
            busy={busy}
            onFinish={(req) =>
              run(async () => {
                props.onFinished(await api.invoke<RecordFinishResult>('record:finish', req))
              })
            }
          />
        ) : (
          <div className="grid items-start gap-5 @3xl:grid-cols-[minmax(0,1fr)_320px]">
            <StepsCard title="Recorded steps" steps={steps} note="Live from the browser">
              {(s, i) =>
                i > 0 &&
                (s.type === 'capture' || isCriterion(s) || i === steps.length - 1) && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={busy}
                    aria-label={`Remove step ${i + 1}`}
                    title={s.type === 'capture' || isCriterion(s) ? 'Remove' : 'Removes the step from the test. The browser stays where it is.'}
                    onClick={() =>
                      run(async () => {
                        await api.invoke('record:remove-step', i)
                        props.setSteps((prev) => prev.filter((_, j) => j !== i))
                      })
                    }
                  >
                    <X />
                  </Button>
                )
              }
            </StepsCard>
            <div className="flex flex-col gap-4">
              <CapturedValues steps={steps} />
              <CheckTools
                steps={steps}
                variables={place?.suite.variables}
                database={!!session.capture.database}
                disabled={busy || browserClosed || paused}
                onError={setError}
              />
              <SaveState disabled={busy || browserClosed} />
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

/** Tells screen readers about each newly recorded step, and only that step. Removing a step says nothing. */
function StepAnnouncer({ steps }: { steps: Step[] }) {
  const [text, setText] = useState('')
  const seen = useRef(steps.length)
  useEffect(() => {
    if (steps.length > seen.current) setText(announceStep(steps.length, steps[steps.length - 1], usesTabs(steps)))
    // Cleared silently, so the same step recorded again still changes the text and is heard.
    else if (steps.length < seen.current) setText('')
    seen.current = steps.length
  }, [steps])
  return (
    <p className="step-announcer sr-only" role="status">
      {text}
    </p>
  )
}

function Banner({ tone, children }: { tone: 'warning' | 'muted'; children: ReactNode }) {
  return (
    <div
      className={cn(
        'flex items-center gap-3 border-b px-7 py-2.5 text-[13px]',
        tone === 'warning' ? 'border-warning-border bg-warning-soft text-warning' : 'bg-secondary text-muted-foreground'
      )}
      role="status"
    >
      {children}
    </div>
  )
}

export function Panel({ title, aside, className, children }: { title: ReactNode; aside?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div className={cn('overflow-hidden rounded-xl border bg-card shadow-xs', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted px-4 py-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {aside && <span className="text-xs text-muted-foreground">{aside}</span>}
      </div>
      {children}
    </div>
  )
}

/** The run's steps, numbered, with how each check went. */
function StepsCard(props: { title: string; steps: Step[]; note?: string; children?: (s: Step, i: number) => ReactNode }) {
  return (
    <Panel
      title={
        <>
          {props.title} <span className="font-medium text-muted-foreground">({props.steps.length})</span>
        </>
      }
      aside={props.note}
    >
      <ol className="steps max-h-[60vh] overflow-auto">
        {props.steps.length === 0 && <li className="px-4 py-4 text-muted-foreground">Waiting for your first action…</li>}
        {props.steps.map((s, i) => (
          <li
            key={i}
            className={cn(
              'flex items-start gap-3 border-t px-4 py-2.5 first:border-t-0',
              isCriterion(s) && s.result && (s.result.ok ? 'met' : 'unmet bg-danger-soft')
            )}
          >
            <span className="w-5 shrink-0 pt-0.5 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
            <StepTag step={s} />
            <div className="min-w-0 flex-1 pt-px">
              <span className="desc font-mono text-[12.5px] [overflow-wrap:anywhere]">
                <Tokens text={describeStep(s, usesTabs(props.steps))} />
              </span>
              {isCriterion(s) && s.result && (
                <span className={cn('block text-[12.5px]', s.result.ok ? 'ok text-success' : 'error text-destructive')}>
                  {s.result.ok ? 'Met' : 'Not met'}: {criterionText(s)}
                </span>
              )}
            </div>
            {props.children?.(s, i)}
          </li>
        ))}
      </ol>
    </Panel>
  )
}

/** How a check, network check or database check went, in one line. */
function criterionText(s: Criterion): string {
  if (!s.result) return ''
  if (s.type === 'check') return resultText(s.match, s.result, s)
  if (s.type === 'screenshot') return s.result.ok && s.result.diff === 0 ? 'Baseline picture taken' : shotResultText(s.result, s)
  return s.type === 'query' ? queryResultText(s.match, s.result) : requestResultText(s, s.result)
}

function capturedVars(steps: Step[]): Record<string, string> {
  const v: Record<string, string> = {}
  for (const s of steps) if (s.type === 'capture') v[s.name] = s.value
  return v
}

function CapturedValues({ steps }: { steps: Step[] }) {
  const vars = Object.entries(capturedVars(steps))
  return (
    <div className="rounded-xl border bg-card p-4 shadow-xs">
      <h3 className="text-sm font-semibold">Captured values</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">Read again from the page on replay, so checks follow the data.</p>
      {vars.length ? (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="Captured values">
          {vars.map(([name, value]) => (
            <li key={name} className="rounded-full border border-capture-border bg-capture-soft px-2.5 py-0.5 font-mono text-xs">
              <span className="font-semibold text-capture">{`{{${name}}}`}</span> = {value}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">None yet.</p>
      )}
    </div>
  )
}

/** A URL without its origin, such as /orders/42?tab=items; other addresses as they are. */
function urlPath(href: string): string {
  try {
    const u = new URL(href)
    return /^https?:$/.test(u.protocol) ? comparedUrl(href, '/') : href
  } catch {
    return href
  }
}

/**
 * Saves the browser's cookies and storage under a name, such as after signing in, so tests can start
 * from it. Works paused too, so signing in needn't be part of the test.
 */
function SaveState({ disabled }: { disabled: boolean }) {
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<SavedStateSummary | null>(null)
  const [error, setError] = useState('')
  const save = async (): Promise<void> => {
    if (disabled || saving || !name.trim()) return // Enter in the field submits even while saving
    setSaving(true)
    setError('')
    setSaved(null)
    try {
      setSaved(await api.invoke<SavedStateSummary>('record:save-state', name))
      setName('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="rounded-xl border bg-card p-4 shadow-xs" onSubmit={(e) => (e.preventDefault(), void save())}>
      <h3 className="text-sm font-semibold">Save browser state</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Keep the cookies and local storage, such as after signing in, so tests can start from them instead of signing in each time.
      </p>
      <div className="mt-3 flex gap-2">
        <Input
          aria-label="Save the state as"
          className="h-8"
          value={name}
          disabled={disabled}
          onChange={(e) => setName(e.target.value)}
          placeholder="Signed in as admin"
        />
        <Button type="submit" variant="outline" size="sm" disabled={disabled || saving || !name.trim()}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
      <p className="mt-2 text-xs text-success empty:hidden" role="status">
        {saved && `Saved “${saved.name}” for ${saved.origin}.`}
      </p>
      <ErrorText>{error}</ErrorText>
    </form>
  )
}

/**
 * Lets the user pick an element in the recorded page to capture as a value or check, or check the page's text,
 * its URL, a request, or (with a database connection) what a query returns.
 */
function CheckTools({
  steps,
  variables,
  database,
  disabled,
  onError
}: {
  steps: Step[]
  /** The variables of the suite the test saves into. */
  variables: SuiteVariable[] | undefined
  database: boolean
  disabled: boolean
  onError: (e: string) => void
}) {
  const [picking, setPicking] = useState<'capture' | 'check' | null>(null)
  const [picked, setPicked] = useState<{ mode: 'capture' | 'check'; el: PickedElement } | null>(null)
  const [name, setName] = useState('')
  const [expected, setExpected] = useState('')
  const [match, setMatch] = useState<CheckMatch>('contains')
  /** For a state check: the attribute it reads, and the selector (a count check may widen it). */
  const [attribute, setAttribute] = useState('')
  const [selector, setSelector] = useState('')
  /** How the state check stands on the page now; null while it's being read. */
  const [probe, setProbe] = useState<{ ok: boolean; actual: string } | null>(null)
  const [probeError, setProbeError] = useState('')
  /** A screenshot check is being set up, with the picture taken for it, and the percentage of pixels it lets differ as typed. */
  const [screenshot, setScreenshot] = useState(false)
  const [shot, setShot] = useState<ShotPreview | null>(null)
  const [shooting, setShooting] = useState(false)
  /** Counts pictures asked for, so one that arrives after another element was picked is dropped. */
  const shotRequest = useRef(0)
  const [allowed, setAllowed] = useState(String(SHOT_THRESHOLD * 100))
  /** Regions drawn on the picture for the check to ignore, in its pixels. */
  const [ignore, setIgnore] = useState<ShotRegion[]>([])
  const [saving, setSaving] = useState(false)
  /** The network check being written, with the requests made since the last action to pick from. */
  const [requestForm, setRequestForm] = useState<RecentRequests | null>(null)
  /** The database check form is open. */
  const [queryForm, setQueryForm] = useState(false)
  const expectedRef = useRef<HTMLInputElement>(null)
  const captured = useMemo(() => capturedVars(steps), [steps])
  /** What checks can use: the suite's variables, and captured values, which replace them. */
  // The suite's variables at their values on the recorded site.
  const vars = useMemo(() => ({ ...suiteValues(variables), ...captured }), [variables, captured])

  // Reads a state check from the page as it's set up, so the form says whether it's met now.
  const stateCheck = picked?.mode === 'check' && !screenshot && isStateMatch(match)
  // Read in the tab, and the iframe, the element was picked in.
  const pickedTab = picked?.el.tab
  const pickedFrame = picked?.el.frame
  useEffect(() => {
    setProbe(null)
    setProbeError('')
    // Nothing to read until there's a selector, and for an attribute check, an attribute to read.
    if (!stateCheck || !selector.trim() || (match === 'attribute' && !attribute.trim())) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    // Read again every second while the form is open, so the check is judged against the page as it is
    // when it's added; a page mid-load can't be read, and is read again too.
    const read = (): void => {
      api
        .invoke<{ ok: boolean; actual: string }>('record:probe', { selector, frame: pickedFrame, match, attribute: attribute.trim(), expected, tab: pickedTab })
        .then((r) => {
          if (!live) return
          setProbeError('')
          setProbe((p) => (p?.ok === r.ok && p.actual === r.actual ? p : r))
          timer = setTimeout(read, 1000)
        })
        .catch((err) => {
          if (!live) return
          setProbeError(errorText(err))
          timer = setTimeout(read, 1000)
        })
    }
    timer = setTimeout(read, 250)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [stateCheck, selector, match, attribute, expected, pickedTab, pickedFrame])

  /** Forgets the screenshot check being set up, for a newly picked element. */
  const resetShot = (): void => {
    shotRequest.current++ // a picture still being taken is of the element picked before
    setScreenshot(false)
    setShot(null)
    setShooting(false)
    setAllowed(String(SHOT_THRESHOLD * 100))
    setIgnore([])
  }

  /**
   * Takes the picture a screenshot check compares with, the first time it's chosen for the picked element, or again
   * with `retake` (say, once more steps were recorded).
   */
  const takeShot = async (el: PickedElement, retake = false): Promise<void> => {
    if (shot && !retake) return
    const request = ++shotRequest.current
    onError('')
    setShooting(true)
    try {
      const { selector, frame, fallbacks, rect, tab } = el
      const taken = await api.invoke<ShotPreview>('record:screenshot', { selector, frame, fallbacks, rect, tab })
      if (request !== shotRequest.current) return
      setShot(taken)
      // A picture taken again keeps the regions drawn on the one before, as far as they're on it.
      setIgnore((drawn) => drawn.flatMap((r) => clipRegion(r, taken) ?? []))
    } catch (err) {
      if (request !== shotRequest.current) return
      onError(errorText(err))
      if (!retake) setScreenshot(false)
    } finally {
      if (request === shotRequest.current) setShooting(false)
    }
  }

  const switchKind = (kind: CheckKind): void => {
    if (!picked) return
    setScreenshot(kind === 'screenshot')
    if (kind === 'screenshot') return void takeShot(picked.el)
    setSelector(picked.el.selector)
    if (kind === 'text') {
      setMatch('contains')
      setExpected(linkValues(picked.el.text, captured))
    } else if (kind === 'attribute') {
      const attrs = Object.entries(picked.el.attributes ?? {})
      const [name, value] = attrs.find(([n]) => n !== 'class' && n !== 'style') ?? attrs[0] ?? ['', '']
      setMatch('attribute')
      setAttribute(name)
      setExpected(linkValues(value, captured))
    } else {
      setMatch(kind === 'visibility' ? 'visible' : kind)
      setExpected(kind === 'count' ? '1' : '')
    }
  }

  const pick = async (mode: 'capture' | 'check'): Promise<void> => {
    onError('')
    setPicked(null)
    setPicking(mode)
    try {
      const el = await api.invoke<PickedElement | null>('record:pick', mode)
      if (!el) return
      resetShot()
      if (mode === 'capture') setName(nextName(Object.keys(vars)))
      else {
        setExpected(linkValues(el.text, captured))
        setMatch('contains')
        setSelector(el.selector)
      }
      setPicked({ mode, el })
    } catch (err) {
      onError(errorText(err))
    } finally {
      setPicking(null)
    }
  }

  const save = async (): Promise<void> => {
    if (!picked) return
    const { text, rect, fallbacks, tab, frame } = picked.el
    if (picked.mode === 'check' && screenshot && !shot) return
    const step: NewCheckStep =
      picked.mode === 'capture'
        ? { type: 'capture', selector: picked.el.selector, frame, name, value: text, rect, fallbacks, tab }
        : screenshot && shot
          ? { type: 'screenshot', shot: shot.shot, threshold: Number(allowed) / 100, ...(ignore.length ? { ignore } : {}) }
          : isStateMatch(match)
          ? { type: 'check', selector, frame, expected, match, attribute: match === 'attribute' ? attribute.trim() : undefined, actual: probe?.actual ?? '', rect, fallbacks, tab }
          : { type: 'check', selector: picked.el.selector, frame, expected, match, actual: text, rect, fallbacks, tab }
    setSaving(true)
    onError('')
    try {
      await api.invoke('record:add-step', step)
      setPicked(null)
    } catch (err) {
      onError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  /** A check on all of the page's text, for text that must not appear anywhere (like a login error). */
  const checkPage = async (): Promise<void> => {
    onError('')
    try {
      const el = await api.invoke<PickedElement>('record:page-text')
      resetShot()
      setExpected('')
      setMatch('excludes')
      setSelector(el.selector)
      setPicked({ mode: 'check', el })
    } catch (err) {
      onError(errorText(err))
    }
  }

  /** A check on the page's URL, such as /orders/{{orderId}}. Starts from the page's path, which any environment shares. */
  const checkUrl = async (): Promise<void> => {
    onError('')
    try {
      const el = await api.invoke<PickedElement>('record:page-url')
      resetShot()
      setExpected(linkValues(urlPath(el.text), captured))
      setMatch('contains')
      setSelector(el.selector)
      setPicked({ mode: 'check', el })
    } catch (err) {
      onError(errorText(err))
    }
  }

  const openRequestForm = async (): Promise<void> => {
    onError('')
    try {
      setRequestForm(await api.invoke<RecentRequests>('record:requests'))
    } catch (err) {
      onError(errorText(err))
    }
  }

  const insert = (token: string): void => {
    const input = expectedRef.current
    const at = input?.selectionStart ?? expected.length
    const end = input?.selectionEnd ?? at
    setExpected(expected.slice(0, at) + token + expected.slice(end))
    requestAnimationFrame(() => {
      input?.focus()
      input?.setSelectionRange(at + token.length, at + token.length)
    })
  }

  let form: ReactNode = null
  if (queryForm) {
    form = (
      <QueryCheckForm
        vars={vars}
        disabled={disabled}
        onBack={() => setQueryForm(false)}
        onAdd={async (fields) => {
          onError('')
          try {
            await api.invoke('record:add-step', { type: 'query', ...fields } satisfies NewCheckStep)
            setQueryForm(false)
          } catch (err) {
            onError(errorText(err))
          }
        }}
      />
    )
  } else if (requestForm) {
    const opened = requestForm
    form = (
      <RequestCheckForm
        recent={requestForm}
        disabled={disabled}
        onRefresh={openRequestForm}
        onBack={() => setRequestForm(null)}
        onAdd={async (fields) => {
          onError('')
          try {
            await api.invoke('record:add-step', { type: 'request', ...fields } satisfies NewCheckStep)
            // Only this form: one opened again meanwhile holds a newer draft.
            setRequestForm((open) => (open === opened ? null : open))
          } catch (err) {
            onError(errorText(err))
          }
        }}
      />
    )
  } else if (picking) {
    form = (
      <div className="flex items-center gap-3 rounded-lg border border-brand-border bg-brand-soft p-3" role="status">
        <span className="flex-1">
          {picking === 'capture' ? 'Click the value to remember' : 'Click what the page must show'} in the browser. Press Esc there to cancel.
        </span>
        <Button variant="outline" size="sm" onClick={() => api.invoke('record:pick-cancel')}>
          Cancel
        </Button>
      </div>
    )
  } else if (picked?.mode === 'capture') {
    form = (
      <form className="flex flex-col gap-3 rounded-lg border bg-muted p-3" onSubmit={(e) => (e.preventDefault(), void save())}>
        <p className="text-muted-foreground">
          Remember “<strong className="text-foreground">{picked.el.text || '(empty)'}</strong>” from <code className="font-mono text-xs">{picked.el.selector}</code>
          <InFrame frame={picked.el.frame} />{' '}
          so later checks can refer to it. On replay it is read again from the page.
        </p>
        <Field label="Name">
          <Input autoFocus required className="bg-card font-mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="price" />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setPicked(null)}>
            Back
          </Button>
          <Button type="submit" size="sm" disabled={saving || !picked.el.text}>
            Capture as {`{{${name || '…'}}}`}
          </Button>
        </div>
      </form>
    )
  } else if (picked?.mode === 'check') {
    const filled = fillTemplate(expected, vars)
    const names = Object.keys(vars)
    const whole = picked.el.selector === PAGE
    const url = picked.el.selector === PAGE_URL
    const state = !screenshot && isStateMatch(match)
    const kind: CheckKind = screenshot ? 'screenshot' : checkKind(match)
    const allowedOk = allowed.trim() !== '' && Number(allowed) >= 0 && Number(allowed) <= 100
    const matches = state
      ? probe?.ok === true
      : !filled.missing.length && expected.trim() !== '' && textMatches(url ? comparedUrl(picked.el.text, filled.text) : picked.el.text, filled.text, match as TextMatch)
    /** Why a check on the element's state can't be read yet, if it can't. */
    const unset = !state ? '' : !selector.trim() ? 'Enter a selector to count.' : match === 'attribute' && !attribute.trim() ? 'Name the attribute to check.' : ''
    const ready = screenshot ? !!shot && !shooting && allowedOk : state ? !unset && probe !== null && !filled.missing.length && (match !== 'count' || /^\d+$/.test(expected.trim())) : !!expected.trim() && !filled.missing.length
    const expectedInput = (label: string, placeholder?: string) => (
      <Field label={label}>
        <Input
          ref={expectedRef}
          autoFocus={kind === 'text'}
          required={kind === 'text' || match === 'count'}
          inputMode={match === 'count' ? 'numeric' : undefined}
          className="bg-card font-mono"
          value={expected}
          onChange={(e) => setExpected(e.target.value)}
          placeholder={placeholder}
        />
      </Field>
    )
    const select = (id: string, label: string, value: string, onChange: (v: string) => void, items: [string, string][]) => (
      <Field label={label} htmlFor={id}>
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger id={id} className="w-full bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map(([v, l]) => (
              <SelectItem key={v} value={v}>
                {l}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    )
    const attributes = Object.keys(picked.el.attributes ?? {})
    form = (
      <form className="flex flex-col gap-3 rounded-lg border bg-muted p-3" onSubmit={(e) => (e.preventDefault(), void save())}>
        {!screenshot && (
          <p className="text-muted-foreground">
            {whole ? (
              <>Checks all text on the page, wherever it appears.</>
            ) : url ? (
              <>
                The page is at <code className="font-mono text-xs [overflow-wrap:anywhere]">{picked.el.text}</code>. A path starting with / leaves out
                the site’s address, so the check holds on any environment.
              </>
            ) : (
              <>
                <code className="font-mono text-xs">{picked.el.selector}</code>
                <InFrame frame={picked.el.frame} /> shows “<strong className="text-foreground">{picked.el.text || '(empty)'}</strong>”.
              </>
            )}
          </p>
        )}
        {!url &&
          select(
            'check-kind',
            'Check',
            kind,
            (v) => switchKind(v as CheckKind),
            whole
              ? [
                  ['text', 'Text'],
                  ['screenshot', 'Screenshot']
                ]
              : [
                  ['text', 'Text'],
                  ['visibility', 'Visibility'],
                  ['enabled', 'Enabled'],
                  ['attribute', 'Attribute'],
                  ['count', 'Count'],
                  ['screenshot', 'Screenshot']
                ]
          )}
        {kind === 'screenshot' && (
          <>
            <p className="text-muted-foreground">
              Compares a picture of{' '}
              {whole ? (
                'the visible page'
              ) : (
                <>
                  <code className="font-mono text-xs">{picked.el.selector}</code>
                  <InFrame frame={picked.el.frame} />
                </>
              )}{' '}
              with this one on every replay, at the same page size. A pixel counts as different when its colour changed noticeably; anti-aliasing doesn’t count.
            </p>
            {shooting ? (
              <p className="text-muted-foreground" role="status">
                Taking the picture…
              </p>
            ) : (
              shot && (
                <RegionEditor
                  image={shot.image}
                  width={shot.width}
                  height={shot.height}
                  alt={`Baseline picture of ${whole ? 'the page' : picked.el.selector}`}
                  regions={ignore}
                  onChange={setIgnore}
                  disabled={saving}
                />
              )
            )}
            <Button type="button" variant="outline" size="xs" className="self-start" disabled={shooting} onClick={() => void takeShot(picked.el, true)}>
              Take the picture again
            </Button>
            <Field label="Pixels allowed to differ (%)" hint="More than this fails the check. A change in size always fails it.">
              <Input type="number" min={0} max={100} step="any" required className="w-28 bg-card" value={allowed} onChange={(e) => setAllowed(e.target.value)} />
            </Field>
          </>
        )}
        {kind === 'text' && (
          <>
            {expectedInput(
              url
                ? match === 'equals'
                  ? 'URL must be'
                  : 'URL must contain'
                : whole
                  ? match === 'excludes'
                    ? 'Page must not show'
                    : 'Page must show'
                  : match === 'excludes'
                    ? 'Must not show'
                    : 'Must show',
              match === 'excludes' ? 'Wrong email or password' : undefined
            )}
            {select('check-match', 'Match', match, (v) => setMatch(v as CheckMatch), [
              ['contains', 'Contains'],
              ...(whole ? [] : [['equals', 'Is exactly'] as [string, string]]),
              ...(url ? [] : [['excludes', 'Doesn’t contain'] as [string, string]])
            ])}
          </>
        )}
        {kind === 'visibility' &&
          select('check-state', 'Must be', match, (v) => setMatch(v as CheckMatch), [
            ['visible', 'Visible'],
            ['hidden', 'Hidden or gone']
          ])}
        {kind === 'enabled' &&
          select('check-state', 'Must be', match, (v) => setMatch(v as CheckMatch), [
            ['enabled', 'Enabled'],
            ['disabled', 'Disabled']
          ])}
        {kind === 'attribute' && (
          <>
            <Field label="Attribute">
              <Input
                autoFocus
                required
                list="check-attributes"
                className="bg-card font-mono"
                value={attribute}
                onChange={(e) => {
                  setAttribute(e.target.value)
                  const current = picked.el.attributes?.[e.target.value]
                  if (current !== undefined) setExpected(linkValues(current, captured))
                }}
                placeholder="aria-expanded"
              />
              <datalist id="check-attributes">
                {attributes.map((a) => (
                  <option key={a} value={a} />
                ))}
              </datalist>
            </Field>
            {expectedInput('Must equal')}
          </>
        )}
        {kind === 'count' && (
          <>
            <Field label="Elements matching" hint="A CSS selector. Widen it to count a list, such as .cart-item.">
              <Input autoFocus required className="bg-card font-mono" value={selector} onChange={(e) => setSelector(e.target.value)} />
            </Field>
            {expectedInput('How many')}
          </>
        )}
        {!screenshot && match === 'excludes' && (
          <p className="text-xs text-muted-foreground">On replay, the text must stay away for 1.5 seconds, so an error that arrives late still fails the check.</p>
        )}
        {!screenshot && match === 'hidden' && (
          <p className="text-xs text-muted-foreground">On replay, the element must stay hidden for 1.5 seconds, so one that appears late still fails the check.</p>
        )}
        {(kind === 'text' || kind === 'attribute') && names.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Insert a variable or captured value">
            <span className="text-xs text-muted-foreground">Insert:</span>
            {names.map((n) => (
              <button
                key={n}
                type="button"
                className="rounded-full border border-capture-border bg-capture-soft px-2 py-px font-mono text-xs font-semibold text-capture"
                onClick={() => insert(`{{${n}}}`)}
                title={`Currently “${vars[n]}”`}
              >
                {`{{${n}}}`}
              </button>
            ))}
          </div>
        )}
        {!screenshot && (
          <p className={cn('text-[13px]', filled.missing.length || (ready && !matches) ? 'text-destructive' : ready ? 'text-success' : 'text-muted-foreground')} aria-live="polite">
            {filled.missing.length
              ? unknownNamesText(filled.missing)
              : state
                ? unset ||
                  probeText(
                    match as StateMatch,
                    probe,
                    probeError,
                    // a count as it's saved: 03 is 3
                    match === 'count' && /^\d+$/.test(filled.text.trim()) ? String(Number(filled.text.trim())) : filled.text,
                    attribute.trim()
                  )
                : matches
                  ? `Matches the page now${filled.text !== expected.trim() ? ` (“${filled.text}”)` : ''}.`
                  : match === 'excludes'
                    ? `The page shows this now. Add it anyway to record a failed criterion.`
                    : `Doesn’t match the page now${filled.text !== expected.trim() ? ` (expects “${filled.text}”)` : ''}. Add it anyway to record a failed criterion.`}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={shooting} onClick={() => setPicked(null)}>
            Back
          </Button>
          <Button type="submit" size="sm" disabled={saving || shooting || !ready}>
            {screenshot ? 'Add screenshot check' : 'Add check'}
          </Button>
        </div>
      </form>
    )
  }

  const tool = (icon: ReactNode, title: string, sub: string, onClick: () => void, capture = false) => (
    <button
      className="flex items-center gap-3 rounded-lg border bg-muted px-3 py-2.5 text-left transition-colors hover:border-brand-border hover:bg-brand-soft disabled:pointer-events-none disabled:opacity-50"
      disabled={disabled || picking !== null || requestForm !== null || queryForm}
      onClick={onClick}
    >
      <span
        className={cn('grid size-8 shrink-0 place-items-center rounded-md border bg-card [&_svg]:size-4', capture ? 'text-capture' : 'text-primary')}
        aria-hidden
      >
        {icon}
      </span>
      <span>
        <span className="block font-semibold">{title}</span>
        <span className="block text-xs text-muted-foreground">{sub}</span>
      </span>
    </button>
  )

  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs">
      <div>
        <h3 className="text-sm font-semibold">Acceptance criteria</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Pick an element in the browser, or check all text on the page, its URL{database ? ', a request or the database' : ' or a request'}. Checks run on every replay.
        </p>
      </div>
      {!picked && !requestForm && !queryForm && (
        <div className="flex flex-col gap-2">
          {tool(<ScanLine />, 'Capture a value', 'Remember what an element shows, like a price', () => pick('capture'), true)}
          {tool(<Check />, 'Add a check', 'What an element must or must not show, or how it looks', () => pick('check'))}
          {tool(<FileText />, 'Check the whole page', 'Text that must or must not appear anywhere, or how the page looks', checkPage)}
          {tool(<Link />, 'Check the URL', 'Where the page must be, like /orders/{{orderId}}', checkUrl)}
          {tool(<ArrowLeftRight />, 'Check a request', 'A request the page must make, like POST /api/order returning 201', openRequestForm)}
          {database &&
            tool(<Database />, 'Check the database', 'What a query must return, like an order’s status', () => {
              onError('')
              setQueryForm(true)
            })}
        </div>
      )}
      {form}
    </div>
  )
}

/**
 * Writes a network check: pick one of the requests made since the last action, or type the method,
 * URL and status by hand. Shows whether the requests seen so far meet it.
 */
function RequestCheckForm(props: {
  recent: RecentRequests
  /** Paused, or the browser was closed: the check can't be added now. */
  disabled: boolean
  onRefresh: () => Promise<void>
  onBack: () => void
  onAdd: (fields: { method: string; url: string; status: number }) => Promise<void>
}) {
  const { recent } = props
  const [method, setMethod] = useState('POST')
  const [url, setUrl] = useState('')
  const [status, setStatus] = useState('')
  const [saving, setSaving] = useState(false)
  const methodsId = useId()
  const listLabelId = useId()

  const use = (r: SeenRequest): void => {
    setMethod(r.method)
    setUrl(patternFor(r.url, recent.pageUrl))
    setStatus(r.status !== undefined ? String(r.status) : '')
  }
  const fields = { method: normalizeMethod(method) ?? '', url: normalizeUrlPattern(url), status: Number(status) }
  const complete = fields.method !== '' && isValidUrlPattern(fields.url) && /^\d+$/.test(status.trim()) && isValidStatus(fields.status)
  const result = complete ? judgeRequest(fields, recent.requests) : undefined
  const since = recent.afterStep ? `since step ${recent.afterStep}` : 'so far'
  const listed = recent.requests.filter((r) => r.pageOrFetch)
  /** The request's address as the check would see it, with its query, which the check ignores unless you add it. */
  const shown = (u: string): string => {
    try {
      return patternFor(u, recent.pageUrl) + new URL(u).search
    } catch {
      return u
    }
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-lg border bg-muted p-3"
      onSubmit={async (e) => {
        e.preventDefault()
        setSaving(true)
        try {
          await props.onAdd(fields)
        } finally {
          setSaving(false)
        }
      }}
    >
      <p className="text-muted-foreground">
        On replay, a request like this must be made after the action before the check, and return the status. Pick one the page made, or write it by hand.
      </p>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span id={listLabelId} className="text-[13px] font-semibold">
            Requests {since}
          </span>
          <Button type="button" variant="ghost" size="xs" disabled={props.disabled || saving} onClick={() => void props.onRefresh()}>
            Refresh
          </Button>
        </div>
        {listed.length ? (
          <ul aria-labelledby={listLabelId} className="flex max-h-48 flex-col overflow-auto rounded-md border bg-card">
            {listed.map((r, i) => (
              <li key={i} className="border-t first:border-t-0">
                <button
                  type="button"
                  className="flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left font-mono text-xs hover:bg-brand-soft"
                  onClick={() => use(r)}
                >
                  <span className="w-12 shrink-0 font-semibold">{r.method}</span>
                  <span className={cn('w-9 shrink-0 tabular-nums', (r.failed !== undefined || (r.status ?? 0) >= 400) && 'text-destructive')}>
                    {r.failed !== undefined ? 'failed' : (r.status ?? '…')}
                  </span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{shown(r.url)}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">No page loads or fetches {since}. Use the site, then refresh, or write the request below.</p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Method">
          <Input required className="bg-card font-mono" list={methodsId} value={method} onChange={(e) => setMethod(e.target.value)} />
          <datalist id={methodsId}>
            {METHODS.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </Field>
        <Field label="Status">
          <Input required className="bg-card font-mono" inputMode="numeric" value={status} placeholder="201" onChange={(e) => setStatus(e.target.value)} />
        </Field>
        <Field label="URL" className="col-span-2">
          <Input required className="bg-card font-mono" value={url} placeholder="/api/order" onChange={(e) => setUrl(e.target.value)} />
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        <code className="font-mono">*</code> matches anything. A URL starting with / is matched against the path, so it works on any copy of the site; the query is
        ignored unless you include one.
      </p>
      {result && (
        <p className={cn('text-[13px]', result.ok ? 'text-success' : 'text-destructive')} aria-live="polite">
          {result.ok ? `Met now: ${requestResultText(fields, result)}.` : `Not met now: ${requestResultText(fields, result)}. Add it anyway to record a failed criterion.`}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={props.onBack}>
          Back
        </Button>
        <Button type="submit" size="sm" disabled={saving || !complete || props.disabled}>
          Add check
        </Button>
      </div>
    </form>
  )
}

/**
 * Writes a database check: a read-only query, and what its first value must be. Adding it runs the query, as a
 * replay would, so the check shows how it goes; a query that fails isn't added.
 */
function QueryCheckForm(props: {
  vars: Record<string, string>
  /** Paused, or the browser was closed: the check can't be added now. */
  disabled: boolean
  onBack: () => void
  onAdd: (fields: { query: string; expected: string; match: TextMatch }) => Promise<void>
}) {
  const [query, setQuery] = useState('')
  const [expected, setExpected] = useState('')
  const [match, setMatch] = useState<TextMatch>('equals')
  const [saving, setSaving] = useState(false)
  const queryRef = useRef<HTMLTextAreaElement>(null)
  const expectedRef = useRef<HTMLInputElement>(null)
  /** Where Insert puts a captured value: the field last focused. */
  const insertInto = useRef<'query' | 'expected'>('query')
  const names = Object.keys(props.vars)
  const matchId = useId()

  const insert = (token: string): void => {
    const [input, value, set] = insertInto.current === 'query' ? [queryRef.current, query, setQuery] : [expectedRef.current, expected, setExpected]
    const at = input?.selectionStart ?? value.length
    const end = input?.selectionEnd ?? at
    set(value.slice(0, at) + token + value.slice(end))
    requestAnimationFrame(() => {
      input?.focus()
      input?.setSelectionRange(at + token.length, at + token.length)
    })
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-lg border bg-muted p-3"
      onSubmit={async (e) => {
        e.preventDefault()
        setSaving(true)
        try {
          await props.onAdd({ query, expected, match })
        } finally {
          setSaving(false)
        }
      }}
    >
      <p className="text-muted-foreground">
        Runs read-only on the recording’s database; its first value (first column of the first row) is checked. Captured values are sent as parameters,
        so write <code className="font-mono text-xs">{'where id = {{orderId}}'}</code> without quotes.
      </p>
      <Field label="Query">
        <Textarea
          ref={queryRef}
          autoFocus
          required
          rows={3}
          spellCheck={false}
          className="bg-card font-mono text-[12.5px]"
          value={query}
          onFocus={() => (insertInto.current = 'query')}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={'select status from orders where id = {{orderId}}'}
        />
      </Field>
      <Field label="Match" htmlFor={matchId}>
        <Select value={match} onValueChange={(v) => setMatch(v as TextMatch)}>
          <SelectTrigger id={matchId} className="w-full bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="equals">Is exactly</SelectItem>
            <SelectItem value="contains">Contains</SelectItem>
            <SelectItem value="excludes">Doesn’t contain</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      <Field label={match === 'excludes' ? 'Must not return' : 'Must return'}>
        <Input
          ref={expectedRef}
          required
          className="bg-card font-mono"
          value={expected}
          onFocus={() => (insertInto.current = 'expected')}
          onChange={(e) => setExpected(e.target.value)}
          placeholder="paid"
        />
      </Field>
      {names.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label="Insert a variable or captured value">
          <span className="text-xs text-muted-foreground">Insert:</span>
          {names.map((n) => (
            <button
              key={n}
              type="button"
              className="rounded-full border border-capture-border bg-capture-soft px-2 py-px font-mono text-xs font-semibold text-capture"
              // Keeps focus, and so the cursor, in the field the value goes into.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insert(`{{${n}}}`)}
              title={`Currently “${props.vars[n]}”`}
            >
              {`{{${n}}}`}
            </button>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        A SQL NULL reads as NULL. Adding the check runs the query now; like a replay, it waits up to 5 seconds for the value
        {match === 'excludes' ? ', which must stay away for 1.5 seconds' : ''}.
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={props.onBack}>
          Back
        </Button>
        <Button type="submit" size="sm" disabled={saving || props.disabled || !query.trim() || !expected.trim()}>
          {saving ? 'Running query…' : 'Add check'}
        </Button>
      </div>
    </form>
  )
}

/** Marks the run passed or failed, with the checks' outcomes beside the QA note. */
function Judge(props: {
  session: RecordStartRequest
  steps: Step[]
  busy: boolean
  onBack: () => void
  onFinish: (req: { verdict: 'pass' | 'fail'; qaNote: string; saveTest: boolean }) => void
  qaDraft: string | null
  setQaDraft: (note: string) => void
}) {
  const { steps } = props
  const checks = steps.filter(isCriterion)
  const unmet = checks.filter(isUnmet)
  const [failing, setFailing] = useState(unmet.length > 0)
  // Starts from the unmet checks until the user edits it.
  const qaNote = props.qaDraft ?? unmet.map((s) => `Check not met: ${criterionText(s)}.`).join('\n')
  const setQaNote = props.setQaDraft

  return (
    <div>
      <Button variant="ghost" size="xs" className="-ml-2 mb-1 text-muted-foreground" disabled={props.busy} onClick={props.onBack}>
        <ArrowLeft />
        Back to recording
      </Button>
      <h2 className="text-xl font-bold tracking-tight">Judge the run</h2>
      <p className="mt-1 mb-5 text-muted-foreground">
        {plural(steps.length, 'step')} · {plural(checks.length, 'acceptance check')} · {browserLabel(props.session.browser)}
      </p>
      <div className="grid items-start gap-5 @3xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          {checks.length > 0 && (
            <Panel
              title="Acceptance criteria"
              aside={
                <Badge variant={unmet.length ? 'danger' : 'success'}>{unmet.length ? `${unmet.length} of ${checks.length} not met` : 'All met'}</Badge>
              }
            >
              <ul className="flex flex-col gap-3 p-4">
                {checks.map((s, i) => (
                  <li
                    key={i}
                    className={cn(
                      'rounded-lg border p-3',
                      !s.result ? 'bg-muted' : s.result.ok ? 'border-success-border bg-success-soft' : 'border-danger-border bg-danger-soft'
                    )}
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <Badge variant={!s.result ? 'muted' : s.result.ok ? 'success' : 'danger'}>{!s.result ? 'Not checked' : s.result.ok ? 'Met' : 'Not met'}</Badge>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        Step {steps.indexOf(s) + 1} ·{' '}
                        {s.type === 'request'
                          ? 'network'
                          : s.type === 'query'
                            ? 'database'
                            : s.selector === PAGE
                              ? 'whole page'
                              : s.selector === PAGE_URL
                                ? 'URL'
                                : s.frame?.length
                                  ? `${s.selector} in iframe ${frameName(s.frame)}`
                                  : s.selector}
                      </span>
                    </div>
                    {s.type === 'screenshot' ? (
                      <p className="text-[12.5px]">
                        Looks like the picture taken now, up to {percent(s.threshold)} of pixels different
                        {s.ignore?.length ? `, ${regionCount(s.ignore.length)} ignored` : ''}.
                      </p>
                    ) : (
                      <dl className="grid grid-cols-[80px_1fr] gap-x-3 gap-y-1 font-mono text-[12.5px] [overflow-wrap:anywhere]">
                        {s.type === 'query' && (
                          <>
                            <dt className="font-sans text-muted-foreground">Query</dt>
                            <dd className="whitespace-pre-wrap">
                              <Tokens text={s.query} />
                            </dd>
                          </>
                        )}
                        <dt className="font-sans text-muted-foreground">Expected</dt>
                        {s.type === 'query' ? (
                          <dd>
                            {queryVerb(s.match).replace(/^./, (c) => c.toUpperCase())} “<Tokens text={s.expected} />”
                            {s.result && s.result.expected !== s.expected && ` → “${s.result.expected}”`}
                          </dd>
                        ) : s.type === 'check' ? (
                          <dd>
                            {expectedLabel(s)} {(s.match === 'attribute' || !isStateMatch(s.match)) && <>“<Tokens text={s.expected} />”</>}
                            {s.result && s.result.expected !== s.expected && ` → “${s.result.expected}”`}
                          </dd>
                        ) : (
                          <dd>{describeRequest(s)}</dd>
                        )}
                        {s.result && (
                          <>
                            <dt className="font-sans text-muted-foreground">{s.type === 'query' ? 'Returned' : 'Observed'}</dt>
                            <dd>
                              {s.type === 'check'
                                ? observedLabel(s.match, s.result.actual)
                                : s.type === 'query'
                                  ? s.result.noRows
                                    ? 'No rows'
                                    : `“${s.result.actual}”`
                                  : requestResultText(s, s.result)}
                            </dd>
                          </>
                        )}
                      </dl>
                    )}
                  </li>
                ))}
              </ul>
            </Panel>
          )}
          <StepsCard title="Recorded steps" steps={steps} />
        </div>
        <div className="flex flex-col gap-4 self-start rounded-xl border bg-card p-5 shadow-xs">
          <h3 className="text-base font-bold">Verdict</h3>
          {unmet.length > 0 && (
            <div className="flex gap-2 rounded-lg border border-danger-border bg-danger-soft p-3 text-[13px] font-medium text-destructive" role="status">
              <CircleAlert className="mt-0.5 size-4 shrink-0" />
              <span>
                {unmet.length === 1 ? 'A check wasn’t met' : `${unmet.length} checks weren’t met`}, so this run can’t be marked passed. Create a failure
                report, or also save the test so replays fail until the page meets its checks.
              </span>
            </div>
          )}
          {failing ? (
            <>
              <Field label="What failed?" hint="Included in the report.">
                <Textarea
                  autoFocus
                  rows={5}
                  value={qaNote}
                  placeholder="Expected the order total to include tax, but it showed the subtotal."
                  onChange={(e) => setQaNote(e.target.value)}
                />
              </Field>
              <div className="flex flex-col gap-2">
                <Button variant="destructive" disabled={props.busy || !qaNote.trim()} onClick={() => props.onFinish({ verdict: 'fail', qaNote, saveTest: false })}>
                  {props.busy ? 'Saving…' : 'Create failure report'}
                </Button>
                {unmet.length > 0 ? (
                  <>
                    <Button
                      variant="outline"
                      className="border-danger-border text-destructive hover:bg-danger-soft hover:text-destructive"
                      disabled={props.busy || !qaNote.trim()}
                      onClick={() => props.onFinish({ verdict: 'fail', qaNote, saveTest: true })}
                    >
                      Create report and save test
                    </Button>
                    <p className="text-xs text-muted-foreground">Saving the test keeps its checks, so replays fail until the page meets them.</p>
                  </>
                ) : (
                  <Button variant="ghost" disabled={props.busy} onClick={() => setFailing(false)}>
                    Back
                  </Button>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-muted-foreground">Did the site do what it should?</p>
              <Button disabled={props.busy || steps.length === 0} onClick={() => props.onFinish({ verdict: 'pass', qaNote: '', saveTest: false })}>
                Mark passed and save test
              </Button>
              <Button
                variant="outline"
                className="border-danger-border text-destructive hover:bg-danger-soft hover:text-destructive"
                disabled={props.busy}
                onClick={() => setFailing(true)}
              >
                Mark failed
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** Says which iframe a picked element is in, if it's in one. */
function InFrame({ frame }: { frame?: string[] }): ReactNode {
  if (!frame?.length) return null
  return (
    <>
      {' '}
      in iframe <code className="font-mono text-xs">{frameName(frame)}</code>
    </>
  )
}
