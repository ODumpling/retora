import type { ScreenSize } from './types'

/**
 * Phones and tablets a test can emulate. Sizes are the page's viewport in CSS pixels, as in Playwright's device list.
 * Fields are in the order validateScreen() writes them, so a saved device compares equal to its preset.
 */
export const DEVICES: (ScreenSize & { device: string })[] = [
  {
    width: 393,
    height: 659,
    device: 'iPhone 15',
    scale: 3,
    mobile: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  },
  {
    width: 412,
    height: 839,
    device: 'Pixel 7',
    scale: 2.625,
    mobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
  },
  {
    width: 810,
    height: 1080,
    device: 'iPad',
    scale: 2,
    mobile: true,
    userAgent:
      'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  }
]

/** Common desktop window sizes. */
export const WINDOW_SIZES: ScreenSize[] = [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 }
]

export const MIN_SIDE = 200
export const MAX_SIDE = 4000

/** "iPhone 15 (393 × 659)" or "1440 × 900". */
export function screenLabel(s: ScreenSize): string {
  const size = `${s.width} × ${s.height}`
  return s.device ? `${s.device} (${size})` : size
}

/** Checks a screen setting from the editor or a saved file, keeping only the fields it has. Undefined means the browser's own size. */
export function validateScreen(raw: unknown): ScreenSize | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object') throw new Error('Pick a screen size.')
  const r = raw as Record<string, unknown>
  const side = (v: unknown, name: string): number => {
    const n = Number(v)
    if (!Number.isInteger(n) || n < MIN_SIDE || n > MAX_SIDE) {
      throw new Error(`Screen ${name} must be a whole number of pixels from ${MIN_SIDE} to ${MAX_SIDE}.`)
    }
    return n
  }
  const screen: ScreenSize = { width: side(r.width, 'width'), height: side(r.height, 'height') }
  if (typeof r.device === 'string' && r.device.trim()) screen.device = r.device.trim().slice(0, 60)
  if (r.scale !== undefined) {
    const scale = Number(r.scale)
    if (!(scale >= 0.5 && scale <= 4)) throw new Error('Screen scale must be from 0.5 to 4.')
    if (scale !== 1) screen.scale = scale
  }
  if (r.mobile === true) screen.mobile = true
  if (typeof r.userAgent === 'string' && r.userAgent.trim()) screen.userAgent = r.userAgent.trim().slice(0, 500)
  return screen
}

/** window.open features that size or place the window. */
const SIZE_FEATURES = /^(width|height|innerwidth|innerheight|outerwidth|outerheight|left|top|screenx|screeny)$/i
/** A window.open feature, `name` or `name=value`. Features are split at commas or whitespace, with spaces allowed round `=`. */
const FEATURE = /([^\s,=]+)(?:\s*=\s*([^\s,=]*))?/g

/**
 * The page size window.open's features ask for: a width and a height (innerWidth and innerHeight are the same), as
 * Chrome and Edge take them. Undefined if they don't ask for both.
 */
export function popupSize(features: string): { width: number; height: number } | undefined {
  const found = [...features.matchAll(FEATURE)]
  const value = (...names: string[]): number => parseInt(found.find((t) => names.includes(t[1].toLowerCase()))?.[2] ?? '', 10)
  const width = value('width', 'innerwidth')
  const height = value('height', 'innerheight')
  return Number.isNaN(width) || Number.isNaN(height) ? undefined : { width, height }
}

/**
 * Run in every page of a browser that emulates a phone or tablet (and in exported scripts' pages), where a popup
 * opens full screen: drops window.open's size and place, keeping its other features (noopener, popup=0 …). A popup
 * that asked for a size is still a popup.
 */
export const POPUP_FULL_SCREEN = `(() => {
  const open = window.open
  const SIZE = ${SIZE_FEATURES}
  const FEATURE = ${FEATURE}
  window.open = function (url, target, features) {
    if (typeof features === 'string' && features) {
      const all = [...features.matchAll(FEATURE)]
      const kept = all.filter((t) => !SIZE.test(t[1]))
      if (kept.length < all.length) {
        const out = kept.map((t) => (t[2] === undefined ? t[1] : t[1] + '=' + t[2]))
        if (!kept.some((t) => /^popup$/i.test(t[1]))) out.push('popup')
        features = out.join(',')
      }
    }
    return open.call(this, url, target, features)
  }
})()`
