import type { MockHeader, MockResponse } from './types'

/** Longest delay a mock can have. */
export const MAX_MOCK_DELAY_MS = 120_000

/** Largest body a mock keeps in the test file, in characters (a binary body's base64 is about 4/3 of its bytes). */
export const MAX_MOCK_BODY = 5_000_000

/** Largest total of a test's mock bodies, as the test file is read for every list and written after every replay. */
export const MAX_MOCK_BODIES = 20_000_000

/** The URL a mock matches: absolute http(s), without its #fragment. Throws if it isn't one. */
export function mockUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error(`Not a valid URL: ${input.trim() || '(empty)'}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Use an http or https URL: ${input.trim()}`)
  url.hash = ''
  return url.toString()
}

/** Mocks as matching expects them, also when a test file was written by hand: uppercase methods, URLs without a #fragment. */
export function normalizedMocks(mocks: MockResponse[]): MockResponse[] {
  return mocks.flatMap((m) => {
    try {
      return [{ ...m, method: String(m.method).trim().toUpperCase(), url: mockUrl(String(m.url)) }]
    } catch {
      return [] // not an http(s) URL: it can't answer anything
    }
  })
}

/** The mock that answers a request, if any. */
export function findMock(mocks: MockResponse[], method: string, url: string): MockResponse | undefined {
  let key: string
  try {
    key = mockUrl(url)
  } catch {
    return undefined
  }
  return mocks.find((m) => m.method === method.toUpperCase() && m.url === key)
}

/**
 * Headers the browser works out itself, or that no longer describe a body taken out of a HAR file; and cookies the
 * site set, which would keep a signed-in session in the test file and replace the browser's own on replay.
 */
const DROPPED_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie'])

/** A request in a HAR file, as a mock, with what kind of request it was for picking. */
export interface HarRequest {
  mock: MockResponse
  /** Chrome's resource type, such as xhr, fetch or image, when the HAR file has it. */
  resourceType?: string
}

/** The requests in a HAR file, each as a mock of its response. Repeats of a method and URL keep the first. */
export function parseHar(text: string): HarRequest[] {
  let har: any
  try {
    har = JSON.parse(text)
  } catch {
    throw new Error('That file isn’t a HAR file: it isn’t JSON.')
  }
  const entries = har?.log?.entries
  if (!Array.isArray(entries)) throw new Error('That file isn’t a HAR file: it has no log.entries.')
  const seen = new Set<string>()
  const out: HarRequest[] = []
  for (const e of entries) {
    const method = String(e?.request?.method ?? '').toUpperCase()
    let url: string
    try {
      url = mockUrl(String(e?.request?.url ?? ''))
    } catch {
      continue // data:, blob:, chrome-extension: and the like
    }
    if (!/^[A-Z]+$/.test(method) || seen.has(`${method} ${url}`)) continue
    seen.add(`${method} ${url}`)
    const res = e.response ?? {}
    const status = Number(res.status) || 0
    const content = res.content ?? {}
    const mock: MockResponse = {
      method,
      url,
      status: status >= 100 && status <= 599 ? status : 200,
      headers: (Array.isArray(res.headers) ? res.headers : [])
        // A header can't span lines; a value that does would split into another header in the editor.
        .map((h: any): MockHeader => ({ name: String(h?.name ?? ''), value: String(h?.value ?? '').replace(/[\r\n\0]+/g, ' ') }))
        .filter((h: MockHeader) => h.name && !h.name.startsWith(':') && !DROPPED_HEADERS.has(h.name.toLowerCase())),
      body: typeof content.text === 'string' ? content.text : ''
    }
    if (content.encoding === 'base64' && mock.body) mock.base64 = true
    // Chrome writes status 0 for a request that never got a response.
    if (status === 0) mock.fail = true
    out.push({ mock, ...(typeof e._resourceType === 'string' ? { resourceType: e._resourceType } : {}) })
  }
  return out
}

