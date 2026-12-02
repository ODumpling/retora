import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LastReplay, Report, ReportSummary, Step, TestCase, TestEnvironment, TestGroup, TestPlace, TestSuite } from '../shared/types'
import { renderReportHtml, requestsByStep } from './report'
import { normalizeBaseUrl } from './urls'

/** The suite settings file at the root of a suite's folder. */
export const SUITE_FILE = 'retora-suite.json'

/**
 * JSON-on-disk storage for tests and failure reports.
 *
 * Suites live in suites.json and their tests in tests/, in the data folder, unless the suite is
 * stored in a folder of the user's choice. Such a suite has its settings in `<folder>/retora-suite.json`
 * and each test in `<folder>/tests/<name>.json`, to commit to git. What belongs to this computer
 * (typed passwords, database connection strings, the last replay) stays in the data folder, in local/.
 */
export class Store {
  /** Suite changes read and rewrite suites.json, so they run one at a time. */
  private suiteQueue: Promise<unknown> = Promise.resolve()
  private watchers = new Map<string, FSWatcher>()
  private onExternal?: () => void
  private changedTimer?: ReturnType<typeof setTimeout>

  constructor(private root: string) {}

  /**
   * Calls `onChange` (debounced) when files in a suite folder change, such as after a git pull.
   * Folders are watched from now on, including ones stored or opened later.
   */
  async watchFolders(onChange: () => void): Promise<void> {
    this.onExternal = onChange
    await this.syncWatchers()
  }

  /** Stops watching suite folders. */
  close(): void {
    this.onExternal = undefined
    clearTimeout(this.changedTimer)
    for (const w of this.watchers.values()) w.close()
    this.watchers.clear()
  }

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

  private get localDir(): string {
    return join(this.root, 'local')
  }

  private localTestPath(id: string): string {
    return join(this.testsDir, `${safeId(id)}.json`)
  }

  /** Where this computer keeps a folder test's passwords, connection string and last replay. */
  private sidecarPath(id: string): string {
    return join(this.localDir, `${safeId(id)}.json`)
  }

  /** Saves the test in its suite's folder if the suite has one, otherwise in the data folder, and removes any copy elsewhere. */
  async saveTest(test: TestCase): Promise<void> {
    safeId(test.id)
    const [entries, found] = await Promise.all([this.readEntries(), this.locate(test.id)])
    const folder = folderOf(entries, test)
    if (folder) {
      const path = await this.writeFolderTest(folder, test, found?.folder === folder ? found.path : undefined)
      if (found && found.path !== path) await rm(found.path, { force: true })
    } else {
      await mkdir(this.testsDir, { recursive: true })
      await writeWhole(this.localTestPath(test.id), JSON.stringify(test, null, 2))
      if (found?.folder) await Promise.all([rm(found.path, { force: true }), rm(this.sidecarPath(test.id), { force: true })])
    }
  }

  async getTest(id: string): Promise<TestCase> {
    const found = await this.locate(id)
    if (!found) throw new Error('That test no longer exists.')
    return found.test
  }

