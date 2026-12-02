import { EventEmitter } from 'node:events'

/** Minimal Chrome DevTools Protocol session shared by external and in-app browsers. */
export interface CdpSession {
  send<T = any>(method: string, params?: Record<string, unknown>): Promise<T>
  on(event: string, listener: (params: any) => void): void
  /**
   * Calls `listener` with a session for each cross-site iframe of the page, now and later. The browser runs
   * those in processes of their own, so this session doesn't reach them. Missing on a frame's own session.
   */
  onFrameSession?(listener: (session: CdpSession) => void): void
}

/** Wraps Electron's `webContents.debugger`. */
export function fromElectronDebugger(dbg: Electron.Debugger): CdpSession {
  // Events of the page have no session id; those of its cross-site iframes have theirs.
  const events = new Map<string, EventEmitter>()
  dbg.on('message', (_e, method, params, sessionId) => events.get(sessionId || '')?.emit(method, params))
  const session = (id?: string): CdpSession => {
    const emitter = new EventEmitter()
    events.set(id ?? '', emitter)
    return {
      send: (method, params) => dbg.sendCommand(method, params, id),
      on: (event, listener) => void emitter.on(event, listener)
    }
  }
  const page = session()
  const listeners: ((s: CdpSession) => void)[] = []
  const frames = new Map<string, CdpSession>()
  let attaching = false
  // An iframe's own cross-site iframes attach to its session.
  const autoAttach = (s: CdpSession): void => {
    s.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
      if (targetInfo?.type !== 'iframe') return
      const frame = session(sessionId)
      frames.set(sessionId, frame)
      autoAttach(frame)
      listeners.forEach((l) => l(frame))
    })
    s.on('Target.detachedFromTarget', ({ sessionId }) => {
      frames.delete(sessionId)
      events.delete(sessionId)
    })
    void s.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined)
  }
  page.onFrameSession = (listener) => {
    listeners.push(listener)
    frames.forEach((f) => listener(f))
    if (attaching) return
    attaching = true
    autoAttach(page)
  }
  return page
}

export async function evaluate<T = unknown>(session: CdpSession, expression: string, contextId?: number): Promise<T> {
  const res = await session.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    ...(contextId === undefined ? {} : { contextId })
  })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Evaluation failed')
  }
  return res.result?.value as T
}
