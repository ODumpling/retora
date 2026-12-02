import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isUnmet } from '../shared/requests'
import { MAX_PARALLEL, type LastReplay, type Report, type ReportSummary, type TestCase, type TestEnvironment, type TestGroup, type TestPlace, type TestSuite } from '../shared/types'
import { selectorUpdates } from '../shared/locators'
import { renderReportHtml, requestsByStep } from './report'
import { normalizeBaseUrl } from './urls'

/** JSON-on-disk storage for tests and failure reports. */
export class Store {
  /** Suite changes read and rewrite suites.json, so they run one at a time. */
  private suiteQueue: Promise<unknown> = Promise.resolve()

  constructor(private root: string) {}

  private get suitesFile(): string {
    return join(this.root, 'suites.json')
  }

  private get testsDir(): string {
    return join(this.root, 'tests')
  }
  private get reportsDir(): string {
    return join(this.root, 'reports')
  }

  static newId(): string {
    return randomUUID()
  }

  async saveTest(test: TestCase): Promise<void> {
    await mkdir(this.testsDir, { recursive: true })
    await writeWhole(join(this.testsDir, `${safeId(test.id)}.json`), JSON.stringify(test, null, 2))
  }

  async getTest(id: string): Promise<TestCase> {
    return JSON.parse(await readFile(join(this.testsDir, `${safeId(id)}.json`), 'utf8'))
  }

  async listTests(): Promise<TestCase[]> {
    const files = await readdir(this.testsDir).catch(() => [] as string[])
    const tests = await Promise.all(
      files.filter((f) => f.endsWith('.json')).map(async (f) => JSON.parse(await readFile(join(this.testsDir, f), 'utf8')))
    )
    return (tests as TestCase[]).sort((a, b) => b.createdAt - a.createdAt)
  }

  async renameTest(id: string, name: string): Promise<TestCase> {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Give the test a name.')
    // Queued with moves and deletes, so a rename can't undo a move or write a deleted test back.
    return this.serial(async () => {
      const test = { ...(await this.getTest(id)), name: trimmed }
      await this.saveTest(test)
      return test
    })
  }

  /** Saves changes from the editor. The last replay was of the old steps, so it goes. */
  editTest(id: string, fields: Pick<TestCase, 'name' | 'startUrl' | 'browser' | 'steps' | 'noConsoleErrors'>): Promise<TestCase> {
    // Queued, so a replay finishing as the edit is saved can't write the old steps back.
    return this.serial(async () => {
      // The edit says whether the test checks for console errors; leaving it out turns the check off.
      const { lastReplay: _last, noConsoleErrors: _check, ...test } = await this.getTest(id)
      const edited: TestCase = { ...test, ...fields, id: test.id }
      await this.saveTest(edited)
      return edited
    })
  }

  /**
   * Keeps how a replay of `ran` went with the test. Skipped if the test was deleted or
   * its steps, browser or console check changed while it ran, as the result would describe a test it no longer is.
   */
  saveLastReplay(id: string, ran: Pick<TestCase, 'steps' | 'browser' | 'noConsoleErrors'>, lastReplay: LastReplay): Promise<void> {
    return this.serial(async () => {
      const test = await this.getTest(id).catch(() => undefined)
      if (!test || test.browser !== ran.browser || !!test.noConsoleErrors !== !!ran.noConsoleErrors || JSON.stringify(test.steps) !== JSON.stringify(ran.steps)) return
      await this.saveTest({ ...test, lastReplay })
    })
  }

  /**
   * Gives each step a backup locator found on the last replay the selector that replay found its element by,
   * keeping the step's backups, so the next replay finds it by selector. The last replay then lists only steps left as they were.
   * `shown`: the updates the result on screen offers; they must still be the saved last replay's, as another replay may have run since.
   */
  updateSelectors(id: string, shown: { stepIndex: number; selector: string }[]): Promise<TestCase> {
    // Queued, and checked against the saved last replay, so it only changes the steps that replay ran.
    return this.serial(async () => {
      const test = await this.getTest(id)
      const saved = test.lastReplay ? selectorUpdates(test.lastReplay) : []
      const same = (a: { stepIndex: number; selector: string }[], b: typeof a): boolean =>
        JSON.stringify(a.map((f) => [f.stepIndex, f.selector])) === JSON.stringify(b.map((f) => [f.stepIndex, f.selector]))
      if (!Array.isArray(shown) || !shown.length || !test.lastReplay) throw new Error('No step’s selector needs updating. Replay the test, then try again.')
      if (!same(saved, shown)) throw new Error('The test was replayed again since this result. Update its selectors from the latest result.')
      const fixes = new Map(saved.map((f) => [f.stepIndex, f.selector]))
      const steps = test.steps.map((s, i) => {
        const selector = fixes.get(i)
        return selector && 'selector' in s ? { ...s, selector } : s
      })
      const { foundBy, ...last } = test.lastReplay
      const left = (foundBy ?? []).filter((f) => !fixes.has(f.stepIndex))
      const updated: TestCase = { ...test, steps, lastReplay: { ...last, ...(left.length ? { foundBy: left } : {}) } }
      await this.saveTest(updated)
      return updated
    })
  }

