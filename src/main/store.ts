import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { escapeRandomNames, isValidName, variableEnvName } from '../shared/checks'
import { normalizedMocks } from '../shared/mocks'
import { isUnmet } from '../shared/requests'
import { validateSchedule } from '../shared/schedule'
import {
  MAX_PARALLEL,
  type BrowserStateData,
  type PastReplay,
  type Report,
  type ReportSummary,
  type SavedState,
  type SavedStateSummary,
  type SharedSteps,
  type SlackAlerts,
  type Step,
  type TestStep,
  type SuiteSchedule,
  type SuiteVariable,
  type TestCase,
  type TestData,
  type TestEnvironment,
  type TestGroup,
  type TestPlace,
  type TestSuite,
  type UploadFile
} from '../shared/types'
import { selectorUpdates } from '../shared/locators'
import { formatBytes, MAX_UPLOAD_BYTES, safeFileName } from '../shared/uploads'
import { oneLine } from '../shared/steps'
import { expandSteps, sharedIds, usesAnyShared, usesShared } from '../shared/sharedSteps'
import { addReplay } from '../shared/replays'
import { keptReplay, MAX_DATA_BYTES, parseCsv } from '../shared/data'
import { renderReportHtml, requestsByStep } from './report'
import { normalizeSlackWebhook } from './slack'
import { account, hasPlainSecrets, joinSecrets, keepUnresolved, KeychainError, slotsOf, splitSecrets, type SecretVault, type StoredTest } from './secrets'
import { normalizeBaseUrl } from './urls'
import { baselineIds, clipRegion, isBaselineId } from '../shared/screenshots'
import { pngSize, readPng } from './screenshot'

/**
 * JSON-on-disk storage for tests and failure reports.
 * Passwords typed in a test and database connection strings go to `vault` (the OS keychain);
 * the test file names their slot instead, so it is safe to share.
 */
export class Store {
  /** Suite changes read and rewrite suites.json, so they run one at a time. */
  private suiteQueue: Promise<unknown> = Promise.resolve()

  constructor(
    private root: string,
    private vault: SecretVault
  ) {}

  private get suitesFile(): string {
    return join(this.root, 'suites.json')
  }

  private get statesFile(): string {
    return join(this.root, 'states.json')
  }

  private get testsDir(): string {
    return join(this.root, 'tests')
  }
  private get reportsDir(): string {
    return join(this.root, 'reports')
  }
  /**
   * Copies of the files tests upload: files/<test id>/<sha256>/<name key>/<name>. The name key keeps names
   * differing only in case apart on a case-insensitive disk (macOS, Windows).
   */
  private uploadsDir(testId: string): string {
    return join(this.root, 'files', safeId(testId))
  }
  /** Baseline pictures of a test's screenshot checks: baselines/<test id>/<baseline id>.png. */
  private baselinesDir(testId: string): string {
    return join(this.root, 'baselines', safeId(testId))
  }
  private baselineFile(testId: string, id: string): string {
    return join(this.baselinesDir(testId), `${safeId(id)}.png`)
  }

  /** Saves a picture as a baseline of one of the test's screenshot checks, replacing the one it had. */
  async saveBaseline(testId: string, id: string, png: Buffer): Promise<void> {
    await mkdir(this.baselinesDir(testId), { recursive: true })
    await writeWhole(this.baselineFile(testId, id), png)
  }

  /**
   * A baseline picture, with its version: its content and when it was saved, so a baseline accepted again after
   * another (the same picture back) is a new version.
   */
  async readBaseline(testId: string, id: string): Promise<{ png: Buffer; version: string }> {
    const path = this.baselineFile(testId, id)
    for (;;) {
      const before = (await stat(path)).mtimeMs
      const png = await readFile(path)
      const after = (await stat(path)).mtimeMs
      // Read again if it was replaced as it was read.
      if (before === after) return { png, version: `${sha256(png)}:${after}` }
    }
  }

  /** Removes baselines the test's steps no longer use. */
  private async pruneBaselines(test: TestCase): Promise<void> {
    const used = new Set(baselineIds(test.steps).map((id) => `${id}.png`))
    const dir = this.baselinesDir(test.id)
    for (const name of await readdir(dir).catch(() => [] as string[])) if (!used.has(name)) await rm(join(dir, name), { force: true })
  }

  /**
   * Makes the picture a replay took for a failed screenshot check the test's new baseline. `index` is the check's
   * step in the report. Each picture can be accepted once, so an older one can't replace a newer baseline by accident.
   */
  acceptBaseline(reportId: string, index: number): Promise<void> {
    return this.serial(async () => {
      const dir = join(this.reportsDir, safeId(reportId))
      const report: StoredReport = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
      const offered = stepIndexes(report.newBaselines)
      const step = Number.isSafeInteger(index) && Array.isArray(report.steps) ? report.steps[index] : undefined
      if (step?.type !== 'screenshot' || !isBaselineId(step.baseline) || !offered.includes(index) || typeof report.testId !== 'string') {
        throw new Error('This report has no new picture for that step.')
      }
      const test = await this.loadTest(report.testId).catch(() => undefined)
      if (!test) throw new Error('The test was deleted.')
      // The same check, of the same element: an edit may have pointed it at another since.
      const same = (s: TestStep): boolean =>
        s.type === 'screenshot' && s.baseline === step.baseline && s.selector === step.selector && JSON.stringify(s.frame ?? []) === JSON.stringify(step.frame ?? [])
      if (!test.steps.some(same)) {
        const moved = test.steps.some((s) => s.type === 'screenshot' && s.baseline === step.baseline)
        throw new Error(
          moved
            ? 'The check now looks for its element another way (its selector or iframe changed), so this picture may not be of it. Replay the test, and accept the picture from its report.'
            : 'The test no longer has this screenshot check.'
        )
      }
      // A picture from an older replay mustn't undo a baseline accepted since, from another report.
      const now = await this.readBaseline(test.id, step.baseline).catch(() => undefined)
      const compared = report.comparedWith?.[index]
      if (!now || typeof compared !== 'string' || now.version !== compared) {
        throw new Error('The baseline changed since this replay. Replay the test, and accept the picture from its report.')
      }
      const png = await readFile(join(dir, shotFile(index)))
      let size: { width: number; height: number }
      try {
        size = readPng(png)
      } catch {
        throw new Error('This report’s picture can’t be read, so it can’t become the baseline.')
      }
      await this.saveBaseline(test.id, step.baseline, png)
      // The regions the check ignores are cut to the new picture, which may be smaller; one wholly off it goes.
      const checks = test.steps.filter((s) => same(s) && s.type === 'screenshot' && s.ignore?.length)
      for (const s of checks) {
        if (s.type !== 'screenshot') continue
        const kept = s.ignore!.flatMap((r) => clipRegion(r, size) ?? [])
        if (kept.length) s.ignore = kept
        else delete s.ignore
      }
      if (checks.length) await this.writeTest(test)
      const newBaselines = offered.filter((i) => i !== index)
      await writeWhole(join(dir, 'report.json'), JSON.stringify({ ...report, newBaselines }, null, 2))
    })
  }

