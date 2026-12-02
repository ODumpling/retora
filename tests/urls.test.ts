import { describe, expect, it } from 'vitest'
import { retarget } from '../src/main/urls'
import type { Step } from '../src/shared/types'

describe('retarget', () => {
  it('opens pages of the recorded site at the environment, keeping their path', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'https://farm.example/eggs?size=l#top', at: 0 },
      { type: 'click', selector: '#buy', at: 1 },
      { type: 'navigate', url: 'https://farm.example/checkout', at: 2 },
      { type: 'navigate', url: 'https://pay.example/card', at: 3 },
      // same host, another port: another site
      { type: 'navigate', url: 'https://farm.example:8443/admin', at: 4 }
    ]
    expect(retarget('https://farm.example/eggs?size=l#top', steps, 'http://localhost:3000')).toEqual({
      startUrl: 'http://localhost:3000/eggs?size=l#top',
      steps: [
        { type: 'navigate', url: 'http://localhost:3000/eggs?size=l#top', at: 0 },
        { type: 'click', selector: '#buy', at: 1 },
        { type: 'navigate', url: 'http://localhost:3000/checkout', at: 2 },
        { type: 'navigate', url: 'https://pay.example/card', at: 3 },
        { type: 'navigate', url: 'https://farm.example:8443/admin', at: 4 }
      ]
    })
  })

  it('expects a URL check’s page of the recorded site at the environment', () => {
    const check = (expected: string, selector = '@url'): Step => ({ type: 'check', selector, expected, match: 'equals', at: 0 })
    const steps = [
      check('https://farm.example/orders/{{id}}'),
      check('https://farm.example'),
      check('/orders/{{id}}'),
      check('https://farm.example.org/x'),
      check('https://pay.example/card'),
      check('https://farm.example/orders', '#link')
    ]
    expect(retarget('https://farm.example/', steps, 'http://localhost:3000').steps).toEqual([
      check('http://localhost:3000/orders/{{id}}'),
      check('http://localhost:3000'),
      check('/orders/{{id}}'),
      check('https://farm.example.org/x'),
      check('https://pay.example/card'),
      check('https://farm.example/orders', '#link')
    ])
  })

  it('moves network checks written as an address on the recorded site', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'https://farm.example/', at: 0 },
      { type: 'request', method: 'POST', url: 'https://farm.example/api/*', status: 201, at: 1 },
      { type: 'request', method: 'POST', url: '/api/order', status: 201, at: 2 },
      { type: 'request', method: 'POST', url: 'https://pay.example/charge', status: 200, at: 3 },
      { type: 'request', method: 'GET', url: 'https://farm.example?x=1', status: 200, at: 4 },
      { type: 'request', method: 'GET', url: 'https://farm.example.evil/', status: 200, at: 5 }
    ]
    expect(retarget('https://farm.example/', steps, 'http://localhost:3000').steps.slice(1)).toEqual([
      { type: 'request', method: 'POST', url: 'http://localhost:3000/api/*', status: 201, at: 1 },
      steps[2],
      steps[3],
      { type: 'request', method: 'GET', url: 'http://localhost:3000?x=1', status: 200, at: 4 },
      steps[5]
    ])
  })

  it('moves mocks of the recorded site’s requests with it', () => {
    const mocks = [
      { method: 'GET', url: 'https://farm.example/api/stock?id=1', status: 500, headers: [], body: '' },
      { method: 'GET', url: 'https://pay.example/api', status: 500, headers: [], body: '' }
    ]
    expect(retarget('https://farm.example/', [], 'http://localhost:3000', mocks).mocks?.map((m) => m.url)).toEqual([
      'http://localhost:3000/api/stock?id=1',
      'https://pay.example/api'
    ])
  })

  it('refuses tests that open a file', () => {
    expect(() => retarget('file:///tmp/a.html', [], 'https://farm.example')).toThrow('can’t run against an environment')
  })
})