/** Options of curl that take a value, so their value isn't read as the URL. */
const VALUE_OPTIONS = new Set([
  '-A', '--user-agent', '-b', '--cookie', '-c', '--cookie-jar', '-d', '--data', '--data-raw', '--data-binary', '--data-ascii',
  '--data-urlencode', '--json', '-e', '--referer', '-F', '--form', '--form-string', '-H', '--header', '-o', '--output', '-u', '--user',
  '-x', '--proxy', '-X', '--request', '--url', '-T', '--upload-file', '-m', '--max-time', '--connect-timeout', '-w', '--write-out',
  '-r', '--range', '-E', '--cert', '--key', '--cacert', '--resolve', '--retry', '-K', '--config', '--limit-rate', '-y', '-Y', '-z'
])
const DATA_OPTIONS = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json', '-F', '--form', '--form-string'])

/** The method and URL of a cURL command, such as one from a browser's “Copy as cURL”. */
export function parseCurl(command: string): { method: string; url: string } {
  // Copy as cURL (cmd), on Windows, escapes with ^ and wraps values in ^"…^".
  const args = /\^"|\^\r?\n/.test(command) ? cmdWords(command) : shellWords(command)
  if (args[0] !== 'curl' && args[0] !== 'curl.exe') throw new Error('Paste a command that starts with curl.')
  let method: string | undefined
  let url: string | undefined
  let data = false
  let head = false
  let get = false
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]
    // -XPOST, -d'{…}' and --request=POST carry their value in the same word.
    const short = /^(-[A-Za-z])(.+)$/.exec(arg)
    const glued = (short && VALUE_OPTIONS.has(short[1]) ? short : null) ?? /^(--[a-z-]+)=(.*)$/.exec(arg)
    const [opt, value] = glued ? [glued[1], glued[2]] : [arg, VALUE_OPTIONS.has(arg) ? args[++i] : undefined]
    if (opt === '-X' || opt === '--request') method = value
    else if (opt === '--url') url = value
    else if (DATA_OPTIONS.has(opt)) data = true
    else if (opt === '-I' || opt === '--head') head = true
    else if (opt === '-G' || opt === '--get') get = true
    else if (!opt.startsWith('-') && url === undefined) url = opt
  }
  if (!url) throw new Error('That curl command has no URL.')
  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `http://${url}` // curl's own default
  return { method: (method ?? (head ? 'HEAD' : data && !get ? 'POST' : 'GET')).toUpperCase(), url: mockUrl(scheme) }
}

/** Splits a POSIX shell command into words: quotes, $'…', backslashes and line continuations. */
function shellWords(command: string): string[] {
  const words: string[] = []
  let word: string | undefined
  const s = command.replace(/\r\n/g, '\n').trim()
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && s[i + 1] === '\n') {
      i++
      continue
    }
    if (/\s/.test(c)) {
      if (word !== undefined) words.push(word)
      word = undefined
      continue
    }
    word ??= ''
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      if (end === -1) throw new Error('That command has an unclosed quote.')
      word += s.slice(i + 1, end)
      i = end
    } else if (c === '$' && s[i + 1] === "'") {
      let j = i + 2
      for (; j < s.length && s[j] !== "'"; j++) {
        if (s[j] === '\\' && j + 1 < s.length) word += ansiEscape(s[++j])
        else word += s[j]
      }
      if (j >= s.length) throw new Error('That command has an unclosed quote.')
      i = j
    } else if (c === '"') {
      let j = i + 1
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && s[j + 1] === '\n') j++
        else if (s[j] === '\\' && j + 1 < s.length && '"\\$`'.includes(s[j + 1])) word += s[++j]
        else word += s[j]
      }
      if (j >= s.length) throw new Error('That command has an unclosed quote.')
      i = j
    } else if (c === '\\' && i + 1 < s.length) {
      word += s[++i]
    } else {
      word += c
    }
  }
  if (word !== undefined) words.push(word)
  return words
}

/**
 * Splits a Windows cmd command into words as curl gets them: cmd first drops each ^ escape (a ^ at a line's end
 * continues it), then the words split at spaces outside "quotes", with \" a quote of its own.
 */
