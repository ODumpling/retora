import type { GeneratedValue } from './generated'

export type { GeneratedValue }

export type BrowserKind = 'chrome' | 'msedge' | 'inapp'

/** The size a test's page runs at, and the phone or tablet it emulates, if any. */
export interface ScreenSize {
  /** Viewport in CSS pixels. */
  width: number
  height: number
  /** The device emulated, such as "iPhone 15"; missing for a plain window size. */
  device?: string
  /** Device pixel ratio. Missing means 1. */
  scale?: number
  /** A phone or tablet: touch, the page's mobile viewport meta tag, and `userAgent`. */
  mobile?: boolean
  userAgent?: string
}

/** A language a test can be exported to, as a script to run from the command line. */
export type ScriptLanguage = 'node' | 'python' | 'dotnet'

/** Where the target element was in the viewport (CSS px) when the step was recorded. */
export interface StepRect {
  x: number
  y: number
  width: number
  height: number
  /** Viewport size, to place the rect on a frame of any size. */
  vw: number
  vh: number
}

/** When an action was under way (Retora's clock), for steps that take time: typing, or a page load before it commits. */
export interface StepSpan {
  from: number
  to: number
}

/**
 * Another way to find a step's element, tried on replay when its selector matches nothing.
 * A locator counts only when exactly one element matches it.
 */
export type Locator =
  /** A test-id attribute, such as data-testid="buy". */
  | { kind: 'testid'; attr: 'data-testid' | 'data-test' | 'data-qa'; value: string }
  /** An ARIA role (explicit or implied by the tag) and the element's accessible name. */
  | { kind: 'role'; role: string; name: string }
  /** An element of this tag whose visible text is exactly `text`. */
  | { kind: 'text'; tag: string; text: string }

/** Fields shared by steps that act on or read one element. */
export interface Located {
  /** Backups for `selector`, in the order replay tries them. Missing in tests saved before these existed. */
  fallbacks?: Locator[]
  /** In a replay's report: the backup that found the element, when the selector didn't. */
  foundBy?: Locator
  /**
   * The iframe the element is in: a selector for each iframe from the top page down, each found in the
   * document of the one before. Missing for the top page.
   */
  frame?: string[]
}