  static newId(): string {
    return randomUUID()
  }

  private testFile(id: string): string {
    return join(this.testsDir, `${safeId(id)}.json`)
  }

  /**
   * Writes the test's new or changed secrets to the keychain, each under a new slot, then the file without them (its steps'
   * `{{name}}`s read as this version reads them), then drops slots the file no longer names. A save that fails part way
   * leaves the old file's slots as they were, and drops the new ones it wrote.
   */
  saveTest(test: TestCase): Promise<void> {
    // Queued with edits, moves and deletes, so it can't drop a slot another save still names.
    return this.serial(() => this.writeTest(test))
  }

  private async writeTest(test: TestCase): Promise<void> {
    const before = await this.readStored(test.id).catch(() => undefined)
    await this.writeSecured(test.id, this.testsDir, this.testFile(test.id), before, test, (stored) => ({
      ...stored,
      templates: Math.max(test.templates ?? 0, TEMPLATES)
    }))
  }

  /**
   * Writes `item`'s new or changed secrets to the keychain under `owner`, each under a new slot, then `file` as `content`
   * makes it from `item` without them, then drops slots the file no longer names. `before`: the file as it was.
   */
  private async writeSecured(owner: string, dir: string, file: string, before: StoredTest | undefined, item: TestCase, content: (stored: StoredTest) => object): Promise<void> {
    // A secret saved before keeps its slot, so saving a test as it is (say, with its last replay) writes nothing to the keychain.
    // By kind and value: a slot is named for its kind.
    const slotOf = new Map<string, string>()
    const key = (kind: string, value: string): string => `${kind}\n${value}`
    for (const slot of before ? slotsOf(before) : []) {
      const value = await this.vault.get(account(owner, slot)).catch(() => undefined)
      const kind = slot.startsWith('database') ? 'database' : 'fill'
      if (value !== undefined && !slotOf.has(key(kind, value))) slotOf.set(key(kind, value), slot)
    }
    const written: string[] = []
    const fresh = new Map<string, string>()
    const stored = splitSecrets(item, (kind, value) => {
      const slot = slotOf.get(key(kind, value)) ?? `${kind}-${randomUUID().replaceAll('-', '').slice(0, 12)}`
      if (!slotOf.has(key(kind, value))) fresh.set(slot, value)
      slotOf.set(key(kind, value), slot)
      return slot
    })
    try {
      for (const [slot, value] of fresh) {
        await this.vault.set(account(owner, slot), value).catch((err: Error) => {
          throw new KeychainError(`Couldn't save a password or connection string to the keychain: ${err.message}`)
        })
        written.push(slot)
      }
      await mkdir(dir, { recursive: true })
      await writeWhole(file, JSON.stringify(content(stored), null, 2))
    } catch (err) {
      await Promise.all(written.map((slot) => this.vault.delete(account(owner, slot)).catch(() => undefined)))
      throw err
    }
    const kept = new Set(slotsOf(stored))
    const unused = before ? slotsOf(before).filter((slot) => !kept.has(slot)) : []
    await Promise.all(unused.map((slot) => this.vault.delete(account(owner, slot)).catch(() => undefined)))
  }

  private get sharedDir(): string {
    return join(this.root, 'shared')
  }

  private sharedFile(id: string): string {
    return join(this.sharedDir, `${safeId(id)}.json`)
  }

  /**
   * Every set of shared steps, by name, with their passwords from the keychain. One the keychain can't give is listed
   * without them, and a damaged file is left out (see damagedShared), unless `strict`: then either fails, rather than
   * run, export or save them without their passwords or steps.
   * `only`: just these, by id, such as the ones a test uses, so others' trouble doesn't stop it.
   */
  async listShared(strict = false, only?: string[]): Promise<SharedSteps[]> {
    const files = await readdir(this.sharedDir).catch(() => [] as string[])
    // An id that can't name a file (from an edit) names none, so a step using it reads as using shared steps that are gone.
    const wanted = only && new Set(only.map((id) => `${id}.json`))
    const all = await Promise.all(
      files
        .filter((f) => f.endsWith('.json') && (!wanted || wanted.has(f)))
        .map(async (f): Promise<SharedSteps | undefined> => {
          const path = join(this.sharedDir, f)
          let stored: StoredShared
          try {
            stored = JSON.parse(await readFile(path, 'utf8'))
          } catch (err) {
            // Deleted since it was listed.
            if ((err as NodeJS.ErrnoException).code === 'ENOENT' || !strict) return undefined
            // Named, so it can be fixed: the tests that use its steps can't run until it is.
            throw new Error(`The shared steps file ${path} is damaged and can’t be read. Fix it, or restore it from a backup.`)
          }
          return this.openShared(stored).catch((err) => {
            if (strict || !(err instanceof KeychainError)) throw err
            return this.openShared(stored, async () => undefined)
          })
        })
    )
    return all.filter((s) => s !== undefined).sort((a, b) => a.name.localeCompare(b.name) || a.createdAt - b.createdAt)
  }

  /** Files in shared/ that can't be read as shared steps, by path, so the Shared steps tab can name them. */
  async damagedShared(): Promise<string[]> {
    const files = (await readdir(this.sharedDir).catch(() => [] as string[])).filter((f) => f.endsWith('.json'))
    const damaged = await Promise.all(
      files.map(async (f) => {
        const path = join(this.sharedDir, f)
        const text = await readFile(path, 'utf8').catch(() => undefined)
        if (text === undefined) return undefined // deleted since it was listed
        try {
          JSON.parse(text)
          return undefined
        } catch {
          return path
        }
      })
    )
    return damaged.filter((p) => p !== undefined)
  }

