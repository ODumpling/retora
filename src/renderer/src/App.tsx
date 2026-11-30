import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import icon from '../icon.svg'
import { fillTemplate, linkValues, nextName, PAGE, resultText, textMatches } from '../../shared/checks'
import { describeStep } from '../../shared/steps'
import type {
  BrowserKind,
  CheckMatch,
  DbConfig,
  NewCheckStep,
  PickedElement,
  RecordFinishResult,
  RecordStartRequest,
  ReplayResult,
  ReportSummary,
  Step,
  TestCase,
  TestEdit,
  TestEnvironment,
  TestPlace,
  TestSuite
} from '../../shared/types'

type View = 'record' | 'tests' | 'reports'

const api = window.retora
const BROWSERS: { value: BrowserKind; label: string }[] = [
  { value: 'chrome', label: 'Google Chrome' },
  { value: 'msedge', label: 'Microsoft Edge' },
  { value: 'inapp', label: 'In-app browser' }
]
const browserLabel = (b: BrowserKind): string => BROWSERS.find((x) => x.value === b)!.label
const errorText = (err: unknown): string => String((err as Error).message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const formatDate = (t: number): string => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function App() {
  const [view, setView] = useState<View>('record')
  const [tests, setTests] = useState<TestCase[]>([])
  const [reports, setReports] = useState<ReportSummary[]>([])
  const [suites, setSuites] = useState<TestSuite[]>([])

  const refresh = useCallback(async () => {
    setSuites(await api.invoke<TestSuite[]>('suites:list'))
    setTests(await api.invoke<TestCase[]>('tests:list'))
    setReports(await api.invoke<ReportSummary[]>('reports:list'))
  }, [])
  useEffect(() => void refresh(), [refresh])

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Sections">
        <div className="brand">
          <img src={icon} alt="" width={28} height={28} />
          <span>Retora</span>
        </div>
        <NavButton active={view === 'record'} onClick={() => setView('record')}>
          Record
        </NavButton>
        <NavButton active={view === 'tests'} onClick={() => setView('tests')} count={tests.length}>
          Tests
        </NavButton>
        <NavButton active={view === 'reports'} onClick={() => setView('reports')} count={reports.length}>
          Reports
        </NavButton>
      </nav>
      <main className="content">
        {/* Views stay mounted so an active recording or replay survives switching tabs. */}
        <div hidden={view !== 'record'}>
          <RecordView
            suites={suites}
            onFinished={async (r) => {
              await refresh()
              setView(r.kind === 'test' ? 'tests' : 'reports')
            }}
          />
        </div>
        <div hidden={view !== 'tests'}>
          <TestsView suites={suites} tests={tests} onChange={refresh} />
        </div>
        <div hidden={view !== 'reports'}>
          <ReportsView reports={reports} onChange={refresh} />
        </div>
      </main>
    </div>
  )
}

function NavButton(props: { active: boolean; onClick: () => void; count?: number; children: string }) {
  return (
    <button className={`nav${props.active ? ' active' : ''}`} aria-current={props.active ? 'page' : undefined} onClick={props.onClick}>
      <span>{props.children}</span>
      {props.count ? <span className="count">{props.count}</span> : null}
    </button>
  )
}

