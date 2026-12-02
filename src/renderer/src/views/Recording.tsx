import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { ArrowLeft, ArrowRight, Check, CircleAlert, FileText, Link, ScanLine, X } from 'lucide-react'
import { fillTemplate, linkValues, nextName, PAGE, PAGE_URL, resultText, textMatches } from '../../../shared/checks'
import { announceStep, describeStep } from '../../../shared/steps'
import type { CheckMatch, NewCheckStep, PickedElement, RecordFinishResult, RecordStartRequest, Step, TestSuite } from '../../../shared/types'
import { api, browserLabel, errorText, findPlace, placePath, plural } from '@/lib/app'
import { cn } from '@/lib/utils'
import { ErrorText, Field, StepTag, Tokens } from '@/components/common'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'

type CheckStep = Extract<Step, { type: 'check' }>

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
          <span>{browserLabel(session.browser)}</span>·<span>Network requests: {session.capture.network ? 'on' : 'off'}</span>·
          <span>Database snapshot: {session.capture.database ? 'on' : 'off'}</span>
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
                (s.type === 'capture' || s.type === 'check' || i === steps.length - 1) && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={busy}
                    aria-label={`Remove step ${i + 1}`}
                    title={s.type === 'capture' || s.type === 'check' ? 'Remove' : 'Removes the step from the test. The browser stays where it is.'}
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
              <CheckTools steps={steps} disabled={busy || browserClosed || paused} onError={setError} />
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
    if (steps.length > seen.current) setText(announceStep(steps.length, steps[steps.length - 1]))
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
              s.type === 'check' && s.result && (s.result.ok ? 'met' : 'unmet bg-danger-soft')
            )}
          >
            <span className="w-5 shrink-0 pt-0.5 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
            <StepTag step={s} />
            <div className="min-w-0 flex-1 pt-px">
              <span className="desc font-mono text-[12.5px] [overflow-wrap:anywhere]">
                <Tokens text={describeStep(s)} />
              </span>
              {s.type === 'check' && s.result && (
                <span className={cn('block text-[12.5px]', s.result.ok ? 'ok text-success' : 'error text-destructive')}>
                  {s.result.ok ? 'Met' : 'Not met'}: {resultText(s.match, s.result, s.selector)}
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
    return /^https?:$/.test(u.protocol) ? href.slice(u.origin.length) : href
  } catch {
    return href
  }
}