  /** Shared steps as stored, with their passwords; read as this version reads `{{name}}`s. */
  private async openShared(stored: StoredShared, read?: (slot: string) => Promise<string | undefined>): Promise<SharedSteps> {
    const owner = sharedOwner(stored.id)
    const fromVault =
      read ??
      ((slot: string): Promise<string | undefined> =>
        this.vault.get(account(owner, slot)).catch((err: Error) => {
          throw new KeychainError(`Couldn't read a password from the keychain: ${err.message}`)
        }))
    const joined = await joinSecrets({ ...(stored as unknown as StoredTest), capture: { network: false, database: null } }, fromVault)
    const { steps } = currentTemplates({ ...joined, templates: stored.templates })
    return { id: stored.id, name: stored.name, steps: steps as Step[], createdAt: stored.createdAt }
  }

  /**
   * Creates shared steps, or changes them, and so every test that uses them. `check` sees those tests and every set of shared
   * steps as they'd be, and throws to refuse a change that would break one of the tests. A change to the steps clears those
   * tests' replays, as they were of the old steps; a rename keeps them.
   */
  saveShared(
    edit: { id?: string; name: string; steps: Step[] },
    check: (users: TestCase[], all: SharedSteps[], before: SharedSteps[]) => void = () => undefined
  ): Promise<SharedSteps> {
    return this.serial(async () => {
      // Others' trouble (a damaged file, say) doesn't stop it. The edited ones are read strictly: saving without a
      // password the keychain couldn't give would drop it.
      const all = await this.listShared()
      const was = edit.id === undefined ? undefined : (await this.listShared(true, [edit.id]))[0]
      if (edit.id !== undefined && !was) throw new Error('Those shared steps no longer exist.')
      const others = all.filter((s) => s.id !== edit.id)
      const name = uniqueName(oneLine(String(edit.name ?? '')), others, (n) => `Shared steps are already called “${n}”.`)
      // A password this computer's keychain doesn't have, left empty in the editor, keeps naming the slot it's in elsewhere.
      if (was) {
        const secretFills = was.steps.filter((s) => s.type === 'fill' && s.secret)
        edit.steps.forEach((s, i) => {
          if (s.type !== 'fill' || !s.secret || s.value) return
          const sameTime = secretFills.filter((w) => w.at === s.at)
          const inPlace = was.steps[i]
          const prior = sameTime.length === 1 ? sameTime[0] : inPlace?.type === 'fill' && inPlace.secret && inPlace.selector === s.selector ? inPlace : undefined
          if (prior) keepUnresolved(prior, s)
        })
      }
      const saved: SharedSteps = { id: was?.id ?? Store.newId(), name, steps: edit.steps, createdAt: was?.createdAt ?? Date.now() }
      const users = was ? await this.sharedUsers(saved.id) : []
      check(users, [...others, saved], all)
      const owner = sharedOwner(saved.id)
      const before = await readFile(this.sharedFile(saved.id), 'utf8')
        .then((text) => ({ ...(JSON.parse(text) as StoredTest), capture: { network: false, database: null } }) as StoredTest)
        .catch(() => undefined)
      const asTest = { ...saved, capture: { network: false, database: null } } as unknown as TestCase
      await this.writeSecured(owner, this.sharedDir, this.sharedFile(saved.id), before, asTest, (stored) => ({
        id: saved.id,
        name: saved.name,
        steps: stored.steps,
        createdAt: saved.createdAt,
        templates: TEMPLATES
      }))
      if (was && sortedJson(was.steps) !== sortedJson(saved.steps)) {
        for (const { replays, ...test } of users) if (replays) await this.writeTest(test)
      }
      return saved
    })
  }

  /** Deletes shared steps no test uses. Ones in use stay, so no test is broken by accident. */
  deleteShared(id: string): Promise<void> {
    return this.serial(async () => {
      const users = (await this.listStored()).filter((t) => usesShared(t.steps, id))
      if (users.length) {
        const names = users.map((t) => `“${t.name}”`).join(', ')
        throw new Error(
          `${users.length === 1 ? 'A test uses' : `${users.length} tests use`} these shared steps: ${names}. Remove them from ${users.length === 1 ? 'it' : 'those tests'} first.`
        )
      }
      const stored = await readFile(this.sharedFile(id), 'utf8')
        .then((text) => ({ ...(JSON.parse(text) as StoredTest), capture: { network: false, database: null } }) as StoredTest)
        .catch(() => undefined)
      await rm(this.sharedFile(id), { force: true })
      if (stored) await Promise.all(slotsOf(stored).map((slot) => this.vault.delete(account(sharedOwner(id), slot)).catch(() => undefined)))
    })
  }

  /** The tests that use the shared steps, with their secrets; for use inside the queue. */
  private async sharedUsers(id: string): Promise<TestCase[]> {
    const stored = (await this.listStored()).filter((t) => usesShared(t.steps, id))
    return Promise.all(stored.map((t) => this.loadTest(t.id, t)))
  }

  /**
   * Reads a test, with its secrets from the keychain. One saved before they moved there is moved now.
   * Fails if the keychain can't be read, rather than open the test without its secrets for a save to drop.
   */
  async getTest(id: string): Promise<TestCase> {
    return this.open(await this.readStored(id))
  }

  /**
   * Every test. One whose secrets the keychain can't give (say, access to it was denied) is listed without them;
   * opening or replaying it fails until the keychain can, and saving it is refused.
   */
  async listTests(): Promise<TestCase[]> {
    const tests = await Promise.all(
      (await this.listStored()).map((stored) =>
        this.open(stored).catch((err) => {
          if (!(err instanceof KeychainError)) throw err
          return joinSecrets(stored, async () => undefined).then(currentTest)
        })
      )
    )
    return tests.sort((a, b) => b.createdAt - a.createdAt)
  }