function RecordView({ suites, onFinished }: { suites: TestSuite[]; onFinished: (r: RecordFinishResult) => void }) {
  const [name, setName] = useState('')
  /** Encoded as in PlaceSelect. */
  const [placeValue, setPlaceValue] = useState('')
  const [startUrl, setStartUrl] = useState('')
  const [browser, setBrowser] = useState<BrowserKind>('chrome')
  const [network, setNetwork] = useState(true)
  const [useDb, setUseDb] = useState(false)
  const [db, setDb] = useState<DbConfig>({ kind: 'postgres', connectionString: '', queries: [] })
  const [dbStatus, setDbStatus] = useState<string>('')

  const [recording, setRecording] = useState(false)
  const [steps, setSteps] = useState<Step[]>([])
  const [browserClosed, setBrowserClosed] = useState(false)
  const [paused, setPaused] = useState(false)
  /** The fail form is open; 'save' also saves the run as a test. */
  const [failing, setFailing] = useState<false | 'report' | 'save'>(false)
  const [qaNote, setQaNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const offStep = api.on('record:step', (s: Step) => setSteps((prev) => [...prev, s]))
    const offClosed = api.on('record:closed', () => setBrowserClosed(true))
    return () => {
      offStep()
      offClosed()
    }
  }, [])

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

  const start = (): Promise<void> =>
    run(async () => {
      const req: RecordStartRequest = {
        name,
        ...(placeFromValue(suites, placeValue) ? { place: placeFromValue(suites, placeValue)! } : {}),
        startUrl,
        browser,
        capture: { network, database: useDb ? db : null }
      }
      setSteps([])
      setBrowserClosed(false)
      setPaused(false)
      setFailing(false)
      setQaNote('')
      await api.invoke('record:start', req)
      setRecording(true)
    })

  const unmet = steps.filter((s) => s.type === 'check' && s.result && !s.result.ok)

  /** Opens the fail form, starting the note from the checks that weren't met. */
  const markFailed = (mode: 'report' | 'save'): void => {
    setFailing(mode)
    if (!qaNote.trim() && unmet.length) {
      setQaNote(unmet.map((s) => (s.type === 'check' && s.result ? `Check not met: ${resultText(s.match, s.result)}.` : '')).join('\n'))
    }
  }

  const finish = (verdict: 'pass' | 'fail'): Promise<void> =>
    run(async () => {
      const result = await api.invoke<RecordFinishResult>('record:finish', { verdict, qaNote, saveTest: failing === 'save' })
      setRecording(false)
      setName('')
      onFinished(result)
    })

  if (recording) {
    return (
      <section className="panel">
        <header className="head">
          <div>
            <h1>{name}</h1>
            {placeFromValue(suites, placeValue) && <p className="sub">{placePath(findPlace(suites, placeFromValue(suites, placeValue)!)!)}</p>}
            <p className="sub">
              {browserClosed ? (
                <>The browser was closed. You can still mark the result.</>
              ) : paused ? (
                <>Paused. What you do in the browser isn’t recorded until you resume.</>
              ) : (
                <>
                  <span className="dot" aria-hidden /> Recording in {browserLabel(browser)}. Use the page, then mark the result.
                </>
              )}
            </p>
          </div>
          <div className="row">
            {!browserClosed && (
              <button
                className="ghost"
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
              </button>
            )}
            <button className="ghost" disabled={busy} onClick={() => run(async () => { await api.invoke('record:cancel'); setRecording(false) })}>
              Discard
            </button>
          </div>
        </header>
        <ol className="steps" aria-live="polite">
          {steps.map((s, i) => (
            <li key={i} className={s.type === 'check' && s.result ? (s.result.ok ? 'met' : 'unmet') : undefined}>
              <span className={`tag ${s.type}`}>{s.type}</span>
              <span className="desc">
                {describeStep(s)}
                {s.type === 'check' && s.result && (
                  <span className={`verdictline ${s.result.ok ? 'ok' : 'error'}`}>
                    {s.result.ok ? 'Met' : 'Not met'}: {resultText(s.match, s.result)}
                  </span>
                )}
              </span>
              {i > 0 && (s.type === 'capture' || s.type === 'check' || i === steps.length - 1) && (
                <button
                  className="link"
                  disabled={busy}
                  aria-label={`Remove step ${i + 1}`}
                  title={s.type === 'capture' || s.type === 'check' ? undefined : 'Removes the step from the test. The browser stays where it is.'}
                  onClick={() =>
                    run(async () => {
                      await api.invoke('record:remove-step', i)
                      setSteps((prev) => prev.filter((_, j) => j !== i))
                    })
                  }
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ol>
        {!failing && <CheckTools steps={steps} disabled={busy || browserClosed || paused} onError={setError} />}
        {failing ? (
          <div className="failbox">
            <label htmlFor="qa-note">What failed?</label>
            <textarea
              id="qa-note"
              autoFocus
              rows={4}
              value={qaNote}
              placeholder="Expected the order total to include tax, but it showed the subtotal."
              onChange={(e) => setQaNote(e.target.value)}
            />
            <div className="row">
              <button className="ghost" disabled={busy} onClick={() => setFailing(false)}>
                Back
              </button>
              <button className="danger" disabled={busy || !qaNote.trim()} onClick={() => finish('fail')}>
                {busy ? 'Saving…' : failing === 'save' ? 'Create report and save test' : 'Create failure report'}
              </button>
            </div>
            {failing === 'save' && (
              <p className="muted hint">The test keeps its checks, so replays fail until the page meets them.</p>
            )}
          </div>
        ) : unmet.length ? (
          // A run with an unmet check can't pass; it can still be saved to replay until it's fixed.
          <div className="row verdict">
            <span className="error grow">
              {unmet.length === 1 ? 'A check wasn’t met.' : `${unmet.length} checks weren’t met.`}
            </span>
            <button className="danger" disabled={busy} onClick={() => markFailed('report')}>
              Mark failed
            </button>
            <button className="danger" disabled={busy} onClick={() => markFailed('save')}>
              Mark failed and save test
            </button>
          </div>
        ) : (
          <div className="row verdict">
            <button className="danger" disabled={busy} onClick={() => markFailed('report')}>
              Mark failed
            </button>
            <button className="primary" disabled={busy || steps.length === 0} onClick={() => finish('pass')}>
              Mark passed and save test
            </button>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    )
  }

  return (
    <section className="panel">
      <header className="head">
        <div>
          <h1>New recording</h1>
          <p className="sub">Record your actions, then mark the run passed or failed.</p>
        </div>
      </header>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void start()
        }}
      >
        <label>
          Test name
          <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Add an egg to the basket" />
        </label>
        <div className="field">
          <label htmlFor="record-place">Suite</label>
          <PlaceSelect id="record-place" suites={suites} value={placeFromValue(suites, placeValue) ? placeValue : ''} disabled={busy} onChange={setPlaceValue} />
          {suites.length === 0 && <span className="muted hint">To organise tests, create a suite in the Tests tab.</span>}
        </div>
        <label>
          Start URL
          <input required value={startUrl} onChange={(e) => setStartUrl(e.target.value)} placeholder="https://staging.example.com" />
        </label>
        <fieldset>
          <legend>Browser</legend>
          <div className="segmented">
            {BROWSERS.map((b) => (
              <label key={b.value} className={browser === b.value ? 'on' : ''}>
                <input type="radio" name="browser" value={b.value} checked={browser === b.value} onChange={() => setBrowser(b.value)} />
                {b.label}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Include in failure reports</legend>
          <label className="check">
            <input type="checkbox" checked={network} onChange={(e) => setNetwork(e.target.checked)} />
            Network requests (headers and bodies)
          </label>
          <label className="check">
            <input type="checkbox" checked={useDb} onChange={(e) => setUseDb(e.target.checked)} />
            Database snapshot
          </label>
          {useDb && (
            <div className="db">
              <label>
                Database
                <select value={db.kind} onChange={(e) => setDb({ ...db, kind: e.target.value as DbConfig['kind'] })}>
                  <option value="postgres">PostgreSQL</option>
                  <option value="mysql">MySQL</option>
                </select>
              </label>
              <label>
                Connection string
                <input
                  value={db.connectionString}
                  onChange={(e) => setDb({ ...db, connectionString: e.target.value })}
                  placeholder={db.kind === 'postgres' ? 'postgres://user:pass@localhost:5432/app' : 'mysql://user:pass@localhost:3306/app'}
                />
              </label>
              <label>
                Queries, one per line (run read-only; use a read-only database user)
                <textarea
                  rows={3}
                  value={db.queries.join('\n')}
                  onChange={(e) => setDb({ ...db, queries: e.target.value.split('\n') })}
                  placeholder="SELECT * FROM orders ORDER BY created_at DESC LIMIT 20"
                />
              </label>
              <div className="row">
                <button
                  type="button"
                  className="ghost"
                  onClick={async () => {
                    setDbStatus('Testing…')
                    const r = await api.invoke<{ ok: boolean; error?: string }>('db:test', db)
                    setDbStatus(r.ok ? 'Connected.' : `Failed: ${r.error}`)
                  }}
                >
                  Test connection
                </button>
                <span className="muted" aria-live="polite">{dbStatus}</span>
              </div>
            </div>
          )}
        </fieldset>
        <div className="row">
          <button className="primary" type="submit" disabled={busy}>
            {busy ? 'Opening browser…' : 'Start recording'}
          </button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </section>
  )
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

  const vars = useMemo(() => {
    const v: Record<string, string> = {}
    for (const s of steps) if (s.type === 'capture') v[s.name] = s.value
    return v
  }, [steps])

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
      picked.mode === 'capture'
        ? { type: 'capture', selector, name, value: text, rect }
        : { type: 'check', selector, expected, match, actual: text, rect }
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

  if (picking) {
    return (
      <div className="pickbox row" role="status">
        <span className="grow">
          {picking === 'capture' ? 'Click the value to remember' : 'Click what the page must show'} in the browser. Press Esc there to cancel.
        </span>
        <button className="ghost" onClick={() => api.invoke('record:pick-cancel')}>
          Cancel
        </button>
      </div>
    )
  }

  if (picked?.mode === 'capture') {
    return (
      <form className="pickbox" onSubmit={(e) => (e.preventDefault(), void save())}>
        <div className="muted">
          Remember “<strong className="value">{picked.el.text || '(empty)'}</strong>” from <code>{picked.el.selector}</code> so later checks can refer to it. On replay
          it is read again from the page.
        </div>
        <label>
          Name
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="price" />
        </label>
        <div className="row end">
          <button type="button" className="ghost" onClick={() => setPicked(null)}>
            Back
          </button>
          <button type="submit" className="primary" disabled={saving || !picked.el.text}>
            Capture as {`{{${name || '…'}}}`}
          </button>
        </div>
      </form>
    )
  }

  if (picked?.mode === 'check') {
    const filled = fillTemplate(expected, vars)
    const matches = !filled.missing.length && expected.trim() !== '' && textMatches(picked.el.text, filled.text, match)
    const names = Object.keys(vars)
    const whole = picked.el.selector === PAGE
    return (
      <form className="pickbox" onSubmit={(e) => (e.preventDefault(), void save())}>
        <div className="muted">
          {whole ? (
            <>Checks all text on the page, wherever it appears.</>
          ) : (
            <>
              <code>{picked.el.selector}</code> shows “<strong className="value">{picked.el.text || '(empty)'}</strong>”.
            </>
          )}
        </div>
        <div className="row">
          <label className="grow">
            {whole ? (match === 'excludes' ? 'Page must not show' : 'Page must show') : match === 'excludes' ? 'Must not show' : 'Must show'}
            <input
              ref={expectedRef}
              autoFocus
              required
              value={expected}
              onChange={(e) => setExpected(e.target.value)}
              placeholder={match === 'excludes' ? 'Wrong email or password' : undefined}
            />
          </label>
          <label>
            Match
            <select value={match} onChange={(e) => setMatch(e.target.value as CheckMatch)}>
              <option value="contains">Contains</option>
              {!whole && <option value="equals">Is exactly</option>}
              <option value="excludes">Doesn’t contain</option>
            </select>
          </label>
        </div>
        {match === 'excludes' && (
          <p className="muted hint">On replay, the text must stay away for 1.5 seconds, so an error that arrives late still fails the check.</p>
        )}
        {names.length > 0 && (
          <div className="row chips" aria-label="Captured values">
            <span className="muted">Insert a captured value:</span>
            {names.map((n) => (
              <button key={n} type="button" className="chip" onClick={() => insert(`{{${n}}}`)} title={`Currently “${vars[n]}”`}>
                {`{{${n}}}`}
              </button>
            ))}
          </div>
        )}
        <div className={filled.missing.length || !matches ? 'error' : 'ok'} aria-live="polite">
          {filled.missing.length
            ? `Nothing is captured as ${filled.missing.map((n) => `{{${n}}}`).join(', ')}.`
            : matches
              ? `Matches the page now${filled.text !== expected.trim() ? ` (“${filled.text}”)` : ''}.`
              : match === 'excludes'
                ? `The page shows this now. Add it anyway to record a failed criterion.`
                : `Doesn’t match the page now${filled.text !== expected.trim() ? ` (expects “${filled.text}”)` : ''}. Add it anyway to record a failed criterion.`}
        </div>
        <div className="row end">
          <button type="button" className="ghost" onClick={() => setPicked(null)}>
            Back
          </button>
          <button type="submit" className="primary" disabled={saving || !expected.trim() || filled.missing.length > 0}>
            Add check
          </button>
        </div>
      </form>
    )
  }

  return (
    <div className="pickbox">
      <div className="row">
        <button className="ghost" disabled={disabled} onClick={() => pick('capture')}>
          Capture a value
        </button>
        <button className="ghost" disabled={disabled} onClick={() => pick('check')}>
          Add a check
        </button>
        <button className="ghost" disabled={disabled} onClick={checkPage}>
          Check the whole page
        </button>
      </div>
      <p className="muted hint">
        Capture a value to reuse later, like an item’s price. Add a check for what an element must show, like that price at checkout.
        Check the whole page for text that must or must not appear anywhere, like no “Wrong email or password” after logging in. Checks
        are the test’s acceptance criteria and run on every replay.
      </p>
    </div>
  )
}

const checkCount = (t: TestCase): number => t.steps.filter((s) => s.type === 'check').length

interface FoundPlace {
  suite: TestSuite
  group?: TestSuite['groups'][number]
}

/** The suite, and group if any, of a place that still exists. */
function findPlace(suites: TestSuite[], place: Partial<TestPlace>): FoundPlace | undefined {
  // A test saved before suite-only tests existed has a group id only.
  for (const suite of suites) {
    if (place.suiteId !== undefined && suite.id !== place.suiteId) continue
    const group = suite.groups.find((g) => g.id === place.groupId)
    if (group) return { suite, group }
  }
  const suite = suites.find((s) => s.id === place.suiteId)
  return suite && { suite }
}

const placePath = ({ suite, group }: FoundPlace): string => (group ? `${suite.name} › ${group.name}` : suite.name)

/** A place as a select value: `suiteId` or `suiteId/groupId`. The empty value is no suite. */
const placeValueOf = (found: FoundPlace | undefined): string => (found ? (found.group ? `${found.suite.id}/${found.group.id}` : found.suite.id) : '')

function placeFromValue(suites: TestSuite[], value: string): TestPlace | null {
  const [suiteId, groupId] = value.split('/')
  const found = suiteId ? findPlace(suites, { suiteId, groupId }) : undefined
  if (!found || (groupId && !found.group)) return null
  return found.group ? { suiteId: found.suite.id, groupId: found.group.id } : { suiteId: found.suite.id }
}

/** Picks a suite, or a group in one. */
function PlaceSelect(props: { id?: string; label?: string; suites: TestSuite[]; value: string; disabled?: boolean; onChange: (value: string) => void }) {
  return (
    <select id={props.id} aria-label={props.label} value={props.value} disabled={props.disabled} onChange={(e) => props.onChange(e.target.value)}>
      <option value="">No suite</option>
      {props.suites.flatMap((suite) => [
        <option key={suite.id} value={placeValueOf({ suite })}>
          {placePath({ suite })}
        </option>,
        ...suite.groups.map((group) => (
          <option key={group.id} value={placeValueOf({ suite, group })}>
            {placePath({ suite, group })}
          </option>
        ))
      ])}
    </select>
  )
}

/** A one-field form for naming a new suite or group. */
function NameForm(props: { label: string; placeholder: string; submit: string; onSubmit: (name: string) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <form
      className="nameform"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError('')
        try {
          await props.onSubmit(name)
        } catch (err) {
          setError(errorText(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      <div className="row">
        <label className="grow">
          {props.label}
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder={props.placeholder} />
        </label>
        <button type="button" className="ghost" onClick={props.onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>
          {props.submit}
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  )
}

/** Names an environment and gives its address; edits one when `initial` is given. */
function EnvironmentForm(props: {
  initial?: TestEnvironment
  onSubmit: (env: { name: string; baseUrl: string }) => Promise<void>
  onCancel: () => void
}) {
  const [name, setName] = useState(props.initial?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(props.initial?.baseUrl ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <form
      className="nameform"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError('')
        try {
          await props.onSubmit({ name, baseUrl })
        } catch (err) {
          setError(errorText(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      <div className="row">
        <label className="grow">
          Environment name
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="Staging" />
        </label>
        <label className="grow">
          Address
          <input required value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://staging.farm.example" />
        </label>
        <button type="button" className="ghost" onClick={props.onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy || !name.trim() || !baseUrl.trim()}>
          {props.initial ? 'Save environment' : 'Add environment'}
        </button>
      </div>
      <p className="muted hint">On replay, pages of the site a test was recorded on open at this address instead. Other sites stay as recorded.</p>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  )
}

type RunOutcome = (ReplayResult | { ok: false; error: string }) & { env?: string }

function TestsView({ suites, tests, onChange }: { suites: TestSuite[]; tests: TestCase[]; onChange: () => Promise<void> }) {
  const [running, setRunning] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ index: number; total: number } | null>(null)
  const [results, setResults] = useState<Record<string, RunOutcome>>({})
  /** The environment picked in each suite, by suite id. Unset: the site each test was recorded on. */
  const [envChoice, setEnvChoice] = useState<Record<string, string>>({})
  /** The environment form open in a suite: a new environment, or `env` to edit. */
  const [envForm, setEnvForm] = useState<{ suiteId: string; env?: TestEnvironment } | null>(null)
  const [suiteRun, setSuiteRun] = useState<{ suiteId: string; done: number; total: number } | null>(null)
  const [suiteResults, setSuiteResults] = useState<Record<string, { passed: number; total: number; env?: string; stopped: boolean }>>({})
  const stopSuite = useRef(false)
  const [editing, setEditing] = useState<TestCase | null>(null)
  /** Which name form is open: a new suite, or a new group in the suite with this id. */
  const [adding, setAdding] = useState<'suite' | string | null>(null)
  const [error, setError] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string; error?: string } | null>(null)
  const saveName = async (): Promise<void> => {
    if (!renaming) return
    try {
      await api.invoke('tests:rename', { id: renaming.id, name: renaming.name })
      setRenaming(null)
      await onChange()
    } catch (err) {
      setRenaming({ ...renaming, error: errorText(err) })
    }
  }

  useEffect(() => api.on('replay:progress', (p: { index: number; total: number }) => setProgress(p)), [])

  /** The environment picked for the test's suite, if any. */
  const envFor = (t: TestCase): TestEnvironment | undefined => {
    const suite = findPlace(suites, t)?.suite
    return suite?.environments?.find((e) => e.id === envChoice[suite.id])
  }

  /** Runs headless unless `visible`, which shows the browser so you can watch. Uses the environment picked for its suite. */
  const runTest = async (t: TestCase, visible: boolean): Promise<boolean> => {
    const env = envFor(t)
    setRunning(t.id)
    setProgress(null)
    try {
      const r = await api.invoke<ReplayResult>('replay:run', { id: t.id, visible, ...(env ? { environmentId: env.id } : {}) })
      setResults((prev) => ({ ...prev, [t.id]: { ...r, env: env?.name } }))
      if (r.reportId) await onChange()
      return r.ok
    } catch (err) {
      setResults((prev) => ({ ...prev, [t.id]: { ok: false, error: errorText(err), env: env?.name } }))
      return false
    } finally {
      setRunning(null)
    }
  }

  /** Replays every test in the suite, one after another, headless. */
  const runSuite = async (suite: TestSuite): Promise<void> => {
    const suiteTests = inSuite(suite.id)
    const env = suite.environments?.find((e) => e.id === envChoice[suite.id])
    stopSuite.current = false
    setSuiteResults(({ [suite.id]: _old, ...rest }) => rest)
    let passed = 0
    let done = 0
    try {
      for (const t of suiteTests) {
        if (stopSuite.current) break
        setSuiteRun({ suiteId: suite.id, done, total: suiteTests.length })
        if (await runTest(t, false)) passed++
        done++
      }
    } finally {
      setSuiteRun(null)
      setSuiteResults((prev) => ({ ...prev, [suite.id]: { passed, total: done, env: env?.name, stopped: done < suiteTests.length } }))
    }
  }
  const busy = running !== null || suiteRun !== null

  if (editing) {
    return (
      <TestEditor
        key={editing.id}
        test={editing}
        onClose={() => setEditing(null)}
        onSaved={async (t) => {
          setResults(({ [t.id]: _old, ...rest }) => rest) // the last result was for the old steps
          setEditing(null)
          await onChange()
        }}
      />
    )
  }

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    }
    await onChange()
  }

  const placed = tests.map((t) => ({ test: t, place: findPlace(suites, t) }))
  const inGroup = (groupId: string): TestCase[] => placed.filter(({ place }) => place?.group?.id === groupId).map(({ test }) => test)
  const inSuiteOnly = (suiteId: string): TestCase[] =>
    placed.filter(({ place }) => place?.suite.id === suiteId && !place.group).map(({ test }) => test)
  const noSuite = placed.filter(({ place }) => !place).map(({ test }) => test)
  /** The suite's tests in the order they're listed: its own, then each group's. */
  const inSuite = (suiteId: string): TestCase[] => {
    const suite = suites.find((s) => s.id === suiteId)
    return suite ? [...inSuiteOnly(suiteId), ...suite.groups.flatMap((g) => inGroup(g.id))] : []
  }

  const row = (t: TestCase) => {
    const r = results[t.id]
    return (
      <li key={t.id}>
        <div className="grow">
          {renaming?.id === t.id ? (
            <form
              className="rename"
              onSubmit={(e) => {
                e.preventDefault()
                void saveName()
              }}
            >
              <input
                aria-label="Test name"
                autoFocus
                required
                value={renaming.name}
                onChange={(e) => setRenaming({ id: t.id, name: e.target.value })}
                onKeyDown={(e) => e.key === 'Escape' && setRenaming(null)}
              />
              <button className="primary" type="submit" disabled={!renaming.name.trim()}>
                Save
              </button>
              <button className="ghost" type="button" onClick={() => setRenaming(null)}>
                Cancel
              </button>
              {renaming.error && <p className="error" role="alert">{renaming.error}</p>}
            </form>
          ) : (
            <div className="title">{t.name}</div>
          )}
          <div className="muted">
            {t.steps.length} steps
            {checkCount(t) ? ` · ${checkCount(t)} check${checkCount(t) === 1 ? '' : 's'}` : ''} · {browserLabel(t.browser)} ·{' '}
            {formatDate(t.createdAt)}
          </div>
          {running === t.id && progress && (
            <div className="muted" aria-live="polite">
              Step {progress.index + 1} of {progress.total}
            </div>
          )}
          {r && running !== t.id && (
            <div className={r.ok ? 'ok' : 'error'} role="status">
              {r.ok ? 'Passed' : 'Failed'}
              {r.env ? ` on ${r.env}` : ''}
              {r.ok
                ? 'checks' in r && r.checks
                  ? ` · ${r.checks.passed} of ${r.checks.total} checks met`
                  : ''
                : `${'failedStepIndex' in r && r.failedStepIndex !== undefined ? ` at step ${r.failedStepIndex + 1}` : ''}: ${r.error}`}
              {'reportId' in r && r.reportId && (
                <button className="link" onClick={() => api.invoke('reports:open', r.reportId)}>
                  Open report
                </button>
              )}
            </div>
          )}
        </div>
        {suites.length > 0 && (
          <PlaceSelect
            label={`Suite for ${t.name}`}
            suites={suites}
            value={placeValueOf(findPlace(suites, t))}
            disabled={running === t.id || suiteRun !== null}
            onChange={(value) => act(() => api.invoke('tests:move', { testId: t.id, place: placeFromValue(suites, value) }))}
          />
        )}
        <button className="primary" disabled={busy} onClick={() => runTest(t, false)} title={envFor(t) ? `Replay on ${envFor(t)!.name}` : undefined}>
          {running === t.id ? 'Replaying…' : 'Replay'}
        </button>
        <button className="ghost" disabled={busy} title="Replay with the browser showing" onClick={() => runTest(t, true)}>
          Watch replay
        </button>
        <button className="ghost" disabled={renaming?.id === t.id} onClick={() => setRenaming({ id: t.id, name: t.name })}>
          Rename
        </button>
        <button className="ghost" disabled={busy} onClick={() => setEditing(t)}>
          Edit
        </button>
        <button
          className="ghost"
          disabled={busy}
          onClick={async () => {
            if (confirm(`Delete “${t.name}”?`)) await act(() => api.invoke('tests:delete', t.id))
          }}
        >
          Delete
        </button>
      </li>
    )
  }

  return (
    <section className="panel">
      <header className="head">
        <div>
          <h1>Tests</h1>
          <p className="sub">Passed recordings you can replay, in suites and groups. Replays run in the background; watch one to see the browser.</p>
        </div>
        <button className="ghost" onClick={() => setAdding('suite')}>
          New suite
        </button>
      </header>
      {adding === 'suite' && (
        <NameForm
          label="Suite name"
          placeholder="Farm House"
          submit="Create suite"
          onCancel={() => setAdding(null)}
          onSubmit={async (name) => {
            await api.invoke('suites:create', name)
            setAdding(null)
            await onChange()
          }}
        />
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {suites.length === 0 && tests.length === 0 && (
        <p className="empty">No tests yet. Record a run and mark it passed to save it here. Create a suite to group your tests.</p>
      )}
      {suites.map((suite) => {
        const suiteTests = inSuiteOnly(suite.id)
        return (
          <section key={suite.id} className="suite" aria-labelledby={`suite-${suite.id}`}>
            <header className="row">
              <h2 id={`suite-${suite.id}`} className="grow">
                {suite.name}
              </h2>
              <button className="ghost" aria-label={`New group in ${suite.name}`} onClick={() => setAdding(suite.id)}>
                New group
              </button>
              <button className="ghost" aria-label={`New environment in ${suite.name}`} onClick={() => setEnvForm({ suiteId: suite.id })}>
                New environment
              </button>
              <button
                className="ghost"
                aria-label={`Delete suite ${suite.name}`}
                // Only an empty suite is deleted, so there's nothing to confirm.
                onClick={() => act(() => api.invoke('suites:delete', suite.id))}
              >
                Delete suite
              </button>
            </header>
            {adding === suite.id && (
              <NameForm
                label="Group name"
                placeholder="Eggs"
                submit="Create group"
                onCancel={() => setAdding(null)}
                onSubmit={async (name) => {
                  await api.invoke('groups:create', { suiteId: suite.id, name })
                  setAdding(null)
                  await onChange()
                }}
              />
            )}
            {envForm?.suiteId === suite.id && (
              <EnvironmentForm
                key={envForm.env?.id ?? 'new'}
                initial={envForm.env}
                onCancel={() => setEnvForm(null)}
                onSubmit={async (env) => {
                  if (envForm.env) await api.invoke('environments:update', { suiteId: suite.id, id: envForm.env.id, ...env })
                  else {
                    const created = await api.invoke<TestEnvironment>('environments:create', { suiteId: suite.id, ...env })
                    setEnvChoice((prev) => ({ ...prev, [suite.id]: created.id }))
                  }
                  setEnvForm(null)
                  await onChange()
                }}
              />
            )}
            <SuiteRunBar
              suite={suite}
              testCount={inSuite(suite.id).length}
              envId={suite.environments?.some((e) => e.id === envChoice[suite.id]) ? envChoice[suite.id] : ''}
              onPickEnv={(id) => setEnvChoice((prev) => ({ ...prev, [suite.id]: id }))}
              busy={busy}
              run={suiteRun?.suiteId === suite.id ? suiteRun : null}
              result={suiteResults[suite.id]}
              onRun={() => runSuite(suite)}
              onStop={() => (stopSuite.current = true)}
              onEdit={(env) => setEnvForm({ suiteId: suite.id, env })}
              onDelete={async (env) => {
                if (confirm(`Delete the “${env.name}” environment?`)) await act(() => api.invoke('environments:delete', { suiteId: suite.id, id: env.id }))
              }}
            />
            {suiteTests.length > 0 && <ul className="list">{suiteTests.map(row)}</ul>}
            {suiteTests.length === 0 && suite.groups.length === 0 && adding !== suite.id && (
              <p className="muted">No tests yet. Pick this suite when you record, or move a test here. Add groups, such as “Eggs”, to sort its tests.</p>
            )}
            {suite.groups.map((group) => {
              const groupTests = inGroup(group.id)
              return (
                <section key={group.id} className="group" aria-labelledby={`group-${group.id}`}>
                  <header className="row">
                    <h3 id={`group-${group.id}`} className="grow">
                      {group.name} <span className="count">{groupTests.length}</span>
                    </h3>
                    <button
                      className="link"
                      aria-label={`Delete group ${group.name}`}
                      onClick={() => act(() => api.invoke('groups:delete', { suiteId: suite.id, groupId: group.id }))}
                    >
                      Delete group
                    </button>
                  </header>
                  {groupTests.length ? (
                    <ul className="list">{groupTests.map(row)}</ul>
                  ) : (
                    <p className="muted">No tests in this group. Pick it when you record, or move a test here.</p>
                  )}
                </section>
              )
            })}
          </section>
        )
      })}
      {noSuite.length > 0 && (
        <section className="suite" aria-labelledby={suites.length > 0 ? 'no-suite' : undefined}>
          {suites.length > 0 && <h2 id="no-suite">No suite</h2>}
          <ul className="list">{noSuite.map(row)}</ul>
        </section>
      )}
    </section>
  )
}

/** Picks where a suite's tests run, runs them all, and lists the suite's environments. */
function SuiteRunBar(props: {
  suite: TestSuite
  testCount: number
  envId: string
  onPickEnv: (id: string) => void
  busy: boolean
  run: { done: number; total: number } | null
  result?: { passed: number; total: number; env?: string; stopped: boolean }
  onRun: () => void
  onStop: () => void
  onEdit: (env: TestEnvironment) => void
  onDelete: (env: TestEnvironment) => void
}) {
  const envs = props.suite.environments ?? []
  if (!envs.length && !props.testCount) return null
  const r = props.result
  return (
    <div className="envbar">
      {props.testCount > 0 && (
        <div className="row">
          {envs.length > 0 && (
            <label className="inline">
              Run against
              <select value={props.envId} disabled={props.busy} onChange={(e) => props.onPickEnv(e.target.value)}>
                <option value="">Recorded site</option>
                {envs.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {props.run ? (
            <>
              <span className="muted" aria-live="polite">
                Running test {props.run.done + 1} of {props.run.total}…
              </span>
              <button className="ghost" onClick={props.onStop}>
                Stop after this test
              </button>
            </>
          ) : (
            <button className="ghost" disabled={props.busy} onClick={props.onRun}>
              Run suite
            </button>
          )}
          {r && !props.run && (
            <span className={r.passed === r.total && !r.stopped ? 'ok' : 'error'} role="status">
              {r.passed} of {r.total} passed{r.env ? ` on ${r.env}` : ''}
              {r.stopped ? ' · stopped' : ''}
            </span>
          )}
        </div>
      )}
      {envs.length > 0 && (
        <ul className="envs" aria-label={`Environments of ${props.suite.name}`}>
          {envs.map((e) => (
            <li key={e.id}>
              <strong>{e.name}</strong> <code>{e.baseUrl}</code>
              <button className="link" aria-label={`Edit environment ${e.name}`} onClick={() => props.onEdit(e)}>
                Edit
              </button>
              <button className="link" aria-label={`Delete environment ${e.name}`} disabled={props.busy} onClick={() => props.onDelete(e)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Edits a saved test: its name, start URL, browser and steps. */
function TestEditor({ test, onClose, onSaved }: { test: TestCase; onClose: () => void; onSaved: (t: TestCase) => Promise<void> }) {
  const [name, setName] = useState(test.name)
  const [startUrl, setStartUrl] = useState(test.startUrl)
  const [browser, setBrowser] = useState<BrowserKind>(test.browser)
  // Rows keep their key when moved, so inputs keep focus.
  const [rows, setRows] = useState(() => test.steps.map((step, key) => ({ key, step })))
  const steps = rows.map((r) => r.step)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const update = (i: number, patch: Partial<Step>): void =>
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, step: { ...r.step, ...patch } as Step } : r)))
  const move = (i: number, by: -1 | 1): void =>
    setRows((prev) => {
      const next = [...prev]
      ;[next[i], next[i + by]] = [next[i + by], next[i]]
      return next
    })

  const save = async (): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      const edit: TestEdit = { name, startUrl, browser, steps }
      await onSaved(await api.invoke<TestCase>('tests:update', test.id, edit))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="panel">
      <header className="head">
        <div>
          <h1>Edit test</h1>
          <p className="sub">Change what the test does on replay. To add actions, record a new run.</p>
        </div>
      </header>
      <form className="form" onSubmit={(e) => (e.preventDefault(), void save())}>
        <label>
          Test name
          <input required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Start URL
          <input required value={startUrl} onChange={(e) => setStartUrl(e.target.value)} />
        </label>
        <fieldset>
          <legend>Browser</legend>
          <div className="segmented">
            {BROWSERS.map((b) => (
              <label key={b.value} className={browser === b.value ? 'on' : ''}>
                <input type="radio" name="edit-browser" value={b.value} checked={browser === b.value} onChange={() => setBrowser(b.value)} />
                {b.label}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Steps</legend>
          <ol className="steps edit">
            {rows.map(({ key, step: s }, i) => (
              <li key={key} role="group" aria-label={`Step ${i + 1}`}>
                <span className={`tag ${s.type}`}>{s.type}</span>
                <div className="fields">
                  {i === 0 ? <span className="muted">Opens the start URL.</span> : <StepFields step={s} onChange={(p) => update(i, p)} />}
                </div>
                {i > 0 && (
                  <div className="stepactions">
                    <button type="button" className="icon" aria-label={`Move step ${i + 1} up`} disabled={i === 1} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button type="button" className="icon" aria-label={`Move step ${i + 1} down`} disabled={i === steps.length - 1} onClick={() => move(i, 1)}>
                      ↓
                    </button>
                    <button type="button" className="link" aria-label={`Remove step ${i + 1}`} onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </fieldset>
        <div className="row end">
          <button type="button" className="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </section>
  )
}

/** The editable fields of one step. */
function StepFields({ step, onChange }: { step: Step; onChange: (patch: Partial<Step>) => void }) {
  const field = (label: string, value: string, key: string, opts: { type?: string; mono?: boolean } = {}) => (
    <label className={opts.mono === false ? undefined : 'mono'}>
      {label}
      <input type={opts.type ?? 'text'} value={value} onChange={(e) => onChange({ [key]: e.target.value } as Partial<Step>)} />
    </label>
  )
  const selector = 'selector' in step ? field(step.type === 'check' && step.selector === PAGE ? 'Selector (body is the whole page)' : 'Selector', step.selector, 'selector') : null
  switch (step.type) {
    case 'navigate':
      return field('URL', step.url, 'url')
    case 'click':
      return (
        <>
          {step.text && <span className="muted">“{step.text}”</span>}
          {selector}
        </>
      )
    case 'fill':
      return (
        <>
          {selector}
          {step.secret ? (
            field('Text (password)', step.value, 'value', { type: 'password', mono: false })
          ) : (
            // A textarea keeps line breaks typed into a recorded <textarea>.
            <label>
              Text
              <textarea rows={Math.min(6, step.value.split('\n').length)} value={step.value} onChange={(e) => onChange({ value: e.target.value })} />
            </label>
          )}
        </>
      )
    case 'select':
      return (
        <>
          {selector}
          {field('Value', step.value, 'value')}
        </>
      )
    case 'press':
      return (
        <>
          <span className="muted">Press {step.key}</span>
          {selector}
        </>
      )
    case 'capture':
      return (
        <>
          {field('Name', step.name, 'name')}
          {selector}
        </>
      )
    case 'check':
      return (
        <>
          {selector}
          <div className="row">
            <label>
              Match
              <select value={step.match} onChange={(e) => onChange({ match: e.target.value as CheckMatch })}>
                <option value="contains">Contains</option>
                <option value="equals">Is exactly</option>
                <option value="excludes">Doesn’t contain</option>
              </select>
            </label>
            <label className="grow mono">
              Expected text
              <input value={step.expected} onChange={(e) => onChange({ expected: e.target.value })} />
            </label>
          </div>
        </>
      )
  }
}

function ReportsView({ reports, onChange }: { reports: ReportSummary[]; onChange: () => Promise<void> }) {
  return (
    <section className="panel">
      <header className="head">
        <div>
          <h1>Reports</h1>
          <p className="sub">Failure reports from recordings and replays.</p>
        </div>
      </header>
      {reports.length === 0 ? (
        <p className="empty">No reports. Failed runs create one here.</p>
      ) : (
        <ul className="list">
          {reports.map((r) => (
            <li key={r.id}>
              <div className="grow">
                <div className="title">{r.testName}</div>
                <div className="muted">
                  {r.source === 'replay' ? 'Replay' : 'Recording'} · {formatDate(r.createdAt)}
                </div>
                <div className="note">{r.qaNote}</div>
              </div>
              <button className="primary" onClick={() => api.invoke('reports:open', r.id)}>
                Open
              </button>
              <button className="ghost" onClick={() => api.invoke('reports:reveal', r.id)}>
                Show file
              </button>
              <button
                className="ghost"
                onClick={async () => {
                  if (!confirm('Delete this report?')) return
                  await api.invoke('reports:delete', r.id)
                  await onChange()
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