/** Lets the user pick an element in the recorded page to capture as a value or check. */
function CheckTools({ steps, disabled, onError }: { steps: Step[]; disabled: boolean; onError: (e: string) => void }) {
  const [picking, setPicking] = useState<'capture' | 'check' | null>(null)
  const [picked, setPicked] = useState<{ mode: 'capture' | 'check'; el: PickedElement } | null>(null)
  const [name, setName] = useState('')
  const [expected, setExpected] = useState('')
  const [match, setMatch] = useState<CheckMatch>('contains')
  const [saving, setSaving] = useState(false)
  const expectedRef = useRef<HTMLInputElement>(null)
  const vars = useMemo(() => capturedVars(steps), [steps])

  const pick = async (mode: 'capture' | 'check'): Promise<void> => {
    onError('')
    setPicked(null)
    setPicking(mode)
    try {
      const el = await api.invoke<PickedElement | null>('record:pick', mode)
      if (!el) return
      if (mode === 'capture') setName(nextName(Object.keys(vars)))
      else {
        setExpected(linkValues(el.text, vars))
        setMatch('contains')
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
    const { selector, text, rect } = picked.el
    const step: NewCheckStep =
      picked.mode === 'capture' ? { type: 'capture', selector, name, value: text, rect } : { type: 'check', selector, expected, match, actual: text, rect }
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
      setExpected('')
      setMatch('excludes')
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
      setExpected(linkValues(urlPath(el.text), vars))
      setMatch('contains')
      setPicked({ mode: 'check', el })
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
  if (picking) {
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
          Remember “<strong className="text-foreground">{picked.el.text || '(empty)'}</strong>” from <code className="font-mono text-xs">{picked.el.selector}</code>{' '}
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
    const matches = !filled.missing.length && expected.trim() !== '' && textMatches(picked.el.text, filled.text, match)
    const names = Object.keys(vars)
    const whole = picked.el.selector === PAGE
    const url = picked.el.selector === PAGE_URL
    // A URL is exactly the whole address, so "Is exactly" starts from it; "Contains" from the path. Edited text stays.
    const changeMatch = (m: CheckMatch): void => {
      if (url) {
        const path = linkValues(urlPath(picked.el.text), vars)
        const full = linkValues(picked.el.text, vars)
        if (m === 'equals' && expected === path) setExpected(full)
        if (m === 'contains' && expected === full) setExpected(path)
      }
      setMatch(m)
    }
    form = (
      <form className="flex flex-col gap-3 rounded-lg border bg-muted p-3" onSubmit={(e) => (e.preventDefault(), void save())}>
        <p className="text-muted-foreground">
          {whole ? (
            <>Checks all text on the page, wherever it appears.</>
          ) : url ? (
            <>
              The page is at <code className="font-mono text-xs [overflow-wrap:anywhere]">{picked.el.text}</code>. Against an environment, its address
              replaces the site’s.
            </>
          ) : (
            <>
              <code className="font-mono text-xs">{picked.el.selector}</code> shows “<strong className="text-foreground">{picked.el.text || '(empty)'}</strong>”.
            </>
          )}
        </p>
        <Field
          label={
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
                  : 'Must show'
          }
        >
          <Input
            ref={expectedRef}
            autoFocus
            required
            className="bg-card font-mono"
            value={expected}
            onChange={(e) => setExpected(e.target.value)}
            placeholder={match === 'excludes' ? 'Wrong email or password' : undefined}
          />
        </Field>
        <Field label="Match" htmlFor="check-match">
          <Select value={match} onValueChange={(v) => changeMatch(v as CheckMatch)}>
            <SelectTrigger id="check-match" className="w-full bg-card">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="contains">Contains</SelectItem>
              {!whole && <SelectItem value="equals">Is exactly</SelectItem>}
              {!url && <SelectItem value="excludes">Doesn’t contain</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
        {match === 'excludes' && (
          <p className="text-xs text-muted-foreground">On replay, the text must stay away for 1.5 seconds, so an error that arrives late still fails the check.</p>
        )}
        {names.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Insert a captured value">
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
        <p className={cn('text-[13px]', filled.missing.length || !matches ? 'text-destructive' : 'text-success')} aria-live="polite">
          {filled.missing.length
            ? `Nothing is captured as ${filled.missing.map((n) => `{{${n}}}`).join(', ')}.`
            : matches
              ? `Matches the page now${filled.text !== expected.trim() ? ` (“${filled.text}”)` : ''}.`
              : match === 'excludes'
                ? `The page shows this now. Add it anyway to record a failed criterion.`
                : `Doesn’t match the page now${filled.text !== expected.trim() ? ` (expects “${filled.text}”)` : ''}. Add it anyway to record a failed criterion.`}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setPicked(null)}>
            Back
          </Button>
          <Button type="submit" size="sm" disabled={saving || !expected.trim() || filled.missing.length > 0}>
            Add check
          </Button>
        </div>
      </form>
    )
  }

  const tool = (icon: ReactNode, title: string, sub: string, onClick: () => void, capture = false) => (
    <button
      className="flex items-center gap-3 rounded-lg border bg-muted px-3 py-2.5 text-left transition-colors hover:border-brand-border hover:bg-brand-soft disabled:pointer-events-none disabled:opacity-50"
      disabled={disabled || picking !== null}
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
        <p className="mt-0.5 text-xs text-muted-foreground">Pick an element in the browser, or check all text on the page or its URL. Checks run on every replay.</p>
      </div>
      {!picked && (
        <div className="flex flex-col gap-2">
          {tool(<ScanLine />, 'Capture a value', 'Remember what an element shows, like a price', () => pick('capture'), true)}
          {tool(<Check />, 'Add a check', 'What an element must or must not show', () => pick('check'))}
          {tool(<FileText />, 'Check the whole page', 'Text that must or must not appear anywhere', checkPage)}
          {tool(<Link />, 'Check the URL', 'Where the page must be, like /orders/{{orderId}}', checkUrl)}
        </div>
      )}
      {form}
    </div>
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
  const checks = steps.filter((s): s is CheckStep => s.type === 'check')
  const unmet = checks.filter((s) => s.result && !s.result.ok)
  const [failing, setFailing] = useState(unmet.length > 0)
  // Starts from the unmet checks until the user edits it.
  const qaNote = props.qaDraft ?? unmet.map((s) => `Check not met: ${resultText(s.match, s.result!, s.selector)}.`).join('\n')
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
                        Step {steps.indexOf(s) + 1} · {s.selector === PAGE ? 'whole page' : s.selector === PAGE_URL ? 'URL' : s.selector}
                      </span>
                    </div>
                    <dl className="grid grid-cols-[80px_1fr] gap-x-3 gap-y-1 font-mono text-[12.5px] [overflow-wrap:anywhere]">
                      <dt className="font-sans text-muted-foreground">Expected</dt>
                      <dd>
                        {s.match === 'excludes' ? 'Doesn’t contain' : s.match === 'equals' ? 'Is exactly' : 'Contains'} “<Tokens text={s.expected} />”
                        {s.result && s.result.expected !== s.expected && ` → “${s.result.expected}”`}
                      </dd>
                      {s.result && (
                        <>
                          <dt className="font-sans text-muted-foreground">Observed</dt>
                          <dd>“{s.result.actual}”</dd>
                        </>
                      )}
                    </dl>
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
