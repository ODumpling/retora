import { contextBridge, ipcRenderer } from 'electron'

const api = {
  invoke: <T = unknown>(channel: string, arg?: unknown): Promise<T> => ipcRenderer.invoke(channel, arg),
  on: (channel: string, listener: (payload: any) => void): (() => void) => {
    const wrapped = (_e: unknown, payload: unknown): void => listener(payload)
    ipcRenderer.on(channel, wrapped)
    return () => ipcRenderer.removeListener(channel, wrapped)
  }
}

contextBridge.exposeInMainWorld('retora', api)
export type RetoraApi = typeof api