export type Step = (
  | { type: 'navigate'; url: string; at: number }
  | { type: 'click'; selector: string; text?: string; at: number }
  /**
   * Moves the pointer over an element, recorded when that reveals the element clicked next (say, a menu that opens on
   * hover). `point` is where in it the pointer was when that happened (say, on a caret in a wide button); the centre if missing.
   */
  | { type: 'hover'; selector: string; text?: string; point?: BoxPoint; at: number }
  /**
   * `value` may use suite variables, captured and generated values (such as `{{random.email}}`) as `{{name}}`,
   * filled in on replay (not in secret fills).
   */
  | { type: 'fill'; selector: string; value: string; secret?: boolean; at: number }
  | { type: 'select'; selector: string; value: string; at: number }
  | { type: 'press'; selector: string; key: 'Enter'; at: number }
  /** Sets the files chosen in an `<input type=file>`. The test keeps a copy of each file. `multiple`: the input takes several. */
  | { type: 'upload'; selector: string; files: UploadFile[]; multiple?: boolean; at: number }
  /**
   * Drags the element at `selector` onto the element at `target`, with the mouse held down; `text`s are what they showed.
   * `sourceAt` is where in its element it was pressed and `targetAt` where in the target it was let go; the centre if missing.
   * `targetFallbacks` are backup locators for the target, as `fallbacks` are for the dragged element.
   */
  | {
      type: 'drag'
      selector: string
      target: string
      text?: string
      targetText?: string
      sourceAt?: BoxPoint
      targetAt?: BoxPoint
      targetFallbacks?: Locator[]
      at: number
    }
  /** Scrolls an element (not the page) to `x` px from its left and `y` px from its top. */
  | { type: 'scroll'; selector: string; x: number; y: number; at: number }
  /** Remembers what the element shows as `{{name}}`. `value` is what it showed in this run. */
  | { type: 'capture'; selector: string; name: string; value: string; at: number }
  /**
   * Acceptance criterion. For a text match, the element must show `expected`, which may refer to captured `{{name}}`s.
   * For a state match, see StateMatch; `attribute` names the attribute an `attribute` check reads.
   */
  | { type: 'check'; selector: string; expected: string; match: CheckMatch; attribute?: string; at: number; result?: CheckResult }
  /**
   * Acceptance criterion: after the action before it, the page made a `method` request to a URL matching `url`
   * (`*` matches anything; a pattern starting with `/` is matched against the path) that returned `status`.
   */
  | { type: 'request'; method: string; url: string; status: number; at: number; result?: RequestResult }
  /**
   * Acceptance criterion on the database: a read-only query whose first value (first column of the first row)
   * must match `expected`. `{{name}}`s in the query are sent as parameters, so a captured value can't change the SQL.
   */
  | { type: 'query'; query: string; expected: string; match: TextMatch; at: number; result?: QueryResult }
  /**
   * Acceptance criterion: the element (or, for `body`, the visible page) must look like the baseline picture.
   * `baseline` names the picture in the data folder; `threshold` is the share of pixels (0–1) that may differ.
   */
  | {
      type: 'screenshot'
      selector: string
      baseline: string
      viewport: ShotViewport
      /** For the page: where it was scrolled to, so the replay pictures the same part of it. */
      scroll?: { x: number; y: number }
      threshold: number
      /**
       * Parts of the baseline left out of the comparison, such as a date or an ad that changes on every run. Their
       * pixels count neither as differing nor towards the share that may differ.
       */
      ignore?: ShotRegion[]
      at: number
      result?: ScreenshotResult
    }
  /**
   * An alert, confirm or prompt the page showed, and how it was answered: accepted (OK) or dismissed (Cancel),
   * with the text typed into a prompt. Replay answers it the same way.
   */
  | { type: 'dialog'; dialog: DialogKind; message: string; accept: boolean; text?: string; at: number }
) & {
  rect?: StepRect
  span?: StepSpan
  /**
   * How long (ms) replay waits for this step's element, expected text or page load, for slow pages.
   * Missing: the default, 10 seconds for an element and 5 for a check's text.
   */
  waitMs?: number
  /** In a replay's report: the step failed once and was tried again; why the first try failed. */
  retried?: string
  /**
   * The tab the step ran in: 0 (or missing) for the tab the test starts in, then 1, 2… for tabs and popups
   * the page opened, in the order they opened. Replay follows the same tabs.
   */
  tab?: number
} & Located

/** A rectangle drawn on a baseline picture, in the picture's pixels from its top left. */
export interface ShotRegion {
  x: number
  y: number
  width: number
  height: number
}

/** The page's size and pixel ratio when a baseline was taken. Replays show the page at this size, so the pictures line up. */
export interface ShotViewport {
  width: number
  height: number
  scale: number
}

/**
 * How a screenshot check went in one run. Pixel differences are measured by colour, ignoring anti-aliasing; the check
 * fails when more than its threshold of pixels differ, or when the picture's size changed.
 */
export interface ScreenshotResult {
  ok: boolean
  /** Share of pixels that differed from the baseline (0–1). Missing when no picture could be taken. */
  diff?: number
  /** Why the check failed other than by its pixels, such as a missing element or a changed size. */
  note?: string
}

/** Pictures of a screenshot check, as base64 PNGs, for a report. */
export interface ShotImages {
  baseline?: string
  actual?: string
  /** The differing pixels in red over a faded baseline. */
  diff?: string
}

/**
 * A run of steps saved once under a name, such as "Log in", for many tests to use. Tests refer to it rather than
 * copy it, so a change to it applies to every test that uses it; replays and exports run its steps in place.
 */
export interface SharedSteps {
  id: string
  name: string
  /** Plain steps: shared steps don't use other shared steps. */
  steps: Step[]
  createdAt: number
}

/** In a saved test, runs a set of shared steps in its place. */
export interface UseSharedStep {
  type: 'shared'
  sharedId: string
  at: number
}

