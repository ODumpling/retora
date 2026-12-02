import type { ConsoleError } from '../shared/types'
import type { CdpSession } from './cdp'

const MAX_ERRORS = 100
/** How many rejected promises past MAX_ERRORS are still followed by id, in case the page handles them. */
const MAX_UNKEPT = 10_000
const MAX_TEXT = 2000

interface RemoteObject {
  type?: string
  subtype?: string
  value?: unknown
  description?: string
  unserializableValue?: string
  preview?: { overflow?: boolean; properties?: { name: string; type?: string; value?: string }[] }
}

/**
 * Collects the errors a page logs: `console.error` and failed `console.assert` calls, and exceptions
 * it doesn't catch. Not seen: errors from cross-site iframes and workers, which run apart from the page,
 * and the browser's own messages, such as a failed resource load or a blocked script.
 * A rejected promise counts until the page handles it; one handled only after the step ends still fails it.
 */
export class ConsoleCapture {
  /** `exceptionId`: a rejected promise the page may still handle, by its tab and id. */
  private list: (ConsoleError & { exceptionId?: string })[] = []
  /** Rejected promises past the cap, by id, with when each came: not listed, but still counted until handled. */
  private unkept = new Map<string, number>()
  /** Tabs being watched, to tell their exception ids apart. */
  private tabs = 0
  /** Errors past the cap that stay: logged ones, and rejected promises that can no longer be handled or are too many to follow. */
  private lost: { count: number; at?: number } = { count: 0 }

  /** `mask` hides typed passwords in what the page logs. */
  constructor(
    private session: CdpSession,
    private mask: (text: string) => string = (t) => t
  ) {}

  start(): Promise<void> {
    return this.add(this.session)
  }

  /** Watches another tab too, such as a popup the page opened. */
  async add(s: CdpSession): Promise<void> {
    const tab = `${this.tabs++}:`
    s.on('Runtime.consoleAPICalled', (p) => {
      if (p.type !== 'error' && p.type !== 'assert') return
      const args: RemoteObject[] = p.args ?? []
      // V8 logs a bare console.assert(false) with this as its message.
      const bare = p.type === 'assert' && args.length === 1 && args[0].value === 'console.assert'
      const text = bare ? '' : formatArgs(args, this.mask)
      this.record('console', p.type === 'assert' ? `Assertion failed${text ? `: ${text}` : ''}` : text, frameSource(p.stackTrace?.callFrames?.[0]))
    })
    s.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails ?? {}
      const text = d.exception ? argText(d.exception) : d.text
      const source = d.url ? `${d.url}:${(d.lineNumber ?? 0) + 1}` : frameSource(d.stackTrace?.callFrames?.[0])
      // Only a rejected promise can be handled later; Chrome then revokes it by this id.
      const pending = d.text?.includes('(in promise)') && d.exceptionId !== undefined ? tab + d.exceptionId : undefined
      this.record('exception', text, source, pending)
    })
    // A rejected promise the page handles after all.
    s.on('Runtime.exceptionRevoked', (p) => {
      this.list = this.list.filter((e) => e.exceptionId === undefined || e.exceptionId !== tab + p.exceptionId)
      this.unkept.delete(tab + p.exceptionId)
    })
    // A crashed page can't log what went wrong, and doesn't answer to show it's gone.
    s.on('Inspector.targetCrashed', () => this.record('crash', 'The page crashed.'))
    // The page is gone, so its rejected promises can't be handled any more; and a new process reuses their ids.
    s.on('Runtime.executionContextsCleared', () => {
      this.list = this.list.map(({ exceptionId: id, ...e }) => (id?.startsWith(tab) ? e : { ...e, ...(id !== undefined ? { exceptionId: id } : {}) }))
      for (const [id, at] of this.unkept) {
        if (!id.startsWith(tab)) continue
        this.loseOne(at)
        this.unkept.delete(id)
      }
    })
    await s.send('Runtime.enable')
    await s.send('Inspector.enable').catch(() => undefined)
  }

  /** What the page logged, errors that stay before rejected promises it may still handle. */
  get errors(): ConsoleError[] {
    const stays = this.list.filter((e) => e.exceptionId === undefined)
    const pending = this.list.filter((e) => e.exceptionId !== undefined)
    const all = [...stays, ...pending]
    const list: ConsoleError[] = all.slice(0, MAX_ERRORS).map(({ exceptionId: _id, ...e }) => e)
    const more = all.length - list.length + this.unkept.size + this.lost.count
    if (!more) return list
    const at = Math.min(...all.slice(MAX_ERRORS).map((e) => e.at), ...this.unkept.values(), this.lost.at ?? Infinity)
    return [...list, { kind: 'console', text: `${more} more error${more === 1 ? '' : 's'}, not listed`, at, notListed: more }]
  }

  private loseOne(at: number): void {
    this.lost = { count: this.lost.count + 1, at: Math.min(this.lost.at ?? at, at) }
  }

  private record(kind: ConsoleError['kind'], raw: string | undefined, source?: string, exceptionId?: string): void {
    // Rejections the page may still handle are kept apart, so a flood of them can't crowd out an error that stays.
    const pending = exceptionId !== undefined
    if (this.list.filter((e) => (e.exceptionId !== undefined) === pending).length >= MAX_ERRORS) {
      // An error that stays is already listed, so the replay fails anyway; a rejection is followed until handled.
      if (pending && this.unkept.size < MAX_UNKEPT) this.unkept.set(exceptionId, Date.now())
      else this.loseOne(Date.now())
      return
    }
    // Masked before trimming, so a password with spaces at its ends still matches.
    const masked = this.mask(raw ?? '').trim() || (kind === 'exception' ? 'Uncaught exception' : '(no message)')
    const text = cut(masked, MAX_TEXT)
    this.list.push({
      kind,
      text,
      ...(source ? { source: cut(this.mask(source), 300) } : {}),
      at: Date.now(),
      ...(exceptionId !== undefined ? { exceptionId } : {})
    })
  }
}

