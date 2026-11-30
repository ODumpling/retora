import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import type { DbConfig, NewCheckStep, RecordFinishRequest, RecordStartRequest } from '../shared/types'
import { launchBrowser, type BrowserHandle } from './browsers'
import { fromElectronDebugger } from './cdp'
import { Controller } from './controller'
import { testDatabase } from './db'
import { Store } from './store'

let mainWindow: BrowserWindow | null = null
let controller: Controller

const emit = (channel: string, payload?: unknown): void => mainWindow?.webContents.send(channel, payload)

/** Opens a separate window as the in-app browser and attaches CDP to it. */
async function launchInApp(): Promise<BrowserHandle> {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'Retora – in-app browser',
    webPreferences: { partition: 'retora-inapp', sandbox: true, contextIsolation: true }
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void win.loadURL(url) // keep popups in the recorded window
    return { action: 'deny' }
  })
  win.webContents.debugger.attach('1.3')
  await win.loadURL('about:blank')
  return {
    session: fromElectronDebugger(win.webContents.debugger),
    onClosed: (l) => void win.on('closed', l),
    close: async () => {
      if (!win.isDestroyed()) win.close()
    }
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
  mainWindow.on('closed', () => {
    mainWindow = null
    controller.cancelRecording().catch(() => undefined) // its verdict buttons are gone
  })
  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  const store = new Store(process.env.RETORA_DATA_DIR ?? join(app.getPath('userData'), 'data'))
  controller = new Controller(store, (kind) => launchBrowser(kind, launchInApp), emit)

  ipcMain.handle('tests:list', () => store.listTests())
  ipcMain.handle('tests:delete', (_e, id: string) => store.deleteTest(id))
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
  ipcMain.handle('replay:run', (_e, id: string) => controller.replayTest(id))
  ipcMain.handle('db:test', (_e, cfg: DbConfig) => testDatabase(cfg))

  createWindow()
  app.on('activate', () => {
    if (!mainWindow) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
