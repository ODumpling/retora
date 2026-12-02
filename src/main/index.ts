import { app, BrowserWindow, dialog, ipcMain, net, Notification, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { DbConfig, NewCheckStep, RecordFinishRequest, RecordStartRequest, ReplayRequest, SlackAlerts, SuiteRunDone, SharedStepsEdit, SuiteSchedule, TestEdit, TestPlace } from '../shared/types'
import { suiteRunResult } from '../shared/suiteRun'
import { launchBrowser } from './browsers'
import { parseCliArgs, runCli, type CliCommand } from './cli'
import { Controller, type SuiteRunOutcome } from './controller'
import { testDatabase } from './db'
import { SCRIPT_LANGUAGES, type ScriptLanguage } from './exportScript'
import { launchInApp, registerInAppBrowserIpc } from './inAppBrowser'
import { failureNotice, Scheduler, toastXml } from './scheduler'
import { KeychainVault } from './secrets'
import { postToSlack, type Fetch } from './slack'
import { readDataFile, Store, type VariableInput } from './store'

let mainWindow: BrowserWindow | null = null
let controller: Controller
/** `retora run <test>` or `retora run --suite <name>`: replay tests headless, print the results and exit, with no window. */
const cli = parseCliArgs(process.argv.slice(1), !!process.defaultApp)
if (cli) {
  // Keep Chromium's own log lines out of the command's output.
  app.commandLine.appendSwitch('log-level', '3')
  // Output piped to a reader that quits early (`| head -1`) must not crash the app into an error dialog that
  // never closes, and nor must any other error: with nobody at the screen, the command has to exit.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined)
  process.on('uncaughtException', crash)
  // A stray rejection (such as a hidden window's page load cut short) doesn't decide the result; it's only logged.
  process.on('unhandledRejection', (err) => void process.stderr.write(`${describe(err)}\n`))
  // No Dock icon for the run; hidden before the app is ready, so it doesn't flash.
  app.dock?.hide()
}
/**
 * One app at a time on a data folder, so each scheduled suite runs once; opening it again shows the open one.
 * Tests give each app its own folder. The command line runs alongside the app.
 */
const otherInstance = !cli && !process.env.RETORA_DATA_DIR && !app.requestSingleInstanceLock()
if (otherInstance) app.quit()
/** Windows' id for the app's notifications, so one clicked in Action Center after a restart still reaches it. */
const TOAST_CLSID = '{181535DA-C638-4981-81A9-D36C06E552CB}'

/** Ends the command with exit code 2 after an error it couldn't handle. */
function crash(err: unknown): void {
  // Written at once: app.exit doesn't wait for a pipe to take queued output.
  try {
    writeSync(2, `${describe(err)}\n`)
  } catch {
    // stderr is closed; the exit code still says it failed.
  }
  app.exit(2)
}
function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err)
}

const emit = (channel: string, payload?: unknown): void => mainWindow?.webContents.send(channel, payload)

/** Shown notifications, kept so their click handlers aren't garbage-collected before they're clicked. */
const notices = new Set<Notification>()

/** Opens what a notification is about: the report it names, or the app. Set once the store is open. */
let openNotice: (reportId?: string) => void = () => showWindow()
/** Notifications already acted on, by key: Windows reports a click both to the notification and as an activation. */
const handledNotices = new Set<string>()

/** Shows a desktop notification; clicking it opens the report, if any, or the app. */
function notify(title: string, body: string, reportId?: string): void {
  if (!Notification.isSupported()) return
  const key = randomUUID()
  const launch = new URLSearchParams({ key, ...(reportId ? { report: reportId } : {}) }).toString()
  // On Windows the toast carries what to open, so a click in Action Center, after this object is gone, still opens it.
  const n = new Notification(process.platform === 'win32' ? { title, body, toastXml: toastXml(title, body, launch) } : { title, body })
  notices.add(n)
  n.on('click', () => {
    notices.delete(n)
    openNoticeOnce(key, reportId)
  })
  n.on('close', () => notices.delete(n))
  n.on('failed', () => notices.delete(n))
  n.show()
}

function openNoticeOnce(key: string, reportId?: string): void {
  if (handledNotices.has(key)) return
  handledNotices.add(key)
  // Both reports of a click come at once; after that the key isn't needed.
  setTimeout(() => handledNotices.delete(key), 60_000).unref?.()
  openNotice(reportId)
}