/** A step of a saved test: a step, or shared steps run in its place. */
export type TestStep = Step | UseSharedStep

/** A point in an element's box, as fractions of its width and height from its top left: { x: 0.5, y: 0.5 } is its centre. */
export interface BoxPoint {
  x: number
  y: number
}

/** A file an upload step chooses. */
export interface UploadFile {
  /** The file's name, as the page sees it. */
  name: string
  /** MIME type, such as image/png; empty when unknown. */
  type: string
  /** Size in bytes. */
  size: number
  /** SHA-256 of the copy the test keeps. Missing when no copy was kept (the file was too large or couldn't be read). */
  sha256?: string
}

export type DialogKind = 'alert' | 'confirm' | 'prompt'

/** `excludes`: the text must not appear, e.g. no "Wrong email or password" after logging in. */
export type TextMatch = 'contains' | 'equals' | 'excludes'

/**
 * Checks on an element's state rather than its text. `visible`, `hidden`, `enabled` and `disabled` have an empty
 * `expected`; `attribute` requires the named attribute to equal `expected`; `count` requires the selector to match
 * `expected` (a whole number) elements.
 */
export type StateMatch = 'visible' | 'hidden' | 'enabled' | 'disabled' | 'attribute' | 'count'

export type CheckMatch = TextMatch | StateMatch

/** How a check went in one run. */
export interface CheckResult {
  ok: boolean
  /** `expected` with captured values filled in. */
  expected: string
  /**
   * What the element showed; for a whole-page check, the part around the text or the start of the page.
   * For a state check: `visible`/`hidden`, `enabled`/`disabled`, the number of elements, the attribute's value,
   * or NOT_FOUND / NO_ATTRIBUTE (see checks.ts) when the element or attribute isn’t there.
   */
  actual: string
}

/** How a database check went in one run. `actual` is the query's first value as text; SQL NULL reads as "NULL". */
export interface QueryResult extends CheckResult {
  /** The query returned no rows, so there was no value to compare. */
  noRows?: boolean
}

/** A request the page made, as a network check saw it. */
export interface SeenRequest {
  method: string
  url: string
  /** Missing while it's under way, or when it failed. */
  status?: number
  /** Why it failed, such as net::ERR_CONNECTION_REFUSED. */
  failed?: string
}

/** How a network check went in one run, with the request it matched, if any. */
export interface RequestResult {
  ok: boolean
  request?: SeenRequest
}

/** Requests the page made since the last action, for picking one to check while recording. */
export interface RecentRequests {
  /** Oldest first. `pageOrFetch`: a page load or a fetch, the ones the picker lists. */
  requests: (SeenRequest & { pageOrFetch: boolean })[]
  /** Number of the step whose action they followed. */
  afterStep?: number
  /** Where the page is, so a request to its own site can be checked by path. */
  pageUrl: string
}

/** An element picked in the page while recording, to capture or check. */
export interface PickedElement {
  selector: string
  /** The iframe the element is in, as on a step. */
  frame?: string[]
  text: string
  rect?: StepRect
  fallbacks?: Locator[]
  /** The element's attributes, to check one of them. */
  attributes?: Record<string, string>
  /** The tab it was picked in, if not the first. */
  tab?: number
}

export type NewCheckStep =
  | { type: 'capture'; selector: string; frame?: string[]; name: string; value: string; rect?: StepRect; fallbacks?: Locator[]; tab?: number }
  /** `actual` is what the element showed when it was picked. */
  | {
      type: 'check'
      selector: string
      frame?: string[]
      expected: string
      match: CheckMatch
      attribute?: string
      actual: string
      rect?: StepRect
      fallbacks?: Locator[]
      tab?: number
    }
  | { type: 'request'; method: string; url: string; status: number }
  /** Run straight away on the recording's database, to show how it goes. */
  | { type: 'query'; query: string; expected: string; match: TextMatch }
  /**
   * `shot` is the id of a picture taken with `record:screenshot`, which becomes the baseline; the element (and its
   * iframe, backups and tab) is the one the picture was taken of.
   */
  | { type: 'screenshot'; shot: string; threshold: number; ignore?: ShotRegion[] }