  private open(stored: StoredTest): Promise<TestCase> {
    if (hasPlainSecrets(stored)) return this.serial(() => this.migrate(stored.id))
    return this.loadTest(stored.id, stored)
  }

  /** Test files as written, without reading the keychain. */
  private async listStored(): Promise<StoredTest[]> {
    const files = await readdir(this.testsDir).catch(() => [] as string[])
    return Promise.all(files.filter((f) => f.endsWith('.json')).map(async (f) => JSON.parse(await readFile(join(this.testsDir, f), 'utf8'))))
  }

  private async readStored(id: string): Promise<StoredTest> {
    return JSON.parse(await readFile(this.testFile(id), 'utf8'))
  }

  /**
   * The test with its secrets, its steps read as this version reads them; for use inside the queue, where saving it moves
   * any plain-text secrets anyway. A keychain that can't be read fails it, so no save can drop secrets it couldn't read.
   */
  private async loadTest(id: string, stored?: StoredTest): Promise<TestCase> {
    const read = (slot: string): Promise<string | undefined> =>
      this.vault.get(account(id, slot)).catch((err: Error) => {
        throw new KeychainError(`Couldn't read a password or connection string from the keychain: ${err.message}`)
      })
    return currentTest(await joinSecrets(stored ?? (await this.readStored(id)), read))
  }

  /** Moves a test's plain-text secrets to the keychain. Queued, and reads the file again, so it can't undo an edit. */
  private async migrate(id: string): Promise<TestCase> {
    const stored = await this.readStored(id)
    const test = await this.loadTest(id, stored)
    // If the keychain can't take them, the test still opens; the next save tries again.
    if (hasPlainSecrets(stored)) {
      await this.writeTest(test).catch((err: Error) => console.warn(`Couldn't move the secrets of test ${id} out of its file: ${err.message}`))
    }
    return test
  }

  async renameTest(id: string, name: string): Promise<TestCase> {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Give the test a name.')
    // Queued with moves and deletes, so a rename can't undo a move or write a deleted test back.
    return this.serial(async () => {
      const test = { ...(await this.loadTest(id)), name: trimmed }
      await this.writeTest(test)
      return test
    })
  }

  /**
   * Replaces the test's tags. Tags are trimmed, lowercased and deduplicated; none removes the field.
   * Tags don't change what a replay runs, so its replays stay. Queued like a rename, so it can't undo a move or edit.
   */
  setTags(id: string, tags: string[]): Promise<TestCase> {
    return this.serial(async () => {
      const { tags: _old, ...test } = await this.loadTest(id)
      const clean = normalizeTags(tags)
      const tagged: TestCase = clean.length ? { ...test, tags: clean } : test
      await this.writeTest(tagged)
      return tagged
    })
  }

  /**
   * Saves changes from the editor. If they change what a replay runs, its replays were of the old test, so they go.
   * Copies of files no step uploads any more go too.
   */
  editTest(
    id: string,
    fields: Pick<TestCase, 'name' | 'startUrl' | 'browser' | 'screen' | 'steps' | 'noConsoleErrors' | 'startState' | 'data' | 'mocks'>,
    /** Throws to refuse the edit, given the shared steps as they are when it's saved, for a test that uses some. */
    checkShared?: (shared: SharedSteps[]) => void
  ): Promise<TestCase> {
    // Queued, so a replay finishing as the edit is saved can't write the old steps back,
    // and shared steps it uses can't change or go between its check and its save.
    return this.serial(async () => {
      if (checkShared) checkShared(await this.listShared(true, sharedIds(fields.steps)))
      // The edit says whether the test checks for console errors, which state it starts from, its screen, its data and its mocks; leaving one out drops it.
      const saved = await this.loadTest(id)
      const { replays, noConsoleErrors: _check, startState: _state, screen: _screen, data: _data, mocks: _mocks, ...test } = saved
      // A password this computer's keychain doesn't have, left empty in the editor, keeps naming the slot it's in elsewhere.
      // The step is the saved one recorded at the same time, as steps may have moved; or else the one in its place with its selector.
      const secretFills = saved.steps.filter((s) => s.type === 'fill' && s.secret)
      fields.steps.forEach((s, i) => {
        if (s.type !== 'fill' || !s.secret || s.value) return
        const sameTime = secretFills.filter((w) => w.at === s.at)
        const inPlace = saved.steps[i]
        const was = sameTime.length === 1 ? sameTime[0] : inPlace?.type === 'fill' && inPlace.secret && inPlace.selector === s.selector ? inPlace : undefined
        if (was) keepUnresolved(was, s)
      })
      // A screenshot check keeps the baseline, page size and scroll position it was recorded with, as saved now: an edit
      // made meanwhile may have removed the check, and its picture with it.
      const shots = new Map(saved.steps.flatMap((s) => (s.type === 'screenshot' ? [[s.baseline, s] as const] : [])))
      fields.steps.forEach((s, i) => {
        if (s.type !== 'screenshot') return
        const was = shots.get(s.baseline)
        if (!was) throw new Error(`Step ${i + 1}: this test has no such baseline picture.`)
        s.viewport = was.viewport
        if (was.scroll) s.scroll = was.scroll
        else delete s.scroll
      })
      // Ignored regions are cut to the baseline as it is now. A smaller one accepted since may leave a region off it
      // altogether, which goes rather than keeping the test from being saved.
      for (const s of fields.steps) {
        if (s.type !== 'screenshot' || !s.ignore?.length) continue
        const png = await readFile(this.baselineFile(id, s.baseline)).catch(() => undefined)
        if (!png || png.length < 24) continue
        const size = pngSize(png)
        // A picture that doesn't say its size (corrupt) leaves the regions as they are.
        if (!(size.width > 0 && size.height > 0)) continue
        const kept = s.ignore.flatMap((r) => clipRegion(r, size) ?? [])
        if (kept.length) s.ignore = kept
        else delete s.ignore
      }
      const edited: TestCase = { ...test, ...fields, id: test.id }
      // A rename in the editor keeps the history.
      if (replays && sameRun(saved, edited)) edited.replays = replays
      await this.writeTest(edited)
      await this.pruneUploads(edited).catch(() => undefined)
      await this.pruneBaselines(edited).catch(() => undefined)
      return edited
    })
  }

