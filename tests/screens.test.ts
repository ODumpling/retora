import { describe, expect, it } from 'vitest'
import { validateEdit } from '../src/main/controller'
import { DEVICES, popupSize, POPUP_FULL_SCREEN, screenLabel, validateScreen, WINDOW_SIZES } from '../src/shared/screens'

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

  it('drops the size and place a popup asks for, keeping its other features', () => {
    const opened: unknown[] = []
    const win = { open: (...args: unknown[]) => (opened.push(args[2]), null) } as { open: (url?: string, target?: string, features?: string) => null }
    new Function('window', POPUP_FULL_SCREEN)(win)
    const open = (features?: string): unknown => (win.open('/a', 'x', features), opened.at(-1))
    expect(open('width=500,height=400')).toBe('popup')
    expect(open('width=500 noopener')).toBe('noopener,popup')
    expect(open('noopener width = 500 height=400 left=10')).toBe('noopener,popup')
    expect(open('popup=0,width=500')).toBe('popup=0')
    expect(open('noopener')).toBe('noopener')
    expect(open('')).toBe('')
    expect(open(undefined)).toBeUndefined()
    // a size of its own takes a width and a height, as Chrome and Edge take them
    expect(popupSize('noopener width = 500 height=400')).toEqual({ width: 500, height: 400 })
    expect(popupSize('innerWidth=500,innerHeight=400')).toEqual({ width: 500, height: 400 })
    expect(popupSize('noopener height=400')).toBeUndefined()
    expect(popupSize('left=10,top=10')).toBeUndefined()
    expect(popupSize('noopener,popup')).toBeUndefined()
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
