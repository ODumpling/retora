import type {
  BrowserKind,
  CaptureOptions,
  RecordFinishRequest,
  RecordFinishResult,
  RecordStartRequest,
  ReplayResult,
  Report,
  Step
} from '../shared/types'
import type { BrowserHandle } from './browsers'
import { evaluate, type CdpSession } from './cdp'
import { snapshotDatabase } from './db'
import { NetworkCapture } from './network'
import { Recorder } from './recorder'
import { redactHeaders } from './report'
import { replay, StepError } from './replayer'
import { Screencast } from './screencast'
import { Store } from './store'

export type Launcher = (kind: BrowserKind) => Promise<BrowserHandle>
export type Emit = (channel: string, payload?: unknown) => void

interface ActiveRecording {
  req: RecordStartRequest & { startUrl: string }
  handle: BrowserHandle
  recorder: Recorder
  network?: NetworkCapture
  screencast: Screencast
  closed: boolean
}

export function normalizeUrl(input: string): string {
  const v = input.trim()
  if (!v) throw new Error('Enter a start URL.')
  const local = /^(localhost|127\.|\[::1\])/i.test(v)
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(v) ? v : `${local ? 'http' : 'https'}://${v}`)
  } catch {
    throw new Error(`Not a valid URL: ${v}`)
  }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) throw new Error('Use an http or https URL.')
  return url.toString()
}

/** Owns the recording and replay lifecycle. Independent of Electron so it can be tested. */
export class Controller {
  private active?: ActiveRecording
  /** Bumped by cancelRecording so a start still launching its browser gives up. */
  private startGeneration = 0
  private replaying = false

  constructor(
    private store: Store,
    private launch: Launcher,
    private emit: Emit
  ) {}

  get isRecording(): boolean {
    return !!this.active
  }

  async startRecording(input: RecordStartRequest): Promise<void> {
    if (this.active) throw new Error('A recording is already in progress.')
    if (!input.name.trim()) throw new Error('Give the test a name.')
    const req = { ...input, name: input.name.trim(), startUrl: normalizeUrl(input.startUrl) }
    const generation = ++this.startGeneration
    const handle = await this.launch(req.browser)
    if (generation !== this.startGeneration || this.active) {
      await handle.close()
      throw new Error('Recording was cancelled.')
    }
    const recorder = new Recorder(handle.session)
    const screencast = new Screencast(handle.session)
    const active: ActiveRecording = { req, handle, recorder, screencast, closed: false }
    this.active = active
    handle.onClosed(() => {
      active.closed = true
      if (this.active === active) this.emit('record:closed')
    })
    recorder.onStep((step) => {
      screencast.pin()
      this.emit('record:step', step)
    })
    try {
      await screencast.start()
      if (req.capture.network) {
        active.network = new NetworkCapture(handle.session)
        await active.network.start()
      }
      await recorder.start(req.startUrl)
    } catch (err) {
      this.active = undefined
      await handle.close()
      throw err
    }
  }

  async finishRecording({ verdict, qaNote }: RecordFinishRequest): Promise<RecordFinishResult> {
    const a = this.active
    if (!a) throw new Error('No recording in progress.')
    if (verdict === 'fail' && !qaNote.trim()) throw new Error('Describe what failed.')
    // Text typed just before finishing is still buffered in the page.
    if (!a.closed) await evaluate(a.handle.session, 'window.__retoraFlush?.()').catch(() => undefined)
    // The recording stays active until saved, so a failed save can be retried.
    const result = await this.saveRecording(a, verdict, qaNote)
    this.active = undefined
    await a.handle.close()
    return result
  }

  private async saveRecording(
    a: ActiveRecording,
    verdict: RecordFinishRequest['verdict'],
    qaNote: string
  ): Promise<RecordFinishResult> {
    if (verdict === 'pass') {
      const test = {
        id: Store.newId(),
        name: a.req.name,
        startUrl: a.req.startUrl,
        browser: a.req.browser,
        // Rects only place highlights on this run's frames; a replay has its own layout.
        steps: a.recorder.steps.map(({ rect: _rect, ...s }) => s as Step),
        capture: a.req.capture,
        createdAt: Date.now()
      }
      await this.store.saveTest(test)
      return { kind: 'test', test }
    }
    const report = await this.buildReport({
      testName: a.req.name,
      source: 'recording',
      browser: a.req.browser,
      startUrl: a.req.startUrl,
      qaNote: qaNote.trim(),
      steps: a.recorder.steps,
      session: a.closed ? undefined : a.handle.session,
      network: a.network,
      screencast: a.screencast,
      capture: a.req.capture
    })
    await this.store.saveReport(report)
    return { kind: 'report', report: summary(report) }
  }

