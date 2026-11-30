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
  TestCase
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

  const refresh = useCallback(async () => {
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
            onFinished={async (r) => {
              await refresh()
              setView(r.kind === 'test' ? 'tests' : 'reports')
            }}
          />
        </div>
        <div hidden={view !== 'tests'}>
          <TestsView tests={tests} onChange={refresh} />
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

function RecordView({ onFinished }: { onFinished: (r: RecordFinishResult) => void }) {
  const [name, setName] = useState('')
  const [startUrl, setStartUrl] = useState('')
  const [browser, setBrowser] = useState<BrowserKind>('chrome')
  const [network, setNetwork] = useState(true)
  const [useDb, setUseDb] = useState(false)
  const [db, setDb] = useState<DbConfig>({ kind: 'postgres', connectionString: '', queries: [] })
  const [dbStatus, setDbStatus] = useState<string>('')

  const [recording, setRecording] = useState(false)
  const [steps, setSteps] = useState<Step[]>([])
  const [browserClosed, setBrowserClosed] = useState(false)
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
      const req: RecordStartRequest = { name, startUrl, browser, capture: { network, database: useDb ? db : null } }
      setSteps([])
      setBrowserClosed(false)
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
            <p className="sub">
              {browserClosed ? (
                <>The browser was closed. You can still mark the result.</>
              ) : (
                <>
                  <span className="dot" aria-hidden /> Recording in {browserLabel(browser)}. Use the page, then mark the result.
                </>
              )}
            </p>
          </div>
          <button className="ghost" disabled={busy} onClick={() => run(async () => { await api.invoke('record:cancel'); setRecording(false) })}>
            Discard
          </button>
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
        {!failing && <CheckTools steps={steps} disabled={busy || browserClosed} onError={setError} />}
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
          <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout with saved card" />
        </label>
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

function TestsView({ tests, onChange }: { tests: TestCase[]; onChange: () => Promise<void> }) {
  const [running, setRunning] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ index: number; total: number } | null>(null)
  const [results, setResults] = useState<Record<string, ReplayResult | { ok: false; error: string }>>({})

  useEffect(() => api.on('replay:progress', (p: { index: number; total: number }) => setProgress(p)), [])

  const runTest = async (t: TestCase): Promise<void> => {
    setRunning(t.id)
    setProgress(null)
    try {
      const r = await api.invoke<ReplayResult>('replay:run', t.id)
      setResults((prev) => ({ ...prev, [t.id]: r }))
      if (r.reportId) await onChange()
    } catch (err) {
      setResults((prev) => ({ ...prev, [t.id]: { ok: false, error: errorText(err) } }))
    } finally {
      setRunning(null)
    }
  }

  return (
    <section className="panel">
      <header className="head">
        <div>
          <h1>Tests</h1>
          <p className="sub">Passed recordings you can replay.</p>
        </div>
      </header>
      {tests.length === 0 ? (
        <p className="empty">No tests yet. Record a run and mark it passed to save it here.</p>
      ) : (
        <ul className="list">
          {tests.map((t) => {
            const r = results[t.id]
            return (
              <li key={t.id}>
                <div className="grow">
                  <div className="title">{t.name}</div>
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
                      {r.ok ? `Passed${'checks' in r && r.checks ? ` · ${r.checks.passed} of ${r.checks.total} checks met` : ''}` : `Failed${'failedStepIndex' in r && r.failedStepIndex !== undefined ? ` at step ${r.failedStepIndex + 1}` : ''}: ${r.error}`}
                      {'reportId' in r && r.reportId && (
                        <button className="link" onClick={() => api.invoke('reports:open', r.reportId)}>
                          Open report
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <button className="primary" disabled={running !== null} onClick={() => runTest(t)}>
                  {running === t.id ? 'Replaying…' : 'Replay'}
                </button>
                <button
                  className="ghost"
                  disabled={running !== null}
                  onClick={async () => {
                    if (!confirm(`Delete “${t.name}”?`)) return
                    await api.invoke('tests:delete', t.id)
                    await onChange()
                  }}
                >
                  Delete
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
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
