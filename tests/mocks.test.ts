import { describe, expect, it } from 'vitest'
import { findMock, normalizedMocks, parseCurl, parseHar, parseHeaderLines, validateMocks } from '../src/shared/mocks'
import type { MockResponse } from '../src/shared/types'

describe('mocked responses', () => {
  it('reads the method and URL of a cURL command', () => {
    expect(parseCurl(`curl 'https://api.example.com/stock?id=1' -H 'accept: application/json'`)).toEqual({ method: 'GET', url: 'https://api.example.com/stock?id=1' })
    // Chrome's Copy as cURL (bash), with line continuations and a body
    expect(
      parseCurl(`curl 'https://api.example.com/login' \\\n  -H 'content-type: application/json' \\\n  --data-raw $'{"name":"O\\'Neil"}'`)
    ).toEqual({ method: 'POST', url: 'https://api.example.com/login' })
    expect(parseCurl('curl -X PUT "https://api.example.com/a b"')).toEqual({ method: 'PUT', url: 'https://api.example.com/a%20b' })
    expect(parseCurl('curl -XDELETE --url=https://api.example.com/x#frag')).toEqual({ method: 'DELETE', url: 'https://api.example.com/x' })
    expect(parseCurl('curl -I example.com/health')).toEqual({ method: 'HEAD', url: 'http://example.com/health' })
    // -G sends the data in the query, as the mock must match
    expect(parseCurl('curl -G -d q=1 https://api.example.com/search')).toEqual({ method: 'GET', url: 'https://api.example.com/search?q=1' })
    expect(parseCurl("curl -G --data-urlencode 'name=Ada L' -d page=2 'https://api.example.com/search?x=1'")).toEqual({
      method: 'GET',
      url: 'https://api.example.com/search?x=1&name=Ada%20L&page=2'
    })
    // short options sharing a word, as API docs write them
    expect(parseCurl('curl -sX POST https://api.example.com/order')).toEqual({ method: 'POST', url: 'https://api.example.com/order' })
    expect(parseCurl("curl -sH 'accept: x' https://api.example.com/order")).toEqual({ method: 'GET', url: 'https://api.example.com/order' })
    expect(parseCurl('curl -sI https://api.example.com/health')).toEqual({ method: 'HEAD', url: 'https://api.example.com/health' })
    expect(parseCurl('curl -T photo.jpg https://api.example.com/upload')).toEqual({ method: 'PUT', url: 'https://api.example.com/upload' })
    // options it doesn't know, or that take a value, never stand in for the URL
    for (const opts of ['--http2', '--http1.1', '--tlsv1.2', '-4', '-#', '-D -', '--dump-header h.txt', '-sS -o out.json']) {
      expect(parseCurl(`curl ${opts} https://api.example.com/x`)).toEqual({ method: 'GET', url: 'https://api.example.com/x' })
    }
    expect(parseCurl('curl -X POST -- https://api.example.com/x')).toEqual({ method: 'POST', url: 'https://api.example.com/x' })
    // --url-query adds to the query, with or without -G; values read from a file can't be known
    expect(parseCurl("curl --url-query 'q=a b' --url-query +raw=1%2C2 --url-query name@file.txt https://api.example.com/s")).toEqual({
      method: 'GET',
      url: 'https://api.example.com/s?q=a%20b&raw=1%2C2'
    })
    expect(parseCurl("curl -G --data-urlencode q@query.txt -d page=2 https://api.example.com/s")).toEqual({ method: 'GET', url: 'https://api.example.com/s?page=2' })
    expect(() => parseCurl('wget https://example.com')).toThrow('starts with curl')
    expect(() => parseCurl("curl 'https://example.com")).toThrow('unclosed quote')
    expect(() => parseCurl('curl -H "a: b"')).toThrow('no URL')
    // a value glued to its short option
    expect(parseCurl(`curl -d'{"a":1}' https://api.example.com/x`)).toEqual({ method: 'POST', url: 'https://api.example.com/x' })
  })

  it('reads Chrome’s Copy as cURL (cmd) on Windows', () => {
    const cmd = [
      'curl ^"https://api.example.com/stock?a=1^&b=2^" ^',
      '  -H ^"accept: */*^" ^',
      '  -H ^"content-type: application/json^" ^',
      '  --data-raw ^"^{^\\^"name^\\^":^\\^"Ada^\\^"^}^"'
    ].join('\r\n')
    expect(parseCurl(cmd)).toEqual({ method: 'POST', url: 'https://api.example.com/stock?a=1&b=2' })
    expect(parseCurl('curl.exe ^"https://api.example.com/x^" -X ^"DELETE^"')).toEqual({ method: 'DELETE', url: 'https://api.example.com/x' })
    expect(() => parseCurl('curl ^"https://api.example.com/x')).toThrow('unclosed quote')
  })

  it('reads mocks from a test file as matching expects them', () => {
    const mocks = normalizedMocks([
      { method: 'get', url: 'https://api.example.com/stock#x', status: 200, headers: [], body: '' },
      { method: 'GET', url: 'not a url', status: 200, headers: [], body: '' },
      // no headers, body or valid status; and a header the browser would refuse
      { method: 'POST', url: 'https://api.example.com/x', status: 101 } as unknown as MockResponse,
      { method: 'GET', url: 'https://api.example.com/y', status: 503, headers: [{ name: 'bad name', value: 'x' }, { name: 'X-Ok', value: '1' }], body: 'down', delayMs: '250' } as unknown as MockResponse
    ])
    expect(mocks).toEqual([
      { method: 'GET', url: 'https://api.example.com/stock', status: 200, headers: [], body: '' },
      { method: 'POST', url: 'https://api.example.com/x', status: 200, headers: [], body: '' },
      { method: 'GET', url: 'https://api.example.com/y', status: 503, headers: [{ name: 'X-Ok', value: '1' }], body: 'down', delayMs: 250 }
    ])
    expect(normalizedMocks({ not: 'a list' })).toEqual([])
  })

  it('reads responses from a HAR file', () => {
    const har = JSON.stringify({
      log: {
        entries: [
          {
            _resourceType: 'fetch',
            request: { method: 'get', url: 'https://api.example.com/stock#top' },
            response: {
              status: 200,
              headers: [
                { name: 'Content-Type', value: 'application/json' },
                { name: 'Content-Encoding', value: 'gzip' },
                { name: ':status', value: '200' },
                { name: 'Set-Cookie', value: 'session=s3cr3t' },
                { name: 'Access-Control-Allow-Origin', value: 'https://www.shop.example' },
                { name: 'Access-Control-Allow-Credentials', value: 'true' },
                { name: 'X-Split', value: 'a\r\nb' }
              ],
              content: { text: '{"inStock":true}' }
            }
          },
          { request: { method: 'GET', url: 'https://api.example.com/stock' }, response: { status: 500, content: {} } },
          { request: { method: 'GET', url: 'https://example.com/logo.png' }, response: { status: 200, content: { text: 'iVBORw0K', encoding: 'base64' } } },
          { request: { method: 'POST', url: 'https://api.example.com/gone' }, response: { status: 0, content: {} } },
          { request: { method: 'GET', url: 'data:text/plain,hi' }, response: { status: 200, content: {} } }
        ]
      }
    })
    expect(parseHar(har)).toEqual([
      {
        resourceType: 'fetch',
        // its cookie and its CORS headers for the site it was saved on aren't kept, and a value that spans lines is joined onto one
        mock: {
          method: 'GET',
          url: 'https://api.example.com/stock',
          status: 200,
          headers: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'X-Split', value: 'a b' }
          ],
          body: '{"inStock":true}'
        }
      },
      { mock: { method: 'GET', url: 'https://example.com/logo.png', status: 200, headers: [], body: 'iVBORw0K', base64: true } },
      { mock: { method: 'POST', url: 'https://api.example.com/gone', status: 200, headers: [], body: '', fail: true } }
    ])
    expect(() => parseHar('nope')).toThrow('isn’t JSON')
    expect(() => parseHar('{}')).toThrow('no log.entries')
  })

  it('matches by method and URL, ignoring the fragment', () => {
    const mocks = validateMocks([{ method: 'get', url: 'https://api.example.com/stock?a=1#x', status: 503, headers: [], body: '' }])
    expect(mocks[0]).toEqual({ method: 'GET', url: 'https://api.example.com/stock?a=1', status: 503, headers: [], body: '' })
    expect(findMock(mocks, 'GET', 'https://api.example.com/stock?a=1')).toBe(mocks[0])
    expect(findMock(mocks, 'POST', 'https://api.example.com/stock?a=1')).toBeUndefined()
    expect(findMock(mocks, 'GET', 'https://api.example.com/stock?a=2')).toBeUndefined()
  })

  it('checks mocks when a test is saved', () => {
    const ok = { method: 'GET', url: 'https://a.example/x', status: 200, headers: [], body: '' }
    expect(validateMocks([{ ...ok, delayMs: 250, fail: true, status: 'oops' }])).toEqual([{ ...ok, delayMs: 250, fail: true }])
    // a network error keeps no response: hidden headers and body aren't checked or kept
    expect(validateMocks([{ ...ok, fail: true, headers: [{ name: 'bad name', value: '' }], body: 'x'.repeat(5_000_001) }])).toEqual([{ ...ok, fail: true }])
    expect(() => validateMocks([{ ...ok, body: 'abc', base64: true }])).toThrow('isn’t valid base64') // not a whole number of 4-character groups
    expect(() => validateMocks(Array.from({ length: 5 }, (_, i) => ({ ...ok, url: `https://a.example/${i}`, body: 'x'.repeat(4_500_000) })))).toThrow(
      'bodies come to more than 20 MB'
    )
    expect(() => validateMocks([{ ...ok, method: '' }])).toThrow('Mocked response 1: enter a method')
    expect(() => validateMocks([{ ...ok, url: 'ftp://a.example' }])).toThrow('http or https')
    expect(() => validateMocks([{ ...ok, status: 99 }])).toThrow('200 to 599')
    expect(() => validateMocks([{ ...ok, status: 101 }])).toThrow('200 to 599') // an interim answer the browser won't take
    expect(() => validateMocks([{ ...ok, delayMs: -1 }])).toThrow('delay')
    expect(() => validateMocks([ok, { ...ok, method: 'get' }])).toThrow('Mocked response 2: another mocked response already answers GET')
    expect(() => validateMocks([{ ...ok, headers: [{ name: 'bad name', value: '' }] }])).toThrow('isn’t a header name')
    expect(() => validateMocks([{ ...ok, headers: [{ name: 'X-A', value: 'a\r\nSet-Cookie: x=1' }] }])).toThrow('must fit on one line')
    expect(() => validateMocks([{ ...ok, body: 'x'.repeat(5_000_001) }])).toThrow('larger than 5 MB')
    expect(() => validateMocks([{ ...ok, body: 'not base64!', base64: true }])).toThrow('isn’t valid base64')
    expect(validateMocks([{ ...ok, body: 'iVBO\nRw0K', base64: true }])[0]).toEqual({ ...ok, body: 'iVBORw0K', base64: true })
  })

  it('edits headers as Name: value lines', () => {
    expect(parseHeaderLines('Content-Type: text/html; charset=utf-8\n\n  Retry-After:  5 ')).toEqual([
      { name: 'Content-Type', value: 'text/html; charset=utf-8' },
      { name: 'Retry-After', value: '5' }
    ])
    expect(() => parseHeaderLines('no colon')).toThrow('Name: value')
  })
})