  async listTests(): Promise<TestCase[]> {
    const seen = new Set<string>()
    const tests: TestCase[] = []
    for (const { test } of await this.allTests()) {
      if (seen.has(test.id)) continue // a copied test file: the first one wins
      seen.add(test.id)
      tests.push(test)
    }
    return tests.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Every test with where it's stored: the data folder's first, then each suite folder's. */
  private async allTests(): Promise<StoredTest[]> {
    const files = await readdir(this.testsDir).catch(() => [] as string[])
    const local = await Promise.all(
      files.filter((f) => f.endsWith('.json')).map(async (f): Promise<StoredTest> => {
        const path = join(this.testsDir, f)
        return { path, test: JSON.parse(await readFile(path, 'utf8')) }
      })
    )
    const folders = (await this.readEntries()).filter(isFolderEntry)
    const inFolders = await Promise.all(folders.map((e) => this.folderTests(e)))
    return [...local, ...inFolders.flat()]
  }

  /** The tests in a suite's folder, with this computer's parts put back. Unreadable files are skipped. */
  private async folderTests(entry: FolderEntry): Promise<StoredTest[]> {
    const dir = join(entry.folder, 'tests')
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json'))
    const read = await Promise.all(
      files.map(async (f): Promise<StoredTest | undefined> => {
        const path = join(dir, f)
        try {
          const shared = JSON.parse(await readFile(path, 'utf8')) as TestCase
          if (typeof shared?.id !== 'string' || !/^[\w-]+$/.test(shared.id) || !Array.isArray(shared.steps)) return undefined
          const local = await readJson<LocalPart>(this.sidecarPath(shared.id))
          return { path, folder: entry.folder, test: joinLocal({ ...shared, suiteId: entry.id }, local) }
        } catch {
          return undefined // half-written, or mid merge conflict
        }
      })
    )
    return read.filter((t): t is StoredTest => !!t)
  }

  private async locate(id: string): Promise<StoredTest | undefined> {
    const local = this.localTestPath(id)
    const text = await readFile(local, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return undefined
      throw err
    })
    if (text !== undefined) return { path: local, test: JSON.parse(text) }
    for (const entry of (await this.readEntries()).filter(isFolderEntry)) {
      const found = (await this.folderTests(entry)).find((t) => t.test.id === id)
      if (found) return found
    }
    return undefined
  }

