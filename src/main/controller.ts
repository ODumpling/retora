import { access } from 'node:fs/promises'
import {
  comparedUrl,
  excerpt,
  fillTemplate,
  isStateMatch,
  isValidName,
  normalizeText,
  PAGE,
  PAGE_URL,
  referencedNames,
  stateMatches,
  suiteValues,
  TEXT_MATCHES,
  textMatches,
  unknownNamesText,
  unknownRandomText,
  type Vars
} from '../shared/checks'
import { generatedKind, isUnknownRandom } from '../shared/generated'
import { cleanData, rowSummary, rowsResult, rowValues } from '../shared/data'
import { validateScreen } from '../shared/screens'
import { cleanBoxPoint, DEFAULT_CHECK_WAIT_MS, MAX_WAIT_MS, runsInTab, stepList } from '../shared/steps'
import { generatedForRun, namesUsed, queryNames, quotedNamesProblem, queryStepNames, type SqlDialect } from '../shared/queries'
import { isCriterion, isUnmet, isValidStatus, isValidUrlPattern, judgeRequest, normalizeMethod, normalizeUrlPattern, requestMatches, windowStart } from '../shared/requests'
import { mockUrl, normalizedMocks, validateMocks } from '../shared/mocks'
import type {
  BrowserKind,
  CaptureOptions,
  CheckResult,
  ConsoleError,
  DataRow,
  DbConfig,
  FoundBy,
  Locator,
  PastReplay,
  NetworkEntry,
  NewCheckStep,
  PickedElement,
  RecordFinishRequest,
  RecordFinishResult,
  RecentRequests,
  RecordStartRequest,
  ReplayResult,
  RowResult,
  RunnableTest,
  SharedSteps,
  SharedStepsEdit,
  QueryResult,
  Report,
  RequestResult,
  SavedState,
  SavedStateSummary,
  StateMatch,
  SuiteRunState,
  TextMatch,
  ScreenSize,
  Step,
  SuiteRunDone,
  TestCase,
  TestEdit,
  TestEnvironment,
  TestStep,
  UseSharedStep,
  TestPlace,
  TestSuite,
  ShotImages,
  ShotPreview,
  ShotRegion,
  ShotViewport,
  UploadFile
} from '../shared/types'
import { isBaselineId, validRegions, validThreshold } from '../shared/screenshots'
import { pngSize, viewportOf } from './screenshot'
import { cleanLocators } from '../shared/locators'
import { findShared, resultForTest, runnableTest, sharedIds, typedSteps, usesAnyShared, usesShared, type StepOrigin } from '../shared/sharedSteps'
import { scrollOffset } from '../shared/scroll'
import { parallelOf, runPool, SCHEDULED_RUN_BUSY, suiteTests } from '../shared/suiteRun'
import { safeFileName } from '../shared/uploads'
import { Tabs, type BrowserHandle, type LaunchOptions } from './browsers'
import { captureState, loadState } from './browserState'
import { evaluate, type CdpSession } from './cdp'
import { ConsoleCapture } from './console'
import { controlsTransaction, databaseQueries, snapshotDatabase } from './db'
import { exportScript, isScriptLanguage, scriptFileName, type ScriptLanguage } from './exportScript'
import { ResponseMocks } from './mocks'
import { isPageOrFetch, NetworkCapture, RequestLog } from './network'
import { DIALOG_OPEN, Recorder, tabField } from './recorder'
import { redactHeaders } from './report'
import { probeState, readTextNow, replay, runQueryCheck, StepError, takeShot, type QueryRunner, type StepOutcome } from './replayer'
import { Screencast } from './screencast'
import { KeychainError, missingSecrets } from './secrets'
import { hasVideo, placeFields, reportSummary, stateName, Store } from './store'
import { postToSlack, slackMessages } from './slack'
import { normalizeUrl, retarget } from './urls'

export type Launcher = (kind: BrowserKind, opts: LaunchOptions) => Promise<BrowserHandle>
export type Emit = (channel: string, payload?: unknown) => void
export type PostSlack = (webhookUrl: string, message: { text: string }) => Promise<void>

interface ActiveRecording {
  req: RecordStartRequest & { startUrl: string }
  handle: BrowserHandle
  recorder: Recorder
  /** The page's size as recording began, for the report of a recording whose browser has closed. */
  viewport?: ScreenSize
  network?: NetworkCapture
  /** Requests the page makes, for network checks; kept whether or not the report captures requests. */
  requests: RequestLog
  /** When recording was paused, so requests made meanwhile (which a replay won't repeat) don't count for a network check. */
  pauses: { from: number; to?: number }[]
  /** A network or database check being added, which may wait for its request or value; pausing waits for it, so it isn't lost. */
  adding?: Promise<unknown>
  screencast: Screencast
  closed: boolean
  /** Id of the test this recording saves as, kept so a retried save overwrites rather than duplicates it. */
  testId?: string
  /** The variables of the suite the test saves into, at their values on the recorded site, for checks to use as `{{name}}`. */
  suiteVars: Vars
  /** Every tab and popup open in the browser besides the first, recorded or not (one opened while paused, say). */
  otherTabs: Set<CdpSession>
  /**
   * Pictures taken for screenshot checks, by id, with the element they're of; those the steps use become baselines
   * when the test is saved. `steps` is how many steps were recorded when one was taken, so a picture of a page since
   * left isn't added.
   */
  shots: Map<string, RecordedShot>
}

/** A picture taken while recording, to become a screenshot check's baseline. */
interface RecordedShot {
  png: Buffer
  el: Pick<PickedElement, 'selector' | 'frame' | 'fallbacks' | 'rect' | 'tab'>
  viewport: ShotViewport
  scroll?: { x: number; y: number }
  steps: number
  /** The last step when it was taken; with `steps`, tells a step removed and another recorded since. */
  last?: Step
}

export { normalizeUrl } from './urls'

/** How a scheduled suite run went: each test's result, in the order the suite lists them. */
export interface SuiteRunOutcome {
  suite: string
  /** The environment it ran against; missing when it used the recorded site. */
  env?: string
  results: { testId: string; testName: string; result: ReplayResult }[]
  /** How many tests the run would have replayed had it not been stopped. */
  total: number
  /** Whether it was stopped before every test ran. */
  stopped: boolean
}

/** The page's viewport size, read in the page. */
const VIEWPORT = '({ width: innerWidth, height: innerHeight })'

/** A size, if it has one: a page not laid out yet measures 0 × 0. */
function positiveSize(s: ScreenSize | undefined): ScreenSize | undefined {
  return s && s.width > 0 && s.height > 0 ? { width: s.width, height: s.height } : undefined
}

/** How long a report waits for its screenshot of the page. */
const SCREENSHOT_TIMEOUT_MS = 5_000
/** Time between the messages of a long Slack alert. */
const SLACK_POST_GAP_MS = 1100

/** Owns the recording and replay lifecycle. Independent of Electron so it can be tested. */
export class Controller {
  private active?: ActiveRecording
  /** Bumped by cancelRecording so a start still launching its browser gives up. */
  private startGeneration = 0
  /** Where a starting recording will save, kept from deletion until the recording is active. */
  private startingPlace?: TestPlace
  /** Replays running now. Headless ones run side by side, as a suite does; a watched one runs alone. */
  private replays = 0
  private watching = false
  /** The suite run its schedule started, while it runs. Other replays can’t start until it ends. */
  private scheduled?: SuiteRunState
  /** Set to stop the scheduled run after the tests it's running. */
  private stopScheduled = false
  /** Suite runs under way in the window, which may be between tests. */
  private suiteHolds = 0
  /** Recordings starting: their browser is opening. */
  private starting = 0
  /** Counts pick requests and cancels, so a cancel during a pick's setup stops it. */
  private picks = 0

  constructor(
    private store: Store,
    private launch: Launcher,
    private emit: Emit,
    /** Runs database checks' queries on a test's database; tests give a stand-in. */
    private queries: (db: DbConfig) => QueryRunner = databaseQueries,
    private postSlack: PostSlack = postToSlack
  ) {}

  get isRecording(): boolean {
    return !!this.active
  }

  async startRecording(input: RecordStartRequest): Promise<void> {
    if (this.active) throw new Error('A recording is already in progress.')
    if (!input.name.trim()) throw new Error('Give the test a name.')
    const { startState: _state, screen: rawScreen, ...fields } = input
    const startState = input.startState?.trim()
    const screen = validateScreen(rawScreen)
    const req = {
      ...fields,
      name: input.name.trim(),
      startUrl: normalizeUrl(input.startUrl),
      ...(startState ? { startState } : {}),
      ...(screen ? { screen } : {})
    }
    const generation = ++this.startGeneration
    this.startingPlace = req.place
    // Counted before the first wait, so a scheduled run can't start while the browser opens.
    this.starting++
    let handle: BrowserHandle
    let state: SavedState | undefined
    try {
      if (req.place) {
        await this.store.checkPlace(req.place).catch((err: Error) => {
          throw new Error(`${err.message} Pick another.`)
        })
      }
      if (req.startState) state = await this.requireState(req.startState, req.startUrl)
      handle = await this.launch(req.browser, { headless: false, screen: req.screen })
    } finally {
      // From here the active recording holds its place (it's set without waiting). A cancelled start's was cleared on cancel.
      if (generation === this.startGeneration) this.startingPlace = undefined
      this.starting--
    }
    if (generation !== this.startGeneration || this.active) {
      await handle.close()
      throw new Error('Recording was cancelled.')
    }
    const recorder = new Recorder(handle.session)
    const screencast = new Screencast(handle.session)
    const active: ActiveRecording = { req, handle, recorder, requests: new RequestLog(handle.session), pauses: [], screencast, closed: false, suiteVars: {}, otherTabs: new Set(), shots: new Map() }
    this.active = active
    handle.onClosed(() => {
      active.closed = true
      recorder.cancelPick()
      recorder.dropUnreadUploads() // saving needn't wait for reads that can't finish
      void recorder.settled().then(() => recorder.dropUnreadUploads()) // nor for uploads still finding their iframes
      if (this.active === active) this.emit('record:closed')
    })
    handle.onUserNavigation?.((kind) => recorder.userNavigated(kind))
    recorder.onStep((step) => {
      screencast.pin()
      this.emit('record:step', step)
    })
    recorder.onStepUpdated((index, step) => {
      screencast.pin()
      this.emit('record:step-updated', { index, step })
    })
    recorder.onActiveTab((session) => screencast.show(session))
    // A window the user opened themselves, found out a moment late: its requests aren't the page's.
    recorder.onTabDropped((session) => {
      active.requests.drop(session)
      active.network?.drop(session)
    })
    try {
      if (state) await loadState(handle.session, state)
      await screencast.start()
      await active.requests.start()
      if (req.capture.network) {
        active.network = new NetworkCapture(handle.session)
        await active.network.start()
      }
      handle.onNewTab((tab) => {
        // Saving a state reads every open tab's storage, whether or not its steps are recorded.
        active.otherTabs.add(tab.session)
        tab.onClosed(() => active.otherTabs.delete(tab.session))
        if (!recorder.addTab(tab)) return
        screencast.add(tab.session).catch(() => undefined)
        active.requests.add(tab.session).catch(() => undefined)
        active.network?.add(tab.session).catch(() => undefined)
      })
      await this.loadSuiteVariables(active)
      await recorder.start(req.startUrl)
      void evaluate<ScreenSize>(handle.session, VIEWPORT)
        .then((v) => (active.viewport = positiveSize(v)))
        .catch(() => undefined)
    } catch (err) {
      // Cancelled meanwhile, another recording may have started.
      if (this.active === active) this.active = undefined
      await handle.close()
      throw err
    }
  }