  /** Keeps a copy of a file a step of the test uploads. Returns its SHA-256. */
  async saveUpload(testId: string, name: string, content: Buffer): Promise<string> {
    const sha256 = createHash('sha256').update(content).digest('hex')
    const path = this.uploadPath(testId, { name, sha256 })
    const dir = join(path, '..')
    if (!(await readdir(dir).catch(() => [] as string[])).includes(basename(path))) {
      await mkdir(dir, { recursive: true })
      await writeWhole(path, content)
    }
    return sha256
  }

  /** Copies a file from disk for the test to upload, as chosen in the editor. */
  async addUpload(testId: string, path: string): Promise<UploadFile> {
    await this.readStored(testId) // the test must exist
    const name = safeFileName(basename(path))
    const tooLarge = (): Error => new Error(`“${name}” is larger than ${formatBytes(MAX_UPLOAD_BYTES)}, too large to keep with the test.`)
    if ((await stat(path)).size > MAX_UPLOAD_BYTES) throw tooLarge()
    const content = await readFile(path)
    if (content.length > MAX_UPLOAD_BYTES) throw tooLarge() // it grew since
    // Queued with edits and deletes, so a copy can't land for a test deleted while the file was read.
    return this.serial(async () => {
      await this.readStored(testId)
      return { name, type: mimeType(name), size: content.length, sha256: await this.saveUpload(testId, name, content) }
    })
  }

  /** Where the test keeps its copy of a file. */
  uploadPath(testId: string, file: Pick<UploadFile, 'name' | 'sha256'>): string {
    if (!file.sha256 || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`No copy of “${file.name}” is kept with the test.`)
    const name = safeFileName(file.name)
    return join(this.uploadsDir(testId), file.sha256, createHash('sha256').update(name).digest('hex').slice(0, 12), name)
  }

  /** The test's copy of a file, or undefined if it's missing. */
  async readUpload(testId: string, file: UploadFile): Promise<Buffer | undefined> {
    return readFile(this.uploadPath(testId, file)).catch(() => undefined)
  }

  /** Removes copies of files the test's steps no longer upload. */
  private async pruneUploads(test: TestCase): Promise<void> {
    // In NFC, as an older (HFS+) Mac disk lists an accented name decomposed.
    const nfc = (path: string): string => path.normalize('NFC')
    const used = new Set(test.steps.flatMap((s) => (s.type === 'upload' ? s.files.flatMap((f) => (f.sha256 ? [nfc(this.uploadPath(test.id, f))] : [])) : [])))
    const list = (path: string): Promise<string[]> => readdir(path).catch(() => [] as string[])
    const dir = this.uploadsDir(test.id)
    for (const sha of await list(dir)) {
      for (const key of await list(join(dir, sha))) {
        const folder = join(dir, sha, key)
        // Compared exactly: on a case-insensitive disk, a copy of “report.pdf” isn't one of “Report.pdf”.
        for (const name of await list(folder)) if (!used.has(nfc(join(folder, name)))) await rm(join(folder, name), { recursive: true, force: true })
        if (!(await list(folder)).length) await rm(folder, { recursive: true, force: true })
      }
      if (!(await list(join(dir, sha))).length) await rm(join(dir, sha), { recursive: true, force: true })
    }
  }

  /**
   * Adds how a replay of `ran` (with the shared steps it uses in place, the test's own steps being `own`) went to the test's history. Skipped if the test
   * was deleted or its steps, the shared steps it uses, browser, screen, console check, start state, data or mocks changed while
   * it ran, as the result would describe a test it no longer is.
   */
  saveReplay(id: string, ran: RunFields, replay: PastReplay, own?: TestStep[]): Promise<void> {
    return this.serial(async () => {
      const test = await this.loadTest(id).catch(() => undefined)
      if (!test) return
      const steps = usesAnyShared(test.steps)
        ? await this.listShared(false, sharedIds(test.steps))
            .then((shared) => expandSteps(test.steps, shared).steps)
            .catch(() => undefined)
        : test.steps
      if (!steps || !sameRun({ ...test, steps }, ran)) return
      // Its result numbers the test's own steps, so they must be the same too, not only what they run.
      if (own && sortedJson(own) !== sortedJson(test.steps)) return
      await this.writeTest({ ...test, replays: addReplay(test.replays, keptReplay(replay)) })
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
      const test = await this.loadTest(id)
      const lastReplay = test.replays?.at(-1)
      const saved = lastReplay ? selectorUpdates(lastReplay) : []
      const same = (a: { stepIndex: number; selector: string }[], b: typeof a): boolean =>
        JSON.stringify(a.map((f) => [f.stepIndex, f.selector])) === JSON.stringify(b.map((f) => [f.stepIndex, f.selector]))
      if (!Array.isArray(shown) || !shown.length || !lastReplay) throw new Error('No step’s selector needs updating. Replay the test, then try again.')
      if (!same(saved, shown)) throw new Error('The test was replayed again since this result. Update its selectors from the latest result.')
      const fixes = new Map(saved.map((f) => [f.stepIndex, f.selector]))
      const steps = test.steps.map((s, i) => {
        const selector = fixes.get(i)
        if (!selector || !('selector' in s)) return s
        const next = { ...s, selector }
        keepUnresolved(s, next)
        return next
      })
      const { foundBy, ...last } = lastReplay
      const left = (foundBy ?? []).filter((f) => !fixes.has(f.stepIndex))
      // The history stays: the steps find the same elements, by the selectors those replays found them by.
      const replays = [...test.replays!.slice(0, -1), { ...last, ...(left.length ? { foundBy: left } : {}) }]
      const updated: TestCase = { ...test, steps, replays }
      await this.writeTest(updated)
      return updated
    })
  }

  deleteTest(id: string): Promise<void> {
    // Queued with moves, so a move can't write a deleted test back.
    return this.serial(async () => {
      const stored = await this.readStored(id).catch(() => undefined)
      await rm(this.testFile(id), { force: true })
      await rm(this.uploadsDir(id), { recursive: true, force: true })
      await rm(this.baselinesDir(id), { recursive: true, force: true })
      if (stored) await Promise.all(slotsOf(stored).map((slot) => this.vault.delete(account(id, slot)).catch(() => undefined)))
    })
  }