/** A picture of an element or the page taken while recording, to become a screenshot check's baseline. */
export interface ShotPreview {
  shot: string
  /** Base64 PNG. */
  image: string
  width: number
  height: number
}

/** A screencast frame: base64 JPEG and when it was received. */
export interface Frame {
  at: number
  data: string
}

export interface DbConfig {
  kind: 'postgres' | 'mysql'
  connectionString: string
  /** Read-only queries run when a report is generated. The test's database checks use the same connection. */
  queries: string[]
}

export interface CaptureOptions {
  network: boolean
  database: DbConfig | null
}

/** A set of tests, such as "Farm House". Tests sit in the suite itself or in one of its groups. */
export interface TestSuite {
  id: string
  name: string
  groups: TestGroup[]
  /** Sites the suite's tests can run against. Missing in suites saved before environments existed. */
  environments?: TestEnvironment[]
  /** For flaky pages: a replay tries a failing step once more before it fails. Missing: off. */
  retryFailedSteps?: boolean
  /** How many of its tests Run suite replays at once, each in its own headless browser. Missing: 1. */
  parallel?: number
  /** Values typed text and checks can use as `{{name}}`. Missing in suites saved before variables existed. */
  variables?: SuiteVariable[]
  /** When the suite runs by itself while Retora is open. Missing: only when asked. */
  schedule?: SuiteSchedule
  /** Where to post when a run of the suite, or of one of its groups, has failures. Missing: no alerts. */
  slack?: SlackAlerts
}

/** When a suite runs by itself, such as weekdays at 07:00 against Staging. Times are the computer's local time. */
export interface SuiteSchedule {
  /** Time of day, HH:MM. */
  time: string
  /** Days of the week it runs, as Date#getDay numbers them (0 is Sunday). */
  days: number[]
  /** The suite's environment to run against; missing: the site each test was recorded on. */
  environmentId?: string
}

/** A suite run under way that its schedule started. */
export interface SuiteRunState {
  suiteId: string
  /** Tests begun, finished, and in the run. */
  started: number
  done: number
  total: number
  /** How many run at once. */
  atOnce: number
}

/** A Slack incoming webhook a suite posts to after a run. */
export interface SlackAlerts {
  /** A secret: anyone with it can post to the channel. Kept out of logs and reports. */
  webhookUrl: string
  /** Also post a short summary when every test passes. */
  notifyOnPass: boolean
}

/** A finished run of a suite, or of one of its groups, sent to Slack if the suite has alerts set up. */
export interface SuiteRunDone {
  suiteId: string
  groupId?: string
  /** The environment the tests ran against; missing for the site each was recorded on. */
  environmentId?: string
  /** How many tests the run would have replayed had it not been stopped. */
  total: number
  /** Each test replayed, in order. */
  results: SuiteRunTestResult[]
}

export interface SuiteRunTestResult {
  testId: string
  ok: boolean
  error?: string
  failedStepIndex?: number
  reportId?: string
}

/**
 * A value the suite's tests can use as `{{name}}` in typed text and checks, such as `email`,
 * with its own value in each environment.
 */
export interface SuiteVariable {
  id: string
  name: string
  /** Used on the recorded site, and in environments without a value of their own. */
  value: string
  /** Values for environments, by environment id. */
  byEnv: Record<string, string>
}

/** The most tests a suite can run at once. */
export const MAX_PARALLEL = 8

/**
 * A copy of the site to run tests against, such as "Staging" at https://staging.farm.example.
 * On replay, steps that open the site the test was recorded on open this one instead.
 */
export interface TestEnvironment {
  id: string
  name: string
  /** An origin, such as https://staging.farm.example. */
  baseUrl: string
}

/** Tests for one area of a suite, such as "Eggs". */
export interface TestGroup {
  id: string
  name: string
}

/** Where a test sits: a suite, and optionally one of its groups. */
export interface TestPlace {
  suiteId: string
  groupId?: string
}