  /** Reloads the recording's suite variables after the user changed them, so checks added from now on use the new values. */
  async reloadSuiteVariables(): Promise<void> {
    if (this.active) await this.loadSuiteVariables(this.active)
  }

  private async loadSuiteVariables(a: ActiveRecording): Promise<void> {
    const suite = a.req.place && (await this.store.listSuites()).find((s) => s.id === a.req.place!.suiteId)
    a.suiteVars = suiteValues(suite?.variables)
  }

  /** Deletes an empty suite, unless a recording will save into it or one of its groups. */
  async deleteSuite(id: string): Promise<void> {
    if (this.recordingPlaces().some((p) => p.suiteId === id)) {
      throw new Error('The recording in progress saves into this suite. Finish or discard it first.')
    }
    await this.store.deleteSuite(id)
  }

  /** Deletes an empty group, unless a recording will save into it. */
  async deleteGroup(suiteId: string, groupId: string): Promise<void> {
    if (this.recordingPlaces().some((p) => p.groupId === groupId)) {
      throw new Error('The recording in progress saves into this group. Finish or discard it first.')
    }
    await this.store.deleteGroup(suiteId, groupId)
  }

  private recordingPlaces(): TestPlace[] {
    return [this.startingPlace, this.active?.req.place].filter((p): p is TestPlace => !!p)
  }

  /** Waits for the user to click an element in the recorded page. Null if they cancel. */
  async pickElement(mode: 'capture' | 'check'): Promise<PickedElement | null> {
    const a = this.requireLiveRecording()
    const pick = ++this.picks
    await a.recorder.activeTab.session.send('Page.bringToFront').catch(() => undefined)
    if (pick !== this.picks || this.active !== a) return null // cancelled while the page came to the front
    const picked = await a.recorder.pick(mode === 'capture' ? 'Click the value to remember' : 'Click what the page must show')
    return picked && { ...picked, text: normalizeText(picked.text) }
  }

  cancelPick(): void {
    this.picks++
    this.active?.recorder.cancelPick()
  }

  /** The whole page as a checkable element, for checks on text that may be anywhere or nowhere. */
  async pageText(): Promise<PickedElement> {
    const a = this.requireLiveRecording()
    await a.recorder.flushToRead() // typing comes before the check
    const tab = a.recorder.activeTab
    return { selector: PAGE, text: await readTextNow(tab.session, PAGE), ...tabField(tab.index) }
  }

  /** The page's URL as a checkable value, for checks on where the page is, such as /orders/{{orderId}}. */
  async pageUrl(): Promise<PickedElement> {
    const a = this.requireLiveRecording()
    await a.recorder.flushToRead() // typing comes before the check
    const tab = a.recorder.activeTab
    return { selector: PAGE_URL, text: await readTextNow(tab.session, PAGE_URL), ...tabField(tab.index) }
  }

  /**
   * Takes a picture of a picked element, or of the visible page for PAGE, to become a screenshot check's baseline.
   * Kept until the recording ends or another picture is taken; add a screenshot step with its `shot` id to use it.
   */
  async screenshot(raw: Pick<PickedElement, 'selector' | 'frame' | 'fallbacks' | 'rect' | 'tab'>): Promise<ShotPreview> {
    const a = this.requireLiveRecording()
    const selector = String(raw?.selector ?? '')
    if (!selector.trim() || selector === PAGE_URL) throw new Error('Pick an element, or the page, to take a picture of.')
    await a.recorder.flushToRead() // typing comes before the check
    const tab = validTab(raw.tab)
    const frames = a.recorder.tabFrames(tab ?? 0)
    if (!frames) throw new Error('The tab the element was picked in has closed.')
    // The page is pictured as a whole: backups for an element don't apply to it.
    const page = selector === PAGE && !inFrame(raw.frame).frame
    const el: RecordedShot['el'] = { selector, ...inFrame(raw.frame), ...(page ? {} : located(raw)), ...(raw.rect ? { rect: raw.rect } : {}), ...tabField(tab) }
    const [steps, last] = [a.recorder.steps.length, a.recorder.steps.at(-1)]
    // The page's size as the user sees it; for the page, where it was scrolled to as it was pictured.
    const viewport = await viewportOf(frames.session)
    const taken = await takeShot(frames, el)
    if (typeof taken === 'string') throw new Error(taken)
    const { png } = taken
    const scroll = page ? taken.scroll : undefined
    if (this.requireLiveRecording() !== a) throw new Error('No recording in progress.')
    // Only the newest picture can still become a check; those the steps use are kept as their baselines.
    for (const id of a.shots.keys()) if (!a.recorder.steps.some((s) => s.type === 'screenshot' && s.baseline === id)) a.shots.delete(id)
    const shot = Store.newId()
    a.shots.set(shot, { png, el, viewport, ...(scroll ? { scroll } : {}), steps, last })
    const { width, height } = pngSize(png)
    return { shot, image: png.toString('base64'), width, height }
  }

  /** Requests made since the last action, for picking one to check. */
  async recentRequests(): Promise<RecentRequests> {
    const a = this.requireLiveRecording()
    await a.recorder.flushToRead() // typing comes before the check
    const steps = a.recorder.steps
    const afterStep = steps.findLastIndex((s) => !isCriterion(s) && s.type !== 'capture' && s.type !== 'dialog')
    const pageUrl = (await a.recorder.currentUrl()) || a.req.startUrl
    return {
      requests: this.requestsForCheck(a).map(({ resourceType, startedAt: _s, ...r }) => ({ ...r, pageOrFetch: isPageOrFetch(resourceType) })),
      ...(afterStep !== -1 ? { afterStep: afterStep + 1 } : {}),
      pageUrl
    }
  }

  /** Requests a network check added now would look at: made since the last action, and not while paused. */
  private requestsForCheck(a: ActiveRecording): ReturnType<RequestLog['since']> {
    const from = windowStart(a.recorder.steps, a.recorder.steps.length)
    if (from === undefined) return []
    return a.requests.since(from).filter((r) => !a.pauses.some((p) => r.startedAt >= p.from && (p.to === undefined || r.startedAt < p.to)))
  }

  /**
   * Adds a network check, judged against the requests made since the last action. A matching request
   * still under way gets as long to return as it would on replay.
   */
  async addRequestCheck(input: { method: string; url: string; status: number }): Promise<Step> {
    const a = this.requireLiveRecording()
    const adding = this.judgeRequestCheck(a, input)
    a.adding = adding
    try {
      return await adding
    } finally {
      if (a.adding === adding) a.adding = undefined
    }
  }

  private async judgeRequestCheck(a: ActiveRecording, input: { method: string; url: string; status: number }): Promise<Step> {
    const fields = requestFields(input)
    await a.recorder.flushToRead()
    const count = a.recorder.steps.length
    const deadline = Date.now() + REQUEST_WAIT_MS
    let requests = this.requestsForCheck(a)
    let result = judgeRequest(fields, requests)
    const underWay = (): boolean => requests.some((r) => requestMatches(fields, r) && r.status === undefined && r.failed === undefined)
    while (!result.ok && underWay() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      requests = this.requestsForCheck(a)
      result = judgeRequest(fields, requests)
    }
    if (this.requireLiveRecording() !== a) throw new Error('No recording in progress.')
    // A step recorded meanwhile would put the check after it, judged against its requests instead.
    if (a.recorder.steps.length !== count) throw new Error('A step was recorded while the check waited for its request. Add the check again.')
    // The address can carry a typed password, say in a GET form's query; a failed run's default note quotes it.
    const shown = result.request && { ...result, request: { ...result.request, url: maskTypedPasswords(result.request.url, a.recorder.steps) } }
    const step: Step = { type: 'request', ...fields, at: Date.now(), result: shown ?? result }
    a.recorder.add(step)
    return step
  }

  /** How a check on an element's state stands on the recorded page now, to show before it's added and to judge it by. */
  async probeCheck(check: {
    selector: string
    frame?: string[]
    match: StateMatch
    attribute?: string
    expected: string
    tab?: number
  }): Promise<{ ok: boolean; actual: string }> {
    const a = this.requireLiveRecording()
    await a.recorder.flushToRead() // typing comes before the check
    // Read in the tab, and the iframe, the element was picked in.
    const frames = a.recorder.tabFrames(validTab(check.tab) ?? 0)
    if (!frames) throw new Error('The tab the element was picked in has closed.')
    let { text } = fillTemplate(normalizeText(String(check.expected ?? '')), recordingValues(a))
    // As addStep saves a count, so 03 is judged as 3 here too.
    if (check.match === 'count' && /^\d+$/.test(text)) text = String(Number(text))
    // The attribute's name as addStep saves it.
    const now = await probeState(frames, {
      selector: check.selector,
      ...inFrame(check.frame),
      match: check.match,
      attribute: String(check.attribute ?? '').trim(),
      expected: text
    })
    if (!now) throw new Error('Couldn’t read the page: it’s loading, or the selector isn’t valid CSS.')
    return now
  }

  /**
   * Adds a database check: a read-only query whose first value must match. It runs now as it would on replay,
   * waiting up to 5 s for the value, so the check shows how it goes; a query that fails isn't added.
   */
  async addQueryCheck(input: { query: string; expected: string; match: TextMatch }): Promise<Step> {
    const a = this.requireLiveRecording()
    const adding = this.judgeQueryCheck(a, input)
    a.adding = adding
    try {
      return await adding
    } finally {
      if (a.adding === adding) a.adding = undefined
    }
  }

