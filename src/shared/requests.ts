/**
 * Network checks: a `request` step requires that, after the action before it, the page made a request
 * matching a method and URL pattern (say `POST /api/order`) that returned a given status.
 */
import type { RequestResult, SeenRequest, Step } from './types'

export type RequestStep = Extract<Step, { type: 'request' }>

/** Methods offered when writing a network check; any other token is accepted too. */
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

/** A request method such as POST or M-SEARCH (an HTTP token), uppercased; undefined if it isn't one. */
export function normalizeMethod(method: string): string | undefined {
  const m = method.trim().toUpperCase()
  return /^[!#$%&'*+\-.^_`|~0-9A-Z]+$/.test(m) ? m : undefined
}

/** Whether a URL pattern can match anything: a path (`/…`), an address (`https://…`) or a leading `*`. */
export const isValidUrlPattern = (url: string): boolean => /^(\/|\*|[a-z][a-z\d+.-]*:\/\/)/i.test(url.trim())

/**
 * A URL pattern as checks compare it: trimmed, with an address's scheme and host in lowercase and a bare
 * address given its root path, as browsers report them (https://shop.example is https://shop.example/), and no fragment.
 */
export const normalizeUrlPattern = (url: string): string =>
  url
    .trim()
    .replace(/#.*$/, '') // never sent, so never seen
    .replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, (origin) => origin.toLowerCase())
    .replace(/^(https?:\/\/[^/?#]*[^/?#*])(?=[?#]|$)/, '$1/') // a host ending in * may match the path too

export const isValidStatus = (status: number): boolean => Number.isInteger(status) && status >= 100 && status <= 599

/**
 * Whether a URL matches a pattern. `*` matches any run of characters. A pattern starting with `/` is
 * matched against the URL's path, so it holds on any copy of the site; otherwise against the whole URL.
 * The query string is ignored unless the pattern has one; the fragment always is.
 */
export function urlMatches(pattern: string, url: string): boolean {
  const p = pattern.trim()
  if (!p) return false
  let target = url.replace(/#.*$/, '')
  if (!p.includes('?')) target = target.replace(/\?.*$/, '')
  if (p.startsWith('/')) target = target.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?]*/i, '') || '/'
  const re = new RegExp('^' + p.split('*').map(escapeRegExp).join('.*') + '$')
  return re.test(target)
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A pattern for a request the page made: its path when it went to the page's own site, otherwise its address. Without the query. */
export function patternFor(url: string, pageUrl?: string): string {
  try {
    const u = new URL(url)
    if (u.origin === 'null') return url.replace(/[?#].*$/, '') // a file, say
    const same = pageUrl !== undefined && new URL(pageUrl).origin === u.origin
    return same ? u.pathname : u.origin + u.pathname
  } catch {
    return url
  }
}

/** A request the page made, as seen so far: no status yet while it's under way. */
export interface LoggedRequest extends SeenRequest {
  /** When it started, on Retora's clock. */
  startedAt: number
}

export const requestMatches = (step: Pick<RequestStep, 'method' | 'url'>, r: SeenRequest): boolean =>
  r.method.toUpperCase() === step.method.toUpperCase() && urlMatches(step.url, r.url)

/**
 * How a network check went against the requests the page made since the action before it.
 * Met by any matching request with the expected status. Otherwise it names the last matching
 * request that finished, or failing that, one still under way.
 */
export function judgeRequest(step: Pick<RequestStep, 'method' | 'url' | 'status'>, requests: SeenRequest[]): RequestResult {
  const matching = requests.filter((r) => requestMatches(step, r))
  const hit = matching.find((r) => r.status === step.status)
  if (hit) return { ok: true, request: seen(hit) }
  const last = matching.findLast((r) => r.status !== undefined || r.failed !== undefined) ?? matching.at(-1)
  return { ok: false, ...(last ? { request: seen(last) } : {}) }
}

const seen = (r: SeenRequest): SeenRequest => ({
  method: r.method,
  url: r.url,
  ...(r.status !== undefined ? { status: r.status } : {}),
  ...(r.failed !== undefined ? { failed: r.failed } : {})
})

/** "POST /api/order returned 201". */
export const describeRequest = (step: Pick<RequestStep, 'method' | 'url' | 'status'>): string => `${step.method} ${step.url} returned ${step.status}`

/** One line on how a network check went, naming the request it matched. */
export function requestResultText(step: Pick<RequestStep, 'method' | 'url' | 'status'>, r: RequestResult): string {
  const req = r.request
  if (!req) return `No ${step.method} request to ${step.url} was made`
  const what = `${req.method} ${req.url}`
  if (r.ok) return `${what} returned ${req.status}`
  if (req.failed !== undefined) return `Expected ${step.status}, but ${what} failed (${req.failed})`
  if (req.status === undefined) return `Expected ${step.status}, but ${what} hadn’t returned yet`
  return `Expected ${step.status}, but ${what} returned ${req.status}`
}

/** The time the actions before step `index` last began: requests from then on count for a network check at `index`. */
export function windowStart(steps: Step[], index: number): number | undefined {
  for (let i = index - 1; i >= 0; i--) {
    const s = steps[i]
    // A dialog's answer is part of the action that opened it, as on replay.
    if (!isCriterion(s) && s.type !== 'capture' && s.type !== 'dialog') return s.span?.from ?? s.at
  }
  return undefined
}

/** Steps that are acceptance criteria: checks on what the page shows, network, database and screenshot checks. */
export const isCriterion = (s: Step): s is Criterion =>
  s.type === 'check' || s.type === 'request' || s.type === 'query' || s.type === 'screenshot'

export type Criterion = Extract<Step, { type: 'check' | 'request' | 'query' | 'screenshot' }>

/** A check, network check or database check that ran and wasn't met. */
export const isUnmet = (s: Step): boolean => isCriterion(s) && s.result?.ok === false