  deleteTest(id: string): Promise<void> {
    // Queued with moves, so a move can't write a deleted test back.
    return this.serial(() => rm(join(this.testsDir, `${safeId(id)}.json`), { force: true }))
  }

  async listSuites(): Promise<TestSuite[]> {
    const text = await readFile(this.suitesFile, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '[]'
      throw err
    })
    return JSON.parse(text)
  }

  /** Throws unless the suite, and the group in it, exist. Queued, so it answers after suite changes already under way. */
  checkPlace(place: TestPlace): Promise<void> {
    return this.serial(() => this.requirePlace(place))
  }

  private async requirePlace({ suiteId, groupId }: TestPlace): Promise<void> {
    const suite = (await this.listSuites()).find((s) => s.id === suiteId)
    if (!suite) throw new Error('That suite no longer exists.')
    if (groupId !== undefined && !suite.groups.some((g) => g.id === groupId)) throw new Error('That group no longer exists.')
  }

  createSuite(name: string): Promise<TestSuite> {
    return this.changeSuites((suites) => {
      const suite: TestSuite = {
        id: Store.newId(),
        name: uniqueName(name, suites, (n) => `A suite is already called “${n}”.`),
        groups: [],
        environments: []
      }
      suites.push(suite)
      return suite
    })
  }

  /** Deletes an empty suite. One with tests in its groups stays, so tests aren't lost by accident. */
  deleteSuite(id: string): Promise<void> {
    return this.changeSuites(async (suites) => {
      const i = suites.findIndex((s) => s.id === id)
      if (i === -1) return
      const groupIds = new Set(suites[i].groups.map((g) => g.id))
      await this.requireNoTests((t) => t.suiteId === id || (!!t.groupId && groupIds.has(t.groupId)), `“${suites[i].name}” has tests. Move or delete them first.`)
      suites.splice(i, 1)
    })
  }

  createGroup(suiteId: string, name: string): Promise<TestGroup> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      const group: TestGroup = { id: Store.newId(), name: uniqueName(name, suite.groups, (n) => `“${suite.name}” already has a group called “${n}”.`) }
      suite.groups.push(group)
      return group
    })
  }

  /** Deletes an empty group. */
  deleteGroup(suiteId: string, groupId: string): Promise<void> {
    return this.changeSuites(async (suites) => {
      const suite = suites.find((s) => s.id === suiteId)
      const i = suite?.groups.findIndex((g) => g.id === groupId) ?? -1
      if (!suite || i === -1) return
      await this.requireNoTests((t) => t.groupId === groupId, `“${suite.groups[i].name}” has tests. Move or delete them first.`)
      suite.groups.splice(i, 1)
    })
  }

  /** Sets how many of the suite's tests Run suite replays at once. */
  setSuiteParallel(suiteId: string, parallel: number): Promise<TestSuite> {
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > MAX_PARALLEL) return Promise.reject(new Error(`Run from 1 to ${MAX_PARALLEL} tests at once.`))
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      suite.parallel = parallel
      return suite
    })
  }

  /** Adds a copy of the site, such as Staging, that the suite's tests can run against. */
  createEnvironment(suiteId: string, env: { name: string; baseUrl: string }): Promise<TestEnvironment> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      const envs = (suite.environments ??= [])
      const created: TestEnvironment = {
        id: Store.newId(),
        name: uniqueName(env.name, envs, (n) => `“${suite.name}” already has an environment called “${n}”.`),
        baseUrl: normalizeBaseUrl(String(env.baseUrl ?? ''))
      }
      envs.push(created)
      return created
    })
  }

  updateEnvironment(suiteId: string, envId: string, env: { name: string; baseUrl: string }): Promise<TestEnvironment> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      const envs = suite.environments ?? []
      const i = envs.findIndex((e) => e.id === envId)
      if (i === -1) throw new Error('That environment no longer exists.')
      const others = envs.filter((e) => e.id !== envId)
      envs[i] = {
        id: envId,
        name: uniqueName(env.name, others, (n) => `“${suite.name}” already has an environment called “${n}”.`),
        baseUrl: normalizeBaseUrl(String(env.baseUrl ?? ''))
      }
      return envs[i]
    })
  }

  deleteEnvironment(suiteId: string, envId: string): Promise<void> {
    return this.changeSuites((suites) => {
      const suite = suites.find((s) => s.id === suiteId)
      if (suite?.environments) suite.environments = suite.environments.filter((e) => e.id !== envId)
    })
  }

  /** Turns on or off retrying a failing step once before a replay of the suite's tests fails. */
  setRetryFailedSteps(suiteId: string, on: boolean): Promise<TestSuite> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      suite.retryFailedSteps = on === true
      return suite
    })
  }

  /** Puts a test in a suite, or a group in it, or takes it out of any suite with null. */
  moveTest(testId: string, place: TestPlace | null): Promise<TestCase> {
    // Queued with suite changes, so a suite or group can't be deleted as a test moves into it.
    return this.serial(async () => {
      if (place) await this.requirePlace(place)
      const { suiteId: _suite, groupId: _group, ...test } = await this.getTest(testId)
      const moved: TestCase = { ...test, ...placeFields(place) }
      await this.saveTest(moved)
      return moved
    })
  }

  private changeSuites<T>(change: (suites: TestSuite[]) => T | Promise<T>): Promise<T> {
    return this.serial(async () => {
      const suites = await this.listSuites()
      const result = await change(suites)
      await mkdir(this.root, { recursive: true })
      await writeWhole(this.suitesFile, JSON.stringify(suites, null, 2))
      return result
    })
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.suiteQueue.then(fn)
    this.suiteQueue = run.catch(() => undefined)
    return run
  }

  private async requireNoTests(holds: (t: TestCase) => boolean, message: string): Promise<void> {
    if ((await this.listTests()).some(holds)) throw new Error(message)
  }

  /** Writes report.json and a self-contained report.html. Returns the HTML path. */
  async saveReport(report: Report): Promise<string> {
    const dir = join(this.reportsDir, safeId(report.id))
    await mkdir(dir, { recursive: true })
    // Frames live only in the HTML; listing reports parses every report.json.
    const { frames: _frames, ...meta } = report
    const stored: StoredReport = { ...meta, video: hasVideo(report) }
    // The HTML first, then the listing's report.json in one piece, so a report listed while others save opens whole.
    const html = join(dir, 'report.html')
    await writeFile(html, renderReportHtml(report))
    await writeWhole(join(dir, 'report.json'), JSON.stringify(stored, null, 2))
    return html
  }

  reportHtmlPath(id: string): string {
    return join(this.reportsDir, safeId(id), 'report.html')
  }

  async listReports(): Promise<ReportSummary[]> {
    const dirs = await readdir(this.reportsDir).catch(() => [] as string[])
    const out: ReportSummary[] = []
    for (const d of dirs) {
      try {
        const r: StoredReport = JSON.parse(await readFile(join(this.reportsDir, d, 'report.json'), 'utf8'))
        out.push(reportSummary(r, r.video ?? false))
      } catch {
        // skip incomplete report folders
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  async deleteReport(id: string): Promise<void> {
    await rm(join(this.reportsDir, safeId(id)), { recursive: true, force: true })
  }
}

/** report.json: a report without its frames, which live only in report.html. `video` is missing in reports saved before it was stored. */
type StoredReport = Omit<Report, 'frames'> & { video?: boolean }

export function hasVideo(r: Report): boolean {
  return (r.frames?.length ?? 0) > 0
}

/** A report's list entry. `video`: whether report.html has a video. */
export function reportSummary(r: Omit<Report, 'frames'>, video: boolean): ReportSummary {
  return {
    id: r.id,
    testName: r.testName,
    source: r.source,
    qaNote: r.qaNote,
    ...(r.environment ? { environment: r.environment.name } : {}),
    createdAt: r.createdAt,
    steps: r.steps.length,
    unmetChecks: r.steps.filter(isUnmet).length,
    ...(r.steps.some((s) => s.retried !== undefined) ? { retried: r.steps.filter((s) => s.retried !== undefined).length } : {}),
    ...(r.passed ? { passed: true } : {}),
    video,
    // The requests report.html lists; it leaves out those no action caused.
    ...(r.network ? { requests: requestsByStep(r).groups.reduce((n, g) => n + g.requests.length, 0) } : {}),
    database: !!r.database?.some((d) => d.rows)
  }
}

/** A test's suite and group fields for a place; none for null. */
export function placeFields(place: TestPlace | null | undefined): Pick<TestCase, 'suiteId' | 'groupId'> {
  if (!place) return {}
  return { suiteId: place.suiteId, ...(place.groupId !== undefined ? { groupId: place.groupId } : {}) }
}

/** Writes a file then renames it into place, so a read never sees half of it. */
async function writeWhole(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, data)
  await rename(tmp, path)
}

function findSuite(suites: TestSuite[], id: string): TestSuite {
  const suite = suites.find((s) => s.id === id)
  if (!suite) throw new Error('That suite no longer exists.')
  return suite
}

/** A trimmed name that no sibling has yet (ignoring case). */
function uniqueName(name: string, siblings: { name: string }[], taken: (name: string) => string): string {
  const n = name.trim()
  if (!n) throw new Error('Enter a name.')
  if (siblings.some((s) => s.name.toLowerCase() === n.toLowerCase())) throw new Error(taken(n))
  return n
}

/** Ids come from the renderer; keep them from escaping the data folder. */
function safeId(id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Invalid id: ${id}`)
  return id
}