export interface TestCase {
  id: string
  name: string
  /** The suite the test belongs to. Missing, or naming a suite that no longer exists: not in a suite. */
  suiteId?: string
  /** The group in that suite, if any. (Tests saved before suite-only tests existed have only this.) */
  groupId?: string
  startUrl: string
  browser: BrowserKind
  /** Screen size or device the test records and replays at. Missing: the browser's own window size. */
  screen?: ScreenSize
  /** May use shared steps; replays and exports run their steps in place (see RunnableTest). */
  steps: TestStep[]
  capture: CaptureOptions
  /**
   * Name of a saved browser state to start from, such as a signed-in user, instead of logging in.
   * Replay loads the one saved for the site it runs against.
   */
  startState?: string
  /** Labels such as "smoke" or "checkout", lowercase, across suites and groups. Missing when it has none. */
  tags?: string[]
  createdAt: number
  /** Fail a replay if the page logs a console error or throws an uncaught exception. */
  noConsoleErrors?: boolean
  /**
   * How its recent replays went, oldest first; the last is how the last replay went.
   * Cleared when an edit changes what a replay runs, as they were of the old test.
   */
  replays?: PastReplay[]
  /** How the steps read `{{name}}`; set when saved. Missing: saved before suite variables, and read as then (see store.ts). */
  templates?: number
  /** Rows from a CSV file: replay runs once per row, each column a `{{name}}`. Missing: replay runs once. */
  data?: TestData
  /** Responses a replay serves in place of the real ones. Missing: none, as in tests saved before mocks existed. */
  mocks?: MockResponse[]
}

/** A test with the shared steps it uses in place, as replays and exports run it. */
export type RunnableTest = Omit<TestCase, 'steps'> & { steps: Step[] }

/**
 * Rows of values a test replays once per row of, from a CSV file whose header row names the columns. Each column is
 * a `{{name}}` typed text and checks use; a row's value wins over a suite variable of the same name.
 */
export interface TestData {
  /** The CSV file's name, as chosen in the editor. The test keeps the rows, not the file. */
  file: string
  /** The column names, from the header row. */
  columns: string[]
  /** Each row's values, in column order. */
  rows: string[][]
}

/**
 * A response a replay serves instead of the real one, to test a slow or failing backend.
 * It answers requests with the same method and URL (ignoring any #fragment).
 */
export interface MockResponse {
  /** Uppercase, such as GET. */
  method: string
  url: string
  /** HTTP status, such as 200 or 500. Unused when `fail` is set. */
  status: number
  headers: MockHeader[]
  body: string
  /** `body` is base64, for binary bodies imported from a HAR file. */
  base64?: boolean
  /** Wait this long before answering. */
  delayMs?: number
  /** Fail the request as a network error instead of answering. */
  fail?: boolean
}

export interface MockHeader {
  name: string
  value: string
}

/** A request a replay answered with a mock: the mock's method and URL, and how it answered. */
export interface MockedRequest {
  method: string
  url: string
  /** When the page sent it (Retora's clock); the answer came `delayMs` later. */
  at: number
  /** The status served; missing when it failed the request, or hadn't answered yet. */
  status?: number
  failed?: boolean
  delayMs?: number
  /** Still waiting out its delay when the replay ended: the page never got the answer. */
  pending?: true
}

/** One replay of a test, kept with the test so its history shows after the app restarts. */
export interface PastReplay extends ReplayResult {
  /** The environment it ran against; missing when it used the recorded site. */
  env?: string
  /** When it finished. */
  at: number
}

export interface NetworkEntry {
  requestId: string
  method: string
  url: string
  resourceType: string
  requestHeaders: Record<string, string>
  postData?: string
  status?: number
  statusText?: string
  responseHeaders?: Record<string, string>
  mimeType?: string
  responseBody?: string
  startedAt: number
  durationMs?: number
  failed?: string
  /** Answered by one of the test's mocks. */
  mocked?: boolean
}