  async cancelRecording(): Promise<void> {
    this.startGeneration++
    const a = this.active
    this.active = undefined
    await a?.handle.close()
  }

  async replayTest(id: string): Promise<ReplayResult> {
    if (this.replaying) throw new Error('A replay is already running.')
    const test = await this.store.getTest(id)
    this.replaying = true
    let handle: BrowserHandle | undefined
    let network: NetworkCapture | undefined
    let screencast: Screencast | undefined
    const startedAt: number[] = []
    try {
      handle = await this.launch(test.browser)
      screencast = new Screencast(handle.session)
      await screencast.start()
      if (test.capture.network) {
        network = new NetworkCapture(handle.session)
        await network.start()
      }
      await replay(handle.session, test.steps, {
        onStep: (index) => {
          startedAt[index] = Date.now()
          screencast?.pin()
          this.emit('replay:progress', { testId: id, index, total: test.steps.length })
        }
      })
      return { ok: true }
    } catch (err) {
      const failedStepIndex = err instanceof StepError ? err.stepIndex : undefined
      const error = (err as Error).message
      const report = await this.buildReport({
        testId: test.id,
        testName: test.name,
        source: 'replay',
        browser: test.browser,
        startUrl: test.startUrl,
        qaNote:
          failedStepIndex !== undefined
            ? `Automated replay failed at step ${failedStepIndex + 1}: ${error}`
            : `Automated replay could not run: ${error}`,
        steps: test.steps.map((s, i) => ({ ...s, at: startedAt[i] ?? 0 })),
        failedStepIndex,
        error,
        session: handle?.session,
        network,
        screencast,
        capture: test.capture
      })
      await this.store.saveReport(report)
      return { ok: false, error, failedStepIndex, reportId: report.id }
    } finally {
      this.replaying = false
      await handle?.close()
    }
  }

  private async buildReport(o: {
    testId?: string
    testName: string
    source: Report['source']
    browser: BrowserKind
    startUrl: string
    qaNote: string
    steps: Step[]
    failedStepIndex?: number
    error?: string
    session?: CdpSession
    network?: NetworkCapture
    screencast?: Screencast
    capture: CaptureOptions
  }): Promise<Report> {
    let screenshot: string | undefined
    if (o.session) {
      screenshot = await o.session
        .send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
        .then((r) => r.data)
        .catch(() => undefined)
    }
    await o.screencast?.stop()
    return {
      id: Store.newId(),
      testId: o.testId,
      testName: o.testName,
      source: o.source,
      browser: o.browser,
      startUrl: o.startUrl,
      qaNote: o.qaNote,
      steps: o.steps.map((s) => (s.type === 'fill' && s.secret ? { ...s, value: '••••••' } : s)),
      failedStepIndex: o.failedStepIndex,
      error: o.error,
      screenshot,
      frames: o.screencast?.snapshot(),
      network: o.capture.network
        ? (o.network?.snapshot() ?? []).map((e) => ({
            ...e,
            postData: e.postData && maskSecrets(e.postData, o.steps),
            requestHeaders: redactHeaders(e.requestHeaders),
            responseHeaders: e.responseHeaders && redactHeaders(e.responseHeaders)
          }))
        : undefined,
      database: o.capture.database ? await snapshotDatabase(o.capture.database) : undefined,
      createdAt: Date.now()
    }
  }
}

/** Replaces typed password values in a request body (raw, form-encoded or JSON-escaped). */
export function maskSecrets(body: string, steps: Step[]): string {
  const forms = new Set<string>()
  for (const s of steps) {
    if (s.type !== 'fill' || !s.secret || !s.value) continue
    forms.add(s.value)
    forms.add(encodeURIComponent(s.value.toWellFormed()))
    forms.add(new URLSearchParams({ v: s.value }).toString().slice(2))
    forms.add(JSON.stringify(s.value).slice(1, -1))
  }
  // Find every match in the original body and merge overlapping ones, so no characters leak.
  const spans: [number, number][] = []
  for (const f of forms) {
    for (let i = body.indexOf(f); i !== -1; i = body.indexOf(f, i + 1)) spans.push([i, i + f.length])
  }
  spans.sort((a, b) => a[0] - b[0])
  let out = ''
  let pos = 0
  for (const [start, end] of spans) {
    if (end <= pos) continue
    if (start >= pos) out += body.slice(pos, start) + '••••••'
    pos = end
  }
  return out + body.slice(pos)
}

function summary(r: Report) {
  return { id: r.id, testName: r.testName, source: r.source, qaNote: r.qaNote, createdAt: r.createdAt }
}
