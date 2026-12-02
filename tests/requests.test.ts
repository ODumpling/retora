import { describe, expect, it } from 'vitest'
import { validateEdit } from '../src/main/controller'
import { isValidUrlPattern, judgeRequest, normalizeMethod, normalizeUrlPattern, patternFor, requestResultText, urlMatches, windowStart } from '../src/shared/requests'
import type { Step } from '../src/shared/types'

describe('network checks', () => {
  it('matches a path pattern on any site, ignoring the query unless it has one', () => {
    expect(urlMatches('/api/order', 'https://shop.example/api/order')).toBe(true)
    expect(urlMatches('/api/order', 'http://localhost:3000/api/order?x=1#top')).toBe(true)
    expect(urlMatches('/api/order', 'https://shop.example/api/orders')).toBe(false)
    expect(urlMatches('/api/order?x=1', 'https://shop.example/api/order?x=1')).toBe(true)
    expect(urlMatches('/api/order?x=1', 'https://shop.example/api/order?x=2')).toBe(false)
    expect(urlMatches('/', 'https://shop.example')).toBe(true)
  })

  it('matches * against anything, and a full address against the whole URL', () => {
    expect(urlMatches('/api/orders/*', 'https://shop.example/api/orders/42')).toBe(true)
    expect(urlMatches('/api/orders/*/items', 'https://shop.example/api/orders/42/items')).toBe(true)
    expect(urlMatches('https://pay.example/*', 'https://pay.example/charge')).toBe(true)
    expect(urlMatches('https://pay.example/*', 'https://shop.example/charge')).toBe(false)
    // regex characters in the pattern are literal
    expect(urlMatches('/a.b+(c)', 'https://x.example/a.b+(c)')).toBe(true)
    expect(urlMatches('/a.b', 'https://x.example/aXb')).toBe(false)
  })

  it('looks at requests from when the action before the check began, skipping captures and other checks', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'https://shop.example/', at: 100 },
      { type: 'fill', selector: '#q', value: 'mug', at: 300, span: { from: 200, to: 300 } },
      { type: 'capture', selector: '#n', name: 'n', value: '1', at: 400 },
      { type: 'request', method: 'GET', url: '/api/search', status: 200, at: 500 },
      { type: 'check', selector: 'body', expected: 'mug', match: 'contains', at: 600 }
    ]
    expect(windowStart(steps, 5)).toBe(200)
    expect(windowStart(steps, 1)).toBe(100)
    expect(windowStart(steps, 0)).toBeUndefined()
  })

  it('counts requests after a dialog’s answer as the action that opened it', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'https://shop.example/', at: 100 },
      { type: 'click', selector: '#del', at: 200 },
      { type: 'dialog', dialog: 'confirm', message: 'Delete?', accept: true, at: 300 }
    ]
    expect(windowStart(steps, 3)).toBe(200)
  })

  it('accepts URLs that can match: a path, an address or a leading *', () => {
    expect(['/api/order', '*/order', 'https://pay.example/charge'].every(isValidUrlPattern)).toBe(true)
    expect(['api/order', 'shop.example/api/order'].some(isValidUrlPattern)).toBe(false)
  })

  it('compares an address’s scheme and host in lowercase, as browsers report them, and keeps its path', () => {
    expect(normalizeUrlPattern(' HTTPS://Farm.Example/API/Order?X=1 ')).toBe('https://farm.example/API/Order?X=1')
    expect(normalizeUrlPattern('/API/Order')).toBe('/API/Order')
    // a bare address is the site's root page, as Chrome reports it
    expect(normalizeUrlPattern('https://Shop.example')).toBe('https://shop.example/')
    expect(normalizeUrlPattern('https://shop.example?x=1')).toBe('https://shop.example/?x=1')
    expect(normalizeUrlPattern('https://shop.example*')).toBe('https://shop.example*')
    expect(normalizeUrlPattern('https://shop.example#top')).toBe('https://shop.example/')
    expect(normalizeUrlPattern('https://*.shop.example')).toBe('https://*.shop.example/')
    expect(normalizeUrlPattern('/orders#latest')).toBe('/orders')
  })

  it('accepts any HTTP method token, uppercased', () => {
    expect(normalizeMethod(' m-search ')).toBe('M-SEARCH')
    expect(normalizeMethod('purge')).toBe('PURGE')
    expect(normalizeMethod('PO ST')).toBeUndefined()
    expect(normalizeMethod('')).toBeUndefined()
  })

  it('saves an edited network check with its method uppercased and its status a number', () => {
    const edit = (step: object) =>
      validateEdit({ name: 'T', startUrl: 'https://shop.example/', browser: 'chrome', steps: [{ type: 'navigate', url: '', at: 0 }, { at: 1, ...step }] as never })
    expect(edit({ type: 'request', method: ' patch ', url: ' /api/cart ', status: '204', result: { ok: true } }).steps[1]).toEqual({
      type: 'request',
      method: 'PATCH',
      url: '/api/cart',
      status: 204,
      at: 1
    })
    expect(edit({ type: 'request', method: 'GET', url: 'HTTPS://Shop.Example/API/*', status: 200 }).steps[1]).toMatchObject({ url: 'https://shop.example/API/*' })
    expect(() => edit({ type: 'request', method: 'GET', url: '/x', status: '2e2' })).toThrow('Step 2: Enter a status')
    expect(() => edit({ type: 'request', method: 'GET', url: '/x', status: '2o4' })).toThrow('Step 2: Enter a status from 100 to 599')
    expect(() => edit({ type: 'request', method: 'GET', url: 'x', status: 200 })).toThrow('Step 2: Start the URL with /')
    expect(() => edit({ type: 'request', method: '', url: '/x', status: 200 })).toThrow('Step 2: Enter the request’s method')
  })

  it('suggests the path for a request to the page’s own site', () => {
    expect(patternFor('https://shop.example/api/order?id=1', 'https://shop.example/checkout')).toBe('/api/order')
    expect(patternFor('https://pay.example/charge?id=1', 'https://shop.example/checkout')).toBe('https://pay.example/charge')
    expect(patternFor('file:///tmp/data.json?x=1', 'file:///tmp/a.html')).toBe('file:///tmp/data.json')
    expect(urlMatches(patternFor('file:///tmp/data.json'), 'file:///tmp/data.json')).toBe(true)
  })

  it('is met by any matching request with the status, and otherwise names the last one that finished', () => {
    const step = { method: 'POST', url: '/api/order', status: 201 }
    const at = 'https://shop.example/api/order'
    expect(judgeRequest(step, [{ method: 'POST', url: at, status: 500 }, { method: 'POST', url: at, status: 201 }])).toEqual({
      ok: true,
      request: { method: 'POST', url: at, status: 201 }
    })
    const failed = judgeRequest(step, [
      { method: 'GET', url: at, status: 201 },
      { method: 'POST', url: at, status: 500 },
      { method: 'POST', url: at }
    ])
    expect(failed).toEqual({ ok: false, request: { method: 'POST', url: at, status: 500 } })
    expect(requestResultText(step, failed)).toBe(`Expected 201, but POST ${at} returned 500`)
    expect(requestResultText(step, judgeRequest(step, [{ method: 'POST', url: at }]))).toBe(`Expected 201, but POST ${at} hadn’t returned yet`)
    expect(requestResultText(step, judgeRequest(step, [{ method: 'POST', url: at, failed: 'net::ERR_FAILED' }]))).toBe(
      `Expected 201, but POST ${at} failed (net::ERR_FAILED)`
    )
    expect(requestResultText(step, judgeRequest(step, []))).toBe('No POST request to /api/order was made')
  })
})