/** Something the page logged as an error during a replay. */
export interface ConsoleError {
  /** A `console.error` call, an exception the page didn't catch, or the page crashing. */
  kind: 'console' | 'exception' | 'crash'
  text: string
  /** Where it came from, such as https://shop.example/app.js:12. */
  source?: string
  /** When it was logged (Retora's clock, like step times). */
  at: number
  /** Set only on a last entry that stands for this many errors past the ones listed. */
  notListed?: number
}

export interface DbSnapshot {
  query: string
  rows?: Record<string, unknown>[]
  error?: string
}

export interface Report {
  id: string
  testId?: string
  testName: string
  source: 'recording' | 'replay'
  browser: BrowserKind
  startUrl: string
  qaNote: string
  steps: Step[]
  failedStepIndex?: number
  error?: string
  /** A replay that passed only after retrying steps. Other reports are of failed runs. */
  passed?: boolean
  /** The environment a replay ran against; missing when it used the recorded site. */
  environment?: { name: string; baseUrl: string }
  /** Values a replay generated for `{{random.email}}`, `{{now}}` and the like; missing when it used none. */
  generated?: GeneratedValue[]
  /** The row of the test's data a replay ran with; missing for a test without data. */
  row?: DataRow
  /** The screen size or device the run used; for a test without one, the size the browser had. Missing in older reports. */
  screen?: ScreenSize
  screenshot?: string // base64 PNG
  /** Baseline, actual and diff pictures of screenshot checks, by step index. Written to report.html only. */
  shots?: Record<number, ShotImages>
  /**
   * The version (see Store.readBaseline) of the baseline each of a replay's screenshot checks compared with, by step,
   * so a new picture is accepted only over the baseline it was compared with.
   */
  comparedWith?: Record<number, string>
  /** Screencast of the run; written to report.html only. Unreached replay steps have `at: 0`. */
  frames?: Frame[]
  network?: NetworkEntry[]
  /** Errors the page logged; present when the test checks for them. */
  consoleErrors?: ConsoleError[]
  /** Requests a replay answered with the test's mocks; missing when the test has none. */
  mocked?: MockedRequest[]
  database?: DbSnapshot[]
  /** The kind of database the test uses, so its database checks' queries are read as its SQL. */
  databaseKind?: DbConfig['kind']
  createdAt: number
}

export interface ReportSummary {
  id: string
  testName: string
  source: Report['source']
  qaNote: string
  /** Name of the environment a replay ran against; missing for the recorded site and older reports. */
  environment?: string
  createdAt: number
  /** What the report holds, for the list. */
  steps: number
  unmetChecks: number
  /** Steps that failed once and were tried again; missing when none were. */
  retried?: number
  /** A replay that passed only after retrying steps. */
  passed?: boolean
  /** Failed screenshot checks (step indexes) whose picture from this run can become the test's new baseline. */
  newBaselines?: number[]
  /** Whether report.html has a video of the run. False for reports saved before this was stored. */
  video: boolean
  /** Requests report.html lists by step; missing when network capture was off. */
  requests?: number
  /** Whether a database query returned rows (possibly none). False when every query failed. */
  database: boolean
  /** Requests answered with mocks; missing when the test had none. */
  mocked?: number
}

export interface RecordStartRequest {
  name: string
  /** Suite, and optionally group, to save the test in. */
  place?: TestPlace
  startUrl: string
  browser: BrowserKind
  /** Screen size or device to record at; missing for the browser's own size. */
  screen?: ScreenSize
  capture: CaptureOptions
  /** Saved state to start from; the test keeps starting from it. */
  startState?: string
}

export interface RecordFinishRequest {
  verdict: 'pass' | 'fail'
  qaNote: string
  /**
   * With a fail verdict, also save the run as a test, so replays show when the failure is fixed.
   * Its checks keep what they expect; the test fails until the page meets them.
   */
  saveTest?: boolean
}

/** A recording's steps are plain steps: it can't run shared steps until it's edited. */
export type RecordFinishResult = { kind: 'test'; test: RunnableTest } | { kind: 'report'; report: ReportSummary; test?: RunnableTest }