/** The logged values as one line, filling in a format string such as `'Failed to load %s', url`. */
function formatArgs(args: RemoteObject[], mask: (text: string) => string): string {
  const rest = [...args]
  const parts: string[] = []
  const first = rest[0]
  if (first?.type === 'string' && String(first.value).includes('%')) {
    rest.shift()
    parts.push(
      // Masked first: filling it in (such as %% to %) could change a password so it no longer matches.
      mask(String(first.value)).replace(/%([sdifoOc%])/g, (whole, spec: string) => {
        if (spec === '%') return '%'
        if (!rest.length) return whole
        const arg = rest.shift()!
        if (spec === 'c') return '' // CSS for the text after it
        if ('dif'.includes(spec) && typeof arg.value === 'number') return String(spec === 'f' ? Number(arg.value) : Math.trunc(Number(arg.value)))
        return argText(arg)
      })
    )
  }
  return [...parts, ...rest.map(argText)].join(' ')
}

/** How DevTools would print a logged value; a plain object's or array's own fields rather than just "Object". */
function argText(arg: RemoteObject): string {
  if (arg.type === 'string') return String(arg.value)
  const props = arg.preview?.properties
  if (arg.type === 'object' && (arg.subtype === undefined || arg.subtype === 'array') && props?.length) {
    const array = arg.subtype === 'array'
    const fields = props.map((p) => {
      const v = p.type === 'string' ? JSON.stringify(p.value) : String(p.value)
      return array ? v : `${p.name}: ${v}`
    })
    if (arg.preview?.overflow) fields.push('…')
    return array ? `[${fields.join(', ')}]` : `{${fields.join(', ')}}`
  }
  if (arg.description !== undefined) return arg.description
  if (arg.unserializableValue !== undefined) return arg.unserializableValue
  if ('value' in arg) return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value)
  return arg.type ?? ''
}

/** Masked text shortened after masking, so a cut can't split a password and leave part of it. */
function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text
}

function frameSource(f: { url?: string; lineNumber?: number } | undefined): string | undefined {
  return f?.url ? `${f.url}:${(f.lineNumber ?? 0) + 1}` : undefined
}

/** One line naming the first error, for a failed replay. */
export function consoleFailure(errors: ConsoleError[]): string {
  const listed = errors.filter((e) => !e.notListed)
  const notListed = errors.reduce((n, e) => n + (e.notListed ?? 0), 0)
  const [first] = listed
  if (!first) return `The page logged ${notListed} error${notListed === 1 ? '' : 's'} past the ${MAX_ERRORS} it lists, such as promise rejections it never handled.`
  const total = listed.length + notListed
  const line = first.text.trim().split('\n')[0].trim()
  const short = line.length > 200 ? line.slice(0, 200) + '…' : line
  const more = total > 1 ? ` (and ${total - 1} more)` : ''
  if (first.kind === 'crash') return `The page crashed${more}.`
  const what = first.kind === 'exception' ? 'threw an uncaught exception' : 'logged a console error'
  return `The page ${what}: “${short}”${more}.`
}