  async listSuites(): Promise<TestSuite[]> {
    const text = await readFile(this.suitesFile, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '[]'
      throw err
    })
    try {
      return JSON.parse(text)
    } catch {
      // The parse error quotes the file, which holds Slack webhooks.
      throw new Error('suites.json is damaged and can’t be read.')
    }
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

  /** Sets when the suite runs by itself, or with null stops it running on a schedule. */
  setSchedule(suiteId: string, schedule: SuiteSchedule | null): Promise<TestSuite> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      if (!schedule) {
        delete suite.schedule
        return suite
      }
      const checked = validateSchedule(schedule)
      if (checked.environmentId && !suite.environments?.some((e) => e.id === checked.environmentId)) {
        throw new Error('That environment no longer exists. Pick another.')
      }
      suite.schedule = checked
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

  /** Deletes an environment, unless the suite's schedule runs against it. */
  deleteEnvironment(suiteId: string, envId: string): Promise<void> {
    return this.changeSuites((suites) => {
      const suite = suites.find((s) => s.id === suiteId)
      if (suite?.schedule?.environmentId === envId) {
        const env = suite.environments?.find((e) => e.id === envId)
        throw new Error(`“${suite.name}” runs on a schedule against ${env ? `“${env.name}”` : 'it'}. Change or remove the schedule first.`)
      }
      if (suite?.environments) suite.environments = suite.environments.filter((e) => e.id !== envId)
      for (const v of suite?.variables ?? []) delete v.byEnv[envId]
    })
  }

