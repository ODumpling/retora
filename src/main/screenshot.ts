import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'
import type { ShotViewport } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'

/**
 * Pictures for screenshot checks (see shared/screenshots.ts): taking them through CDP and comparing two of them.
 * Finding the element a picture is of is the replayer's, as for other checks.
 */

/**
 * How far a pixel's colour may move (0–1, perceptual, as pixelmatch measures it) before it counts as different.
 * Anti-aliased pixels don't count either way.
 */
export const PIXEL_TOLERANCE = 0.1

/** A part of the page to picture, in CSS px from the top left of the document. */
export interface ShotClip {
  x: number
  y: number
  width: number
  height: number
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The page's size and pixel ratio now. */
export function viewportOf(s: CdpSession): Promise<ShotViewport> {
  return evaluate<ShotViewport>(s, '({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })')
}

/** Shows the page at a baseline's size and pixel ratio, so a new picture lines up with it. */
export async function showAt(s: CdpSession, v: ShotViewport): Promise<void> {
  await s.send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: v.scale, mobile: false })
}

/** What a picture is taken without: scrollbars (a headless browser draws none, a window does) and a blinking caret. */
export const SHOT_STYLE = '* { scrollbar-width: none !important; caret-color: transparent !important }'

/** The style sheet each frame of a session has for pictures, by frame id; a frame gets a new one with a new document. */
const shotSheets = new WeakMap<CdpSession, Map<string, string>>()

/**
 * Puts on (or takes off) the picture style in each frame. Through DevTools, so a page's Content-Security-Policy can't
 * block it, and nothing is added to the page's own document. A frame it can't be put in is left as it is.
 */
export async function shotStyle(frames: { frameId: string; session: CdpSession }[], on: boolean): Promise<void> {
  const text = on ? SHOT_STYLE : ''
  await Promise.all(
    frames.map(async ({ frameId, session }) => {
      let sheets = shotSheets.get(session)
      if (!sheets) shotSheets.set(session, (sheets = new Map()))
      const known = sheets.get(frameId)
      if (known) {
        const set = await session.send('CSS.setStyleSheetText', { styleSheetId: known, text }).then(() => true, () => false)
        if (set) return
        sheets.delete(frameId) // the frame has another document now
      }
      if (!on) return
      try {
        await session.send('DOM.enable')
        await session.send('CSS.enable')
        const { styleSheetId } = await session.send<{ styleSheetId: string }>('CSS.createStyleSheet', { frameId })
        await session.send('CSS.setStyleSheetText', { styleSheetId, text })
        sheets.set(frameId, styleSheetId)
      } catch {
        // say, a frame that went away
      }
    })
  )
}

/**
 * Moves the mouse off the page, so no hover style shows: a replayed click leaves the pointer on its element.
 * `sessions`: the top page's, then those of cross-site iframes, which each hear it for themselves.
 */
export async function unhover(sessions: CdpSession[]): Promise<void> {
  const [top, ...frames] = sessions
  await top.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: -1, y: -1 })
  await Promise.all(frames.map((s) => s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: -1, y: -1 }).catch(() => undefined)))
}

/** The visible page, scrolled to `scroll` first if given, as a clip. */
export async function pageClip(s: CdpSession, scroll?: { x: number; y: number }): Promise<ShotClip> {
  // Instantly, as a page may scroll smoothly.
  if (scroll) await evaluate(s, `scrollTo({ left: ${Number(scroll.x)}, top: ${Number(scroll.y)}, behavior: 'instant' })`)
  // Clipped to the page's own viewport: the browser's surface can be another size, as in a headless browser.
  return evaluate<ShotClip>(s, '({ x: scrollX, y: scrollY, width: innerWidth, height: innerHeight })')
}

/**
 * A PNG of part of the page. `beyond`: the clip reaches outside the viewport, so the page is drawn beyond it.
 * A page that hasn't drawn a frame yet can't be captured; it usually can a moment later.
 */
export async function capture(s: CdpSession, clip: ShotClip, beyond = false): Promise<Buffer> {
  const params = { format: 'png', clip: { ...clip, scale: 1 }, ...(beyond ? { captureBeyondViewport: true } : {}) }
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await s.send<{ data: string }>('Page.captureScreenshot', params)
      return Buffer.from(data, 'base64')
    } catch (err) {
      if (attempt === 3) throw err
      await sleep(200)
    }
  }
}

/** Width and height of a PNG, from its header. */
export function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

/** The top left `width` × `height` pixels of an image at least that large. */
function topLeft(img: Decoded, width: number, height: number): Buffer {
  if (img.width === width && img.height === height) return img.data
  const out = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) img.data.copy(out, y * width * 4, y * img.width * 4, (y * img.width + width) * 4)
  return out
}

/** How two pictures differ. */
export interface ShotDiff {
  /** Share of pixels that differ (0–1), over the larger of the two sizes. */
  diff: number
  /** The sizes, when they differ. */
  resized?: { from: string; to: string }
  /** With `withImage`: a PNG of the differing pixels in red over a faded baseline. */
  image?: Buffer
}

/** A decoded picture: its size and RGBA pixels. */
export interface Decoded {
  width: number
  height: number
  data: Buffer
}

/** A decoded PNG. Throws if `png` isn't a whole, valid one. */
export function readPng(png: Buffer): Decoded {
  return PNG.sync.read(png)
}

/**
 * Compares two PNGs pixel by pixel. A pixel differs when its colour moved by more than PIXEL_TOLERANCE, not
 * counting anti-aliasing. Pictures of different sizes are compared where they overlap, from their top left; the
 * pixels only one of them has all differ. The baseline may be given decoded, to compare many pictures with it.
 */
export function compareShots(baseline: Buffer | Decoded, actual: Buffer, withImage = false): ShotDiff {
  const a = Buffer.isBuffer(baseline) ? readPng(baseline) : baseline
  const b = readPng(actual)
  const [w, h] = [Math.min(a.width, b.width), Math.min(a.height, b.height)]
  const [width, height] = [Math.max(a.width, b.width), Math.max(a.height, b.height)]
  // The same pixels, as a picture of an unchanged page mostly is: nothing to compare.
  if (!withImage && a.width === b.width && a.height === b.height && a.data.equals(b.data)) return { diff: 0 }
  const overlap = withImage ? new PNG({ width: w, height: h }) : undefined
  const changed = w && h ? pixelmatch(topLeft(a, w, h), topLeft(b, w, h), overlap?.data, w, h, { threshold: PIXEL_TOLERANCE }) : 0
  // The pixels either picture has: a 400×100 picture and a 100×400 one share 100×100, and neither has the rest of 400×400.
  const total = a.width * a.height + b.width * b.height - w * h
  const resized = a.width !== b.width || a.height !== b.height ? { from: `${a.width}×${a.height}`, to: `${b.width}×${b.height}` } : undefined
  let image: Buffer | undefined
  if (overlap && !resized) image = PNG.sync.write(overlap)
  else if (overlap) {
    // The pixels only one picture has are red, as differing ones are; those neither has stay clear.
    const out = new PNG({ width, height })
    const red = Buffer.from([255, 0, 0, 255])
    for (const img of [a, b]) for (let y = 0; y < img.height; y++) out.data.fill(red, y * width * 4, (y * width + img.width) * 4)
    for (let y = 0; y < h; y++) overlap.data.copy(out.data, y * width * 4, y * w * 4, (y + 1) * w * 4)
    image = PNG.sync.write(out)
  }
  return { diff: total ? (changed + total - w * h) / total : 0, ...(resized ? { resized } : {}), ...(image ? { image } : {}) }
}
