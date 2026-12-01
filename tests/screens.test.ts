import { describe, expect, it } from 'vitest'
import { validateEdit } from '../src/main/controller'
import { DEVICES, screenLabel, validateScreen, WINDOW_SIZES } from '../src/shared/screens'

describe('screen sizes', () => {
  it('keeps presets as they are, so a saved device matches its preset', () => {
    for (const s of [...DEVICES, ...WINDOW_SIZES]) expect(JSON.stringify(validateScreen(s))).toBe(JSON.stringify(s))
  })

  it('keeps only the fields a screen has', () => {
    expect(validateScreen({ width: '800', height: 600, scale: 1, mobile: 'yes', userAgent: ' ', extra: 1 })).toEqual({ width: 800, height: 600 })
    expect(validateScreen(null)).toBeUndefined()
    expect(validateScreen(undefined)).toBeUndefined()
  })

  it('rejects sizes no screen has', () => {
    expect(() => validateScreen({ width: 0, height: 600 })).toThrow('Screen width must be a whole number of pixels from 200 to 4000.')
    expect(() => validateScreen({ width: 800, height: 600.5 })).toThrow('Screen height')
    expect(() => validateScreen({ width: 800, height: 600, scale: 9 })).toThrow('Screen scale')
    expect(() => validateScreen('big')).toThrow('Pick a screen size.')
  })

  it('labels a device with its size', () => {
    expect(screenLabel(DEVICES[0])).toBe('iPhone 15 (393 × 659)')
    expect(screenLabel({ width: 1440, height: 900 })).toBe('1440 × 900')
  })

  it('is part of an edited test', () => {
    const edit = { name: 'T', startUrl: 'https://a.example', browser: 'chrome' as const, steps: [{ type: 'navigate' as const, url: '', at: 0 }] }
    expect(validateEdit({ ...edit, screen: { width: 1024, height: 768 } }).screen).toEqual({ width: 1024, height: 768 })
    expect(validateEdit({ ...edit, screen: null }).screen).toBeUndefined()
    expect(() => validateEdit({ ...edit, screen: { width: 10, height: 768 } })).toThrow('Screen width')
  })
})