  /** Adds a value the suite's tests can use as `{{name}}`, with a value per environment. */
  createVariable(suiteId: string, input: VariableInput): Promise<SuiteVariable> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      const vars = (suite.variables ??= [])
      const created: SuiteVariable = { id: Store.newId(), ...variableFields(suite, input, vars) }
      vars.push(created)
      return created
    })
  }

  /** Sets the Slack webhook the suite posts to after a run, or turns alerts off with null. */
  setSlackAlerts(suiteId: string, slack: SlackAlerts | null): Promise<TestSuite> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      if (slack) suite.slack = { webhookUrl: normalizeSlackWebhook(slack.webhookUrl), notifyOnPass: slack.notifyOnPass === true }
      else delete suite.slack
      return suite
    })
  }

  updateVariable(suiteId: string, id: string, input: VariableInput): Promise<SuiteVariable> {
    return this.changeSuites((suites) => {
      const suite = findSuite(suites, suiteId)
      const vars = suite.variables ?? []
      const i = vars.findIndex((v) => v.id === id)
      if (i === -1) throw new Error('That variable no longer exists.')
      vars[i] = { id, ...variableFields(suite, input, vars.filter((v) => v.id !== id)) }
      return vars[i]
    })
  }

  deleteVariable(suiteId: string, id: string): Promise<void> {
    return this.changeSuites((suites) => {
      const suite = suites.find((s) => s.id === suiteId)
      if (suite?.variables) suite.variables = suite.variables.filter((v) => v.id !== id)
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

  /** Saved browser states, without their cookies and storage. */
  async listStates(): Promise<SavedStateSummary[]> {
    return (await this.readStates()).map(({ id, name, origin, savedAt }) => ({ id, name, origin, savedAt }))
  }

  /** The state saved under `name` (ignoring case) for the site at `origin`. */
  async findState(name: string, origin: string): Promise<SavedState | undefined> {
    return (await this.readStates()).find((s) => sameState(s, name, origin))
  }

  /** Saves a browser state under a name for one site, replacing what was saved there under that name. */
  async saveState(name: string, origin: string, data: BrowserStateData): Promise<SavedStateSummary> {
    const n = stateName(name)
    return this.serial(async () => {
      const states = await this.readStates()
      const i = states.findIndex((s) => sameState(s, n, origin))
      const saved: SavedState = { id: i === -1 ? Store.newId() : states[i].id, name: n, origin, savedAt: Date.now(), cookies: data.cookies, origins: data.origins }
      if (i === -1) states.push(saved)
      else states[i] = saved
      await mkdir(this.root, { recursive: true })
      // It holds session cookies and tokens: readable by this user only.
      await writeWhole(this.statesFile, JSON.stringify(states, null, 2), 0o600)
      return { id: saved.id, name: saved.name, origin, savedAt: saved.savedAt }
    })
  }

  private async readStates(): Promise<SavedState[]> {
    const text = await readFile(this.statesFile, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '[]'
      throw err
    })
    try {
      const states: unknown = JSON.parse(text)
      if (Array.isArray(states) && states.every(isSavedState)) return states
    } catch {
      // reported below
    }
    throw new Error(`The saved states file is damaged: ${this.statesFile}. Fix or delete it, then save the states again.`)
  }

  /** Puts a test in a suite, or a group in it, or takes it out of any suite with null. */
  moveTest(testId: string, place: TestPlace | null): Promise<TestCase> {
    // Queued with suite changes, so a suite or group can't be deleted as a test moves into it.
    return this.serial(async () => {
      if (place) await this.requirePlace(place)
      const { suiteId: _suite, groupId: _group, ...test } = await this.loadTest(testId)
      const moved: TestCase = { ...test, ...placeFields(place) }
      await this.writeTest(moved)
      return moved
    })
  }

  private changeSuites<T>(change: (suites: TestSuite[]) => T | Promise<T>): Promise<T> {
    return this.serial(async () => {
      const suites = await this.listSuites()
      const result = await change(suites)
      await mkdir(this.root, { recursive: true })
      // It holds Slack webhooks, which anyone can post with: readable by this user only.
      await writeWhole(this.suitesFile, JSON.stringify(suites, null, 2), 0o600)
      return result
    })
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.suiteQueue.then(fn)
    this.suiteQueue = run.catch(() => undefined)
    return run
  }

  private async requireNoTests(holds: (t: Pick<TestCase, 'suiteId' | 'groupId'>) => boolean, message: string): Promise<void> {
    if ((await this.listStored()).some(holds)) throw new Error(message)
  }

  /** Writes report.json and a self-contained report.html. Returns the HTML path. */
  async saveReport(report: Report): Promise<string> {
    const dir = join(this.reportsDir, safeId(report.id))
    await mkdir(dir, { recursive: true })
    // Frames and pictures live only in the HTML; listing reports parses every report.json.
    const { frames: _frames, shots, ...meta } = report
    // A failed screenshot check's picture is kept apart too, so it can become the test's baseline.
    const newBaselines = replacements(report)
    const { comparedWith: _versions, ...rest } = meta
    const comparedWith: Record<number, string> = {}
    for (const i of newBaselines) {
      await writeFile(join(dir, shotFile(i)), Buffer.from(shots![i].actual!, 'base64'))
      comparedWith[i] = report.comparedWith![i]
    }
    const stored: StoredReport = { ...rest, video: hasVideo(report), ...(newBaselines.length ? { newBaselines, comparedWith } : {}) }
    // The HTML first, then the listing's report.json in one piece, so a report listed while others save opens whole.
    const html = join(dir, 'report.html')
    await writeFile(html, renderReportHtml(report))
    await writeWhole(join(dir, 'report.json'), JSON.stringify({ ...stored, templates: TEMPLATES }, null, 2))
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

  /** The report's name as the Reports tab lists it, or undefined if it was deleted. */
  async reportName(id: string): Promise<{ testName: string; createdAt: number } | undefined> {
    try {
      const r: StoredReport = JSON.parse(await readFile(join(this.reportsDir, safeId(id), 'report.json'), 'utf8'))
      return typeof r.testName === 'string' && typeof r.createdAt === 'number' && Number.isFinite(new Date(r.createdAt).getTime()) ? { testName: r.testName, createdAt: r.createdAt } : undefined
    } catch {
      return undefined
    }
  }

  async deleteReport(id: string): Promise<void> {
    await rm(join(this.reportsDir, safeId(id)), { recursive: true, force: true })
  }
}

/**
 * report.json: a report without its frames and pictures, which live only in report.html. `video` is missing in reports
 * saved before it was stored. `newBaselines`: screenshot checks (step indexes) whose picture is kept to become a baseline.
 */
type StoredReport = Omit<Report, 'frames' | 'shots'> & { video?: boolean; newBaselines?: number[] }

/** Step indexes, if `raw` is a list of them (report.json may have been changed by hand). */
const stepIndexes = (raw: unknown): number[] => (Array.isArray(raw) ? raw.filter((i): i is number => Number.isSafeInteger(i) && i >= 0) : [])

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

/** The file in a report's folder holding the picture a replay took for the screenshot check at step `index`. */
const shotFile = (index: number): string => `shot-${index}.png`

/** A replay's failed screenshot checks with a picture that can replace the test's baseline. */
function replacements(r: Report): number[] {
  if (r.source !== 'replay' || !r.testId) return []
  return r.steps.flatMap((s, i) => (s.type === 'screenshot' && s.result?.ok === false && r.shots?.[i]?.actual && r.comparedWith?.[i] ? [i] : []))
}
/** A file in shared/: shared steps with their passwords replaced by keychain slots, as in a test file. */
interface StoredShared {
  id: string
  name: string
  steps: StoredTest['steps']
  createdAt: number
  templates?: number
}

/** Whose keychain entries a set of shared steps' passwords are, apart from any test's. */
const sharedOwner = (id: string): string => `shared-${safeId(id)}`


/**
 * A CSV file chosen in the editor, read as a test's data (see parseCsv). It must be UTF-8 text, as spreadsheet apps
 * save “CSV UTF-8”, and at most MAX_DATA_BYTES.
 */
export async function readDataFile(path: string): Promise<TestData> {
  const file = safeFileName(basename(path))
  const tooLarge = (): Error => new Error(`“${file}” is larger than ${formatBytes(MAX_DATA_BYTES)}, too large to attach to a test.`)
  if ((await stat(path)).size > MAX_DATA_BYTES) throw tooLarge()
  const content = await readFile(path)
  if (content.length > MAX_DATA_BYTES) throw tooLarge() // it grew since
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw new Error(`“${file}” isn’t UTF-8 text. Save it as CSV UTF-8, then attach it again.`)
  }
  try {
    return { file, ...parseCsv(text) }
  } catch (err) {
    throw new Error(`“${file}”: ${(err as Error).message}`)
  }
}

export function hasVideo(r: Report): boolean {
  return (r.frames?.length ?? 0) > 0
}

/** A report's list entry. `video`: whether report.html has a video. */
export function reportSummary(r: Omit<Report, 'frames' | 'shots'> & { newBaselines?: number[] }, video: boolean): ReportSummary {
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
    ...(stepIndexes(r.newBaselines).length ? { newBaselines: stepIndexes(r.newBaselines) } : {}),
    video,
    // The requests report.html lists; it leaves out those no action caused.
    ...(r.network ? { requests: requestsByStep(r).groups.reduce((n, g) => n + g.requests.length, 0) } : {}),
    database: !!r.database?.some((d) => d.rows),
    ...(r.mocked ? { mocked: r.mocked.length } : {})
  }
}

/** A test's suite and group fields for a place; none for null. */
export function placeFields(place: TestPlace | null | undefined): Pick<TestCase, 'suiteId' | 'groupId'> {
  if (!place) return {}
  return { suiteId: place.suiteId, ...(place.groupId !== undefined ? { groupId: place.groupId } : {}) }
}

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  json: 'application/json',
  zip: 'application/zip',
  gz: 'application/gzip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm'
}

/** A file's MIME type from its extension, as a browser would give it; empty when unknown. */
export function mimeType(name: string): string {
  return MIME_TYPES[/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? ''
}

/**
 * Tags as stored: without a leading #, trimmed, lowercase, inner spaces collapsed, no blanks or repeats, sorted.
 * A comma separates tags, so no tag has one.
 */
export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) throw new Error('Tags must be a list.')
  const clean = tags
    .flatMap((t) => String(t).split(','))
    .map((t) => t.replace(/^\s*#+/, '').replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean)
  const long = clean.find((t) => t.length > 40)
  if (long) throw new Error(`“${long}” is too long for a tag. Keep tags to 40 characters.`)
  return [...new Set(clean)].sort()
}

/** Writes a file then renames it into place, so a read never sees half of it. */
async function writeWhole(path: string, data: string | Buffer, mode?: number): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, data, mode === undefined ? undefined : { mode })
  await rename(tmp, path)
}