/** A saved test as changed in the editor. The first step always opens `startUrl`. */
export interface TestEdit {
  name: string
  startUrl: string
  browser: BrowserKind
  /** Missing or null: the browser's own size. */
  screen?: ScreenSize | null
  steps: TestStep[]
  noConsoleErrors?: boolean
  /** Saved state to start from; missing to start from an empty browser. */
  startState?: string
  /** Rows to replay the test once per row of; missing to replay it once. */
  data?: TestData
  /** Responses a replay serves in place of the real ones; missing for none. */
  mocks?: MockResponse[]
}

/** Shared steps as saved from their editor, or from a test's steps; no id for new ones. */
export interface SharedStepsEdit {
  id?: string
  name: string
  steps: Step[]
}

export interface ReplayRequest {
  id: string
  /** Show the browser while the test runs. By default it runs headless. */
  visible?: boolean
  /** Run against this environment of the test's suite instead of the site it was recorded on. */
  environmentId?: string
}

/** A step whose selector matched nothing on replay, and what found its element instead. */
export interface FoundBy {
  stepIndex: number
  /** The backup locator that found the element. */
  locator: Locator
  /**
   * A selector for that element as the page showed it, to replace the step's: a test id, id, name or aria-label only it has.
   * Missing when it has none, and in results from before this was kept.
   */
  selector?: string
}

export interface ReplayResult {
  ok: boolean
  /** Checks that passed and how many the test has. */
  checks?: { passed: number; total: number }
  error?: string
  failedStepIndex?: number
  /** Steps, by index, that failed once and were tried again. Missing when none were. */
  retried?: number[]
  reportId?: string
  /** Steps whose selector matched nothing, and the backup locator that found their element. */
  foundBy?: FoundBy[]
  /** Values the replay generated for `{{random.email}}`, `{{now}}` and the like; missing when it used none. */
  generated?: GeneratedValue[]
  /**
   * For a test with data, each row's result in order; the test passed when every row did. `error` then names the
   * rows that failed and `foundBy` merges the rows'; the other fields are each row's own.
   */
  rows?: RowResult[]
}

/** A row of a test's data, as a replay ran with it. */
export interface DataRow {
  /** Its number, from 1 for the first row under the header. */
  row: number
  /** How many rows the data has. */
  of: number
  /** The CSV file it's from. */
  file: string
  /** Its values by column. */
  values: Record<string, string>
}

/** How the replay of one row of a test's data went. */
export interface RowResult extends Omit<ReplayResult, 'rows'> {
  /** Its number, from 1 for the first row under the header. */
  row: number
  /**
   * Its values by column. Missing in the replays a test keeps, as the test's data has them: an edit to the data
   * clears those replays.
   */
  values?: Record<string, string>
  /** How long its replay took. */
  ms: number
}

/** A cookie as the browser reports it. `expires` is missing for a cookie that lasts until the browser closes. */
export interface StateCookie {
  name: string
  value: string
  domain: string
  path: string
  expires?: number
  httpOnly: boolean
  secure: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
  /** For a partitioned cookie (CHIPS), the site it's partitioned under. */
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean }
}

/** A browser's cookies and local storage, such as after signing in. */
export interface BrowserStateData {
  cookies: StateCookie[]
  origins: { origin: string; localStorage: { name: string; value: string }[] }[]
}

/**
 * A browser state saved under a name for one site, such as "Admin" signed in on Staging.
 * Each environment is its own site, so the same name holds a separate state for each.
 */
export interface SavedState extends BrowserStateData {
  id: string
  name: string
  /** The site it was saved for: the origin of the recording's start URL. */
  origin: string
  savedAt: number
}

/** A saved state without its cookies and storage, for lists. */
export type SavedStateSummary = Pick<SavedState, 'id' | 'name' | 'origin' | 'savedAt'>

/** Where the in-app browser's page is, for its toolbar. */
export interface InAppNavState {
  url: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

/** A toolbar button, shortcut or address typed into the in-app browser. */
export type InAppNavAction = { type: 'back' | 'forward' | 'reload' | 'stop' } | { type: 'go'; url: string }