  private async judgeQueryCheck(a: ActiveRecording, input: { query: string; expected: string; match: TextMatch }): Promise<Step> {
    const db = a.req.capture.database
    if (!db) throw new Error('This recording has no database connection. Set one up when you start a recording.')
    const fields = queryFields(input, db.kind)
    await a.recorder.flushToRead() // typing comes before the check
    const steps = a.recorder.steps
    const [count, last] = [steps.length, steps.at(-1)]
    const vars = recordingValues(a)
    const missing = queryStepNames(fields, db.kind).filter((n) => !Object.hasOwn(vars, n))
    if (missing.length) throw new Error(unknownNamesText(missing))
    const result = await runQueryCheck({ type: 'query', ...fields, at: 0 }, vars, this.queries(db), DEFAULT_CHECK_WAIT_MS)
    if (this.requireLiveRecording() !== a) throw new Error('No recording in progress.')
    // A step recorded or removed meanwhile would put the check somewhere else, after other actions or captures.
    if (a.recorder.steps.length !== count || a.recorder.steps.at(-1) !== last) {
      throw new Error('A step was recorded or removed while the query ran. Add the check again.')
    }
    const step: Step = { type: 'query', ...fields, at: Date.now(), result }
    a.recorder.add(step)
    return step
  }

  /**
   * Adds a capture or check to the recording. A check is judged against what the page showed when picked,
   * or for a check on an element's state, when probeCheck last read it (`actual`).
   */
  addStep(input: Exclude<NewCheckStep, { type: 'request' | 'query' }>): Step {
    const a = this.requireLiveRecording()
    const vars = recordingValues(a)
    let step: Step
    if (input.type === 'screenshot') {
      const shot = a.shots.get(String(input.shot))
      if (!shot) throw new Error('Take the picture again.')
      if (a.recorder.steps.some((s) => s.type === 'screenshot' && s.baseline === input.shot)) throw new Error('This picture is already a check.')
      if (shot.steps !== a.recorder.steps.length || shot.last !== a.recorder.steps.at(-1)) throw new Error('Steps were recorded since the picture was taken. Take it again.')
      const { el } = shot
      const ignore = validRegions(input.ignore, pngSize(shot.png))
      step = {
        type: 'screenshot',
        selector: el.selector,
        baseline: input.shot,
        viewport: shot.viewport,
        ...(shot.scroll ? { scroll: shot.scroll } : {}),
        threshold: validThreshold(input.threshold),
        ...(ignore.length ? { ignore } : {}),
        at: Date.now(),
        rect: el.rect,
        ...located(el),
        ...inFrame(el.frame),
        ...tabField(el.tab),
        // The baseline is this run's picture.
        result: { ok: true, diff: 0 }
      }
    } else if (input.type === 'capture') {
      const name = input.name.trim()
      if (!isValidName(name)) throw new Error('Name the value with letters, digits, _ or -, starting with a letter.')
      // A capture may share a suite variable's name; from then on, the test uses what it captured.
      if (Object.hasOwn(capturedValues(a.recorder.steps), name)) throw new Error(`A value is already captured as {{${name}}}.`)
      if (!normalizeText(input.value)) throw new Error('That element shows no text to capture.')
      step = {
        type: 'capture',
        selector: input.selector,
        name,
        value: normalizeText(input.value),
        at: Date.now(),
        rect: input.rect,
        ...located(input),
        ...inFrame(input.frame),
        ...tabField(validTab(input.tab))
      }
    } else if (isStateMatch(input.match)) {
      if (input.selector === PAGE_URL) throw new Error('Pick an element to check its state.')
      const fields = stateCheckFields(input.match, input.expected, input.attribute)
      const { text, missing } = fillTemplate(fields.expected, vars)
      if (missing.length) throw new Error(unknownNamesText(missing))
      const actual = String(input.actual ?? '')
      step = {
        type: 'check',
        selector: input.selector,
        ...fields,
        at: Date.now(),
        rect: input.rect,
        // A count is of what the selector matches, so backups for one element don't apply.
        ...(input.match === 'count' ? {} : located(input)),
        ...inFrame(input.frame),
        ...tabField(validTab(input.tab)),
        result: { ok: stateMatches(input.match, actual, text), expected: text, actual }
      }
    } else {
      if (!TEXT_MATCHES.includes(input.match)) throw new Error('Pick what to check.')
      const expected = normalizeText(input.expected)
      if (!expected) throw new Error('Enter what the page must show.')
      const { text, missing } = fillTemplate(expected, vars)
      if (missing.length) throw new Error(unknownNamesText(missing))
      const read = normalizeText(input.actual)
      const actual = input.selector === PAGE_URL ? comparedUrl(read, text) : read
      step = {
        type: 'check',
        selector: input.selector,
        expected,
        match: input.match,
        at: Date.now(),
        rect: input.rect,
        ...located(input),
        ...inFrame(input.frame),
        ...tabField(validTab(input.tab)),
        result: { ok: textMatches(actual, text, input.match), expected: text, actual: excerpt(actual, text, input.match) }
      }
    }
    a.recorder.add(step)
    return step
  }

  /**
   * Removes a capture or check, or the last step (say, a click made by mistake). The first step opens
   * the start URL and stays. Removing an action doesn't undo it in the browser.
   */
  removeStep(index: number): void {
    const a = this.requireRecording()
    const steps = a.recorder.steps
    const step = steps[index]
    if (!step || index === 0) throw new Error('This step can’t be removed.')
    if (step.type !== 'capture' && !isCriterion(step) && index !== steps.length - 1) {
      throw new Error('Only the last step, captures and checks can be removed.')
    }
    // Without the capture, a suite variable of the same name still gives the steps a value.
    if (step.type === 'capture' && !Object.hasOwn(a.suiteVars, step.name)) {
      const user = steps.findIndex((s, i) => i > index && namesUsed(s, a.req.capture.database?.kind).includes(step.name))
      if (user !== -1) {
        const what = steps[user].type === 'fill' ? 'types' : 'checks'
        throw new Error(`Step ${user + 1} ${what} {{${step.name}}}; remove that ${what === 'types' ? 'step' : 'check'} first.`)
      }
    }
    a.recorder.remove(index)
  }

  /**
   * Saves the browser's cookies and its pages' local storage under a name, such as after signing in,
   * so tests can start from it. It is saved for the site the recording started on; a state already
   * saved there under that name is replaced. Recording, paused or not, goes on.
   */
  async saveState(name: string): Promise<SavedStateSummary> {
    const a = this.requireOpenRecording()
    stateName(name) // before reading the tabs, which can take a while
    // Storage is read from the pages, which run nothing until their dialog is answered.
    if (a.recorder.dialogOpen) throw new Error(DIALOG_OPEN)
    const origin = siteOf(a.req.startUrl)
    return this.store.saveState(name, origin, await captureState([a.handle.session, ...a.otherTabs], origin))
  }

  /** Stops recording what the user does in the page, say to set something up that the test shouldn't repeat. */
  async pauseRecording(): Promise<void> {
    this.picks++ // pausing ends a pick, including one still being set up
    const a = this.requireOpenRecording()
    // Say, judging right after adding a check that waits for its request; a pick begun meanwhile ends too.
    if (a.adding) {
      await a.adding.catch(() => undefined)
      this.cancelPick()
    }
    if (!a.recorder.paused && !a.recorder.pausing) a.pauses.push({ from: Date.now() })
    await a.recorder.pause()
  }

  /** Records again. Returns the step added if the page moved while paused. */
  async resumeRecording(): Promise<Step | undefined> {
    const a = this.requireOpenRecording()
    const step = await a.recorder.resume()
    const pause = a.pauses.at(-1)
    if (pause && pause.to === undefined) pause.to = Date.now()
    return step
  }

  private requireRecording(): ActiveRecording {
    if (!this.active) throw new Error('No recording in progress.')
    return this.active
  }

  private requireOpenRecording(): ActiveRecording {
    const a = this.requireRecording()
    if (a.closed) throw new Error('The browser was closed.')
    return a
  }

  /** An open recording that isn't paused; captures and checks read the page as the test will see it. */
  private requireLiveRecording(): ActiveRecording {
    const a = this.requireOpenRecording()
    if (a.recorder.paused || a.recorder.pausing) throw new Error('Resume recording to capture a value or add a check.')
    // Captures and checks read the page, which runs nothing until its dialog is answered.
    if (a.recorder.dialogOpen) throw new Error(DIALOG_OPEN)
    return a
  }

  async finishRecording({ verdict, qaNote, saveTest = false }: RecordFinishRequest): Promise<RecordFinishResult> {
    const a = this.active
    if (!a) throw new Error('No recording in progress.')
    if (verdict === 'fail' && !qaNote.trim()) throw new Error('Describe what failed.')
    const failed = a.recorder.steps.findIndex(isUnmet)
    if (verdict === 'pass' && failed !== -1) {
      throw new Error(
        a.recorder.steps[failed].type === 'request'
          ? `The request check at step ${failed + 1} isn’t met. Mark the run failed, or remove the check.`
          : a.recorder.steps[failed].type === 'query'
            ? `The database check at step ${failed + 1} isn’t met. Mark the run failed, or remove the check.`
            : `The check at step ${failed + 1} doesn’t match the page. Mark the run failed, or remove the check.`
      )
    }
    if (saveTest && a.recorder.steps.length === 0) throw new Error('Nothing was recorded to save as a test.')
    a.recorder.cancelPick()
    // Text typed just before finishing is still buffered in the page.
    if (!a.closed) await a.recorder.flush()
    else {
      await a.recorder.settled() // steps still finding their iframes
      await a.recorder.dialogsAdded()
    }
    // Say, a confirm answered while the alert it led to is still open: the page can't record anything more, so add it now.
    a.recorder.addAnswered()
    // The recording stays active until saved, so a failed save can be retried.
    const result = await this.saveRecording(a, verdict, qaNote, saveTest)
    this.active = undefined
    await a.handle.close()
    return result
  }

  private async saveRecording(
    a: ActiveRecording,
    verdict: RecordFinishRequest['verdict'],
    qaNote: string,
    saveTest: boolean
  ): Promise<RecordFinishResult> {
    let test: RunnableTest | undefined
    if (verdict === 'pass' || saveTest) {
      const id = (a.testId ??= Store.newId())
      const kept = await this.keepUploads(id, a.recorder)
      test = {
        id,
        name: a.req.name,
        ...placeFields(a.req.place),
        startUrl: a.req.startUrl,
        browser: a.req.browser,
        ...(a.req.screen ? { screen: a.req.screen } : {}),
        // Rects, spans and check results describe this run only; a replay has its own layout, timing and data.
        steps: a.recorder.steps.map((step) => {
          const { rect: _rect, span: _span, ...s } = step
          if (isCriterion(s)) delete s.result
          if (s.type === 'upload') return { ...s, files: kept.get(step) ?? s.files } as Step
          return s as Step
        }),
        capture: a.req.capture,
        ...(a.req.startState ? { startState: a.req.startState } : {}),
        createdAt: Date.now()
      }
      // Pictures first, so a saved test always has its baselines.
      for (const s of test.steps) if (s.type === 'screenshot') await this.store.saveBaseline(id, s.baseline, a.shots.get(s.baseline)!.png)
      await this.store.saveTest(test)
      if (verdict === 'pass') return { kind: 'test', test }
    }
    const report = await this.buildReport({
      testId: test?.id,
      testName: a.req.name,
      source: 'recording',
      browser: a.req.browser,
      startUrl: a.req.startUrl,
      screen: a.req.screen,
      qaNote: qaNote.trim(),
      steps: a.recorder.steps,
      // A recording's screenshot checks show the picture each took as its baseline.
      shots: Object.fromEntries(
        a.recorder.steps.flatMap((s, i) => {
          const shot = s.type === 'screenshot' ? a.shots.get(s.baseline) : undefined
          return shot ? [[i, { baseline: shot.png.toString('base64') }]] : []
        })
      ),
      // The tab the user was in.
      session: a.closed || a.recorder.activeTab.closed ? undefined : a.recorder.activeTab.session,
      viewport: a.viewport,
      network: a.network,
      screencast: a.screencast,
      capture: a.req.capture
    })
    await this.store.saveReport(report)
    return { kind: 'report', report: reportSummary(report, hasVideo(report)), ...(test ? { test } : {}) }
  }

