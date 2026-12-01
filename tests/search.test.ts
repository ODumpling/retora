import { describe, expect, it } from 'vitest'
import { highlightParts, searchTest } from '../src/shared/search'
import type { TestCase } from '../src/shared/types'

const test: TestCase = {
  id: 't1',
  name: 'Log in as Grace',
  browser: 'chrome',
  startUrl: 'https://farm.example/login',
  createdAt: 0,
  capture: { network: false, database: null },
  steps: [
    { type: 'navigate', url: 'https://farm.example/login', at: 0 },
    { type: 'fill', selector: '#email', value: 'grace@farm.example', at: 1 },
    { type: 'fill', selector: '#password', value: 'hunter2', secret: true, at: 2 },
    { type: 'click', selector: 'button[type=submit]', text: 'Sign in', at: 3 },
    { type: 'check', selector: 'body', expected: 'Wrong email or password', match: 'excludes', at: 4 }
  ]
}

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

  it('doesn’t find a masked password, or match a blank query', () => {
    expect(searchTest(test, 'hunter2')).toBeNull()
    expect(searchTest(test, '   ')).toBeNull()
    expect(searchTest(test, 'eggs')).toBeNull()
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
