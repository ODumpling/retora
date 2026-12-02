import { describe, expect, it } from 'vitest'
import { comparedUrl, excerpt, fillTemplate, linkValues, matchVerb, nextName, PAGE_URL, referencedNames, resultText, targetName, textMatches } from '../src/shared/checks'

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
    expect(resultText('contains', { ok: true, expected: '/orders/7', actual: 'https://farm.example/orders/7' }, PAGE_URL)).toBe('The URL contains “/orders/7”')
    expect(resultText('equals', { ok: false, expected: 'https://farm.example/', actual: 'https://farm.example/login' }, PAGE_URL)).toBe(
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

  it('suggests unused names', () => {
    expect(nextName([])).toBe('value')
    expect(nextName(['value', 'value2'])).toBe('value3')
  })
})