  /** Keeps a copy of each file the recording uploaded with the test. Returns each upload step's files, with the copies' hashes. */
  private async keepUploads(testId: string, recorder: Recorder): Promise<Map<Step, UploadFile[]>> {
    const kept = new Map<Step, UploadFile[]>()
    for (const [step, contents] of await recorder.uploadContents()) {
      if (step.type !== 'upload') continue
      const files: UploadFile[] = []
      for (const [i, f] of step.files.entries()) {
        const name = safeFileName(f.name)
        const content = contents[i]
        files.push({ ...f, name, ...(content ? { size: content.length, sha256: await this.store.saveUpload(testId, name, content) } : {}) })
      }
      kept.set(step, files)
    }
    return kept
  }

  async cancelRecording(): Promise<void> {
    this.startGeneration++
    this.startingPlace = undefined
    const a = this.active
    this.active = undefined
    a?.recorder.cancelPick()
    await a?.handle.close()
  }

  /** Saves changes made to a test in the editor. */
  async updateTest(id: string, edit: TestEdit): Promise<TestCase> {
    // A database check's query is read as its database's SQL.
    // A keychain that can't be read fails the edit with that, not with a misleading check of its steps.
    const saved = await this.store.getTest(id).catch((err) => {
      if (err instanceof KeychainError) throw err
      return undefined
    })
    const dialect = saved?.capture.database?.kind
    // Typed text and checks may use the suite's variables.
    const variables = (saved && (await this.suiteOf(saved))?.variables) ?? []
    // A screenshot check keeps the baseline, page size and scroll position it was recorded with (see Store.editTest).
    // Shared steps it uses are checked in its place.
    const uses = Array.isArray(edit.steps) && usesAnyShared(edit.steps)
    const shared = uses ? await this.store.listShared(true, sharedIds(edit.steps)) : []
    const names = variables.map((v) => v.name)
    // Checked again in the store's queue against the shared steps as they are then, as they may change or go meanwhile.
    const database = !!saved?.capture.database
    return this.store.editTest(id, validateEdit(edit, dialect, names, shared, database), uses ? (now) => void validateEdit(edit, dialect, names, now, database) : undefined)
  }

  /**
   * Creates shared steps, or changes them and so every test that uses them. Refuses a change that would break one
   * of those tests, such as dropping a value a later check uses.
   */
  async saveShared(edit: SharedStepsEdit): Promise<SharedSteps> {
    const steps = validateSharedSteps(edit?.steps)
    const id = typeof edit?.id === 'string' ? edit.id : undefined
    // New shared steps come from a test's steps; a password this computer's keychain doesn't have would be saved empty.
    const empty = id === undefined ? steps.findIndex((s) => s.type === 'fill' && s.secret && !s.value) : -1
    if (empty !== -1) throw new Error(`Step ${empty + 1} types a password this computer doesn’t have. Type it again in the test’s editor, then save the steps as shared.`)
    // The tests' suites, to check each with its suite's variables.
    const suites = id === undefined ? [] : await this.store.listSuites()
    return this.store.saveShared({ id, name: String(edit?.name ?? ''), steps }, (users, all, before) => {
      for (const t of users) {
        const suite = suites.find((s) => (t.suiteId !== undefined ? s.id === t.suiteId : s.groups.some((g) => g.id === t.groupId)))
        const check = (shared: SharedSteps[]): void =>
          void validateEdit(t, t.capture.database?.kind, (suite?.variables ?? []).map((v) => v.name), shared, !!t.capture.database)
        // A test that doesn't pass the check as it is (say, a suite variable it uses was deleted) isn't this change's doing.
        try {
          check(before)
        } catch {
          continue
        }
        try {
          check(all)
        } catch (err) {
          throw new Error(`That would break the test “${t.name}”: ${(err as Error).message}`)
        }
      }
    })
  }

  /**
   * A screenshot check's baseline picture, for drawing the regions it ignores on in the editor; null if the test has
   * no such picture (say, the check was removed meanwhile).
   */
  async baselinePicture(testId: string, baseline: string): Promise<{ image: string; width: number; height: number } | null> {
    if (!isBaselineId(baseline)) return null
    const read = await this.store.readBaseline(String(testId), baseline).catch(() => undefined)
    if (!read || read.png.length < 24) return null
    const size = pngSize(read.png)
    // A picture without a size can't be drawn on.
    return size.width > 0 && size.height > 0 ? { image: read.png.toString('base64'), ...size } : null
  }

  /** Makes the picture a replay took for a failed screenshot check (step `index` of the report) the test's new baseline. */
  acceptBaseline(reportId: string, index: number): Promise<void> {
    return this.store.acceptBaseline(reportId, index)
  }

  /**
   * Runs a saved test, headless unless `visible`; against one of its suite's environments when `environmentId` is given.
   * Retries a failing step once when its suite says to.
   */
  async replayTest(id: string, opts: { visible?: boolean; environmentId?: string } = {}): Promise<ReplayResult> {
    if (this.scheduled) throw new Error(SCHEDULED_RUN_BUSY)
    return this.replayOne(id, opts)
  }

  /** Whether a replay or recording is under way, so a scheduled run must wait for it. */
  get isBusy(): boolean {
    return this.replays > 0 || this.suiteHolds > 0 || !!this.active || this.starting > 0 || !!this.scheduled
  }

  /**
   * Notes that the window started or ended a suite run, so a scheduled run waits for all of it.
   * Refuses to start one while a scheduled run is under way.
   */
  holdForSuiteRun(on: boolean): void {
    if (on && this.scheduled) throw new Error(SCHEDULED_RUN_BUSY)
    this.suiteHolds = Math.max(0, this.suiteHolds + (on ? 1 : -1))
  }

  /** Ends the window's suite runs, as a reload or a closed window does. */
  releaseSuiteHolds(): void {
    this.suiteHolds = 0
  }

  /** The suite run its schedule started, while it runs. */
  get scheduledRun(): SuiteRunState | null {
    return this.scheduled ?? null
  }

  /** Stops the scheduled run once the tests it's running finish. */
  stopScheduledRun(): void {
    if (this.scheduled) this.stopScheduled = true
  }

  /**
   * Replays every test in the suite headless, as Run suite does: in the order it lists them, as many at once as its
   * Tests at once setting allows, with in-app browser tests one at a time. Runs against the environment
   * `environmentId` names, if any. Emits `suite-run:scheduled` with its progress, and null when it ends.
   */
  async runScheduledSuite(suiteId: string, environmentId?: string): Promise<SuiteRunOutcome> {
    if (this.isBusy) throw new Error('A replay or recording is under way.')
    // Claimed at once, so no replay or recording starts while the tests are listed.
    const show = (state: SuiteRunState): void => {
      this.scheduled = state
      this.emit('suite-run:scheduled', state)
    }
    show({ suiteId, started: 0, done: 0, total: 0, atOnce: 1 })
    this.stopScheduled = false
    const results = new Map<string, ReplayResult>()
    /** Tests deleted since the run began. */
    const gone = new Set<string>()
    try {
      const suites = await this.store.listSuites()
      const suite = suites.find((s) => s.id === suiteId)
      if (!suite) throw new Error('That suite no longer exists.')
      const env = environmentId ? suite.environments?.find((e) => e.id === environmentId) : undefined
      if (environmentId && !env) throw new Error(`“${suite.name}” has no such environment any more.`)
      const tests = suiteTests(suites, await this.store.listTests(), suite)
      if (!tests.length) throw new Error(`“${suite.name}” has no tests.`)
      const atOnce = Math.min(parallelOf(suite), tests.length)
      show({ suiteId, started: 0, done: 0, total: tests.length, atOnce })
      await runPool(
        tests,
        atOnce,
        async (t) => {
          try {
            results.set(t.id, await this.replayOne(t.id, env ? { environmentId: env.id } : {}))
          } catch (err) {
            // A test deleted during the run didn't fail.
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') gone.add(t.id)
            else if (env && !(await this.environmentExists(suiteId, env.id))) {
              // Nor did one whose environment was deleted (its schedule was removed first): the run stops there.
              gone.add(t.id)
              this.stopScheduled = true
            } else results.set(t.id, { ok: false, error: (err as Error).message })
          }
        },
        { stopped: () => this.stopScheduled, progress: (p) => show({ suiteId, ...p }) }
      )
      return {
        suite: suite.name,
        ...(env ? { env: env.name } : {}),
        results: tests.filter((t) => results.has(t.id)).map((t) => ({ testId: t.id, testName: t.name, result: results.get(t.id)! })),
        // Tests deleted during the run don't count, so the alert doesn't call the run stopped.
        total: tests.length - gone.size,
        stopped: results.size + gone.size < tests.length
      }
    } finally {
      this.scheduled = undefined
      this.stopScheduled = false
      this.emit('suite-run:scheduled', null)
    }
  }

  private async environmentExists(suiteId: string, envId: string): Promise<boolean> {
    // Suites that can't be read don't say it was deleted.
    const suites = await this.store.listSuites().catch(() => null)
    return !suites || !!suites.find((s) => s.id === suiteId)?.environments?.some((e) => e.id === envId)
  }

