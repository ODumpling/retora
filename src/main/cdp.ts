import { EventEmitter } from 'node:events'

/** Minimal Chrome DevTools Protocol session shared by external and in-app browsers. */
export interface CdpSession {
  send<T = any>(method: string, params?: Record<string, unknown>): Promise<T>
  on(event: string, listener: (params: any) => void): void
}

/** Wraps Electron's `webContents.debugger`. */
export function fromElectronDebugger(dbg: Electron.Debugger): CdpSession {
  const events = new EventEmitter()
  dbg.on('message', (_e, method, params) => events.emit(method, params))
  return {
    send: (method, params) => dbg.sendCommand(method, params),
    on: (event, listener) => void events.on(event, listener)
  }
}

export async function evaluate<T = unknown>(session: CdpSession, expression: string): Promise<T> {
  const res = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Evaluation failed')
  }
  return res.result?.value as T
}
