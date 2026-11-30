import { useCallback, useEffect, useState } from 'react'
import icon from '../icon.svg'
import { describeStep } from '../../shared/steps'
import type {
  BrowserKind,
  DbConfig,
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
  const [failing, setFailing] = useState(false)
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

  const finish = (verdict: 'pass' | 'fail'): Promise<void> =>
    run(async () => {
      const result = await api.invoke<RecordFinishResult>('record:finish', { verdict, qaNote })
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
            <li key={i}>
              <span className={`tag ${s.type}`}>{s.type}</span>
              <span className="desc">{describeStep(s)}</span>
            </li>
          ))}
        </ol>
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
                {busy ? 'Creating report…' : 'Create failure report'}
              </button>
            </div>
          </div>
        ) : (
          <div className="row verdict">
            <button className="danger" disabled={busy} onClick={() => setFailing(true)}>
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

function TestsView({ tests, onChange }: { tests: TestCase[]; onChange: () => Promise<void> }) {
  const [running, setRunning] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ index: number; total: number } | null>(null)
  const [results, setResults] = useState<Record<string, ReplayResult | { ok: false; error: string }>>({})
  const [editing, setEditing] = useState<{ id: string; name: string; error?: string } | null>(null)

  const saveName = async (): Promise<void> => {
    if (!editing) return
    try {
      await api.invoke('tests:rename', { id: editing.id, name: editing.name })
      setEditing(null)
      await onChange()
    } catch (err) {
      setEditing({ ...editing, error: errorText(err) })
    }
  }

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
                  {editing?.id === t.id ? (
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
                        value={editing.name}
                        onChange={(e) => setEditing({ id: t.id, name: e.target.value })}
                        onKeyDown={(e) => e.key === 'Escape' && setEditing(null)}
                      />
                      <button className="primary" type="submit" disabled={!editing.name.trim()}>
                        Save
                      </button>
                      <button className="ghost" type="button" onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                      {editing.error && <p className="error" role="alert">{editing.error}</p>}
                    </form>
                  ) : (
                    <div className="title">{t.name}</div>
                  )}
                  <div className="muted">
                    {t.steps.length} steps · {browserLabel(t.browser)} · {formatDate(t.createdAt)}
                  </div>
                  {running === t.id && progress && (
                    <div className="muted" aria-live="polite">
                      Step {progress.index + 1} of {progress.total}
                    </div>
                  )}
                  {r && running !== t.id && (
                    <div className={r.ok ? 'ok' : 'error'} role="status">
                      {r.ok ? 'Passed' : `Failed${'failedStepIndex' in r && r.failedStepIndex !== undefined ? ` at step ${r.failedStepIndex + 1}` : ''}: ${r.error}`}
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
                  disabled={editing?.id === t.id}
                  onClick={() => setEditing({ id: t.id, name: t.name })}
                >
                  Rename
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