  private async replayOne(id: string, { visible = false, environmentId }: { visible?: boolean; environmentId?: string } = {}): Promise<ReplayResult> {
    if (this.watching || (visible && this.replays > 0)) throw new Error('A replay is already running.')
    this.replays++
    this.watching = visible
    try {
      const own = await this.store.getTest(id)
      // Shared steps the test uses run in its place, as they are now.
      const shared = usesAnyShared(own.steps) ? await this.store.listShared(true, sharedIds(own.steps)) : []
      const { test: saved, from } = runnableTest(own, shared)
      requireSecrets(own, shared)
      const suite = await this.suiteOf(own)
      const environment = environmentId ? findEnvironment(own, suite, environmentId) : undefined
      // Mocks as replay reads them, so a hand-written one with a bad URL is left out rather than stop the move.
      const mocks = saved.mocks && normalizedMocks(saved.mocks)
      const test = environment ? { ...saved, ...retarget(saved.startUrl, saved.steps, environment.baseUrl, mocks) } : saved
      const retry = suite?.retryFailedSteps === true
      // The suite's variables at their values for the environment, or the recorded site.
      const vars = suiteValues(suite?.variables, environment?.id)
      let result: ReplayResult
      if (!test.data) result = resultForTest(await this.runReplay(test, environment, visible, retry, vars, undefined, {}, from), from)
      else {
        // Once per row, each in a fresh browser, every row run even after one fails. A row's value wins over a suite variable.
        const rows: RowResult[] = []
        let single: ReplayResult | undefined
        for (const [i] of test.data.rows.entries()) {
          const values = rowValues(test.data, i)
          const row: DataRow = { row: i + 1, of: test.data.rows.length, file: test.data.file, values }
          const started = Date.now()
          const ran: { noState?: boolean } = {}
          // Told in the test's own steps, as each row's result is kept and shown.
          const r = resultForTest(await this.runReplay(test, environment, visible, retry, { ...vars, ...values }, row, ran, from), from)
          // A saved state missing fails every row the same way: the replay fails once, with the first row's result and
          // report. Other failures, even before a step (a browser that closed as it started, say), are that row's.
          if (i === 0 && !r.ok && ran.noState) {
            single = r
            break
          }
          rows.push({ row: i + 1, values, ...r, ms: Date.now() - started })
        }
        result = single ?? rowsResult(rows)
      }
      const replay: PastReplay = { ...result, ...(environment ? { env: environment.name } : {}), at: Date.now() }
      // Added to the test's history. A result that can't be kept still shows until the app restarts.
      await this.store.saveReplay(id, saved, replay, own.steps).catch(() => undefined)
      return result
    } finally {
      this.replays--
      if (visible) this.watching = false
    }
  }