function cmdWords(command: string): string[] {
  let s = ''
  const raw = command.replace(/\r\n/g, '\n').trim()
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '^' || i + 1 >= raw.length) s += raw[i]
    else if (raw[++i] !== '\n') s += raw[i]
  }
  const words: string[] = []
  let word: string | undefined
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (!quoted && /\s/.test(c)) {
      if (word !== undefined) words.push(word)
      word = undefined
      continue
    }
    word ??= ''
    if (c === '\\' && s[i + 1] === '"') word += s[++i]
    else if (c === '"') quoted = !quoted
    else word += c
  }
  if (quoted) throw new Error('That command has an unclosed quote.')
  if (word !== undefined) words.push(word)
  return words
}

function ansiEscape(c: string): string {
  return ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[c] ?? c
}

/** Headers as “Name: value” lines, for editing. */
export function headerLines(headers: MockHeader[]): string {
  return headers.map((h) => `${h.name}: ${h.value}`).join('\n')
}

/** Headers from “Name: value” lines; blank lines are skipped. */
export function parseHeaderLines(text: string): MockHeader[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const colon = line.indexOf(':')
      if (colon <= 0) throw new Error(`Write the header “${line}” as Name: value.`)
      return { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }
    })
}

/** Checks mocks from the editor and keeps only their fields. One mock per method and URL. */
export function validateMocks(raw: unknown): MockResponse[] {
  if (!Array.isArray(raw)) throw new Error('Mocked responses must be a list.')
  const seen = new Set<string>()
  const mocks = raw.map((m: any, i): MockResponse => {
    const n = `Mocked response ${i + 1}`
    const method = String(m?.method ?? '').trim().toUpperCase()
    if (!/^[A-Z]+$/.test(method)) throw new Error(`${n}: enter a method, such as GET.`)
    let url: string
    try {
      url = mockUrl(String(m?.url ?? ''))
    } catch (err) {
      throw new Error(`${n}: ${(err as Error).message}`)
    }
    if (seen.has(`${method} ${url}`)) throw new Error(`${n}: another mocked response already answers ${method} ${url}.`)
    seen.add(`${method} ${url}`)
    const fail = !!m.fail
    const status = Number(m.status)
    if (!fail && !(Number.isInteger(status) && status >= 100 && status <= 599)) throw new Error(`${n}: the status must be from 100 to 599.`)
    const delayMs = m.delayMs === undefined || m.delayMs === '' ? 0 : Number(m.delayMs)
    if (!(Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= MAX_MOCK_DELAY_MS)) {
      throw new Error(`${n}: the delay must be a whole number of milliseconds up to ${MAX_MOCK_DELAY_MS}.`)
    }
    // A network error has no response: its headers and body (hidden in the editor) aren't kept.
    if (fail) return { method, url, status: 200, headers: [], body: '', ...(delayMs ? { delayMs } : {}), fail: true }
    const headers = (Array.isArray(m.headers) ? m.headers : []).map((h: any): MockHeader => {
      const name = String(h?.name ?? '').trim()
      if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name)) throw new Error(`${n}: “${name}” isn’t a header name.`)
      const value = String(h?.value ?? '')
      if (/[\r\n\0]/.test(value)) throw new Error(`${n}: the header “${name}” must fit on one line.`)
      return { name, value }
    })
    const base64 = !!m.base64
    // A binary body from a HAR file can be wrapped onto several lines.
    const body = base64 ? String(m.body ?? '').replace(/\s+/g, '') : String(m.body ?? '')
    if (body.length > MAX_MOCK_BODY) throw new Error(`${n}: its body is larger than ${MAX_MOCK_BODY / 1_000_000} MB, too large to keep with the test.`)
    if (base64 && !(body.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(body))) throw new Error(`${n}: its binary body isn’t valid base64.`)
    return {
      method,
      url,
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200,
      headers,
      body,
      ...(base64 ? { base64: true } : {}),
      ...(delayMs ? { delayMs } : {})
    }
  })
  const total = mocks.reduce((n, m) => n + m.body.length, 0)
  if (total > MAX_MOCK_BODIES) {
    throw new Error(`The mocked responses’ bodies come to more than ${MAX_MOCK_BODIES / 1_000_000} MB, too large to keep with the test. Remove some, such as images.`)
  }
  return mocks
}
