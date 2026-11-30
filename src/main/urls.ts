import type { Step } from '../shared/types'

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

/**
 * Points a test at another copy of its site: steps that open the site the test starts on
 * (same origin as `startUrl`) open `baseUrl` instead, keeping their path. Steps that open other sites stay.
 */
export function retarget(startUrl: string, steps: Step[], baseUrl: string): { startUrl: string; steps: Step[] } {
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
    steps: steps.map((s) => (s.type === 'navigate' ? { ...s, url: move(s.url) } : s))
  }
}
