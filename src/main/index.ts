import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DbConfig, NewCheckStep, RecordFinishRequest, RecordStartRequest, ReplayRequest, TestEdit, TestPlace } from '../shared/types'
import { launchBrowser } from './browsers'
import { Controller } from './controller'
import { testDatabase } from './db'
import { SCRIPT_LANGUAGES, type ScriptLanguage } from './exportScript'
import { launchInApp, registerInAppBrowserIpc } from './inAppBrowser'
import { Store, SUITE_FILE } from './store'

let mainWindow: BrowserWindow | null = null
let controller: Controller

const emit = (channel: string, payload?: unknown): void => mainWindow?.webContents.send(channel, payload)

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
  // Suite folders may have changed while the app was in the background (a missed watch event, say).
  mainWindow.on('focus', () => emit('store:changed'))
  mainWindow.on('closed', () => {
    mainWindow = null
    controller.cancelRecording().catch(() => undefined) // its verdict buttons are gone
  })
  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  const store = new Store(process.env.RETORA_DATA_DIR ?? join(app.getPath('userData'), 'data'))
  controller = new Controller(store, (kind, opts) => launchBrowser(kind, launchInApp, opts), emit)
  void store.watchFolders(() => emit('store:changed'))

  /** Asks for a folder; undefined if the user cancels. */
  const pickFolder = async (options: Electron.OpenDialogOptions): Promise<string | undefined> => {
    const { canceled, filePaths } = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    return canceled ? undefined : filePaths[0]
  }

  ipcMain.handle('tests:list', () => store.listTests())
  ipcMain.handle('tests:rename', (_e, req: { id: string; name: string }) => store.renameTest(req.id, req.name))
  ipcMain.handle('tests:update', (_e, id: string, edit: TestEdit) => controller.updateTest(id, edit))
  ipcMain.handle('tests:delete', (_e, id: string) => store.deleteTest(id))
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
  ipcMain.handle('tests:move', (_e, req: { testId: string; place: TestPlace | null }) => store.moveTest(req.testId, req.place))
  ipcMain.handle('suites:list', () => store.listSuites())
  ipcMain.handle('suites:create', (_e, name: string) => store.createSuite(name))
  ipcMain.handle('suites:delete', (_e, id: string) => controller.deleteSuite(id))
  ipcMain.handle('suites:store-in-folder', async (_e, id: string) => {
    const suite = (await store.listSuites()).find((s) => s.id === id)
    if (!suite) throw new Error('That suite no longer exists.')
    const folder = await pickFolder({
      title: `Store “${suite.name}” in a folder`,
      message: 'Pick an empty folder, such as one in a git repository. Passwords and database connection strings stay on this computer.',
      buttonLabel: 'Store here',
      properties: ['openDirectory', 'createDirectory']
    })
    return folder ? store.storeSuiteInFolder(id, folder) : null
  })
  ipcMain.handle('suites:open-folder', async () => {
    const folder = await pickFolder({ title: 'Open a suite folder', message: `Pick a folder with a ${SUITE_FILE} in it.`, buttonLabel: 'Open', properties: ['openDirectory'] })
    return folder ? store.openSuiteFolder(folder) : null
  })
  ipcMain.handle('suites:show-folder', async (_e, id: string) => {
    const folder = (await store.listSuites()).find((s) => s.id === id)?.folder
    if (folder) await shell.openPath(folder)
  })
  ipcMain.handle('groups:create', (_e, req: { suiteId: string; name: string }) => store.createGroup(req.suiteId, req.name))
  ipcMain.handle('groups:delete', (_e, req: { suiteId: string; groupId: string }) => controller.deleteGroup(req.suiteId, req.groupId))
  ipcMain.handle('environments:create', (_e, req: { suiteId: string; name: string; baseUrl: string }) =>
    store.createEnvironment(req.suiteId, { name: req.name, baseUrl: req.baseUrl })
  )
  ipcMain.handle('environments:update', (_e, req: { suiteId: string; id: string; name: string; baseUrl: string }) =>
    store.updateEnvironment(req.suiteId, req.id, { name: req.name, baseUrl: req.baseUrl })
  )
  ipcMain.handle('environments:delete', (_e, req: { suiteId: string; id: string }) => store.deleteEnvironment(req.suiteId, req.id))
  ipcMain.handle('reports:list', () => store.listReports())
  ipcMain.handle('reports:delete', (_e, id: string) => store.deleteReport(id))
  ipcMain.handle('reports:open', (_e, id: string) => shell.openPath(store.reportHtmlPath(id)))
  ipcMain.handle('reports:reveal', (_e, id: string) => shell.showItemInFolder(store.reportHtmlPath(id)))
  ipcMain.handle('record:start', (_e, req: RecordStartRequest) => controller.startRecording(req))
  ipcMain.handle('record:finish', (_e, req: RecordFinishRequest) => controller.finishRecording(req))
  ipcMain.handle('record:cancel', () => controller.cancelRecording())
  ipcMain.handle('record:pick', (_e, mode: 'capture' | 'check') => controller.pickElement(mode))
  ipcMain.handle('record:pick-cancel', () => controller.cancelPick())
  ipcMain.handle('record:page-text', () => controller.pageText())
  ipcMain.handle('record:add-step', (_e, step: NewCheckStep) => controller.addStep(step))
  ipcMain.handle('record:remove-step', (_e, index: number) => controller.removeStep(index))
  ipcMain.handle('record:pause', () => controller.pauseRecording())
  ipcMain.handle('record:resume', () => controller.resumeRecording())
  ipcMain.handle('replay:run', (_e, req: ReplayRequest) => controller.replayTest(req.id, { visible: req.visible, environmentId: req.environmentId }))
  ipcMain.handle('db:test', (_e, cfg: DbConfig) => testDatabase(cfg))
  registerInAppBrowserIpc()

  createWindow()
  app.on('activate', () => {
    if (!mainWindow) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