/** Brings the window to the front, opening it if it was closed. */
function showWindow(): void {
  if (!mainWindow) createWindow()
  else {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 820,
    minHeight: 560,
    title: 'Retora',
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true }
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault())
  // A reload or crash ends a Run suite under way in the window without saying so.
  mainWindow.webContents.on('did-start-loading', () => controller.releaseSuiteHolds())
  mainWindow.webContents.on('render-process-gone', () => controller.releaseSuiteHolds())
  mainWindow.on('closed', () => {
    mainWindow = null
    controller.releaseSuiteHolds() // a Run suite under way in the window ended with it
    controller.cancelRecording().catch(() => undefined) // its verdict buttons are gone
  })
  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  if (otherInstance) return
  const store = new Store(process.env.RETORA_DATA_DIR ?? join(app.getPath('userData'), 'data'), new KeychainVault(process.env.RETORA_KEYCHAIN_SERVICE || undefined))
  controller = new Controller(
    store,
    (kind, opts) => launchBrowser(kind, launchInApp, opts),
    emit,
    undefined,
    // Through Chromium's network stack, so Slack alerts use the system's proxy, as replays do.
    (url, message) => postToSlack(url, message, net.fetch as unknown as Fetch)
  )
  registerInAppBrowserIpc()
  if (cli) return runFromCommandLine(cli, store)

  ipcMain.handle('tests:list', () => store.listTests())
  ipcMain.handle('tests:rename', (_e, req: { id: string; name: string }) => store.renameTest(req.id, req.name))
  ipcMain.handle('tests:tags', (_e, req: { id: string; tags: string[] }) => store.setTags(req.id, req.tags))
  ipcMain.handle('tests:update', (_e, id: string, edit: TestEdit) => controller.updateTest(id, edit))
  ipcMain.handle('shared:list', () => store.listShared())
  ipcMain.handle('shared:damaged', () => store.damagedShared())
  ipcMain.handle('shared:save', (_e, edit: SharedStepsEdit) => controller.saveShared(edit))
  ipcMain.handle('shared:delete', (_e, id: string) => store.deleteShared(id))
  ipcMain.handle('tests:update-selectors', (_e, req: { id: string; shown: { stepIndex: number; selector: string }[] }) =>
    store.updateSelectors(req.id, req.shown)
  )
  ipcMain.handle('tests:delete', (_e, id: string) => store.deleteTest(id))
  ipcMain.handle('tests:baseline', (_e, req: { testId: string; baseline: string }) => controller.baselinePicture(req?.testId, req?.baseline))
  ipcMain.handle('tests:export', async (_e, req: { id: string; lang: ScriptLanguage }) => {
    const { fileName, content } = await controller.exportTest(req.id, req.lang)
    const { label, ext } = SCRIPT_LANGUAGES[req.lang]
    const options = {
      title: `Export as ${label} script`,
      defaultPath: join(app.getPath('downloads'), fileName),
      filters: [{ name: `${label} script`, extensions: [ext] }]
    }
    const { canceled, filePath } = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
    if (canceled || !filePath) return null
    await writeFile(filePath, content)
    shell.showItemInFolder(filePath)
    return filePath
  })
  // Files for an upload step, chosen in the editor. The test keeps copies; unused ones go when the edit is saved.
  // Several only when the step chose several: an input without `multiple` takes one.
  ipcMain.handle('tests:choose-upload', async (_e, req: { testId: string; multiple: boolean }) => {
    const options = {
      title: req.multiple ? 'Choose files to upload' : 'Choose a file to upload',
      properties: (req.multiple ? ['openFile', 'multiSelections'] : ['openFile']) as ('openFile' | 'multiSelections')[]
    }
    const { canceled, filePaths } = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    if (canceled || filePaths.length === 0) return null
    return Promise.all(filePaths.map((path) => store.addUpload(req.testId, path)))
  })
  // A CSV file for the test to replay once per row of, chosen in the editor; its rows are kept when the edit is saved.
  ipcMain.handle('tests:choose-data', async () => {
    const options = {
      title: 'Attach a CSV file',
      properties: ['openFile'] as 'openFile'[],
      filters: [
        { name: 'CSV file', extensions: ['csv'] },
        { name: 'All files', extensions: ['*'] }
      ]
    }
    const { canceled, filePaths } = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    if (canceled || filePaths.length === 0) return null
    return readDataFile(filePaths[0])
  })
  ipcMain.handle('tests:move', (_e, req: { testId: string; place: TestPlace | null }) => store.moveTest(req.testId, req.place))
  ipcMain.handle('suites:list', () => store.listSuites())
  ipcMain.handle('suites:create', (_e, name: string) => store.createSuite(name))
  ipcMain.handle('suites:delete', (_e, id: string) => controller.deleteSuite(id))
  ipcMain.handle('suites:retry', (_e, req: { suiteId: string; on: boolean }) => store.setRetryFailedSteps(req.suiteId, req.on))
  ipcMain.handle('suites:set-parallel', (_e, req: { suiteId: string; parallel: number }) => store.setSuiteParallel(req.suiteId, req.parallel))
  ipcMain.handle('suites:schedule', (_e, req: { suiteId: string; schedule: SuiteSchedule | null }) => store.setSchedule(req.suiteId, req.schedule))
  ipcMain.handle('suites:scheduled-run', () => controller.scheduledRun)
  ipcMain.handle('suites:stop-scheduled-run', () => controller.stopScheduledRun())
  // A Run suite under way in the window, so a scheduled run doesn't start between its tests.
  ipcMain.handle('suites:hold', (_e, on: boolean) => controller.holdForSuiteRun(on))
  ipcMain.handle('suites:slack', (_e, req: { suiteId: string; slack: SlackAlerts | null }) => store.setSlackAlerts(req.suiteId, req.slack))
  ipcMain.handle('suites:run-done', (_e, run: SuiteRunDone) => controller.alertSuiteRun(run))
  ipcMain.handle('groups:create', (_e, req: { suiteId: string; name: string }) => store.createGroup(req.suiteId, req.name))
  ipcMain.handle('groups:delete', (_e, req: { suiteId: string; groupId: string }) => controller.deleteGroup(req.suiteId, req.groupId))
  ipcMain.handle('environments:create', (_e, req: { suiteId: string; name: string; baseUrl: string }) =>
    store.createEnvironment(req.suiteId, { name: req.name, baseUrl: req.baseUrl })
  )
  ipcMain.handle('environments:update', (_e, req: { suiteId: string; id: string; name: string; baseUrl: string }) =>
    store.updateEnvironment(req.suiteId, req.id, { name: req.name, baseUrl: req.baseUrl })
  )
  ipcMain.handle('environments:delete', (_e, req: { suiteId: string; id: string }) => store.deleteEnvironment(req.suiteId, req.id))
  /** A recording in progress picks up the change, for checks added from now on. */
  const variablesChanged = async <T>(change: Promise<T>): Promise<T> => {
    const result = await change
    await controller.reloadSuiteVariables()
    return result
  }
  ipcMain.handle('variables:create', (_e, req: { suiteId: string } & VariableInput) =>
    variablesChanged(store.createVariable(req.suiteId, { name: req.name, value: req.value, byEnv: req.byEnv }))
  )
  ipcMain.handle('variables:update', (_e, req: { suiteId: string; id: string } & VariableInput) =>
    variablesChanged(store.updateVariable(req.suiteId, req.id, { name: req.name, value: req.value, byEnv: req.byEnv }))
  )
  ipcMain.handle('variables:delete', (_e, req: { suiteId: string; id: string }) => variablesChanged(store.deleteVariable(req.suiteId, req.id)))
  ipcMain.handle('reports:list', () => store.listReports())
  ipcMain.handle('reports:delete', (_e, id: string) => store.deleteReport(id))
  ipcMain.handle('reports:open', (_e, id: string) => shell.openPath(store.reportHtmlPath(id)))
  ipcMain.handle('reports:reveal', (_e, id: string) => shell.showItemInFolder(store.reportHtmlPath(id)))
  ipcMain.handle('reports:accept-baseline', (_e, req: { id: string; index: number }) => controller.acceptBaseline(req.id, req.index))
  ipcMain.handle('record:start', (_e, req: RecordStartRequest) => controller.startRecording(req))
  ipcMain.handle('record:finish', (_e, req: RecordFinishRequest) => controller.finishRecording(req))
  ipcMain.handle('record:cancel', () => controller.cancelRecording())
  ipcMain.handle('record:pick', (_e, mode: 'capture' | 'check') => controller.pickElement(mode))
  ipcMain.handle('record:pick-cancel', () => controller.cancelPick())
  ipcMain.handle('record:page-text', () => controller.pageText())
  ipcMain.handle('record:page-url', () => controller.pageUrl())
  ipcMain.handle('record:screenshot', (_e, el: Parameters<Controller['screenshot']>[0]) => controller.screenshot(el))
  ipcMain.handle('record:requests', () => controller.recentRequests())
  ipcMain.handle('record:add-step', (_e, step: NewCheckStep) =>
    step.type === 'request' ? controller.addRequestCheck(step) : step.type === 'query' ? controller.addQueryCheck(step) : controller.addStep(step)
  )
  ipcMain.handle('record:probe', (_e, check: Parameters<Controller['probeCheck']>[0]) => controller.probeCheck(check))
  ipcMain.handle('record:remove-step', (_e, index: number) => controller.removeStep(index))
  ipcMain.handle('record:pause', () => controller.pauseRecording())
  ipcMain.handle('record:resume', () => controller.resumeRecording())
  ipcMain.handle('record:save-state', (_e, name: string) => controller.saveState(name))
  ipcMain.handle('states:list', () => store.listStates())
  ipcMain.handle('replay:run', (_e, req: ReplayRequest) => controller.replayTest(req.id, { visible: req.visible, environmentId: req.environmentId }))
  ipcMain.handle('db:test', (_e, cfg: DbConfig) => testDatabase(cfg))

  // Runs scheduled suites while the app is open, and tells the user when a test fails.
  openNotice = (reportId) => {
    if (!reportId) return showWindow()
    // The app, if the report was deleted or the id is no report's.
    let path: string
    try {
      path = store.reportHtmlPath(reportId)
    } catch {
      return showWindow()
    }
    void shell.openPath(path).then((err) => err && showWindow())
  }
  if (process.platform === 'win32') {
    // Windows shows notifications only for an app with an id: the installer's shortcut gives `app.retora`.
    app.setAppUserModelId(app.isPackaged ? 'app.retora' : process.execPath)
    app.setToastActivatorCLSID(TOAST_CLSID)
    Notification.handleActivation(({ arguments: args }) => {
      const launch = new URLSearchParams(args)
      const key = launch.get('key')
      if (key) openNoticeOnce(key, launch.get('report') ?? undefined)
    })
  }
  app.on('second-instance', showWindow)
  const scheduler = new Scheduler({
    listSuites: () => store.listSuites(),
    isBusy: () => controller.isBusy,
    run: async (suiteId, environmentId) => {
      let outcome: SuiteRunOutcome
      try {
        outcome = await controller.runScheduledSuite(suiteId, environmentId)
      } catch (err) {
        const suite = (await store.listSuites().catch(() => [])).find((s) => s.id === suiteId)
        notify(`Scheduled run of ${suite ? `“${suite.name}”` : 'a suite'} couldn’t start`, (err as Error).message)
        return
      }
      const notice = failureNotice(outcome)
      if (notice) notify(notice.title, notice.body, notice.reportId)
      const results = outcome.results.map((r) => suiteRunResult(r.testId, r.result))
      // Not waited for, so a slow Slack doesn't hold up the next suite that's due.
      void controller
        .alertSuiteRun({ suiteId, environmentId, total: outcome.total, results })
        .catch((err) => notify(`The Slack alert for “${outcome.suite}” wasn’t sent`, (err as Error).message))
    },
    tickMs: Number(process.env.RETORA_SCHEDULE_TICK_MS) || undefined
  })
  scheduler.start()
  app.on('before-quit', () => scheduler.stop())

  // A notification clicked while the app was closed may have opened the window already.
  if (!mainWindow) createWindow()
  app.on('activate', () => {
    if (!mainWindow) createWindow()
  })
}).catch((err) => (cli ? crash(err) : Promise.reject(err)))

app.on('window-all-closed', () => {
  // From the command line, the app exits once the replay is done, not when its hidden browser closes.
  if (process.platform !== 'darwin' && !cli) app.quit()
})

async function runFromCommandLine(cmd: CliCommand, store: Store): Promise<void> {
  const code = await runCli(cmd, {
    listTests: () => store.listTests(),
    listSuites: () => store.listSuites(),
    listShared: () => store.listShared(),
    replayTest: (id, environmentId) => controller.replayTest(id, { environmentId }),
    alertSuiteRun: (run) => controller.alertSuiteRun(run),
    reportPath: (id) => store.reportHtmlPath(id),
    writeFile: async (file, content) => {
      // Relative to the folder the command was run in; a missing folder, such as `results/`, is created.
      const path = resolve(file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content)
      return path
    },
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`)
  }).catch((err: Error) => {
    process.stderr.write(`${err.message}\n`)
    return 2
  })
  // Output to a pipe can still be queued; let it drain before the app exits.
  const flush = (stream: NodeJS.WriteStream): Promise<void> => new Promise((resolve) => stream.write('', () => resolve()))
  await Promise.all([flush(process.stdout), flush(process.stderr)])
  app.exit(code)
}
