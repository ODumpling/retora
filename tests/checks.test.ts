import { describe, expect, it } from 'vitest'
import { checkSummary, comparedUrl, excerpt, fillTemplate, linkValues, matchVerb, nextName, NO_ATTRIBUTE, NOT_FOUND, PAGE_URL, referencedNames, resultText, stateMatches, STATE_OF_SOURCE, targetName, textMatches } from '../src/shared/checks'
import { describeStep } from '../src/shared/steps'

describe('acceptance checks', () => {
  it('fills captured values into expected text', () => {
    expect(fillTemplate('Total: {{price}}', { price: '£100.00' })).toEqual({ text: 'Total: £100.00', missing: [] })
    expect(fillTemplate('{{ qty }} × {{price}}', { qty: '2' })).toEqual({ text: '2 × {{price}}', missing: ['price'] })
    expect(referencedNames('{{a}} {{b}} {{a}}')).toEqual(['a', 'b'])
  })

  it('links page text to captured values, longest first', () => {
    expect(linkValues('Total:  £100.00\n', { price: '£100.00' })).toBe('Total: {{price}}')
    expect(linkValues('£100.00 for 1', { price: '£100.00', pounds: '100' })).toBe('{{price}} for 1')
    expect(linkValues('Order a.b+c', { ref: 'a.b+c' })).toBe('Order {{ref}}')
    expect(linkValues('nothing here', { price: '£5' })).toBe('nothing here')
  })

  it('matches by containment or exactly, ignoring whitespace', () => {
    expect(textMatches('Total:\n £100.00 ', 'Total: £100.00', 'equals')).toBe(true)
    expect(textMatches('Total: £100.00 incl. VAT', '£100.00', 'contains')).toBe(true)
    expect(textMatches('Total: £100.00 incl. VAT', '£100.00', 'equals')).toBe(false)
    expect(textMatches('Total: £95.00', '£100.00', 'contains')).toBe(false)
    expect(textMatches('Welcome back', 'Wrong email or password', 'excludes')).toBe(true)
    expect(textMatches('Sign in\nWrong  email or password', 'Wrong email or password', 'excludes')).toBe(false)
  })

  it('keeps the part of a long page around unwanted text', () => {
    const page = 'a'.repeat(300) + ' Wrong email or password ' + 'b'.repeat(300)
    const cut = excerpt(page, 'Wrong email or password', 'excludes')
    expect(cut).toContain('Wrong email or password')
    expect(cut.length).toBeLessThan(200)
    expect(excerpt('short', 'x', 'contains')).toBe('short')
    expect(resultText('excludes', { ok: true, expected: 'Oops', actual: '' })).toBe('Doesn’t show “Oops”')
  })

  it('describes checks on the URL', () => {
    expect(`${targetName(PAGE_URL)} ${matchVerb('contains', PAGE_URL)}`).toBe('the URL contains')
    expect(matchVerb('equals', PAGE_URL)).toBe('is')
    expect(resultText('contains', { ok: true, expected: '/orders/7', actual: 'https://farm.example/orders/7' }, { selector: PAGE_URL })).toBe('The URL contains “/orders/7”')
    expect(resultText('equals', { ok: false, expected: 'https://farm.example/', actual: 'https://farm.example/login' }, { selector: PAGE_URL })).toBe(
      'Expected the URL to be “https://farm.example/”, it was “https://farm.example/login”'
    )
  })

  it('compares a URL check on a path without the origin', () => {
    expect(comparedUrl('https://farm.example/orders/7?tab=items', '/orders/7?tab=items')).toBe('/orders/7?tab=items')
    expect(comparedUrl('http://localhost:3000', ' /')).toBe('')
    // a host name can't satisfy a path
    expect(textMatches(comparedUrl('https://orders.example/login', '/orders'), '/orders', 'contains')).toBe(false)
    expect(comparedUrl('https://farm.example/orders/7', 'https://farm.example/orders/7')).toBe('https://farm.example/orders/7')
    expect(comparedUrl('https://farm.example/orders/7', 'orders/7')).toBe('https://farm.example/orders/7')
  })

  it('judges and words checks on an element’s state', () => {
    expect(stateMatches('hidden', NOT_FOUND, '')).toBe(true)
    expect(stateMatches('visible', NOT_FOUND, '')).toBe(false)
    expect(stateMatches('attribute', NO_ATTRIBUTE, '')).toBe(false)
    expect(stateMatches('attribute', '', '')).toBe(true)
    expect(stateMatches('count', '3', ' 3 ')).toBe(true)
    expect(checkSummary({ selector: '.item', match: 'count', expected: '1' })).toBe('.item matches 1 element')
    expect(describeStep({ type: 'check', selector: '#next', match: 'attribute', attribute: 'href', expected: '/2', at: 0 })).toBe('Check #next has href “/2”')
    expect(describeStep({ type: 'check', selector: '#save', match: 'disabled', expected: '', at: 0 })).toBe('Check #save is disabled')
    expect(resultText('visible', { ok: false, expected: '', actual: NOT_FOUND })).toBe('Expected visible, the element was not found')
    expect(resultText('attribute', { ok: false, expected: 'true', actual: NO_ATTRIBUTE }, { attribute: 'aria-expanded' })).toBe('Expected aria-expanded “true”, it had no aria-expanded')
    expect(resultText('count', { ok: false, expected: '2', actual: '0' })).toBe('Expected 2 elements, the page had 0')
  })

  it('judges an element’s state in the page, collapsing only whitespace', () => {
    // eslint-disable-next-line no-eval
    const judge = (0, eval)(`(${STATE_OF_SOURCE})`) as (el: unknown, args: object) => { ok: boolean; actual: string; failure: string }
    const el = (attrs: Record<string, string>) => ({ getAttribute: (n: string) => attrs[n] ?? null })
    const attr = (value: string, expected: string) =>
      judge(el({ 'aria-expanded': value }), { match: 'attribute', attribute: 'aria-expanded', expected, target: '#menu' })
    expect(attr('false', 'false')).toEqual({ ok: true, actual: 'false', failure: expect.any(String) })
    expect(attr(' a \n sale ', 'a sale')).toMatchObject({ ok: true, actual: 'a sale' })
    expect(attr('as', 'a s')).toMatchObject({ ok: false, failure: 'Expected #menu to have aria-expanded “a s”, but it was “as”.' })
    expect(judge(null, { match: 'hidden', attribute: '', expected: '', target: '#toast' })).toMatchObject({ ok: true, actual: NOT_FOUND })
    // disabled: a disabled control, or anything inside aria-disabled="true"
    const control = (disabled: boolean, ariaDisabled: boolean) => ({
      matches: (s: string) => s === ':disabled' && disabled,
      closest: (s: string) => (s === '[aria-disabled="true"]' && ariaDisabled ? {} : null)
    })
    const enabled = (el: unknown) => judge(el, { match: 'enabled', attribute: '', expected: '', target: '#save' })
    expect(enabled(control(false, false))).toMatchObject({ ok: true, actual: 'enabled' })
    expect(enabled(control(true, false))).toMatchObject({ ok: false, actual: 'disabled', failure: 'Expected #save to be enabled, but it was disabled.' })
    expect(enabled(control(false, true))).toMatchObject({ ok: false, actual: 'disabled' })
  })

  it('suggests unused names', () => {
    expect(nextName([])).toBe('value')
    expect(nextName(['value', 'value2'])).toBe('value3')
  })
})
