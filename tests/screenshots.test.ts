import { PNG } from 'pngjs'
import { describe, expect, it } from 'vitest'
import { validateEdit } from '../src/main/controller'
import { renderReportHtml } from '../src/main/report'
import { compareShots, readPng } from '../src/main/screenshot'
import { clipRegion, MAX_REGIONS, shotSummary, validRegions } from '../src/shared/screenshots'
import type { Report, Step, TestEdit } from '../src/shared/types'

/** A PNG of `w` × `h` pixels painted by `paint`. */
const png = (w: number, h: number, paint: (x: number, y: number) => [number, number, number]): Buffer => {
  const img = new PNG({ width: w, height: h })
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = paint(x, y)
      img.data.set([r, g, b, 255], (y * w + x) * 4)
    }
  return PNG.sync.write(img)
}
const WHITE: [number, number, number] = [255, 255, 255]
const BLACK: [number, number, number] = [0, 0, 0]

describe('ignored regions of a screenshot check', () => {
  const white = png(10, 10, () => WHITE)
  /** White, with a black 3×3 square at the top left: 9 of 100 pixels differ from white. */
  const stamped = png(10, 10, (x, y) => (x < 3 && y < 3 ? BLACK : WHITE))

  it('leaves what changes inside a region out of the comparison', () => {
    expect(compareShots(white, stamped).diff).toBe(0.09)
    expect(compareShots(white, stamped, { ignore: [{ x: 0, y: 0, width: 3, height: 3 }] })).toEqual({ diff: 0 })
    // the share is of the pixels compared: 3 of the 94 left differ
    expect(compareShots(white, stamped, { ignore: [{ x: 0, y: 0, width: 2, height: 3 }] }).diff).toBe(3 / 94)
    // overlapping regions leave each pixel out once
    expect(compareShots(white, stamped, { ignore: [{ x: 0, y: 0, width: 2, height: 3 }, { x: 1, y: 0, width: 1, height: 3 }] }).diff).toBe(3 / 94)
    // a region reaching past the picture is cut to it
    expect(compareShots(white, stamped, { ignore: [{ x: 0, y: 0, width: 50, height: 3 }] })).toEqual({ diff: 0 })
    // a region outside the picture leaves nothing out
    expect(compareShots(white, stamped, { ignore: [{ x: 20, y: 20, width: 5, height: 5 }] }).diff).toBe(0.09)
    // all of it ignored: nothing to compare, nothing differs
    expect(compareShots(white, stamped, { ignore: [{ x: 0, y: 0, width: 10, height: 10 }] })).toEqual({ diff: 0 })
  })

  it('keeps the baseline as it is, to compare many pictures with it', () => {
    const decoded = readPng(stamped)
    const before = Buffer.from(decoded.data)
    expect(compareShots(decoded, white, { ignore: [{ x: 0, y: 0, width: 3, height: 3 }] })).toEqual({ diff: 0 })
    expect(decoded.data.equals(before)).toBe(true)
    expect(compareShots(decoded, white).diff).toBe(0.09)
  })

  it('still fails a picture whose size changed, and counts the pixels only one picture has', () => {
    const wider = png(11, 10, (x, y) => (x < 3 && y < 3 ? BLACK : WHITE))
    // the extra column differs; the ignored 9 pixels aren't counted: 10 of 110 - 9
    expect(compareShots(white, wider, { ignore: [{ x: 0, y: 0, width: 3, height: 3 }] })).toEqual({ diff: 10 / 101, resized: { from: '10×10', to: '11×10' } })
  })

  it('draws the difference without the ignored pixels in red', () => {
    const { image } = compareShots(white, stamped, { withImage: true, ignore: [{ x: 0, y: 0, width: 2, height: 3 }] })
    const diff = readPng(image!)
    const red = (x: number, y: number): boolean => {
      const i = (y * diff.width + x) * 4
      return diff.data[i] === 255 && diff.data[i + 1] === 0 && diff.data[i + 2] === 0
    }
    expect(red(0, 0)).toBe(false)
    expect(red(1, 2)).toBe(false)
    expect(red(2, 0)).toBe(true)
  })

  it('takes only whole-pixel rectangles, and with the picture’s size, cuts them to it', () => {
    expect(validRegions(undefined)).toEqual([])
    expect(validRegions([{ x: 0, y: 1, width: 2, height: 3 }])).toEqual([{ x: 0, y: 1, width: 2, height: 3 }])
    // only its four numbers are kept
    expect(validRegions([{ x: 0, y: 1, width: 2, height: 3, colour: 'red' }])).toEqual([{ x: 0, y: 1, width: 2, height: 3 }])
    expect(() => validRegions({})).toThrow('aren’t a list')
    for (const bad of [{ x: -1, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 0, height: 1 }, { x: 0.5, y: 0, width: 1, height: 1 }, { x: '1', y: 0, width: 1, height: 1 }, null])
      expect(() => validRegions([{ x: 0, y: 0, width: 1, height: 1 }, bad])).toThrow('Ignored region 2 isn’t a rectangle on the picture.')
    expect(() => validRegions(Array(MAX_REGIONS + 1).fill({ x: 0, y: 0, width: 1, height: 1 }))).toThrow(`at most ${MAX_REGIONS}`)
    const size = { width: 100, height: 50 }
    expect(validRegions([{ x: 90, y: 40, width: 20, height: 20 }], size)).toEqual([{ x: 90, y: 40, width: 10, height: 10 }])
    expect(() => validRegions([{ x: 100, y: 0, width: 5, height: 5 }], size)).toThrow('Ignored region 1 is outside the picture.')
    expect(clipRegion({ x: 0, y: 50, width: 5, height: 5 }, size)).toBeUndefined()
  })

  it('says how many regions a check ignores', () => {
    expect(shotSummary({ selector: '#card', threshold: 0.01 })).toBe('#card looks like its baseline screenshot (up to 1% different)')
    expect(shotSummary({ selector: '#card', threshold: 0.01, ignore: [{ x: 0, y: 0, width: 1, height: 1 }] })).toBe(
      '#card looks like its baseline screenshot (up to 1% different, 1 region ignored)'
    )
    expect(shotSummary({ selector: 'body', threshold: 0, ignore: Array(2).fill({ x: 0, y: 0, width: 1, height: 1 }) })).toBe(
      'the page looks like its baseline screenshot (up to 0% different, 2 regions ignored)'
    )
  })

  it('checks the regions an edit sends, and leaves none as no list', () => {
    const edit = (ignore: unknown): TestEdit => ({
      name: 'Badge',
      startUrl: 'https://farm.example/',
      browser: 'chrome',
      steps: [
        { type: 'navigate', url: 'https://farm.example/', at: 1 },
        { type: 'screenshot', selector: '#badge', baseline: 'b1', viewport: { width: 1280, height: 800, scale: 1 }, threshold: 0.01, ignore, at: 2 } as Step
      ]
    })
    const shot = (ignore: unknown): Step => validateEdit(edit(ignore)).steps[1] as Step
    expect(shot([{ x: 1, y: 2, width: 3, height: 4 }])).toMatchObject({ ignore: [{ x: 1, y: 2, width: 3, height: 4 }] })
    expect(shot(undefined)).not.toHaveProperty('ignore')
    expect(shot([])).not.toHaveProperty('ignore')
    expect(() => shot('all')).toThrow('Step 2: The ignored regions aren’t a list.')
    expect(() => shot([{ x: -1, y: 0, width: 1, height: 1 }])).toThrow('Step 2: Ignored region 1 isn’t a rectangle on the picture.')
    expect(() => shot([{ x: 0, y: 0, width: 1.5, height: 1 }])).toThrow('Step 2: Ignored region 1 isn’t a rectangle on the picture.')
    expect(() => shot(Array(MAX_REGIONS + 1).fill({ x: 0, y: 0, width: 1, height: 1 }))).toThrow(`Step 2: Ignore at most ${MAX_REGIONS} regions.`)
  })

  it('says in the report which regions a run left out, and which were off a smaller new picture', () => {
    const b64 = (w: number, h: number): string => png(w, h, () => WHITE).toString('base64')
    const report = (ignore: unknown, actual: string): Report => ({
      id: 'r1',
      testName: 'Badge',
      source: 'replay',
      browser: 'chrome',
      startUrl: 'https://farm.example/',
      qaNote: '',
      steps: [
        { type: 'navigate', url: 'https://farm.example/', at: 1 },
        { type: 'screenshot', selector: '#badge', baseline: 'b1', viewport: { width: 1280, height: 800, scale: 1 }, threshold: 0, ignore, at: 2, result: { ok: false, diff: 1, note: 'The picture is 10×10 pixels, but the baseline is 100×100.' } } as Step
      ],
      shots: { 1: { baseline: b64(100, 100), actual, diff: b64(100, 100) } },
      failedStepIndex: 1,
      createdAt: 0
    })
    const near = { x: 0, y: 0, width: 5, height: 5 }
    const far = { x: 50, y: 50, width: 10, height: 10 }
    const one = renderReportHtml(report([near, far], b64(10, 10)))
    expect(one).toContain('1 region ignored: what shows there doesn’t count. 1 other region is off the new picture, so it didn’t apply.')
    expect(one).toContain('alt="Actual picture, step 2, 1 region outlined as ignored"')
    const none = renderReportHtml(report([far, far], b64(10, 10)))
    expect(none).toContain('<p class="muted">The check’s 2 regions are off the new picture, so they didn’t apply.</p>')
    expect(none).not.toContain('class="ign"')
    expect(none).toContain('alt="Baseline picture, step 2"')
    expect(renderReportHtml(report([near, far], b64(100, 100)))).toContain('2 regions ignored: what shows there doesn’t count.</p>')
    // pictures without a readable size: nothing to outline, and the regions are still said to apply
    const unread = renderReportHtml({ ...report([near, far], 'AAAA'), shots: { 1: { baseline: 'AAAA', actual: 'AAAA' } } })
    expect(unread).toContain('2 regions ignored: what shows there doesn’t count.</p>')
    expect(unread).not.toContain('didn’t apply')
  })
})
