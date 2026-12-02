import { describe, expect, it } from 'vitest'
import { highlightParts, searchedUrl, searchTest } from '../src/shared/search'
import type { Step, TestCase } from '../src/shared/types'

const testOf = (steps: Step[], startUrl = 'https://farm.example/login'): TestCase => ({
  id: 't1',
  name: 'Log in as Grace',
  browser: 'chrome',
  startUrl,
  createdAt: 0,
  capture: { network: false, database: null },
  steps
})

const test = testOf([
  { type: 'navigate', url: 'https://farm.example/login', at: 0 },
  { type: 'fill', selector: '#email', value: 'grace@farm.example', at: 1 },
  { type: 'fill', selector: '#password', value: 'hunter2', secret: true, at: 2 },
  { type: 'click', selector: 'button[type=submit]', text: 'Sign in', at: 3 },
  { type: 'check', selector: 'body', expected: 'Wrong email or password', match: 'excludes', at: 4 }
])

describe('test search', () => {
  it('finds a test by name, start URL or step, ignoring case', () => {
    expect(searchTest(test, 'grace')).toMatchObject({ name: true, url: false, steps: [{ index: 1 }] })
    expect(searchTest(test, '/LOGIN')).toMatchObject({ name: false, url: true, steps: [{ index: 0, text: 'Go to https://farm.example/login' }] })
  })

  it('finds selectors, typed text and checks inside steps', () => {
    expect(searchTest(test, '#email')?.steps.map((s) => s.index)).toEqual([1])
    expect(searchTest(test, 'sign in')?.steps.map((s) => s.index)).toEqual([3])
    expect(searchTest(test, 'type=submit')?.steps.map((s) => s.index)).toEqual([3])
    expect(searchTest(test, 'wrong email')?.steps).toEqual([{ index: 4, text: 'Check the page doesn’t show “Wrong email or password”' }])
  })

  it('finds a check by the state it checks', () => {
    const t = testOf([
      { type: 'check', selector: '#submit', expected: '', match: 'disabled', at: 0 },
      { type: 'check', selector: '#cart', expected: 'Basket', match: 'contains', at: 1 }
    ])
    expect(searchTest(t, 'disabled')?.steps).toEqual([{ index: 0, text: 'Check #submit is disabled' }])
    // not a text check's kind of match, which isn't a state
    expect(searchTest(t, 'contains')).toBeNull()
  })

  it('finds a screenshot check by its element, or as a screenshot', () => {
    const viewport = { width: 1280, height: 800, scale: 1 }
    const t = testOf([
      { type: 'screenshot', selector: '#badge', baseline: 'b1', viewport, threshold: 0.01, at: 0 },
      { type: 'screenshot', selector: 'body', baseline: 'b2', viewport, threshold: 0.01, at: 1 }
    ])
    expect(searchTest(t, '#badge')?.steps).toEqual([{ index: 0, text: 'Check #badge looks like its baseline screenshot (up to 1% different)' }])
    expect(searchTest(t, 'screenshot')?.steps.map((s) => s.index)).toEqual([0, 1])
    expect(searchTest(t, 'body')).toBeNull()
  })

  it('doesn’t match the step list’s own wording', () => {
    expect(searchTest(test, 'go to')).toBeNull()
    expect(searchTest(test, 'click')).toBeNull()
    expect(searchTest(test, 'doesn’t show')).toBeNull()
    // nor the whole-page check's stand-in selector, shown as "the page"
    expect(searchTest(test, 'body')).toBeNull()
    // the URL check's stand-in selector isn't something people see
    expect(searchTest(testOf([{ type: 'check', selector: '@url', expected: '/done', match: 'contains', at: 0 }]), '@url')).toBeNull()
  })

  it('doesn’t find a masked password, or match a blank query', () => {
    expect(searchTest(test, 'hunter2')).toBeNull()
    expect(searchTest(test, '   ')).toBeNull()
    expect(searchTest(test, 'eggs')).toBeNull()
  })

  it('masks a password wherever else the test holds it, such as in a URL a form sent it in', () => {
    const leaky = testOf(
      [
        { type: 'fill', selector: '#password', value: 'p@ss word', secret: true, at: 0 },
        { type: 'navigate', url: 'https://farm.example/session?pw=p%40ss+word', at: 1 },
        { type: 'check', selector: '@url', expected: '/session?pw=p%40ss%20word', match: 'contains', at: 2 },
        { type: 'check', selector: 'body', expected: 'Hello p@ss word', match: 'contains', at: 3 }
      ],
      'https://farm.example/session?pw=p%40ss+word'
    )
    expect(searchTest(leaky, 'p@ss')).toBeNull()
    expect(searchTest(leaky, 'p%40ss')).toBeNull()
    const found = searchTest(leaky, '/session')!
    expect(found.steps.map((s) => s.text)).toEqual(['Go to https://farm.example/session?pw=••••••', 'Check the URL contains “/session?pw=••••••”'])
    expect(searchTest(leaky, 'hello')!.steps[0].text).toBe('Check the page shows “Hello ••••••”')
    expect(searchedUrl(leaky)).toBe('https://farm.example/session?pw=••••••')
  })

  it('masks a short PIN, a form-encoded password, one shown with its spaces collapsed or in capitals, and one a description cuts short', () => {
    const fill = (value: string): Step => ({ type: 'fill', selector: '#pw', value, secret: true, at: 0 })
    const pin = testOf([fill('42'), { type: 'check', selector: '@url', expected: '/session?pin=42', match: 'contains', at: 1 }])
    expect(searchTest(pin, 'session')!.steps[0].text).toBe('Check the URL contains “/session?pin=••••••”')
    const bang = testOf([fill("Passw0rd!'~"), { type: 'navigate', url: 'https://farm.example/session?pw=Passw0rd%21%27%7E', at: 1 }])
    expect(searchTest(bang, 'passw0rd')).toBeNull()
    const spaced = testOf([
      fill('my  password'),
      { type: 'check', selector: 'body', expected: 'Welcome my password', match: 'contains', at: 1 },
      { type: 'check', selector: 'h1', expected: 'WELCOME MY PASSWORD', match: 'contains', at: 2 }
    ])
    expect(searchTest(spaced, 'welcome')!.steps.map((s) => s.text)).toEqual(['Check the page shows “Welcome ••••••”', 'Check h1 shows “WELCOME ••••••”'])
    // a dialog's message is cut to 80 characters in the step list: the password is masked before, not cut in half
    const secret = 'correct horse battery staple'
    const dialog = testOf([fill(secret), { type: 'dialog', dialog: 'alert', message: `${'x'.repeat(70)} ${secret}`, accept: true, at: 1 }])
    const shown = searchTest(dialog, 'xxx')!.steps[0]
    expect(shown.text).not.toMatch(/corr|staple/)
    expect(shown.text).toContain('••••••')
  })

  it('masks a password a URL encodes only in part, as a browser leaves @ in a query', () => {
    const t = testOf([
      { type: 'fill', selector: '#pw', value: 'p@ss word', secret: true, at: 0 },
      { type: 'navigate', url: 'https://farm.example/done?pw=p@ss%20word', at: 1 },
      { type: 'navigate', url: 'https://farm.example/done?pw=P%40SS%2bword', at: 2 }
    ])
    expect(searchTest(t, '/done')!.steps.map((s) => s.text)).toEqual(['Go to https://farm.example/done?pw=••••••', 'Go to https://farm.example/done?pw=P%40SS%2bword'])
    expect(searchTest(t, 'p@ss')).toBeNull()
  })

  it('matches any run of whitespace in the query to any in the step, as typed text may hold a line break', () => {
    const t = testOf([{ type: 'fill', selector: 'textarea', value: 'Delivery\ninstructions: back door', at: 0 }])
    expect(searchTest(t, 'delivery  instructions')?.steps.map((s) => s.index)).toEqual([0])
    expect(highlightParts('Delivery\ninstructions', 'delivery instructions')).toEqual([{ text: 'Delivery\ninstructions', match: true }])
  })

  it('doesn’t fail on a saved password that isn’t well-formed text', () => {
    const t = testOf([{ type: 'fill', selector: '#pw', value: 'ab\uD800cd', secret: true, at: 0 }, { type: 'click', selector: '#go', at: 1 }])
    expect(searchTest(t, 'go')?.steps.map((s) => s.index)).toEqual([1])
  })

  it('finds a step by a backup locator or the end of a long dialog message, saying what matched', () => {
    const t = testOf([
      { type: 'click', selector: '#save', fallbacks: [{ kind: 'testid', attr: 'data-testid', value: 'checkout-confirm' }], at: 0 },
      { type: 'dialog', dialog: 'alert', message: `${'Your basket was saved. '.repeat(5)}Order ref 42`, accept: true, at: 1 }
    ])
    expect(searchTest(t, 'checkout-confirm')?.steps).toEqual([{ index: 0, text: 'Click (#save)', also: 'data-testid="checkout-confirm"' }])
    expect(searchTest(t, 'order ref')?.steps[0]).toMatchObject({ index: 1, also: expect.stringMatching(/Order ref 42$/) })
    // a match in the part of the message the step list shows needs nothing more
    expect(searchTest(t, 'basket')?.steps[0]).toEqual({ index: 1, text: expect.stringContaining('basket') })
  })

  it('finds text in a database check’s query across its line breaks, as the step list shows it on one line', () => {
    const t = testOf([{ type: 'query', query: 'select status\nfrom orders\n  where id = {{orderId}}', expected: 'paid', match: 'equals', at: 0 }])
    expect(searchTest(t, 'status from orders')?.steps).toEqual([{ index: 0, text: expect.stringContaining('“select status from orders where id = {{orderId}}”') }])
  })

  it('says what matched when the query only hits the step list’s wording in the step’s text', () => {
    const t = testOf([{ type: 'fill', selector: '#search', value: 'foo', fallbacks: [{ kind: 'testid', attr: 'data-testid', value: 'type-ahead' }], at: 0 }])
    expect(searchTest(t, 'type')?.steps).toEqual([{ index: 0, text: 'Type “foo” into #search', also: 'data-testid="type-ahead"' }])
    // shown in the text: nothing more to say
    expect(searchTest(t, 'foo')?.steps).toEqual([{ index: 0, text: 'Type “foo” into #search' }])
  })

  it('shows steps as the step list does, with their tab when the test uses several', () => {
    const t = testOf([
      { type: 'click', selector: '#pay', at: 0 },
      { type: 'click', selector: '#confirm-pay', tab: 1, at: 1 }
    ])
    expect(searchTest(t, 'pay')?.steps.map((s) => s.text)).toEqual(['Tab 1 · Click (#pay)', 'Tab 2 · Click (#confirm-pay)'])
  })

  it('treats the query as plain text', () => {
    expect(searchTest(test, 'button[type=submit]')?.steps.map((s) => s.index)).toEqual([3])
    expect(searchTest(test, '.*')).toBeNull()
  })

  it('splits text into matching and other parts', () => {
    expect(highlightParts('Type into #email, email', 'EMAIL')).toEqual([
      { text: 'Type into #', match: false },
      { text: 'email', match: true },
      { text: ', ', match: false },
      { text: 'email', match: true }
    ])
    expect(highlightParts('abc', '')).toEqual([{ text: 'abc', match: false }])
  })
})