/** Longest name a saved state can have. */
const MAX_STATE_NAME = 100

/** A state's name as it's saved: on one line. Throws if it's empty or too long. */
export function stateName(name: string): string {
  const n = oneLine(name)
  if (!n) throw new Error('Name the state, such as “Signed in as admin”.')
  if (n.length > MAX_STATE_NAME) throw new Error(`Keep the state’s name to ${MAX_STATE_NAME} characters.`)
  return n
}

function isSavedState(s: unknown): s is SavedState {
  const st = s as SavedState
  return (
    typeof st === 'object' &&
    st !== null &&
    typeof st.id === 'string' &&
    typeof st.name === 'string' &&
    typeof st.origin === 'string' &&
    typeof st.savedAt === 'number' &&
    Array.isArray(st.cookies) &&
    st.cookies.every((c) => typeof c === 'object' && c !== null && typeof c.name === 'string' && typeof c.value === 'string') &&
    Array.isArray(st.origins) &&
    st.origins.every(
      (o) =>
        typeof o === 'object' &&
        o !== null &&
        typeof o.origin === 'string' &&
        Array.isArray(o.localStorage) &&
        o.localStorage.every((e) => typeof e === 'object' && e !== null && typeof e.name === 'string' && typeof e.value === 'string')
    )
  )
}

function sameState(s: SavedState, name: string, origin: string): boolean {
  return s.origin === origin && oneLine(s.name).toLowerCase() === oneLine(name).toLowerCase()
}

function findSuite(suites: TestSuite[], id: string): TestSuite {
  const suite = suites.find((s) => s.id === id)
  if (!suite) throw new Error('That suite no longer exists.')
  return suite
}

/**
 * How saved steps read `{{name}}`: 2 since suite variables, when typed text is filled in and backslashes before a
 * name pair up; 3 since generated values, when `{{random.email}}` and the like are names too.
 */
const TEMPLATES = 3

/** A name as templates read it before generated values: no dots. */
const PLAIN_NAME = String.raw`\{\{\s*[A-Za-z_][\w-]*\s*\}\}`

/**
 * A test saved before the current templates, read so it replays as it did. Saved before suite variables: its typed
 * text was typed as it was, so it's escaped; a backslash before a value in a check was text, so it's doubled. Saved
 * before generated values: a `{{random.…}}` in typed text or a check's expected value was text, so it's escaped.
 * (A database check's query is left as it is: SQL has no escape for `{{name}}`, and outside a quoted string `{{random.…}}` was
 * SQL the database couldn't read. A quoted '{{random.…}}', once literal text, is now the generated value.)
 */
export function currentTemplates(test: TestCase): TestCase {
  if ((test.templates ?? 1) >= TEMPLATES) return test
  const before = test.templates ?? 1
  const escapePlain = (t: string): string => t.replace(new RegExp(String.raw`(\\*)${PLAIN_NAME}`, 'g'), (whole, slashes: string) => `${slashes}\\${whole}`)
  const literalBackslashes = (t: string): string => t.replace(new RegExp(String.raw`(\\+)(?=${PLAIN_NAME})`, 'g'), (s) => s + s)
  const steps = test.steps.map((s): TestStep => {
    if (s.type === 'fill' && !s.secret) return { ...s, value: escapeRandomNames(before < 2 ? escapePlain(s.value) : s.value) }
    if (s.type === 'check' || s.type === 'query') return { ...s, expected: escapeRandomNames(before < 2 ? literalBackslashes(s.expected) : s.expected) }
    return s
  })
  return { ...test, steps, templates: TEMPLATES }
}

/** A test as this version reads it: see `currentTemplates`; and the one replay kept by tests saved before replay history, as its history. */
function currentTest(test: TestCase): TestCase {
  const { lastReplay, ...rest } = currentTemplates(test) as TestCase & { lastReplay?: PastReplay }
  return lastReplay && !rest.replays ? { ...rest, replays: [lastReplay] } : rest
}

/** What a replay of a test runs. */
type RunFields = Pick<TestCase, 'steps' | 'browser' | 'screen' | 'noConsoleErrors' | 'startState' | 'data' | 'mocks'>

/** Whether a replay of `a` runs the same as one of `b`. */
function sameRun(a: RunFields, b: RunFields): boolean {
  return (
    a.browser === b.browser &&
    !!a.noConsoleErrors === !!b.noConsoleErrors &&
    a.startState === b.startState &&
    // Replays of other rows are of another test. The rows are compared as they were read, in order.
    JSON.stringify(a.data) === JSON.stringify(b.data) &&
    sortedJson(a.screen ?? null) === sortedJson(b.screen ?? null) &&
    // A replay with other mocked responses saw other answers.
    // As replay reads them, so saving a hand-written test's mocks in the editor's form keeps its history.
    sortedJson(normalizedMocks(a.mocks)) === sortedJson(normalizedMocks(b.mocks)) &&
    // The editor rebuilds each step, so its fields can come in another order than the recorder wrote them.
    sortedJson(a.steps) === sortedJson(b.steps)
  )
}

/** JSON with each object's keys sorted, so the same value compares equal whatever order its fields were set in. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v
  )
}

export interface VariableInput {
  name: string
  value: string
  byEnv?: Record<string, string>
}

/** A variable's checked fields: a free name, and values only for the suite's environments, blanks dropped. */
function variableFields(suite: TestSuite, input: VariableInput, others: SuiteVariable[]): Omit<SuiteVariable, 'id'> {
  const name = String(input.name ?? '').trim()
  if (!isValidName(name)) throw new Error('Name the variable with letters, digits, _ or -, starting with a letter.')
  // Exported scripts read a variable from RETORA_VAR_<NAME>, so names that share one would clash.
  const clash = others.find((v) => variableEnvName(v.name) === variableEnvName(name))
  if (clash) throw new Error(`“${suite.name}” already has a variable called {{${clash.name}}}.`)
  const byEnv: Record<string, string> = {}
  for (const env of suite.environments ?? []) {
    const v = input.byEnv?.[env.id]
    if (typeof v === 'string' && v !== '') byEnv[env.id] = v
  }
  return { name, value: String(input.value ?? ''), byEnv }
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
