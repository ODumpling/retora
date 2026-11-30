import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchExternal, type BrowserHandle } from '../src/main/browsers'
import { Controller, maskSecrets, normalizeUrl } from '../src/main/controller'
import { requestsByStep, videoTimeline } from '../src/main/report'
import { Screencast } from '../src/main/screencast'
import { Store } from '../src/main/store'
import type { Step } from '../src/shared/types'
import { startFixture } from './fixture'

// Drives a real Chrome (headless) through the same code paths the app uses.
describe('record → judge → replay in Chrome', () => {
  let site: Awaited<ReturnType<typeof startFixture>>
  let dir: string
  let store: Store
  let lastHandle: BrowserHandle | undefined
  const controller = (): Controller =>
    new Controller(
      store,
      async () => (lastHandle = await launchExternal('chrome', { headless: true })),
      () => undefined
    )

  beforeAll(async () => {
    site = await startFixture()
    dir = await mkdtemp(join(tmpdir(), 'retora-'))
    store = new Store(dir)
  })
  afterAll(async () => {
    await site.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function recordOrder(c: Controller): Promise<void> {
    await c.startRecording({
      name: 'Place order',
      startUrl: site.url,
      browser: 'chrome',
      capture: { network: true, database: null }
    })
    const page = lastHandle!.page!
    await page.waitForSelector('#order')
    await page.click('input[name=customer]')
    await page.keyboard.type('Ada')
    await page.selectOption('select[name=size]', 'l')
    // click the label's text (not its checkbox), like a person would
    const label = (await page.locator('label').boundingBox())!
    await page.mouse.click(label.x + label.width - 5, label.y + label.height / 2)
    await page.click('.ping')
    await page.waitForSelector('#stock:has-text("In stock")')
    await page.click('button[type=submit]')
    await page.waitForSelector('#done')
  }

  it('saves a passed recording and replays it', async () => {
    const c = controller()
    await recordOrder(c)
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    expect(result.kind).toBe('test')
    if (result.kind !== 'test') return

    const steps = result.test.steps.map(({ at, ...s }: Step) => s)
    expect(steps).toEqual([
      { type: 'navigate', url: site.url },
      { type: 'click', selector: 'input[name="customer"]' },
      { type: 'fill', selector: 'input[name="customer"]', value: 'Ada' },
      { type: 'select', selector: 'select[name="size"]', value: 'l' },
      { type: 'click', selector: '#order > label', text: 'Gift wrap' },
      { type: 'click', selector: '#order > div > button:nth-of-type(1)', text: 'Check stock' },
      { type: 'click', selector: '#order > div > button:nth-of-type(2)', text: 'Place order' }
    ])
    expect(site.orders).toEqual(['customer=Ada&pin=&size=l&gift=yes'])

    const replayResult = await c.replayTest(result.test.id)
    expect(replayResult).toEqual({ ok: true })
    expect(site.orders).toEqual(['customer=Ada&pin=&size=l&gift=yes', 'customer=Ada&pin=&size=l&gift=yes'])
  })

  it('creates a report with QA note, requests and screenshot when marked failed', async () => {
    const c = controller()
    await recordOrder(c)
    const result = await c.finishRecording({ verdict: 'fail', qaNote: 'Order total missing tax' })
    expect(result.kind).toBe('report')
    if (result.kind !== 'report') return

    const report = JSON.parse(await readFile(join(dir, 'reports', result.report.id, 'report.json'), 'utf8'))
    expect(report.qaNote).toBe('Order total missing tax')
    expect(report.screenshot).toMatch(/^iVBOR/) // PNG
    expect(report.database).toBeUndefined()
    const stock = report.network.find((n: { url: string }) => n.url.endsWith('/api/stock'))
    expect(stock).toMatchObject({ method: 'GET', status: 200, responseBody: '{"inStock":true}' })
    const submit = report.network.find((n: { url: string }) => n.url.endsWith('/submit'))
    expect(submit).toMatchObject({ method: 'POST', postData: 'customer=Ada&pin=&size=l&gift=yes' })
    expect(stock.requestHeaders.Authorization).toBe('[redacted]')

    const html = await readFile(join(dir, 'reports', result.report.id, 'report.html'), 'utf8')
    expect(html).toContain('Order total missing tax')
    expect(html).toContain('/api/stock')
    expect(html).toContain('<th>Authorization</th><td>[redacted]</td>')
    expect(html).not.toContain('Bearer secret-token</td>')

    // Step-by-step guide: a frame per step, with the clicked element outlined
    const guide = html.slice(html.indexOf('<section id="guide"'), html.indexOf('<section id="video"'))
    expect(guide.match(/<li class="g/g)).toHaveLength(report.steps.length)
    expect(guide.match(/<img loading="lazy"/g)).toHaveLength(report.steps.length)
    expect(guide).toContain('class="hl" style="left:')
    // Video: frames and steps on one timeline, in step order
    const video = JSON.parse(html.match(/<script type="application\/json" id="vdata">(.*?)<\/script>/s)![1])
    expect(video.frames.length).toBeGreaterThan(1)
    expect(video.steps.map((s: { n: number }) => s.n)).toEqual(report.steps.map((_: unknown, i: number) => i + 1))
    const ts = video.steps.map((s: { t: number }) => s.t)
    expect(ts).toEqual([...ts].sort((a, b) => a - b))
    expect(video.total).toBeGreaterThan(ts.at(-1))
    expect(report.frames).toBeUndefined() // frames stay out of report.json
    // Requests appear under the action that sent them
    const reqs = html.slice(html.indexOf('<h2>Requests by step'))
    const row = (path: string) => reqs.indexOf(`class="u">${site.url}${path}<`)
    const heading = (text: string) => reqs.indexOf(`</span> ${text}`)
    expect(heading('Go to')).toBeLessThan(row(''))
    expect(row('')).toBeLessThan(heading('Click “Check stock”'))
    expect(heading('Click “Check stock”')).toBeLessThan(row('api/stock'))
    expect(row('api/stock')).toBeLessThan(heading('Click “Place order”'))
    expect(heading('Click “Place order”')).toBeLessThan(row('submit'))
    expect(heading('Click (input')).toBe(-1) // actions that sent nothing get no group
  })

  it('records Enter as one submit and replays it', async () => {
    site.orders.length = 0
    const c = controller()
    await c.startRecording({ name: 'Enter', startUrl: site.url, browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#order')
    await page.click('input[name=customer]')
    await page.keyboard.type('Bo')
    await page.keyboard.press('Enter')
    await page.waitForSelector('#done')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => s.type)).toEqual(['navigate', 'click', 'fill', 'press'])
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    expect(site.orders).toEqual(['customer=Bo&pin=&size=s', 'customer=Bo&pin=&size=s'])
  })

  it('keeps the last typed value and masks passwords in reports', async () => {
    const c = controller()
    await c.startRecording({ name: 'Pin', startUrl: site.url, browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#order')
    await page.click('input[name=pin]')
    await page.keyboard.type('4321') // no blur, Enter or click before finishing
    const result = await c.finishRecording({ verdict: 'fail', qaNote: 'PIN rejected' })
    if (result.kind !== 'report') throw new Error('expected a report')
    const report = JSON.parse(await readFile(join(dir, 'reports', result.report.id, 'report.json'), 'utf8'))
    expect(report.steps.at(-1)).toMatchObject({ type: 'fill', selector: 'input[name="pin"]', secret: true, value: '••••••' })
    const { span, at } = report.steps.at(-1)
    expect(span.from).toBeLessThanOrEqual(span.to) // typing time, for grouping requests
    expect(span.to).toBeLessThanOrEqual(at + 50)
    const html = await readFile(join(dir, 'reports', result.report.id, 'report.html'), 'utf8')
    expect(html).not.toContain('4321')
  })

  it.each(['slow', 'hover'])('waits until the target is clickable on replay (%s)', async (path) => {
    // slow: button starts disabled; hover: hovering opens a brief overlay over it
    const c = controller()
    const before = site.clicks
    const test = {
      id: Store.newId(),
      name: path,
      startUrl: site.url + path,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + path, at: 0 },
        { type: 'click' as const, selector: '#go', at: 0 }
      ]
    }
    await store.saveTest(test)
    expect(await c.replayTest(test.id)).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 200))
    expect(site.clicks - before).toBe(1)
  })

  it('masks typed passwords in captured request bodies', () => {
    const steps: Step[] = [{ type: 'fill', selector: '#pw', value: 'p@ss word', secret: true, at: 0 }]
    expect(maskSecrets('user=a&pw=p%40ss+word', steps)).toBe('user=a&pw=••••••')
    expect(maskSecrets('{"pw":"p@ss word"}', steps)).toBe('{"pw":"••••••"}')
    const overlapping: Step[] = [
      { type: 'fill', selector: '#a', value: 'abcd', secret: true, at: 0 },
      { type: 'fill', selector: '#b', value: 'abcdefgh', secret: true, at: 0 }
    ]
    expect(maskSecrets('a=abcd&b=abcdefgh', overlapping)).toBe('a=••••••&b=••••••')
    const partial: Step[] = [
      { type: 'fill', selector: '#a', value: 'abcd', secret: true, at: 0 },
      { type: 'fill', selector: '#b', value: 'password=ab', secret: true, at: 0 }
    ]
    expect(maskSecrets('password=abcd&x=1', partial)).toBe('••••••&x=1')
    const lone: Step[] = [{ type: 'fill', selector: '#c', value: 'x\ud800y', secret: true, at: 0 }]
    expect(() => maskSecrets('c=x', lone)).not.toThrow()
  })

  it('thins frames over budget but keeps the ones the guide uses', async () => {
    const listeners: Record<string, (p: any) => void> = {}
    const session = { send: async <T,>() => ({}) as T, on: (e: string, l: (p: any) => void) => void (listeners[e] = l) }
    const cast = new Screencast(session, 100)
    await cast.start()
    for (let i = 0; i < 12; i++) {
      listeners['Page.screencastFrame']({ sessionId: i, data: String(i % 10).repeat(10) })
      if (i === 3) cast.pin()
    }
    const kept = cast.snapshot().map((f) => f.data[0])
    expect(kept.length).toBeLessThan(12)
    expect(kept).toContain('3') // pinned
    expect(kept.at(-1)).toBe('1') // latest (frame 11)
  })

  it('groups requests under the action that caused them', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'http://x/', at: 1000, span: { from: 700, to: 1000 } }, // load began before commit
      { type: 'click', selector: '#save', at: 10_000 },
      { type: 'click', selector: '#q', at: 30_000 },
      { type: 'fill', selector: '#q', value: 'ret', at: 40_000, span: { from: 33_000, to: 36_000 } }, // flushed later
      { type: 'click', selector: '#never', at: 0 } // unreached replay step
    ]
    const req = (url: string, startedAt: number, durationMs = 100) =>
      ({ requestId: url, method: 'GET', url, resourceType: 'Fetch', requestHeaders: {}, startedAt, durationMs })
    const network = [
      req('/page', 750),
      req('/save', 10_100, 3000),
      req('/after-save', 13_500), // starts after /save finished, outside the window
      req('/poll', 6_000), // between actions, caused by neither
      req('/poll', 12_500), // past the window, while /save is still running
      req('/poll', 20_000),
      req('/suggest?q=r', 33_100),
      req('/suggest?q=ret', 36_050),
      req('/poll', 39_000), // after typing stopped
      req('/before', 500) // before any action
    ]
    const { groups, unrelated } = requestsByStep({ steps, network } as never)
    expect(groups.map((g) => [g.index, g.requests.map((e) => e.url)])).toEqual([
      [0, ['/page']],
      [1, ['/save', '/after-save']],
      [3, ['/suggest?q=r', '/suggest?q=ret']]
    ])
    expect(unrelated).toBe(5)
  })

  it('shortens idle gaps in the video and skips unreached steps', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'http://x/', at: 1000 },
      { type: 'click', selector: '#a', at: 30_000 },
      { type: 'click', selector: '#b', at: 0 }
    ]
    const frames = [
      { at: 1000, data: 'a' },
      { at: 1500, data: 'b' },
      { at: 29_000, data: 'c' }
    ]
    const v = videoTimeline({ steps, frames, failedStepIndex: 1 } as never)
    expect(v.frames.map((f) => f.t)).toEqual([0, 500, 2500])
    expect(v.steps.map((s) => [s.n, s.t, s.failed])).toEqual([
      [1, 0, false],
      [2, 3500, true]
    ])
  })

  it('normalizes start URLs', () => {
    expect(normalizeUrl('localhost:3000')).toBe('http://localhost:3000/')
    expect(normalizeUrl('example.com/a')).toBe('https://example.com/a')
    expect(() => normalizeUrl('javascript:alert(1)')).toThrow()
  })

  it('reports the failing step when a replay breaks', async () => {
    const c = controller()
    const test = {
      id: Store.newId(),
      name: 'Broken',
      startUrl: site.url,
      browser: 'chrome' as const,
      capture: { network: true, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url, at: 0 },
        { type: 'click' as const, selector: '#does-not-exist', at: 0 }
      ]
    }
    await store.saveTest(test)
    const started = Date.now()
    const r = await c.replayTest(test.id)
    expect(r.ok).toBe(false)
    expect(r.failedStepIndex).toBe(1)
    expect(r.error).toContain('#does-not-exist')
    expect(Date.now() - started).toBeLessThan(20_000)
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.source).toBe('replay')
    expect(report.qaNote).toContain('step 2')
    expect(report.network.length).toBeGreaterThan(0)
  })
})
