import { PAGE_URL } from '../shared/checks'
import type { MockResponse, Step } from '../shared/types'

export function normalizeUrl(input: string): string {
  const v = input.trim()
  if (!v) throw new Error('Enter a start URL.')
  const local = /^(localhost|127\.|\[::1\])/i.test(v)
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(v) ? v : `${local ? 'http' : 'https'}://${v}`)
  } catch {
    throw new Error(`Not a valid URL: ${v}`)
  }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) throw new Error('Use an http or https URL.')
  return url.toString()
}

/** An environment's address: just the origin, such as https://staging.farm.example. */
export function normalizeBaseUrl(input: string): string {
  if (!input.trim()) throw new Error('Enter the environment’s address.')
  const url = new URL(normalizeUrl(input))
  if (url.protocol === 'file:') throw new Error('Use an http or https URL.')
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`Enter just the site’s address, such as ${url.origin}.`)
  }
  return url.origin
}

/** Whether `text` starts with `origin` as a whole, as in `https://farm.example/orders` but not `https://farm.example.org`. */
export function startsWithOrigin(text: string, origin: string): boolean {
  if (!text.toLowerCase().startsWith(origin.toLowerCase())) return false
  return text.length === origin.length || '/?#'.includes(text[origin.length])
}

/**
 * Points a test at another copy of its site: steps that open the site the test starts on
 * (same origin as `startUrl`) open `baseUrl` instead, keeping their path. Steps that open other sites stay.
 * A URL check that expects a page of that site expects the page at `baseUrl` instead.
 * Network checks written as an address on that site look for requests to `baseUrl` instead.
 * Mocked responses to that site's requests move with it, so they still answer them.
 */
export function retarget(
  startUrl: string,
  steps: Step[],
  baseUrl: string,
  mocks?: MockResponse[]
): { startUrl: string; steps: Step[]; mocks?: MockResponse[] } {
  const from = new URL(startUrl).origin
  if (from === 'null') throw new Error('A test that opens a file can’t run against an environment.')
  const move = (u: string): string => {
    const url = new URL(u)
    if (url.origin !== from) return u
    const to = new URL(url.pathname + url.search + url.hash, baseUrl)
    return to.toString()
  }
  return {
    startUrl: move(startUrl),
    steps: steps.map((s) => {
      if (s.type === 'navigate') return { ...s, url: move(s.url) }
      if (s.type === 'check' && s.selector === PAGE_URL && startsWithOrigin(s.expected, from)) {
        return { ...s, expected: baseUrl.replace(/\/+$/, '') + s.expected.slice(from.length) }
      }
      if (s.type === 'request' && startsWithOrigin(s.url, from)) {
        return { ...s, url: baseUrl.replace(/\/+$/, '') + s.url.slice(from.length) }
      }
      return s
    }),
    ...(mocks ? { mocks: mocks.map((m) => ({ ...m, url: move(m.url) })) } : {})
  }
}