  /**
   * Replays the test, with the shared steps it uses in place and already pointed at the environment if any. A pass that
   * needed retries also gets a report. Its result and report number the steps as run; progress is told in the test's own
   * steps, which `from` maps them to.
   */
  private async runReplay(
    test: RunnableTest,
    environment: TestEnvironment | undefined,
    visible: boolean,
    retryFailedSteps: boolean,
    vars: Vars,
    row?: DataRow,
    /** Set when the saved state the test starts from is missing, which fails any run of it the same way. */
    ran: { noState?: boolean } = {},
    from?: StepOrigin[]
  ): Promise<ReplayResult> {
    const id = test.id
    // Made once as the run starts, so a check later in the run sees the value typed earlier.
    const generated = generatedForRun(test.steps, Object.keys(vars), test.capture.database?.kind)
    const made = (): Pick<ReplayResult, 'generated'> => (generated.length ? { generated } : {})
    let handle: BrowserHandle | undefined
    let network: NetworkCapture | undefined
    let consoleErrors: ConsoleCapture | undefined
    let logged: ConsoleError[] | undefined
    let mocks: ResponseMocks | undefined
    let screencast: Screencast | undefined
    let tabs: Tabs | undefined
    /** The size the browser opened at, for a test without a screen setting. */
    let viewport: ScreenSize | undefined
    /** The tab the replay is in, for the screenshot at the end. */
    let tab: { index: number; session: CdpSession } | undefined
    const startedAt: number[] = []
    const outcomes: StepOutcome[] = []
    /** Why each retried step's first try failed, and when its retry began, by step index. */
    const retries = new Map<number, { error: string; at: number }>()
    /** What found each step's element, when its selector didn't. */
    const foundBy: FoundBy[] = []
    const fallbacksUsed = (): Pick<ReplayResult, 'foundBy'> => {
      const used = foundBy.filter(Boolean)
      return used.length ? { foundBy: used } : {}
    }
    const totalChecks = test.steps.filter(isCriterion).length
    const checks = (): ReplayResult['checks'] =>
      totalChecks ? { passed: outcomes.filter((o) => ('result' in o ? o.result.ok : 'shot' in o && o.shot.result.ok)).length, total: totalChecks } : undefined
    const retried = (): Pick<ReplayResult, 'retried'> => (retries.size ? { retried: [...retries.keys()].sort((a, b) => a - b) } : {})
    // Which row of the test's data, so a failed row's report says which values it ran with.
    const against = `${environment ? ` against ${environment.name}` : ''}${row ? ` with row ${row.row} of ${row.of} (${rowSummary(row.values)})` : ''}`
    const report = (o: Pick<Report, 'qaNote' | 'failedStepIndex' | 'error' | 'passed'>): Promise<Report> =>
      this.buildReport({
        testId: test.id,
        testName: test.name,
        source: 'replay',
        browser: test.browser,
        startUrl: test.startUrl,
        environment: environment && { name: environment.name, baseUrl: environment.baseUrl },
        generated,
        row,
        screen: test.screen,
        viewport,
        ...o,
        steps: test.steps.map((s, i) => {
          const step = withOutcome({ ...s, at: startedAt[i] ?? 0, ...(foundBy[i] ? { foundBy: foundBy[i].locator } : {}) }, outcomes[i])
          const retry = retries.get(i)
          // The retry is the try that acts, so the report places its requests and frame there. Requests of a
          // failed first try may land under the step before; a span over both tries pulled in unrelated traffic.
          // A first try's error can quote a typed password, e.g. a check that read the password field.
          return retry ? { ...step, at: retry.at, retried: maskTypedPasswords(retry.error, test.steps) } : step
        }),
        shots: replayShots(outcomes),
        // The version each check's picture was compared with, from the same try as the picture.
        comparedWith: Object.fromEntries(outcomes.flatMap((o, i) => (o && 'shot' in o && o.shot.version ? [[i, o.shot.version]] : []))),
        // The tab the replay was in, or the first if that one closed.
        session: tab && !tabs?.isClosed(tab.index) ? tab.session : handle?.session,
        network,
        // Missing when the browser never got to the page, so the report doesn't claim it logged nothing.
        // As the replay ended, so the report lists what its result saw, not an error logged while it's made.
        consoleErrors: logged ?? consoleErrors?.errors,
        mocks,
        screencast,
        capture: test.capture
      })
    try {
      const state = test.startState
        ? await this.requireState(test.startState, test.startUrl, environment).catch((err: unknown) => {
            ran.noState = true
            throw err
          })
        : undefined
      handle = await this.launch(test.browser, { headless: !visible, replay: true, screen: test.screen, ...(test.mocks?.length ? { blockServiceWorkers: true } : {}) })
      // Without a screen setting, the size the browser opened at, for the report should the page stop answering.
      if (!test.screen) {
        viewport = positiveSize(
          await Promise.race([evaluate<ScreenSize>(handle.session, VIEWPORT).catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, 2000))])
        )
      }
      // Before the screencast and captures, which are of the test's own steps.
      if (state) await loadState(handle.session, state)
      tabs = new Tabs(handle)
      // After the state, which answers its own requests as it loads; before the first step opens the page.
      if (test.mocks?.length) {
        mocks = new ResponseMocks(test.mocks)
        await mocks.attach(handle)
      }
      screencast = new Screencast(handle.session)
      await screencast.start()
      if (test.capture.network) {
        network = new NetworkCapture(handle.session)
        await network.start()
      }
      if (test.noConsoleErrors) {
        const capture = new ConsoleCapture(handle.session, (text) => maskTypedPasswords(text, test.steps))
        await capture.start()
        consoleErrors = capture
      }
      // Tabs and popups the page opens are filmed and watched as the first tab is.
      tabs.onOpen((session) => {
        screencast?.add(session).catch(() => undefined)
        network?.add(session).catch(() => undefined)
        consoleErrors?.add(session).catch(() => undefined)
        mocks?.add(session).catch(() => undefined)
      })
      await replay(tabs, test.steps, {
        retryFailedSteps,
        vars: { ...Object.fromEntries(generated.map((g) => [g.name, g.value])), ...vars },
        consoleErrors,
        onTab: (index, session) => {
          tab = { index, session }
          screencast?.show(session)
        },
        onStep: (index) => {
          startedAt[index] = Date.now()
          screencast?.pin()
          const at = from ? { index: from[index]?.index ?? index, total: (from.at(-1)?.index ?? -1) + 1 } : { index, total: test.steps.length }
          this.emit('replay:progress', { testId: id, ...at, ...(row ? { row: row.row, rows: row.of } : {}) })
        },
        onOutcome: (index, outcome) => (outcomes[index] = outcome),
        onRetry: (index, error) => {
          retries.set(index, { error, at: Date.now() })
          screencast?.pin()
        },
        onFoundBy: (stepIndex, locator, selector) => (foundBy[stepIndex] = { stepIndex, locator, ...(selector ? { selector } : {}) }),
        query: test.capture.database ? this.queries(test.capture.database) : undefined,
        uploadPath: async (file) => {
          const path = this.store.uploadPath(id, file)
          await access(path)
          return path
        },
        baseline: (baselineId) => this.store.readBaseline(id, baselineId),
        screenSet: !!test.screen
      })
      logged = consoleErrors?.errors
      const passed: ReplayResult = { ok: true, ...(totalChecks ? { checks: checks() } : {}), ...retried(), ...fallbacksUsed(), ...made() }
      if (!retries.size) return passed
      // The replay passed; a report that can't be saved doesn't fail it.
      const reportId = await report({ qaNote: `Automated replay${against} passed after retrying ${stepList([...retries.keys()])}.`, passed: true })
        .then(async (r) => (await this.store.saveReport(r), r.id))
        .catch(() => undefined)
      return { ...passed, ...(reportId ? { reportId } : {}) }
    } catch (err) {
      logged = consoleErrors?.errors
      const failedStepIndex = err instanceof StepError ? err.stepIndex : undefined
      const message = (err as Error).message
      // An error can quote a typed password: a network check's names the request's address, which can carry one, and a check's what the page shows.
      const error = maskTypedPasswords(message, test.steps)
      const afterRetry = failedStepIndex !== undefined && retries.has(failedStepIndex) ? ' after a retry' : ''
      // A report that can't be saved doesn't hide the failure; the result then has no report.
      const reportId = await report({
        qaNote:
          failedStepIndex !== undefined
            ? `Automated replay${against} failed at step ${failedStepIndex + 1}${afterRetry}: ${error}`
            : `Automated replay${against} could not run: ${error}`,
        failedStepIndex,
        error
      })
        .then(async (r) => (await this.store.saveReport(r), r.id))
        .catch(() => undefined)
      return { ok: false, error, failedStepIndex, ...retried(), ...(reportId ? { reportId } : {}), ...(totalChecks ? { checks: checks() } : {}), ...fallbacksUsed(), ...made() }
    } finally {
      await handle?.close()
    }
  }

  /**
   * Posts a finished suite run to the suite's Slack webhook: its failures, or a short summary if every
   * test passed and the suite asks for one. Returns whether it posted. Run suite in the window, a scheduled
   * run and `retora run --suite` all post through here. A window run cut short by closing the window posts nothing.
   */
  async alertSuiteRun(run: SuiteRunDone): Promise<boolean> {
    const suite = (await this.store.listSuites()).find((s) => s.id === run.suiteId)
    if (!suite?.slack) return false
    const tests = new Map((await this.store.listTests()).map((t) => [t.id, t]))
    // Passwords typed in shared steps a test uses are masked as its own are.
    const used = [...tests.values()].flatMap((t) => sharedIds(t.steps))
    const shared = used.length ? await this.store.listShared(false, used).catch(() => []) : []
    const given = Array.isArray(run.results) ? run.results : []
    // A test deleted during the run didn't fail (its error would only say the file is gone), and isn't counted.
    const results = given.filter((r) => tests.has(r.testId))
    if (!results.length || (results.every((r) => r.ok) && !suite.slack.notifyOnPass)) return false
    const failures = await Promise.all(
      results
        .filter((r) => !r.ok)
        .map(async (r) => ({
          test: tests.get(r.testId)!.name,
          failedStepIndex: typeof r.failedStepIndex === 'number' ? r.failedStepIndex : undefined,
          // Replay errors are masked already; this covers any other error the window sends, as Slack keeps what it's sent.
          error: typeof r.error === 'string' ? maskTypedPasswords(r.error, typedSteps(tests.get(r.testId)!.steps, shared)) : undefined,
          report: r.reportId ? await this.store.reportName(r.reportId) : undefined
        }))
    )
    const environment = run.environmentId
      ? (suite.environments?.find((e) => e.id === run.environmentId)?.name ?? 'an environment since deleted')
      : undefined
    const messages = slackMessages(
      {
        suite: suite.name,
        group: run.groupId ? (suite.groups.find((g) => g.id === run.groupId)?.name ?? 'a group since deleted') : undefined,
        environment,
        total: Math.max((Number(run.total) || 0) - (given.length - results.length), results.length),
        ran: results.length,
        failures
      },
      suite.slack.notifyOnPass
    )
    for (const [i, message] of messages.entries()) {
      // Slack takes about one post a second per webhook.
      if (i) await new Promise((r) => setTimeout(r, SLACK_POST_GAP_MS))
      try {
        await this.postSlack(suite.slack.webhookUrl, message)
      } catch (err) {
        // Messages already posted are in the channel, so the error says how far it got.
        if (!i) throw err
        throw new Error(`Only ${i} of the alert’s ${messages.length} messages were sent. ${(err as Error).message}`)
      }
    }
    return messages.length > 0
  }

  /**
   * A saved test as a script to run from the command line, with a file name for it.
   * Its header lists the environments of the test's suite, and it gives the suite's variables their values.
   */
  async exportTest(id: string, lang: ScriptLanguage): Promise<{ fileName: string; content: string }> {
    if (!isScriptLanguage(lang)) throw new Error('Pick Node.js, Python or .NET.')
    const own = await this.store.getTest(id)
    const suite = await this.suiteOf(own)
    // Shared steps the test uses are written out in its place, as replay runs them.
    const shared = usesAnyShared(own.steps) ? await this.store.listShared(true, sharedIds(own.steps)) : []
    const { test, from } = runnableTest(own, shared)
    requireSecrets(own, shared)
    const files = new Map<string, Buffer>()
    for (const [i, step] of test.steps.entries()) {
      if (step.type !== 'upload') continue
      for (const f of step.files) {
        const content = f.sha256 ? await this.store.readUpload(test.id, f) : undefined
        // Numbered as the test's own steps: shared steps don't upload files.
        if (!content) throw new Error(`Step ${from[i].index + 1}: no copy of “${f.name}” is kept with the test. Choose the file again in the test editor, then export.`)
        files.set(f.sha256!, content)
      }
    }
    let content: string
    try {
      content = exportScript(test, lang, {
        files,
        ...(suite ? { suite: { name: suite.name, environments: suite.environments ?? [], variables: suite.variables ?? [] } } : {})
      })
    } catch (err) {
      // A step it can't export is named as the test numbers it, and as its shared steps do.
      const m = /^Step (\d+)\b/.exec((err as Error).message)
      const at = m ? from[Number(m[1]) - 1] : undefined
      if (!m || !at) throw err
      const where = at.shared ? ` (step ${at.shared.index + 1} of the shared steps “${at.shared.name}”)` : ''
      throw new Error(`Step ${at.index + 1}${where}${(err as Error).message.slice(m[0].length)}`)
    }
    return { fileName: scriptFileName(test.name, lang), content }
  }

  /** The suite the test is in, if it still exists. */
  private async suiteOf(test: TestCase): Promise<TestSuite | undefined> {
    // A test saved before suite-only tests existed has a group id only.
    return (await this.store.listSuites()).find((s) =>
      test.suiteId !== undefined ? s.id === test.suiteId : s.groups.some((g) => g.id === test.groupId)
    )
  }

  /** The state saved under `name` for the site at `startUrl`, which is in `environment` if given. */
  private async requireState(name: string, startUrl: string, environment?: TestEnvironment): Promise<SavedState> {
    const origin = siteOf(startUrl)
    const state = await this.store.findState(name, origin)
    if (!state) {
      const where = environment ? `${environment.name} (${origin})` : origin
      throw new Error(`No state called “${name}” is saved for ${where}. Record on that site and save one.`)
    }
    return state
  }

  private async buildReport(o: {
    testId?: string
    testName: string
    source: Report['source']
    browser: BrowserKind
    startUrl: string
    environment?: Report['environment']
    generated?: Report['generated']
    row?: Report['row']
    /** The test's screen setting; without one, the report notes the size the browser had. */
    screen?: ScreenSize
    /** The page's size as the run began, for when the browser has closed. */
    viewport?: ScreenSize
    qaNote: string
    steps: Step[]
    shots?: Report['shots']
    comparedWith?: Report['comparedWith']
    failedStepIndex?: number
    error?: string
    passed?: boolean
    session?: CdpSession
    network?: NetworkCapture
    consoleErrors?: ConsoleError[]
    mocks?: ResponseMocks
    screencast?: Screencast
    capture: CaptureOptions
  }): Promise<Report> {
    let screenshot: string | undefined
    let screen = o.screen
    if (o.session) {
      // A hidden in-app window showing an error page again can take a minute to answer, so the report doesn't wait.
      screenshot = await Promise.race([
        o.session
          .send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
          .then((r) => r.data)
          .catch(() => undefined),
        new Promise<undefined>((r) => setTimeout(r, SCREENSHOT_TIMEOUT_MS))
      ])
      // Without a screen setting, the size the page had. Skipped if the page didn't answer for the screenshot.
      if (!screen && screenshot) {
        screen = positiveSize(
          await Promise.race([
            evaluate<ScreenSize>(o.session, VIEWPORT).catch(() => undefined),
            new Promise<undefined>((r) => setTimeout(r, SCREENSHOT_TIMEOUT_MS))
          ])
        )
      }
    }
    // Or, with the browser closed, the size the page had at the last step that kept where its element was, or as it began.
    const rect = !screen ? o.steps.findLast((s) => s.rect)?.rect : undefined
    screen ??= positiveSize(rect && { width: Math.round(rect.vw), height: Math.round(rect.vh) }) ?? o.viewport
    const mocks = o.mocks?.snapshot()
    // A mock answers every request with its method and URL, so those are the captured requests it answered.
    const answered = new Set(mocks?.map((m) => `${m.method} ${m.url}`))
    const wasMocked = (e: NetworkEntry): boolean => {
      try {
        return answered.has(`${e.method} ${mockUrl(e.url)}`)
      } catch {
        return false
      }
    }
    const mocked = mocks?.map((m) => ({ ...m, url: maskTypedPasswords(m.url, o.steps) }))
    return {
      id: Store.newId(),
      testId: o.testId,
      testName: o.testName,
      source: o.source,
      browser: o.browser,
      startUrl: o.startUrl,
      ...(o.environment ? { environment: o.environment } : {}),
      ...(o.generated?.length ? { generated: o.generated } : {}),
      ...(o.row ? { row: o.row } : {}),
      ...(screen ? { screen } : {}),
      qaNote: o.qaNote,
      steps: o.steps.map((s) => {
        if (s.type === 'fill' && s.secret) return { ...s, value: '••••••' }
        // A request's address can carry a typed password, say in a GET form's query.
        if (s.type === 'request' && s.result?.request) {
          return { ...s, result: { ...s.result, request: { ...s.result.request, url: maskTypedPasswords(s.result.request.url, o.steps) } } }
        }
        return s
      }),
      ...(o.shots && Object.keys(o.shots).length ? { shots: o.shots } : {}),
      ...(o.comparedWith && Object.keys(o.comparedWith).length ? { comparedWith: o.comparedWith } : {}),
      failedStepIndex: o.failedStepIndex,
      error: o.error,
      ...(o.passed ? { passed: true } : {}),
      screenshot,
      frames: o.screencast?.snapshot(),
      network: o.capture.network
        ? (o.network?.snapshot() ?? []).map((e) => ({
            ...e,
            url: maskTypedPasswords(e.url, o.steps),
            postData: e.postData && maskSecrets(e.postData, o.steps),
            requestHeaders: redactHeaders(e.requestHeaders),
            responseHeaders: e.responseHeaders && redactHeaders(e.responseHeaders),
            ...(wasMocked(e) ? { mocked: true } : {})
          }))
        : undefined,
      ...(o.consoleErrors ? { consoleErrors: o.consoleErrors } : {}),
      ...(mocked ? { mocked } : {}),
      database: o.capture.database ? await snapshotDatabase(o.capture.database) : undefined,
      ...(o.capture.database ? { databaseKind: o.capture.database.kind } : {}),
      createdAt: Date.now()
    }
  }
}

/** Replaces the test's typed passwords in text such as an error, also as a check reads them back (whitespace collapsed). */
export function maskTypedPasswords(text: string, steps: TestStep[]): string {
  const secrets = steps.flatMap((s) => (s.type === 'fill' && s.secret ? [s, { ...s, value: normalizeText(s.value) }] : []))
  return maskSecrets(text, secrets)
}

