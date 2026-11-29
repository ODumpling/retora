import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchExternal, type BrowserHandle } from '../src/main/browsers'
import { Controller } from '../src/main/controller'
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
    expect(site.orders).toEqual(['customer=Ada&size=l&gift=yes'])

    const replayResult = await c.replayTest(result.test.id)
    expect(replayResult).toEqual({ ok: true })
    expect(site.orders).toEqual(['customer=Ada&size=l&gift=yes', 'customer=Ada&size=l&gift=yes'])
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
    expect(submit).toMatchObject({ method: 'POST', postData: 'customer=Ada&size=l&gift=yes' })

    const html = await readFile(join(dir, 'reports', result.report.id, 'report.html'), 'utf8')
    expect(html).toContain('Order total missing tax')
    expect(html).toContain('/api/stock')
    expect(html).toContain('<th>Authorization</th><td>[redacted]</td>')
    expect(html).not.toContain('Bearer secret-token</td>')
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