  /**
   * Writes a test to `<folder>/tests/<name>.json`, keeping `path` if it's still named after the test.
   * Passwords, the connection string and the last replay go to this computer's sidecar instead. Returns the file's path.
   */
  private async writeFolderTest(folder: string, test: TestCase, path?: string): Promise<string> {
    const dir = join(folder, 'tests')
    await mkdir(dir, { recursive: true })
    const slug = slugify(test.name)
    const base = path?.slice(dir.length + 1, -'.json'.length)
    if (!path || !(base === slug || (base?.startsWith(`${slug}-`) && /^\d+$/.test(base.slice(slug.length + 1))))) {
      const taken = new Set((await readdir(dir)).map((f) => f.toLowerCase()))
      if (path) taken.delete(path.slice(dir.length + 1).toLowerCase())
      let name = `${slug}.json`
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${slug}-${n}.json`
      path = join(dir, name)
    }
    const { shared, local } = splitLocal(test)
    await writeWhole(path, JSON.stringify(shared, null, 2) + '\n')
    if (Object.keys(local).length) {
      await mkdir(this.localDir, { recursive: true })
      await writeWhole(this.sidecarPath(test.id), JSON.stringify(local, null, 2))
    } else await rm(this.sidecarPath(test.id), { force: true })
    return path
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
  editTest(id: string, fields: Pick<TestCase, 'name' | 'startUrl' | 'browser' | 'steps'>): Promise<TestCase> {
    // Queued, so a replay finishing as the edit is saved can't write the old steps back.
    return this.serial(async () => {
      const { lastReplay: _last, ...test } = await this.getTest(id)
      const edited: TestCase = { ...test, ...fields, id: test.id }
      await this.saveTest(edited)
      return edited
    })
  }

  /**
   * Keeps how a replay of `ran` went with the test. Skipped if the test was deleted or
   * its steps or browser changed while it ran, as the result would describe a test it no longer is.
   */
  saveLastReplay(id: string, ran: Pick<TestCase, 'steps' | 'browser'>, lastReplay: LastReplay): Promise<void> {
    return this.serial(async () => {
      const test = await this.getTest(id).catch(() => undefined)
      if (!test || test.browser !== ran.browser || JSON.stringify(test.steps) !== JSON.stringify(ran.steps)) return
      await this.saveTest({ ...test, lastReplay })
    })
  }

  deleteTest(id: string): Promise<void> {
    // Queued with moves, so a move can't write a deleted test back.
    return this.serial(async () => {
      safeId(id)
      const found = await this.locate(id)
      if (found) await rm(found.path, { force: true })
      await rm(this.sidecarPath(id), { force: true })
    })
  }

  /** suites.json: suites kept in the data folder, and pointers to suites stored in folders. */
  private async readEntries(): Promise<SuiteEntry[]> {
    const text = await readFile(this.suitesFile, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '[]'
      throw err
    })
    return JSON.parse(text)
  }

  async listSuites(): Promise<TestSuite[]> {
    return Promise.all((await this.readEntries()).map((e) => (isFolderEntry(e) ? readFolderSuite(e) : e)))
  }

  /**
   * Stores a suite in a folder: its settings in retora-suite.json and each of its tests as a file in tests/.
   * The folder must not hold a suite already. The suite's tests leave the data folder once they're written.
   */
  storeSuiteInFolder(suiteId: string, folder: string): Promise<TestSuite> {
    return this.serial(async () => {
      folder = checkFolder(folder)
      const entries = await this.readEntries()
      const i = entries.findIndex((e) => e.id === suiteId)
      if (i === -1) throw new Error('That suite no longer exists.')
      const suite = entries[i]
      if (isFolderEntry(suite)) throw new Error(`“${suite.name}” is already stored in ${suite.folder}.`)
      if (entries.some((e) => isFolderEntry(e) && samePath(e.folder, folder))) throw new Error('Another suite is stored in that folder.')
      if (await exists(join(folder, SUITE_FILE))) throw new Error('That folder already holds a suite. Pick an empty folder, or open it as a suite instead.')

      const groupIds = new Set(suite.groups.map((g) => g.id))
      const tests = (await this.allTests()).filter(
        ({ folder: f, test }) => !f && (test.suiteId === suite.id || (test.suiteId === undefined && !!test.groupId && groupIds.has(test.groupId)))
      )
      // Write everything to the folder before removing anything, so a failure leaves copies rather than gaps.
      await mkdir(folder, { recursive: true })
      await writeWhole(join(folder, SUITE_FILE), suiteFileText(suite))
      for (const { test } of tests) await this.writeFolderTest(folder, { ...test, suiteId: suite.id }, undefined)
      entries[i] = { id: suite.id, name: suite.name, folder }
      await this.writeEntries(entries)
      await Promise.all(tests.map(({ path }) => rm(path, { force: true })))
      await this.syncWatchers()
      return readFolderSuite(entries[i] as FolderEntry)
    })
  }

  /** Adds the suite stored in a folder, such as one cloned from git. */
  openSuiteFolder(folder: string): Promise<TestSuite> {
    return this.serial(async () => {
      folder = checkFolder(folder)
      const file = await readJson<Partial<TestSuite>>(join(folder, SUITE_FILE))
      if (!file) throw new Error(`That folder doesn’t hold a suite: it has no ${SUITE_FILE}.`)
      if (typeof file.id !== 'string' || !/^[\w-]+$/.test(file.id) || typeof file.name !== 'string') throw new Error(`${SUITE_FILE} in that folder isn’t a suite.`)
      const entries = await this.readEntries()
      const same = entries.find((e) => e.id === file.id)
      if (same) throw new Error(isFolderEntry(same) && samePath(same.folder, folder) ? `“${same.name}” is already open.` : `That folder holds “${same.name}”, which is already in Retora.`)
      if (entries.some((e) => e.name.toLowerCase() === file.name!.trim().toLowerCase())) throw new Error(`A suite is already called “${file.name}”.`)
      const entry: FolderEntry = { id: file.id, name: file.name, folder }
      await this.writeEntries([...entries, entry])
      await this.syncWatchers()
      return readFolderSuite(entry)
    })
  }

  private async writeEntries(entries: SuiteEntry[]): Promise<void> {
    await mkdir(this.root, { recursive: true })
    await writeWhole(this.suitesFile, JSON.stringify(entries, null, 2))
  }

  /** Watches each suite folder and its tests/ folder (not recursively: a repo can be large). */
  private async syncWatchers(): Promise<void> {
    if (!this.onExternal) return
    const dirs = new Set(
      (await this.readEntries().catch(() => [] as SuiteEntry[])).filter(isFolderEntry).flatMap((e) => [e.folder, join(e.folder, 'tests')])
    )
    for (const [dir, w] of this.watchers) {
      if (!dirs.has(dir)) {
        w.close()
        this.watchers.delete(dir)
      }
    }
    for (const dir of dirs) {
      if (this.watchers.has(dir)) continue
      try {
        const w = watch(dir, () => this.externalChange())
        w.on('error', () => {
          w.close()
          this.watchers.delete(dir)
        })
        this.watchers.set(dir, w)
      } catch {
        // Not there (yet): a change to the suite folder syncs again.
      }
    }
  }

  private externalChange(): void {
    clearTimeout(this.changedTimer)
    // Watch tests/ if it just appeared, then report, so files written with it are read.
    this.changedTimer = setTimeout(() => void this.syncWatchers().then(() => this.onExternal?.()), 200)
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

  /**
   * Deletes an empty suite. One with tests in its groups stays, so tests aren't lost by accident.
   * A suite stored in a folder loses its retora-suite.json; other files there stay.
   */
  deleteSuite(id: string): Promise<void> {
    return this.serial(async () => {
      const entries = await this.readEntries()
      const i = entries.findIndex((s) => s.id === id)
      if (i === -1) return
      const [suite] = await this.listSuites().then((all) => all.filter((s) => s.id === id))
      const groupIds = new Set(suite.groups.map((g) => g.id))
      await this.requireNoTests((t) => t.suiteId === id || (!!t.groupId && groupIds.has(t.groupId)), `“${suite.name}” has tests. Move or delete them first.`)
      const removed = entries.splice(i, 1)[0]
      await this.writeEntries(entries)
      if (isFolderEntry(removed)) {
        await rm(join(removed.folder, SUITE_FILE), { force: true })
        await rmdir(join(removed.folder, 'tests')).catch(() => undefined) // only if empty
        await this.syncWatchers()
      }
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

  /** Changes suites and writes back what changed: suites.json, and the retora-suite.json of each changed folder suite. */
  private changeSuites<T>(change: (suites: TestSuite[]) => T | Promise<T>): Promise<T> {
    return this.serial(async () => {
      const suites = await this.listSuites()
      const before = new Map(suites.map((s) => [s.id, suiteFileText(s)]))
      const result = await change(suites)
      const changed = suites.filter((s) => s.folder && before.get(s.id) !== suiteFileText(s))
      const missing = changed.find((s) => s.folderMissing)
      if (missing) throw new Error(`Can’t find the folder of “${missing.name}”: ${missing.folder}`)
      for (const s of changed) await writeWhole(join(s.folder!, SUITE_FILE), suiteFileText(s))
      await this.writeEntries(suites.map((s): SuiteEntry => (s.folder ? { id: s.id, name: s.name, folder: s.folder } : s)))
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
    await writeFile(join(dir, 'report.json'), JSON.stringify(stored, null, 2))
    const html = join(dir, 'report.html')
    await writeFile(html, renderReportHtml(report))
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

/** A suite in suites.json: kept there in full, or a pointer to its folder (with its name, for when the folder is gone). */
type SuiteEntry = TestSuite | FolderEntry
interface FolderEntry {
  id: string
  name: string
  folder: string
}
const isFolderEntry = (e: SuiteEntry): e is FolderEntry => typeof (e as FolderEntry).folder === 'string'

/** A test and the file it's in; `folder` is its suite's folder, unless it's in the data folder. */
interface StoredTest {
  path: string
  folder?: string
  test: TestCase
}

/** What a folder test keeps on this computer only. */
interface LocalPart {
  lastReplay?: LastReplay
  /** Values typed into password fields, in step order. */
  secrets?: { selector: string; value: string }[]
  connectionString?: string
}

/** The folder of the suite a test is in, if that suite is stored in one. */
function folderOf(entries: SuiteEntry[], test: Pick<TestCase, 'suiteId' | 'groupId'>): string | undefined {
  // A test saved before suite-only tests existed has a group id only.
  const entry = entries.find((e) =>
    test.suiteId !== undefined ? e.id === test.suiteId : !isFolderEntry(e) && e.groups.some((g) => g.id === test.groupId)
  )
  return entry && isFolderEntry(entry) ? entry.folder : undefined
}

/** A test as written to its suite's folder, and what stays on this computer. */
export function splitLocal(test: TestCase): { shared: Omit<TestCase, 'suiteId' | 'lastReplay'>; local: LocalPart } {
  const { suiteId: _suite, lastReplay, ...rest } = test
  const secrets: LocalPart['secrets'] = []
  const steps = rest.steps.map((s): Step => {
    if (s.type !== 'fill' || !s.secret) return s
    if (s.value) secrets.push({ selector: s.selector, value: s.value })
    return { ...s, value: '' }
  })
  const db = rest.capture.database
  const local: LocalPart = {
    ...(lastReplay ? { lastReplay } : {}),
    ...(secrets.length ? { secrets } : {}),
    ...(db?.connectionString ? { connectionString: db.connectionString } : {})
  }
  return { shared: { ...rest, steps, capture: { ...rest.capture, database: db ? { ...db, connectionString: '' } : db } }, local }
}

/** Puts this computer's passwords, connection string and last replay back into a test read from a folder. */
export function joinLocal(test: TestCase, local: LocalPart | undefined): TestCase {
  if (!local) return test
  const secrets = [...(local.secrets ?? [])]
  const steps = test.steps.map((s): Step => {
    if (s.type !== 'fill' || !s.secret) return s
    // Matched by selector in order, so steps added or moved by someone else don't get the wrong password.
    const i = secrets.findIndex((x) => x.selector === s.selector)
    return i === -1 ? s : { ...s, value: secrets.splice(i, 1)[0].value }
  })
  const db = test.capture?.database
  return {
    ...test,
    steps,
    ...(db && local.connectionString ? { capture: { ...test.capture, database: { ...db, connectionString: local.connectionString } } } : {}),
    ...(local.lastReplay ? { lastReplay: local.lastReplay } : {})
  }
}

/** retora-suite.json's text for a suite. */
function suiteFileText(s: TestSuite): string {
  return JSON.stringify({ id: s.id, name: s.name, groups: s.groups, environments: s.environments ?? [] }, null, 2) + '\n'
}

/** A folder suite as read from its retora-suite.json, or marked missing if that can't be read. */
async function readFolderSuite(e: FolderEntry): Promise<TestSuite> {
  const file = await readJson<Partial<TestSuite>>(join(e.folder, SUITE_FILE)).catch(() => undefined)
  if (!file) return { id: e.id, name: e.name, groups: [], environments: [], folder: e.folder, folderMissing: true }
  return {
    id: e.id,
    name: typeof file.name === 'string' && file.name.trim() ? file.name : e.name,
    groups: Array.isArray(file.groups) ? file.groups : [],
    environments: Array.isArray(file.environments) ? file.environments : [],
    folder: e.folder
  }
}

/** A file name for a test, from its name: "Add an egg!" → "add-an-egg". */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return slug || 'test'
}

async function readJson<T>(path: string): Promise<T | undefined> {
  const text = await readFile(path, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return undefined
    throw err
  })
  return text === undefined ? undefined : JSON.parse(text)
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  )
}

function checkFolder(folder: string): string {
  if (typeof folder !== 'string' || !isAbsolute(folder)) throw new Error('Pick a folder.')
  return resolve(folder)
}

const samePath = (a: string, b: string): boolean => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase())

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
    unmetChecks: r.steps.filter((s) => s.type === 'check' && s.result?.ok === false).length,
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