/** Replaces typed password values in a request body (raw, form-encoded or JSON-escaped). */
export function maskSecrets(body: string, steps: TestStep[]): string {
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

/** How long adding a network check waits for a matching request still under way; the same as a replay. */
const REQUEST_WAIT_MS = 5_000

const BROWSER_KINDS: BrowserKind[] = ['chrome', 'msedge', 'inapp']

/**
 * The fields a check on an element's state keeps, checked: no expected text for visible, hidden, enabled and
 * disabled; a whole number for count; an attribute name and its value (which may be empty) for attribute.
 */
function stateCheckFields(match: StateMatch, rawExpected: unknown, rawAttribute: unknown): { match: StateMatch; expected: string; attribute?: string } {
  const expected = normalizeText(String(rawExpected ?? ''))
  if (match === 'count') {
    if (!/^\d+$/.test(expected) || expected.length > 6) throw new Error('Enter how many elements the selector must match, as a whole number.')
    return { match, expected: String(Number(expected)) }
  }
  if (match === 'attribute') {
    const attribute = String(rawAttribute ?? '').trim()
    if (!/^[^\s"'>/=]+$/.test(attribute)) throw new Error('Name the attribute to check, such as href or aria-expanded.')
    return { match, expected, attribute }
  }
  return { match, expected: '' }
}

const DIALOG_KINDS = ['alert', 'confirm', 'prompt'] as const

/**
 * Checks an edited test and keeps only the fields each step type has. The first step opens the start URL;
 * typed text and checks use only the suite's `variables`, the columns of the test's data, values captured before them
 * and generated values. A step may use a set of `shared` steps, which are checked in its place.
 */
export function validateEdit(
  edit: TestEdit,
  dialect: SqlDialect = 'postgres',
  variables: string[] = [],
  shared: SharedSteps[] = [],
  /** Whether the test has a database connection, which database checks in shared steps it uses need. */
  database = true
): Pick<TestCase, 'name' | 'startUrl' | 'browser' | 'screen' | 'steps' | 'noConsoleErrors' | 'startState' | 'data' | 'mocks'> {
  const name = String(edit.name ?? '').trim()
  if (!name) throw new Error('Give the test a name.')
  const data = cleanData(edit.data)
  const columns = data?.columns ?? []
  const startUrl = normalizeUrl(String(edit.startUrl ?? ''))
  if (!BROWSER_KINDS.includes(edit.browser)) throw new Error('Pick a browser.')
  const screen = validateScreen(edit.screen)
  if (!Array.isArray(edit.steps) || edit.steps.length === 0 || edit.steps[0]?.type !== 'navigate') {
    throw new Error('The first step must open the start URL.')
  }
  const captured = new Set<string>()
  const ctx: StepContext = { startUrl, dialect, variables, columns, captured, baselines: new Map() }
  const steps = edit.steps.map((raw, i): TestStep => {
    const n = i + 1
    if (raw.type !== 'shared' || i === 0) return validateStep(raw as Step, i === 0, n, ctx)
    // Shared steps are checked in place, as they run: their captures count for later steps, and their `{{name}}`s must be
    // this test's suite variables, columns of its data, or captured before them.
    const used = findShared(shared, String(raw.sharedId ?? ''), i)
    for (const [j, step] of used.steps.entries()) {
      const where = `${n} (step ${j + 1} of the shared steps “${used.name}”)`
      if (step.type === 'query' && !database) throw new Error(`Step ${where} checks the database, and this test has no database connection.`)
      validateStep(step, false, where, ctx)
    }
    return { type: 'shared', sharedId: used.id, at: Number(raw.at) || 0 }
  })
  const mocks = validateMocks(edit.mocks ?? [])
  const startState = typeof edit.startState === 'string' ? edit.startState.trim() : ''
  if (startState) siteOf(startUrl) // a file has no site to load a state for
  return {
    name,
    startUrl,
    browser: edit.browser,
    ...(screen ? { screen } : {}),
    steps,
    ...(edit.noConsoleErrors === true ? { noConsoleErrors: true } : {}),
    ...(startState ? { startState } : {}),
    ...(data ? { data } : {}),
    ...(mocks.length ? { mocks } : {})
  }
}

/**
 * Checks shared steps as edited, on their own: each test that uses them is checked with them in place, so here a
 * `{{name}}` can be anything a test may give it. They don't use other shared steps, and don't upload files, as a test
 * keeps the files it uploads.
 */
export function validateSharedSteps(raw: unknown): Step[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Shared steps need at least one step.')
  const ctx: StepContext = { dialect: 'postgres', variables: [], columns: [], captured: new Set(), lenient: true }
  return raw.map((step: Step | UseSharedStep, i) => {
    const n = i + 1
    if (step?.type === 'shared') throw new Error(`Step ${n}: shared steps can’t use other shared steps.`)
    if (step?.type === 'upload') throw new Error(`Step ${n}: shared steps can’t upload files. Keep upload steps in the tests.`)
    // A test keeps its screenshot checks' baselines.
    if (step?.type === 'screenshot') throw new Error(`Step ${n}: shared steps can’t check screenshots. Keep screenshot checks in the tests.`)
    // A database check's query is read as its test's SQL; checked as either here, and as its test's when used.
    if (step?.type === 'query') {
      try {
        return validateStep(step, false, n, ctx)
      } catch {
        return validateStep(step, false, n, { ...ctx, dialect: 'mysql' })
      }
    }
    return validateStep(step, false, n, ctx)
  })
}

/**
 * Throws if a password typed in the test, or in shared steps it uses, isn't in this computer's keychain (the test or
 * shared steps were saved on another), or its database connection string isn't.
 */
function requireSecrets(test: TestCase, shared: SharedSteps[]): void {
  const sentence = (missing: string[]): string => {
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}` : missing[0]
    return `${list[0].toUpperCase()}${list.slice(1)} ${missing.length > 1 ? 'aren’t' : 'isn’t'} in this computer’s keychain`
  }
  const missing = missingSecrets(test)
  if (missing.length) {
    throw new Error(`${sentence(missing)} (the test was saved on another). Type the password again in the test’s editor; for a database, record the test again.`)
  }
  const inShared = shared
    .filter((s) => usesShared(test.steps, s.id))
    .flatMap((s) =>
      missingSecrets({ steps: s.steps, capture: { network: false, database: null } } as unknown as RunnableTest).map((m) => `${m} of the shared steps “${s.name}”`)
    )
  if (inShared.length) {
    throw new Error(`${sentence(inShared)} (the shared steps were saved on another). Type the password again on the Shared steps tab.`)
  }
}

/** What checking a step needs to know about the test, or shared steps, it's in. */
interface StepContext {
  /** The test's start URL, which its first step opens; missing for shared steps. */
  startUrl?: string
  dialect: SqlDialect
  /** Suite variables and data columns the steps may use as `{{name}}`. */
  variables: string[]
  columns: string[]
  /** Names captured so far; a capture adds its own. */
  captured: Set<string>
  /** Allow any `{{name}}`, for shared steps checked on their own: each test that uses them is checked with them in place. */
  lenient?: boolean
  /** Screenshot checks' baselines so far, with the step that has each: a picture is one check's. */
  baselines?: Map<string, number | string>
}

/**
 * Checks one step and keeps only the fields its type has. `n` names it in errors, such as 3 or “3 (step 1 of …)”;
 * `first`: the step that opens the start URL.
 */
function validateStep(raw: Step, first: boolean, n: number | string, ctx: StepContext): Step {
  const { captured } = ctx
  const at = Number(raw.at) || 0
  const selector = (): string => {
    const v = 'selector' in raw ? String(raw.selector ?? '') : ''
    if (!v.trim()) throw new Error(`Step ${n} needs a selector.`)
    return v
  }
  const wait = stepWait(raw.waitMs, n)
  const fallbacks = located(raw)
  /** Throws if the step uses a `{{name}}` that's neither a suite variable, captured before it, nor generated. */
  const requireKnown = (names: string[], verb: 'types' | 'checks'): void => {
    const random = names.filter(isUnknownRandom)
    if (random.length) {
      const literally = verb === 'types' ? ` To type it as it is, write \\{{${random[0]}}}.` : ''
      throw new Error(`Step ${n}: ${unknownRandomText(random)}${literally}`)
    }
    const missing = names.filter((v) => !captured.has(v) && !ctx.variables.includes(v) && !ctx.columns.includes(v) && !generatedKind(v) && !ctx.lenient)
    if (missing.length) {
      const what =
        missing.length === 1
          ? `which isn’t a suite variable${ctx.columns.length ? ', a column of the test’s data' : ''} or captured before it`
          : `which aren’t suite variables${ctx.columns.length ? ', columns of the test’s data' : ''} or captured before it`
      const literally = verb === 'types' ? ` To type it as it is, write \\{{${missing[0]}}}.` : ''
      throw new Error(`Step ${n} ${verb} ${missing.map((v) => `{{${v}}}`).join(', ')}, ${what}.${literally}`)
    }
  }
  const fields = ((): Step => {
    switch (raw.type) {
      case 'navigate':
        if (first && ctx.startUrl) return { type: 'navigate', url: ctx.startUrl, at }
        try {
          return { type: 'navigate', url: normalizeUrl(String(raw.url ?? '')), at }
        } catch (err) {
          throw new Error(`Step ${n}: ${(err as Error).message}`)
        }
      case 'click':
      case 'hover': {
        const text = typeof raw.text === 'string' && raw.text ? { text: raw.text } : {}
        if (raw.type === 'click') return { type: 'click', selector: selector(), ...text, at, ...fallbacks }
        const point = cleanBoxPoint(raw.point)
        return { type: 'hover', selector: selector(), ...text, ...(point ? { point } : {}), at, ...fallbacks }
      }
      case 'fill': {
        const value = String(raw.value ?? '')
        // A typed password is typed as it is.
        if (!raw.secret) requireKnown(referencedNames(value), 'types')
        return { type: 'fill', selector: selector(), value, ...(raw.secret ? { secret: true } : {}), at, ...fallbacks }
      }
      case 'select':
        return { type: 'select', selector: selector(), value: String(raw.value ?? ''), at, ...fallbacks }
      case 'press':
        return { type: 'press', selector: selector(), key: 'Enter', at, ...fallbacks }
      case 'upload': {
        if (!Array.isArray(raw.files) || raw.files.length === 0) throw new Error(`Step ${n}: choose a file to upload.`)
        const files = raw.files.map((f): UploadFile => {
          const sha256 = typeof f?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256) ? { sha256: f.sha256 } : {}
          return { name: safeFileName(String(f?.name ?? '')), type: String(f?.type ?? ''), size: Number(f?.size) || 0, ...sha256 }
        })
        return { type: 'upload', selector: selector(), files, ...(raw.multiple === true ? { multiple: true } : {}), at, ...fallbacks }
      }
      case 'drag': {
        const target = String(raw.target ?? '')
        if (!target.trim()) throw new Error(`Step ${n} needs a selector to drag onto.`)
        const text = (key: 'text' | 'targetText') => (typeof raw[key] === 'string' && raw[key] ? { [key]: raw[key] } : {})
        const point = (key: 'sourceAt' | 'targetAt') => {
          const p = cleanBoxPoint(raw[key])
          return p ? { [key]: p } : {}
        }
        const targetFallbacks = cleanLocators(raw.targetFallbacks)
        return {
          type: 'drag',
          selector: selector(),
          target,
          ...text('text'),
          ...text('targetText'),
          ...point('sourceAt'),
          ...point('targetAt'),
          ...(targetFallbacks ? { targetFallbacks } : {}),
          at,
          ...fallbacks
        }
      }
      case 'scroll': {
        const offset = (v: unknown, label: string): number => {
          const px = scrollOffset(v)
          if (px === null) throw new Error(`Step ${n}: enter how far ${label} to scroll, in pixels.`)
          return px
        }
        return { type: 'scroll', selector: selector(), x: offset(raw.x, 'across'), y: offset(raw.y, 'down'), at, ...fallbacks }
      }
      case 'capture': {
        const name = String(raw.name ?? '').trim()
        if (!isValidName(name)) throw new Error(`Step ${n}: name the value with letters, digits, _ or -, starting with a letter.`)
        if (captured.has(name)) throw new Error(`Step ${n}: a value is already captured as {{${name}}}.`)
        captured.add(name)
        return { type: 'capture', selector: selector(), name, value: String(raw.value ?? ''), at, ...fallbacks }
      }
      case 'check': {
        const uncaptured = (expected: string): void => requireKnown(referencedNames(expected), 'checks')
        if (isStateMatch(raw.match)) {
          if (selector() === PAGE_URL) throw new Error(`Step ${n}: the URL has no state to check; check its text instead.`)
          let state: ReturnType<typeof stateCheckFields>
          try {
            state = stateCheckFields(raw.match, raw.expected, raw.attribute)
          } catch (err) {
            const m = (err as Error).message
            throw new Error(`Step ${n}: ${m[0].toLowerCase()}${m.slice(1)}`)
          }
          uncaptured(state.expected)
          return { type: 'check', selector: selector(), ...state, at, ...(raw.match === 'count' ? {} : fallbacks) }
        }
        const expected = normalizeText(String(raw.expected ?? ''))
        if (!expected) throw new Error(`Step ${n}: enter what the page must show.`)
        uncaptured(expected)
        if (!TEXT_MATCHES.includes(raw.match)) throw new Error(`Step ${n}: pick how the text must match.`)
        return { type: 'check', selector: selector(), expected, match: raw.match, at, ...fallbacks }
      }
      case 'request':
        try {
          return { type: 'request', ...requestFields(raw), at }
        } catch (err) {
          throw new Error(`Step ${n}: ${(err as Error).message}`)
        }
      case 'query': {
        let fields: ReturnType<typeof queryFields>
        try {
          fields = queryFields(raw, ctx.dialect)
        } catch (err) {
          throw new Error(`Step ${n}: ${(err as Error).message}`)
        }
        requireKnown(queryStepNames(fields, ctx.dialect), 'checks')
        return { type: 'query', ...fields, at }
      }
      case 'screenshot': {
        if (!isBaselineId(raw.baseline)) throw new Error(`Step ${n} has no baseline picture.`)
        if (ctx.baselines?.has(raw.baseline)) throw new Error(`Step ${n} has the same baseline picture as step ${ctx.baselines.get(raw.baseline)}.`)
        ctx.baselines?.set(raw.baseline, n)
        let threshold: number
        let ignore: ShotRegion[]
        try {
          threshold = validThreshold(raw.threshold)
          ignore = validRegions(raw.ignore)
        } catch (err) {
          throw new Error(`Step ${n}: ${(err as Error).message}`)
        }
        const viewport = shotViewport(raw.viewport)
        if (!viewport) throw new Error(`Step ${n} has no page size for its picture.`)
        const scroll = scrollPoint(raw.scroll)
        return {
          type: 'screenshot',
          selector: selector(),
          baseline: raw.baseline,
          viewport,
          ...(scroll ? { scroll } : {}),
          threshold,
          ...(ignore.length ? { ignore } : {}),
          at,
          ...fallbacks
        }
      }
      case 'dialog': {
        if (!DIALOG_KINDS.includes(raw.dialog)) throw new Error(`Step ${n} has an unknown kind of dialog.`)
        const accept = raw.dialog === 'alert' || !!raw.accept
        const text = raw.dialog === 'prompt' && accept ? { text: String(raw.text ?? '') } : {}
        return { type: 'dialog', dialog: raw.dialog, message: String(raw.message ?? ''), accept, ...text, at }
      }
      default:
        throw new Error(`Step ${n} has an unknown type.`)
    }
  })()
  // The tab is kept as it was; the first step opens the first tab, and network and database checks aren't in one.
  const tab = !first && runsInTab(fields) ? tabField(validTab(raw.tab)) : {}
  // A step on an element stays in the iframe it's in.
  // (A drag is replayed in the page itself.)
  const frame = 'selector' in fields && fields.type !== 'drag' ? inFrame(raw.frame) : {}
  return wait === undefined ? { ...fields, ...frame, ...tab } : { ...fields, ...frame, ...tab, waitMs: wait }
}

/** A step's own wait time, in whole ms; undefined to use the default. */
function stepWait(raw: unknown, n: number | string): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const ms = Math.round(Number(raw))
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_WAIT_MS) {
    throw new Error(`Step ${n}: wait more than 0 and at most ${MAX_WAIT_MS / 1000} seconds, or leave it empty for the default.`)
  }
  return ms
}

/** A step's iframe path, kept only if it's a list of selectors. */
function inFrame(frame: unknown): { frame?: string[] } {
  return Array.isArray(frame) && frame.length > 0 && frame.every((f) => typeof f === 'string' && f.trim() !== '') ? { frame: [...frame] } : {}
}

/** A step's backup locators, if it has well-formed ones. */
function located(raw: { fallbacks?: unknown }): { fallbacks?: Locator[] } {
  const fallbacks = cleanLocators(raw.fallbacks)
  return fallbacks ? { fallbacks } : {}
}

/** A network check's method, URL pattern and status, checked and tidied. */
function requestFields(raw: { method?: unknown; url?: unknown; status?: unknown }): { method: string; url: string; status: number } {
  const method = normalizeMethod(String(raw.method ?? ''))
  if (!method) throw new Error('Enter the request’s method, such as POST.')
  const url = normalizeUrlPattern(String(raw.url ?? ''))
  if (!url) throw new Error('Enter the request’s URL, such as /api/order.')
  if (!isValidUrlPattern(url)) throw new Error('Start the URL with / for a path on the site, or give a whole address, such as https://pay.example/charge.')
  const status = typeof raw.status === 'string' ? (/^\d+$/.test(raw.status.trim()) ? Number(raw.status) : NaN) : raw.status
  if (typeof status !== 'number' || !isValidStatus(status)) throw new Error('Enter a status from 100 to 599, such as 201.')
  return { method, url, status }
}

/** A database check's query, expected value and match, checked and tidied. */
function queryFields(raw: { query?: unknown; expected?: unknown; match?: unknown }, dialect: SqlDialect): { query: string; expected: string; match: TextMatch } {
  const query = String(raw.query ?? '').trim()
  if (!query) throw new Error('Enter a query.')
  if (controlsTransaction(query, dialect)) throw new Error('Transaction control statements are not allowed.')
  const problem = quotedNamesProblem(queryNames(query, dialect).quoted, dialect)
  if (problem) throw new Error(problem)
  const expected = normalizeText(String(raw.expected ?? ''))
  if (!expected) throw new Error('Enter what the query must return.')
  if (!TEXT_MATCHES.includes(raw.match as TextMatch)) throw new Error('Pick how the value must match.')
  return { query, expected, match: raw.match as TextMatch }
}

/** A screenshot check's page size and pixel ratio, if well-formed. */
function shotViewport(raw: unknown): ShotViewport | undefined {
  const { width, height, scale } = (raw ?? {}) as Partial<Record<keyof ShotViewport, unknown>>
  const size = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= 10_000
  const ratio = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 10
  return size(width) && size(height) && ratio(scale) ? { width, height, scale } : undefined
}

/** Where a screenshot check's page was scrolled to, if well-formed. */
function scrollPoint(raw: unknown): { x: number; y: number } | undefined {
  const { x, y } = (raw ?? {}) as { x?: unknown; y?: unknown }
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  return ok(x) && ok(y) ? { x, y } : undefined
}

/** A step's tab number, if it is a valid one other than the first. */
function validTab(tab: unknown): number | undefined {
  return Number.isSafeInteger(tab) && (tab as number) > 0 ? (tab as number) : undefined
}

/** An environment of the suite the test is in. */
function findEnvironment(test: TestCase, suite: TestSuite | undefined, environmentId: string): TestEnvironment {
  const env = suite?.environments?.find((e) => e.id === environmentId)
  if (!env) throw new Error(`That environment no longer exists, or “${test.name}” isn’t in its suite.`)
  return env
}

/** What a check added while recording can use as `{{name}}`: the suite's variables, and values captured so far, which replace them. */
function recordingValues(a: ActiveRecording): Vars {
  return { ...a.suiteVars, ...capturedValues(a.recorder.steps) }
}

/** The site a URL is on, which saved states belong to. */
function siteOf(url: string): string {
  const origin = new URL(url).origin
  if (!/^https?:/.test(origin)) throw new Error('A test that opens a file can’t save or start from a state.')
  return origin
}

/** Values captured so far, by name. */
function capturedValues(steps: Step[]): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const s of steps) if (s.type === 'capture') vars[s.name] = s.value
  return vars
}

/** A replayed step with what this run captured or checked. */
function withOutcome(step: Step, outcome: StepOutcome | undefined): Step {
  if (!outcome) return isCriterion(step) ? { ...step, result: undefined } : step
  if (step.type === 'capture' && 'value' in outcome) return { ...step, value: outcome.value }
  if (step.type === 'check' && 'result' in outcome) return { ...step, result: outcome.result as CheckResult }
  if (step.type === 'request' && 'result' in outcome) return { ...step, result: outcome.result as RequestResult }
  if (step.type === 'query' && 'result' in outcome) return { ...step, result: outcome.result as QueryResult }
  if (step.type === 'screenshot' && 'shot' in outcome) return { ...step, result: outcome.shot.result }
  return step
}

/** Baseline, actual and diff pictures of the screenshot checks a replay reached, by step, for its report; a met check's baseline only. */
function replayShots(outcomes: StepOutcome[]): Record<number, ShotImages> {
  const out: Record<number, ShotImages> = {}
  const b64 = (v: Buffer | undefined): string | undefined => v?.toString('base64')
  outcomes.forEach((o, i) => {
    if (!o || !('shot' in o)) return
    // A met check's picture is its baseline's twin; leaving it out keeps the report small.
    out[i] = o.shot.result.ok ? { baseline: b64(o.shot.baseline) } : { baseline: b64(o.shot.baseline), actual: b64(o.shot.actual), diff: b64(o.shot.diffImage) }
  })
  return out
}
