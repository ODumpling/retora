import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchExternal, type BrowserHandle, type BrowserTab } from '../src/main/browsers'
import { captureState, loadState } from '../src/main/browserState'
import { evaluate, type CdpSession } from '../src/main/cdp'
import { Controller, maskSecrets, normalizeUrl, validateEdit } from '../src/main/controller'
import { ResponseMocks } from '../src/main/mocks'
import { Recorder } from '../src/main/recorder'
import { consoleErrorsByStep, renderReportHtml, requestsByStep, videoTimeline } from '../src/main/report'
import { replay, StepError, type QueryRunner } from '../src/main/replayer'
import { Screencast } from '../src/main/screencast'
import { compareShots } from '../src/main/screenshot'
import { MemoryVault } from '../src/main/secrets'
import { reportSummary, Store } from '../src/main/store'
import { NOT_FOUND, PAGE } from '../src/shared/checks'
import { keptReplay } from '../src/shared/data'
import { bindQuery } from '../src/shared/queries'
import { describeStep } from '../src/shared/steps'
import { DEVICES } from '../src/shared/screens'
import { iframeSelector } from '../src/main/frames'
import { locatorKit } from '../src/main/locatorKit'
import type { DbConfig, Step, TestCase } from '../src/shared/types'
import { boxIn, clickIn, startFixture } from './fixture'

/** Backup locators recorded for the order form's name field and its buttons. */
const NAME_FIELD = [{ kind: 'role', role: 'textbox', name: 'Name' }]
const buttonNamed = (name: string) => [
  { kind: 'role', role: 'button', name },
  { kind: 'text', tag: 'button', text: name }
]

// Drives a real Chrome (headless) through the same code paths the app uses.
describe('record → judge → replay in Chrome', () => {
  let site: Awaited<ReturnType<typeof startFixture>>
  let dir: string
  let store: Store
  let lastHandle: BrowserHandle | undefined
  const controller = (queries?: (db: DbConfig) => QueryRunner, channel: 'chrome' | 'msedge' = 'chrome'): Controller =>
    new Controller(
      store,
      async (_kind, opts) => (lastHandle = await launchExternal(channel, { headless: true, screen: opts.screen })),
      () => undefined,
      queries
    )

  beforeAll(async () => {
    site = await startFixture()
    dir = await mkdtemp(join(tmpdir(), 'retora-'))
    store = new Store(dir, new MemoryVault())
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
      { type: 'click', selector: 'input[name="customer"]', fallbacks: NAME_FIELD },
      { type: 'fill', selector: 'input[name="customer"]', value: 'Ada', fallbacks: NAME_FIELD },
      { type: 'select', selector: 'select[name="size"]', value: 'l' },
      { type: 'click', selector: '#order > label', text: 'Gift wrap', fallbacks: [{ kind: 'text', tag: 'label', text: 'Gift wrap' }] },
      { type: 'click', selector: '#order > div > button:nth-of-type(1)', text: 'Check stock', fallbacks: buttonNamed('Check stock') },
      { type: 'click', selector: '#order > div > button:nth-of-type(2)', text: 'Place order', fallbacks: buttonNamed('Place order') }
    ])
    expect(site.orders).toEqual(['customer=Ada&pin=&size=l&gift=yes'])

    const replayResult = await c.replayTest(result.test.id)
    expect(replayResult).toEqual({ ok: true })
    expect(site.orders).toEqual(['customer=Ada&pin=&size=l&gift=yes', 'customer=Ada&pin=&size=l&gift=yes'])
  })

  it('saves a recording in the group picked for it', async () => {
    const farm = await store.createSuite('Farm House')
    const eggs = await store.createGroup(farm.id, 'Eggs')
    const c = controller()
    const start = { name: 'Add an egg to the basket', startUrl: site.url, browser: 'chrome' as const, capture: { network: false, database: null } }
    await expect(c.startRecording({ ...start, place: { suiteId: farm.id, groupId: 'gone' } })).rejects.toThrow(
      'That group no longer exists. Pick another.'
    )
    await expect(c.startRecording({ ...start, place: { suiteId: 'gone' } })).rejects.toThrow('That suite no longer exists. Pick another.')
    expect(c.isRecording).toBe(false)
    // the group is held from the moment the recording starts, while the browser opens
    const starting = c.startRecording({ ...start, place: { suiteId: farm.id, groupId: eggs.id } })
    await expect(c.deleteGroup(farm.id, eggs.id)).rejects.toThrow('The recording in progress saves into this group.')
    await starting
    await lastHandle!.page!.waitForSelector('#order')
    // the group it saves into stays while recording
    await expect(c.deleteGroup(farm.id, eggs.id)).rejects.toThrow('The recording in progress saves into this group.')
    await expect(c.deleteSuite(farm.id)).rejects.toThrow('The recording in progress saves into this suite.')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test).toMatchObject({ suiteId: farm.id, groupId: eggs.id })
    expect(await store.getTest(result.test.id)).toMatchObject({ suiteId: farm.id, groupId: eggs.id })
    await store.deleteTest(result.test.id)
    await c.deleteSuite(farm.id)
  })

  it('saves a recording in a suite without a group', async () => {
    const farm = await store.createSuite('Farm House')
    const c = controller()
    await c.startRecording({
      name: 'Open the farm',
      place: { suiteId: farm.id },
      startUrl: site.url,
      browser: 'chrome',
      capture: { network: false, database: null }
    })
    await lastHandle!.page!.waitForSelector('#order')
    await expect(c.deleteSuite(farm.id)).rejects.toThrow('The recording in progress saves into this suite.')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.suiteId).toBe(farm.id)
    expect('groupId' in result.test).toBe(false)
    await expect(c.deleteSuite(farm.id)).rejects.toThrow('“Farm House” has tests. Move or delete them first.')
    await store.deleteTest(result.test.id)
    await c.deleteSuite(farm.id)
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

  it('records HTML5 and pointer-event drags and replays them', async () => {
    site.drops.length = 0
    const recorded: Step[] = []
    const c = new Controller(
      store,
      async () => (lastHandle = await launchExternal('chrome', { headless: true })),
      (channel, step) => channel === 'record:step' && recorded.push(step as Step)
    )
    await c.startRecording({ name: 'Drag', startUrl: site.url + 'drag', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#coop')
    const drag = async (from: string, to: string): Promise<void> => {
      const a = (await page.locator(from).boundingBox())!
      const b = (await page.locator(to).boundingBox())!
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
      await page.mouse.down()
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 })
      await page.mouse.up()
    }
    await drag('#egg', '#basket')
    await page.waitForSelector('#basket:has-text("Basket: egg")')
    await drag('#hen', '#coop')
    await page.waitForSelector('#coop:has-text("Coop: hen")')
    // The list reorders while One is dragged, so the step names One, and Three, where they were before they moved.
    await drag('#list > li:nth-of-type(1)', '#list > li:nth-of-type(3)')
    await expect.poll(() => site.drops.length).toBe(3)
    const order = 'order=Two,Three,One'
    expect(site.drops[2]).toBe(order)
    // The card drags by its grip, which raises the card, and lands where it's let go. Neither the raised card nor the
    // "Drop here" overlay the board shows during the drag is the target: a replay can't find them where they are then.
    const grip = (await page.locator('#card .grip').boundingBox())!
    const board = (await page.locator('#board').boundingBox())!
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
    await page.mouse.down()
    await page.mouse.move(board.x + board.width * 0.8, board.y + board.height / 2, { steps: 10 })
    await page.mouse.up()
    await expect.poll(() => site.drops.length).toBe(4)
    expect(site.drops[3]).toBe('card=8')
    // The tile cancels its native drag and changes nothing until a moment after it's let go over the tray, and then only
    // the tray's text.
    await drag('#tile', '#tray')
    await page.waitForSelector('#tray:has-text("Tray: tile")')
    // The hole only shows once the peg is pressed. Text selected before the press, which the press leaves selected,
    // doesn't make it a text selection.
    await page.evaluate(() => getSelection()!.selectAllChildren(document.getElementById('tray')!))
    const peg = (await page.locator('#peg').boundingBox())!
    await page.mouse.move(peg.x + peg.width / 2, peg.y + peg.height / 2)
    await page.mouse.down()
    const hole = (await page.locator('#hole').boundingBox())!
    await page.mouse.move(hole.x + hole.width / 2, hole.y + hole.height / 2, { steps: 10 })
    await page.mouse.up()
    await expect.poll(() => site.drops.length).toBe(6)
    // The marker the stack adds at its start when an item is pressed doesn't count in the target's path.
    await drag('#stack > li:nth-of-type(1)', '#stack > li:nth-of-type(3)')
    await expect.poll(() => site.drops.length).toBe(7)
    expect(site.drops[6]).toBe('stack=A-C')
    // A press that moves without the page reacting, such as selecting text, isn't a drag.
    await drag('#coop', '#basket')
    await expect.poll(() => recorded.length).toBe(9)
    expect((recorded as unknown as Record<string, unknown>[]).map(({ at, rect, fallbacks, targetFallbacks, sourceAt, targetAt, ...s }) => s)).toEqual([
      { type: 'navigate', url: site.url + 'drag' },
      { type: 'drag', selector: '#egg', target: '#basket', text: 'Egg', targetText: 'Basket' },
      { type: 'drag', selector: '#hen', target: '#coop', text: 'Hen', targetText: 'Coop' },
      { type: 'drag', selector: '#list > li:nth-of-type(1)', target: '#list > li:nth-of-type(3)', text: 'One', targetText: 'Three' },
      { type: 'drag', selector: '#card > span', target: '#board' },
      { type: 'drag', selector: '#tile', target: '#tray', text: 'Tile', targetText: 'Tray' },
      { type: 'drag', selector: '#peg', target: '#hole', text: 'Peg', targetText: 'Hole' },
      { type: 'drag', selector: '#stack > li:nth-of-type(1)', target: '#stack > li:nth-of-type(3)', text: 'A', targetText: 'C' },
      // Chrome clicks what both ends are in, as it did before drags were recorded.
      expect.objectContaining({ type: 'click', selector: 'body' })
    ])
    // The source also has backups, as other steps' elements do; the list item's is what it shows.
    expect(recorded[3].fallbacks).toContainEqual(expect.objectContaining({ text: 'One' }))
    expect(recorded[3]).toMatchObject({ targetFallbacks: [expect.objectContaining({ text: 'Three' })] })
    // Where each drag was pressed and let go: the middle, but for the slot in the list, which is its middle anyway, and
    // eight tenths across the board.
    const ends = recorded.slice(1, 5).map((s) => (s.type === 'drag' ? [s.sourceAt, s.targetAt] : []))
    expect(ends.slice(0, 2)).toEqual([
      [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }],
      [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }]
    ])
    expect(ends[2]).toEqual([{ x: 0.5, y: 0.5 }, undefined])
    expect(ends[3]).toEqual([{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.5 }])
    c.removeStep(8)
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => s.type)).toEqual(['navigate', ...Array(7).fill('drag')])
    expect(site.drops).toEqual(['egg=basket', 'hen=coop', order, 'card=8', 'tile=tray', 'peg=hole', 'stack=A-C'])

    const recordedDrops = [...site.drops]
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    expect(site.drops).toEqual([...recordedDrops, ...recordedDrops])
  }, 120_000)

  it('records scrolling inside a panel as one step and replays it before the next step', async () => {
    const c = controller()
    const before = site.clicks
    await c.startRecording({ name: 'Feed', startUrl: site.url + 'feed', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#feed > button')
    // The page scrolling a panel by itself isn't a step.
    await page.evaluate(() => (document.getElementById('side')!.scrollTop = 50))
    // Even just after the user scrolled it: wheel the chat a little, then click Send, which scrolls it to its end.
    const send = (await page.locator('#send').boundingBox())!
    await page.mouse.move(send.x + 10, send.y + 10)
    await page.mouse.wheel(0, 10)
    const logY = await page.evaluate(async () => {
      const log = document.getElementById('log')!
      for (let last = -1; log.scrollTop === 0 || log.scrollTop !== last; ) {
        last = log.scrollTop
        await new Promise((res) => setTimeout(res, 150))
      }
      return log.scrollTop
    })
    expect(logY).toBeLessThan(30)
    await page.mouse.click(send.x + 10, send.y + 5) // Send is partly scrolled out of the chat
    await page.waitForFunction(() => document.getElementById('log')!.scrollTop > 200)
    // Nor is scrolling the page.
    await page.mouse.move(600, 400)
    await page.mouse.wheel(0, 40)
    await page.waitForFunction(() => scrollY > 0)
    // Nor is the page scrolling a panel just then: the wheel was over the page, not the panel.
    await page.evaluate(() => (document.getElementById('log')!.scrollTop = 0))
    // Dragging a panel's scrollbar is. Headless Chrome hides scrollbars, so the drag is played out in the page:
    // the pointer goes down on the panel's scrollbar edge and the panel scrolls more than a second later.
    const sideY = await page.evaluate(async () => {
      const side = document.getElementById('side')!
      const r = side.getBoundingClientRect()
      const at = { bubbles: true, button: 0, clientX: r.right - 6, clientY: r.top + 20 }
      side.dispatchEvent(new PointerEvent('pointerdown', at))
      await new Promise((res) => setTimeout(res, 1200))
      side.scrollTop = 300
      await new Promise((res) => setTimeout(res, 50))
      side.dispatchEvent(new PointerEvent('pointerup', at))
      return side.scrollTop
    })
    // So is Page Down in a field, which scrolls the panel the field is in.
    await page.click('#note')
    await page.keyboard.press('PageDown')
    // A smooth scroll: wait for it to end.
    const notesY = await page.evaluate(async () => {
      const notes = document.getElementById('notes')!
      for (let last = -1; notes.scrollTop === 0 || notes.scrollTop !== last; ) {
        last = notes.scrollTop
        await new Promise((res) => setTimeout(res, 150))
      }
      return notes.scrollTop
    })
    // The page can't record a scroll step whose position isn't a number: exported scripts put it in their code.
    await page.evaluate(() => (window as unknown as { __retoraRecord(p: string): void }).__retoraRecord(JSON.stringify({ type: 'scroll', selector: '#feed', x: '0); process.exit(9); (', y: 1 })))
    // Scroll the feed to its end, wait for more items, then scroll on: consecutive scrolls are one step.
    const feed = (await page.locator('#feed').boundingBox())!
    await page.mouse.move(feed.x + feed.width / 2, feed.y + feed.height / 2)
    await page.mouse.wheel(0, 600)
    await page.waitForSelector('#feed > button:nth-of-type(30)', { state: 'attached' })
    // Leaving the window records the scroll so far; scrolling the same panel on return still makes it one step.
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await page.mouse.wheel(0, 400)
    await page.waitForFunction(() => document.getElementById('feed')!.scrollTop >= 960)
    const y = await page.evaluate(() => document.getElementById('feed')!.scrollTop)
    await page.click('#feed > button:nth-of-type(30)')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(({ at, ...s }: Step) => s)).toEqual([
      { type: 'navigate', url: site.url + 'feed' },
      { type: 'scroll', selector: '#log', x: 0, y: logY },
      { type: 'click', selector: '#send', text: 'Send', fallbacks: [{ kind: 'role', role: 'button', name: 'Send' }, { kind: 'text', tag: 'button', text: 'Send' }] },
      { type: 'scroll', selector: '#side', x: 0, y: sideY },
      { type: 'click', selector: '#note', fallbacks: [{ kind: 'role', role: 'textbox', name: 'Note' }] },
      { type: 'scroll', selector: '#notes', x: 0, y: notesY },
      { type: 'scroll', selector: '#feed', x: 0, y },
      {
        type: 'click',
        selector: '#feed > button:nth-of-type(30)',
        text: 'Item 30',
        fallbacks: [
          { kind: 'role', role: 'button', name: 'Item 30' },
          { kind: 'text', tag: 'button', text: 'Item 30' }
        ]
      }
    ])
    await new Promise((r) => setTimeout(r, 200))
    expect(site.clicks - before).toBe(1)

    // Item 30 exists only once the feed has loaded more, so the click needs the scroll before it.
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 200))
    expect(site.clicks - before).toBe(2)
    // The click found item 30 where the scroll left it, without scrolling the feed again.
    expect(site.feedTops.slice(-2)).toEqual([y, y])

    // A click on an item only partly shown at the panel's edge clicks the part that shows, without moving the panel:
    // item 30 spans 1160 to 1200px, so at 1185 only its last 15px show.
    const item30 = result.test.steps.at(-1)!
    await c.updateTest(result.test.id, {
      name: 'Feed',
      startUrl: site.url + 'feed',
      browser: 'chrome',
      steps: [result.test.steps[0], { type: 'scroll', selector: '#feed', x: 0, y: 1185, at: 0 }, item30]
    })
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 200))
    expect(site.feedTops.at(-1)).toBe(1185)

    // Edited positions must be whole numbers of pixels; a reversed panel scrolls up from 0, so they can be negative.
    const edit = { name: 'Feed', startUrl: site.url + 'feed', browser: 'chrome' as const, steps: result.test.steps }
    const scrollTo = (x: unknown, y: unknown): Step[] => edit.steps.map((s) => (s.type === 'scroll' && s.selector === '#side' ? ({ ...s, x, y } as Step) : s))
    await expect(c.updateTest(result.test.id, { ...edit, steps: scrollTo(0, 'lots') })).rejects.toThrow('Step 4: enter how far down to scroll, in pixels.')
    await expect(c.updateTest(result.test.id, { ...edit, steps: scrollTo(0, 2_000_000_000) })).rejects.toThrow('Step 4: enter how far down')
    await expect(c.updateTest(result.test.id, { ...edit, steps: scrollTo('', 10) })).rejects.toThrow('Step 4: enter how far across to scroll, in pixels.')
    const edited = await c.updateTest(result.test.id, { ...edit, steps: scrollTo('-3', '120.4') })
    expect(edited.steps[3]).toMatchObject({ type: 'scroll', selector: '#side', x: -3, y: 120 })

    // A position past the end scrolls as far as the panel goes; a panel that isn't there fails the step.
    await c.updateTest(result.test.id, { ...edit, steps: [edit.steps[0], { type: 'scroll', selector: '#side', x: 0, y: 99999, at: 0 }] })
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    await c.updateTest(result.test.id, { ...edit, steps: [edit.steps[0], { type: 'scroll', selector: '#gone', x: 0, y: 10, at: 0, waitMs: 500 }] })
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: false, failedStepIndex: 1, error: 'Element not found: #gone' })
    // Nor does one that never shows pass, even at 0, where it already is.
    await c.updateTest(result.test.id, { ...edit, steps: [edit.steps[0], { type: 'scroll', selector: '#closed', x: 0, y: 0, at: 0, waitMs: 500 }] })
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: false, failedStepIndex: 1, error: 'Element not shown, so it can’t scroll: #closed' })
    // Nor one whose overflow doesn't let it scroll.
    await c.updateTest(result.test.id, { ...edit, steps: [edit.steps[0], { type: 'scroll', selector: '#clipped', x: 0, y: 100, at: 0, waitMs: 500 }] })
    expect(await c.replayTest(result.test.id)).toMatchObject({
      ok: false,
      failedStepIndex: 1,
      error: 'Element doesn’t scroll that way (its overflow is visible or clipped): #clipped'
    })
    // An element that stops matching its selector as it scrolls is still the one scrolled, until it's there.
    await c.updateTest(result.test.id, { ...edit, steps: [edit.steps[0], { type: 'scroll', selector: '#renaming', x: 0, y: 500, at: 0 }] })
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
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

  it('keeps only the shown tab’s frames, starting from how a tab looks when it’s shown', async () => {
    const fake = () => {
      const listeners: Record<string, (p: any) => void> = {}
      return { listeners, send: async <T,>() => ({}) as T, on: (e: string, l: (p: any) => void) => void (listeners[e] = l) }
    }
    const first = fake()
    const popup = fake()
    const cast = new Screencast(first)
    await cast.start()
    await cast.add(popup)
    first.listeners['Page.screencastFrame']({ sessionId: 1, data: 'a1' })
    popup.listeners['Page.screencastFrame']({ sessionId: 1, data: 'b1' })
    cast.show(popup)
    first.listeners['Page.screencastFrame']({ sessionId: 2, data: 'a2' }) // repainted behind the popup
    popup.listeners['Page.screencastFrame']({ sessionId: 2, data: 'b2' })
    cast.show(first)
    expect(cast.snapshot().map((f) => f.data)).toEqual(['a1', 'b1', 'b2', 'a2'])
  })

  it('fails a step whose tab closes before its element appears', async () => {
    let closed = false
    const session = {
      send: async <T,>(method: string) => (method === 'Runtime.evaluate' ? { result: { value: null } } : {}) as T,
      on: () => undefined
    }
    const tabs = { get: async () => session, isClosed: () => closed }
    setTimeout(() => (closed = true), 300)
    await expect(replay(tabs, [{ type: 'click', selector: '#done', at: 0 }], { timeoutMs: 5000 })).rejects.toMatchObject({
      stepIndex: 0,
      message: 'The tab closed before #done was found.'
    })
  })

  /** A page that's loaded, whose elements are all clickable at (1, 1); `press` runs as a click goes down. */
  const fakeTab = (press?: () => void): CdpSession => ({
    send: async <T,>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') press?.()
      if (method !== 'Runtime.evaluate') return {} as T
      return { result: { value: String(params?.expression).includes('readyState') ? 'complete' : { x: 1, y: 1 } } } as T
    },
    on: () => undefined
  })

  it('counts a popup that a closing window opened as the page’s', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const tabs: BrowserTab[] = []
      handle.onNewTab((t) => tabs.push(t))
      await handle.page!.goto(site.url + 'handoff')
      await handle.page!.click('#go')
      for (const until = Date.now() + 10_000; tabs.length < 2 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50))
      expect(tabs.map((t) => t.page?.url())).toEqual([site.url + 'handoff-a', site.url + 'handoff-b'])
      expect(tabs[0].openerId).toBeUndefined() // the first tab opened it
      expect(tabs.every((t) => t.openedByPage)).toBe(true)
    } finally {
      await handle.close()
    }
  })

  it('fails a check at once when its tab closes, without a retry', async () => {
    let closed = false
    const tabs = { get: async () => fakeTab(), isClosed: () => closed }
    setTimeout(() => (closed = true), 300)
    const started = Date.now()
    const retried: number[] = []
    const run = replay(tabs, [{ type: 'check', selector: '#who', expected: 'Ada', match: 'contains', at: 0 }], {
      checkTimeoutMs: 10_000,
      retryFailedSteps: true,
      onRetry: (i) => retried.push(i)
    })
    await expect(run).rejects.toMatchObject({ stepIndex: 0, message: 'The tab closed before #who could be checked.' })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(retried).toEqual([])
  })

  it('fails a step whose action closes the first tab, which is the browser closing', async () => {
    let gone = false
    const tab = fakeTab(() => {
      gone = true
      throw new Error('Target closed')
    })
    await expect(replay({ get: async () => tab, isClosed: () => gone }, [{ type: 'click', selector: '#buy', at: 0 }])).rejects.toMatchObject({
      stepIndex: 0,
      message: 'Target closed'
    })
  })

  it('is back in the first tab once a popup’s last step closes it', async () => {
    let popupClosed = false
    const first = fakeTab()
    const popup = fakeTab(() => {
      popupClosed = true
      throw new Error('Target closed')
    })
    const tabs = { get: async (i: number) => (i ? popup : first), isClosed: (i: number) => i === 1 && popupClosed }
    const shown: number[] = []
    const steps: Step[] = [
      { type: 'click', selector: '#signin', at: 0 },
      { type: 'click', selector: '#done', at: 0, tab: 1 }
    ]
    await replay(tabs, steps, { timeoutMs: 2000, onTab: (i) => shown.push(i) })
    expect(shown).toEqual([0, 1, 0])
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

  /** Picks an element in the recorded page, the way a user clicks it after pressing Capture or Check. */
  async function pick(c: Controller, mode: 'capture' | 'check', selector: string) {
    const page = lastHandle!.page!
    const picked = c.pickElement(mode)
    await page.waitForSelector('[data-retora-pick]', { state: 'attached' })
    await page.click(selector)
    const el = await picked
    if (!el) throw new Error('nothing picked')
    return el
  }

  /** Records: open the shop, capture the price, buy, check the checkout total shows that price. */
  async function recordPurchase(c: Controller, expected?: string, database: DbConfig | null = null) {
    await c.startRecording({ name: 'Buy mug', startUrl: site.url + 'shop', browser: 'chrome', capture: { network: true, database } })
    const page = lastHandle!.page!
    await page.waitForSelector('#price')
    const price = await pick(c, 'capture', '#price')
    expect(price.text).toBe(site.price)
    c.addStep({ type: 'capture', selector: price.selector, name: 'price', value: price.text, rect: price.rect })
    await page.click('#buy')
    await page.waitForSelector('#total:has-text("Total")')
    const total = await pick(c, 'check', '#total')
    expect(total.text).toBe(`Total: ${site.price}`)
    const check = c.addStep({ type: 'check', selector: total.selector, expected: expected ?? 'Total: {{price}}', match: 'contains', actual: total.text, rect: total.rect })
    return check
  }

  it('captures a value and checks a later page against it on every replay', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const c = controller()
    const check = await recordPurchase(c)
    expect(check).toMatchObject({ type: 'check', result: { ok: true, expected: 'Total: £100.00', actual: 'Total: £100.00' } })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    // the picking clicks aren't recorded; rects and results aren't saved
    expect(result.test.steps.map(({ at, ...s }: Step) => s)).toEqual([
      { type: 'navigate', url: site.url + 'shop' },
      { type: 'capture', selector: '#price', name: 'price', value: '£100.00' },
      {
        type: 'click',
        selector: '#buy',
        text: 'Buy now',
        fallbacks: [
          { kind: 'role', role: 'link', name: 'Buy now' },
          { kind: 'text', tag: 'a', text: 'Buy now' }
        ]
      },
      { type: 'check', selector: '#total', expected: 'Total: {{price}}', match: 'contains' }
    ])

    // The price changed: the check follows the captured value.
    site.price = '£120.00'
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    // Checkout shows the wrong total: the replay fails at the check with both values.
    site.checkoutTotal = '£95.00'
    const r = await c.replayTest(result.test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 3, checks: { passed: 0, total: 1 } })
    expect(r.error).toBe('Expected #total to show “Total: £120.00”, but it showed “Total: £95.00”.')
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.steps[1]).toMatchObject({ type: 'capture', value: '£120.00' }) // what this run captured
    expect(report.steps[3].result).toEqual({ ok: false, expected: 'Total: £120.00', actual: 'Total: £95.00' })
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Acceptance criteria (0 of 1 met)')
    expect(html).toContain('<code>{{price}}</code> = “£120.00”, captured at step 2')
  })

  it('reports an unmet check from a manual recording and refuses to save it as passing', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const c = controller()
    const check = await recordPurchase(c, 'Total: {{price}} incl. delivery')
    expect(check).toMatchObject({ result: { ok: false, expected: 'Total: £100.00 incl. delivery' } })
    await expect(c.finishRecording({ verdict: 'pass', qaNote: '' })).rejects.toThrow('step 4')
    expect(() => c.removeStep(1)).toThrow('Step 4 checks {{price}}')
    const result = await c.finishRecording({ verdict: 'fail', qaNote: 'Delivery missing from total', saveTest: true })
    if (result.kind !== 'report') throw new Error('expected a report')
    // saved as a test too, keeping the check, so replays fail until the total includes delivery
    expect(result.test?.steps.at(-1)).toEqual(expect.objectContaining({ type: 'check', expected: 'Total: {{price}} incl. delivery' }))
    expect(result.test?.steps.at(-1)).not.toHaveProperty('result')
    expect((await store.listTests()).map((t) => t.id)).toContain(result.test!.id)
    const replayed = await c.replayTest(result.test!.id)
    expect(replayed).toMatchObject({ ok: false, failedStepIndex: 3, checks: { passed: 0, total: 1 } })
    const html = await readFile(join(dir, 'reports', result.report.id, 'report.html'), 'utf8')
    expect(html).toContain('Acceptance criteria (0 of 1 met)')
    expect(html).toContain('page showed “Total: £100.00”')
    // reading the page sends no requests, so the checkout load stays under the click
    const report = JSON.parse(await readFile(join(dir, 'reports', result.report.id, 'report.json'), 'utf8'))
    expect(report.testId).toBe(result.test!.id)
    expect(requestsByStep(report).groups.map((g) => g.index)).not.toContain(3)
  })

  /**
   * A stand-in database with one table, orders(price, status), answering the queries these tests write through
   * the real binding: it sees the SQL with parameters, as Postgres would. `gate` holds each query until it resolves.
   */
  function fakeDatabase() {
    const orders = new Map<string, string>([
      ['£100.00', 'paid'],
      ['£120.00', 'paid']
    ])
    const seen: { sql: string; params: string[]; timeoutMs: number }[] = []
    const fake = {
      orders,
      seen,
      gate: undefined as Promise<void> | undefined,
      queries: (db: DbConfig): QueryRunner => async (query, vars, timeoutMs) => {
        const { sql, params, missing, quoted } = bindQuery(query, vars, db.kind)
        if (missing.length || quoted.length) throw new Error(`unbound: ${[...missing, ...quoted].join()}`)
        seen.push({ sql, params, timeoutMs })
        await fake.gate
        if (/^select status from orders where price = \$1$/.test(sql)) return orders.get(params[0]) ?? null
        throw new Error(`The query failed: ${sql.match(/from (\w+)/)?.[1] ?? 'it'} does not exist`)
      }
    }
    return fake
  }
  const DB: DbConfig = { kind: 'postgres', connectionString: 'postgres://stand-in', queries: [] }
  const QUERY = 'select status from orders where price = {{price}}'

  it('checks what a database query returns, with captured values bound, on every replay', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const db = fakeDatabase()
    const c = controller(db.queries)
    await recordPurchase(c, undefined, DB)
    // a query that fails isn't added; nor is one that uses a value not captured, or one inside quotes
    await expect(c.addQueryCheck({ query: 'select status from nope', expected: 'paid', match: 'equals' })).rejects.toThrow('nope does not exist')
    await expect(c.addQueryCheck({ query: `${QUERY} and id = {{orderId}}`, expected: 'paid', match: 'equals' })).rejects.toThrow(
      '{{orderId}} isn’t a suite variable or a value captured before this step.'
    )
    await expect(c.addQueryCheck({ query: "select status from orders where note like '%{{price}}%'", expected: 'paid', match: 'equals' })).rejects.toThrow(
      'Put {{price}} outside quotes'
    )
    await expect(c.addQueryCheck({ query: 'COMMIT', expected: 'paid', match: 'equals' })).rejects.toThrow('not allowed')
    const check = await c.addQueryCheck({ query: ` ${QUERY} `, expected: ' paid ', match: 'equals' })
    expect(check).toMatchObject({ type: 'query', query: QUERY, expected: 'paid', match: 'equals', result: { ok: true, expected: 'paid', actual: 'paid' } })
    expect(db.seen.at(-1)).toMatchObject({ sql: 'select status from orders where price = $1', params: ['£100.00'] })
    c.removeStep(3) // the page check; the database check is enough here
    expect(() => c.removeStep(1)).toThrow('Step 4 checks {{price}}') // the query uses the capture
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.at(-1)).toEqual({ type: 'query', query: QUERY, expected: 'paid', match: 'equals', at: expect.any(Number) })

    // the price changed: the query follows the captured value
    site.price = '£120.00'
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
    expect(db.seen.at(-1)!.params).toEqual(['£120.00'])

    // the order isn't paid: the replay fails at the database check, and the report shows the query and both values
    db.orders.set('£120.00', 'pending')
    const r = await c.replayTest(result.test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 3, checks: { passed: 0, total: 1 } })
    expect(r.error).toBe('Expected the query to return “paid”, but it returned “pending”.')
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.steps[3]).toMatchObject({ type: 'query', query: QUERY, result: { ok: false, expected: 'paid', actual: 'pending' } })
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Acceptance criteria (0 of 1 met)')
    expect(html).toContain(`The query <code class="sql">${QUERY}</code> returns “paid”`)
    expect(html).toContain('Expected the query to return “paid”, but it returned “pending”')
    expect(html).toContain('<code>{{price}}</code> = “£120.00”, captured at step 2')
    // retried for up to the check's wait, as the app may still be writing the value
    expect(db.seen.filter((s) => s.params[0] === '£120.00').length).toBeGreaterThan(3)

    // no row for the price
    site.price = '£130.00'
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: false, error: 'Expected the query to return “paid”, but it returned no rows.' })
  })

  it('shows what a met database check returned, and blocks a pass while one isn’t met', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const db = fakeDatabase()
    const c = controller(db.queries)
    await recordPurchase(c, undefined, DB)
    await c.addQueryCheck({ query: QUERY, expected: 'pai', match: 'contains' })
    const unmet = await c.addQueryCheck({ query: QUERY, expected: 'refunded', match: 'equals' })
    expect(unmet).toMatchObject({ result: { ok: false, actual: 'paid' } })
    await expect(c.finishRecording({ verdict: 'pass', qaNote: '' })).rejects.toThrow('The database check at step 6 isn’t met.')
    const result = await c.finishRecording({ verdict: 'fail', qaNote: 'Order not refunded' })
    if (result.kind !== 'report') throw new Error('expected a report')
    const html = await readFile(join(dir, 'reports', result.report.id, 'report.html'), 'utf8')
    expect(html).toContain('Acceptance criteria (2 of 3 met)')
    expect(html).toContain('returns a value containing “pai”')
    expect(html).toContain('The query returned “paid”')
    expect(html).toContain('Expected the query to return “refunded”, but it returned “paid”')
  })

  it('refuses a database check when a step is recorded while its query runs, and pausing waits for it', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const db = fakeDatabase()
    const c = controller(db.queries)
    await recordPurchase(c, undefined, DB)
    let release!: () => void
    db.gate = new Promise((r) => (release = r))
    const adding = c.addQueryCheck({ query: QUERY, expected: 'paid', match: 'equals' })
    const settled = adding.catch((err: Error) => err)
    await expect.poll(() => db.seen.length).toBe(1)
    await lastHandle!.page!.click('#total') // recorded as a click while the query runs
    await new Promise((r) => setTimeout(r, 300))
    release()
    expect(await settled).toMatchObject({ message: 'A step was recorded or removed while the query ran. Add the check again.' })

    db.gate = new Promise((r) => (release = r))
    const again = c.addQueryCheck({ query: QUERY, expected: 'paid', match: 'equals' })
    await expect.poll(() => db.seen.length).toBe(2)
    let paused = false
    const pausing = c.pauseRecording().then(() => (paused = true))
    await new Promise((r) => setTimeout(r, 200))
    expect(paused).toBe(false)
    release()
    expect(await again).toMatchObject({ type: 'query', result: { ok: true } })
    await pausing
    await c.cancelRecording()
  })

  it('needs a database connection for a database check', async () => {
    const c = controller()
    await c.startRecording({ name: 'No db', startUrl: site.url + 'shop', browser: 'chrome', capture: { network: false, database: null } })
    await expect(c.addQueryCheck({ query: 'select 1', expected: '1', match: 'equals' })).rejects.toThrow('This recording has no database connection.')
    await c.cancelRecording()
    // a saved test without one fails at the check rather than skipping it
    const test = {
      id: Store.newId(),
      name: 'Db check',
      startUrl: site.url + 'shop',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url + 'shop', at: 1 },
        { type: 'query', query: 'select 1', expected: '1', match: 'equals', at: 2 }
      ] as Step[]
    }
    await store.saveTest(test)
    expect(await c.replayTest(test.id)).toMatchObject({ ok: false, failedStepIndex: 1, error: 'This test has no database connection to run the query on.' })
  })

  it('edits a database check like any other check', () => {
    const base = { name: 'Db', startUrl: site.url, browser: 'chrome' as const }
    const steps = [
      { type: 'navigate', url: site.url, at: 1 },
      { type: 'capture', selector: '#id', name: 'orderId', value: '7', at: 2 },
      { type: 'query', query: ' select status from orders where id = {{orderId}} ', expected: ' paid ', match: 'equals', at: 3, selector: '#x', waitMs: 8000 }
    ] as unknown as Step[]
    expect(validateEdit({ ...base, steps }).steps[2]).toEqual({
      type: 'query',
      query: 'select status from orders where id = {{orderId}}',
      expected: 'paid',
      match: 'equals',
      at: 3,
      waitMs: 8000
    })
    expect(() => validateEdit({ ...base, steps: [steps[0], steps[2], steps[1]] })).toThrow('Step 2 checks {{orderId}}, which isn’t a suite variable or captured before it.')
    // a suite variable needs no capture
    expect(validateEdit({ ...base, steps: [steps[0], steps[2]] }, 'postgres', ['orderId']).steps).toHaveLength(2)
    // a name only in a comment needs no capture; one inside quotes can't be sent
    expect(validateEdit({ ...base, steps: [steps[0], { ...steps[2], query: 'select 1 -- {{orderId}}' } as Step] }).steps).toHaveLength(2)
    expect(() => validateEdit({ ...base, steps: [steps[0], steps[1], { ...steps[2], query: "select '#{{orderId}}'" } as Step] })).toThrow(
      'Step 3: Put {{orderId}} outside quotes'
    )
    // MySQL's # comment
    expect(validateEdit({ ...base, steps: [steps[0], { ...steps[2], query: 'select 1 # {{orderId}}' } as Step] }, 'mysql').steps).toHaveLength(2)
    expect(() => validateEdit({ ...base, steps: [steps[0], { ...steps[2], query: ' ' } as Step] })).toThrow('Step 2: Enter a query.')
    expect(() => validateEdit({ ...base, steps: [steps[0], { ...steps[2], query: 'rollback' } as Step] })).toThrow('Step 2: Transaction control')
    expect(() => validateEdit({ ...base, steps: [steps[0], { ...steps[2], match: 'near' } as unknown as Step] })).toThrow('Step 2: Pick how the value must match.')
  })

  it('rejects checks that refer to values not captured yet', async () => {
    const c = controller()
    await c.startRecording({ name: 'No vars', startUrl: site.url + 'shop', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#price')
    expect(() => c.addStep({ type: 'check', selector: '#price', expected: '{{price}}', match: 'equals', actual: '£100.00' })).toThrow('{{price}}')
    expect(() => c.addStep({ type: 'capture', selector: '#price', name: '1bad', value: '£1' })).toThrow('Name the value')
    // cancelling a pick resolves it with nothing
    const picked = c.pickElement('check')
    await lastHandle!.page!.waitForSelector('[data-retora-pick]', { state: 'attached' })
    c.cancelPick()
    expect(await picked).toBeNull()
    await c.cancelRecording()
  })

  it('records and replays steps, captures and checks inside iframes, cross-site ones included', async () => {
    const c = controller()
    await c.startRecording({ name: 'Pay', startUrl: site.url + 'frames', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    // #card is cross-site, the security code's iframe inside it is cross-site to it (and named afresh on each load),
    // and the tip iframe is on the page's own site
    const card = page.frameLocator('#card')
    const cvc = card.frameLocator('iframe[title="Security code"]')
    const tip = page.frameLocator('iframe[name=tip]')
    await card.locator('select[name=exp]').selectOption('12')
    await clickIn(page, ['#card'], 'input[name=number]')
    await page.keyboard.type('4242424242424242')
    await page.keyboard.press('Enter')
    await card.locator('#status:has-text("Paid")').waitFor()
    await cvc.locator('input').waitFor()
    await clickIn(page, ['#card', 'iframe[title="Security code"]'], 'input')
    await page.keyboard.type('123')
    await clickIn(page, ['#card', 'iframe[title="Security code"]'], '#save')
    await clickIn(page, ['iframe[name=tip]'], '#add')
    await tip.locator('#receipt').setInputFiles({ name: 'receipt.txt', mimeType: 'text/plain', buffer: Buffer.from('thanks') })
    await expect.poll(() => site.payments.length).toBe(4)
    // any frame can call the recorder's binding: only actions are taken from it, and which iframe a step is in is Retora's to say
    const send = (step: object) => (window as unknown as { __retoraRecord(s: string): void }).__retoraRecord(JSON.stringify(step))
    await card.locator('body').evaluate(send, { type: 'query', query: 'DELETE FROM users', expected: '', match: 'contains' })
    await page.evaluate(send, { type: 'click', selector: 'h1', frame: ['#card'], result: { ok: true } })

    // a pick reaches into the iframe, and its rect lands where the element is on the page
    const picked = c.pickElement('check')
    await card.locator('[data-retora-pick]').first().waitFor({ state: 'attached' })
    await clickIn(page, ['#card'], '#status', false)
    const status = await picked
    if (!status) throw new Error('nothing picked')
    expect(status).toMatchObject({ selector: '#status', frame: ['#card'], text: 'Paid with card ending 4242' })
    const box = await boxIn(page, ['#card'], '#status')
    expect(Math.abs(status.rect!.x - box.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(status.rect!.y - box.y)).toBeLessThanOrEqual(1)
    c.addStep({ type: 'capture', selector: status.selector, frame: status.frame, name: 'status', value: status.text, rect: status.rect })
    c.addStep({ type: 'check', selector: status.selector, frame: status.frame, expected: 'ending 4242', match: 'contains', actual: status.text })
    // a check on an element's state reads it in its iframe too
    const visible = { selector: '#status', frame: ['#card'], match: 'visible' as const, expected: '' }
    expect(await c.probeCheck(visible)).toEqual({ ok: true, actual: 'visible' })
    expect(await c.probeCheck({ ...visible, frame: undefined })).toEqual({ ok: false, actual: NOT_FOUND })
    c.addStep({ ...visible, type: 'check', actual: 'visible' })

    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    const steps = result.test.steps
    expect(steps.map((s) => [s.type, 'selector' in s ? s.selector : s.type === 'navigate' ? s.url : '', s.frame])).toEqual([
      ['navigate', site.url + 'frames', undefined],
      ['select', 'select[name="exp"]', ['#card']],
      ['click', 'input[name="number"]', ['#card']],
      ['fill', 'input[name="number"]', ['#card']],
      ['press', 'input[name="number"]', ['#card']],
      ['click', 'input[name="cvc"]', ['#card', 'iframe[title="Security code"]']],
      ['fill', 'input[name="cvc"]', ['#card', 'iframe[title="Security code"]']],
      ['click', '#save', ['#card', 'iframe[title="Security code"]']],
      ['click', '#add', ['iframe[name="tip"]']],
      ['upload', '#receipt', ['iframe[name="tip"]']],
      ['click', 'h1', undefined],
      ['capture', '#status', ['#card']],
      ['check', '#status', ['#card']],
      ['check', '#status', ['#card']]
    ])
    expect(steps[3]).toMatchObject({ value: '4242424242424242' })
    expect(steps[10]).toEqual({ type: 'click', selector: 'h1', at: steps[10].at })
    expect(describeStep(steps[7])).toBe('Click “Save” (#save) in iframe #card › iframe[title="Security code"]')

    // replay clicks where the elements are on the page, through the iframes' borders and padding
    site.payments.length = 0
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true, checks: { passed: 2, total: 2 } })
    expect(site.payments).toEqual(['4242424242424242 exp 12', 'cvc 123', 'tip', 'receipt receipt.txt thanks'])
    // a test with steps in iframes says why it can't be exported
    await expect(c.exportTest(result.test.id, 'node')).rejects.toThrow('Step 2 is inside an iframe')
  })

  it('records and replays steps in an iframe of a popup', async () => {
    site.payments.length = 0
    const c = controller()
    await c.startRecording({ name: 'Pay in a popup', startUrl: site.url + 'pay-popup', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#pay')
    const opened = page.waitForEvent('popup')
    await page.click('#pay')
    const popup = await opened
    await clickIn(popup, ['#card'], 'input[name=number]')
    await popup.keyboard.type('4242424242424242')
    await popup.keyboard.press('Enter')
    await popup.frameLocator('#card').locator('#status:has-text("Paid")').waitFor()
    // the tip iframe is on the page's own site, so the popup's own session reaches it
    await clickIn(popup, ['iframe[name=tip]'], '#add')
    const picked = c.pickElement('check')
    await popup.frameLocator('#card').locator('[data-retora-pick]').first().waitFor({ state: 'attached' })
    await clickIn(popup, ['#card'], '#status', false)
    const status = (await picked)!
    expect(status).toMatchObject({ selector: '#status', frame: ['#card'], tab: 1, text: 'Paid with card ending 4242' })
    c.addStep({ type: 'check', selector: status.selector, frame: status.frame, tab: status.tab, expected: 'ending 4242', match: 'contains', actual: status.text })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => [s.type, s.tab, s.frame])).toEqual([
      ['navigate', undefined, undefined],
      ['click', undefined, undefined],
      ['click', 1, ['#card']],
      ['fill', 1, ['#card']],
      ['press', 1, ['#card']],
      ['click', 1, ['iframe[name="tip"]']],
      ['check', 1, ['#card']]
    ])
    expect(describeStep(result.test.steps[2])).toBe('Tab 2 · Click (input[name="number"]) in iframe #card')
    // with console errors checked, the popup's Runtime is enabled before the replay reaches it: its iframes are still found
    const { id, createdAt: _c, capture: _cap, ...edit } = result.test
    await c.updateTest(id, { ...edit, noConsoleErrors: true })
    expect(await c.replayTest(id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
    expect(site.payments).toEqual(['4242424242424242 exp 01', 'tip', '4242424242424242 exp 01', 'tip'])
  })

  it('replays in an iframe that left the page’s site and came back, and in one drawn at half its size', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      site.payments.length = 0
      await replay(handle.session, [
        { type: 'navigate', url: site.url + 'hop', at: 0 },
        { type: 'click', selector: '#near', at: 0 },
        { type: 'click', selector: '#add', frame: ['#hop'], at: 0 },
        { type: 'click', selector: '#far', at: 0 },
        { type: 'click', selector: '#add', frame: ['#hop'], at: 0 },
        { type: 'navigate', url: site.url + 'scaled', at: 0 },
        { type: 'click', selector: '#b', frame: ['#half'], at: 0 },
        { type: 'click', selector: '#a', frame: ['#half'], at: 0 }
      ])
      expect(site.payments).toEqual(['tip', 'tip', 'b', 'a'])
    } finally {
      await handle.close()
    }
  })

  it('won’t click into a mirrored iframe, counts an element in a hidden iframe as hidden, and passes over generated iframe ids', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const err = await replay(handle.session, [
        { type: 'navigate', url: site.url + 'mirrored', at: 0 },
        { type: 'click', selector: '#a', frame: ['#flip'], at: 0, waitMs: 1000 }
      ]).catch((e) => e)
      expect(err).toMatchObject({ stepIndex: 1, message: expect.stringContaining('its iframe is mirrored, rotated or skewed') })
      const hidden = await replay(handle.session, [
        { type: 'navigate', url: site.url + 'hidden-frame', at: 0 },
        { type: 'check', selector: '#add', frame: ['#gone'], expected: '', match: 'hidden', at: 0 },
        { type: 'check', selector: '#add', frame: ['#gone'], expected: '', match: 'visible', at: 0, waitMs: 500 }
      ]).catch((e) => e)
      expect(hidden).toMatchObject({ stepIndex: 2, message: 'Expected #add in iframe #gone to be visible, but its iframe is hidden.' })
      // two untitled iframes with the same address and ids made afresh on each load
      const page = handle.page!
      await page.setContent('<div id="wrap"><iframe id="f-48213" src="about:blank"></iframe><iframe id="f-90577" src="about:blank"></iframe></div>')
      const selector = await page.evaluate(`(${iframeSelector.toString()})(document.querySelectorAll('iframe')[1], ${locatorKit.toString()})`)
      expect(selector).toBe('#wrap > iframe:nth-of-type(2)')
      // an iframe in a shadow root is found through its host, not taken for the iframe in the page
      await page.goto(site.url + 'shadow')
      await page.waitForFunction(() => document.getElementById('host')!.shadowRoot!.querySelector('iframe'))
      const inShadow = await page.evaluate(
        `(${iframeSelector.toString()})(document.getElementById('host').shadowRoot.querySelector('iframe'), ${locatorKit.toString()})`
      )
      expect(inShadow).toBe(`#host >>> iframe[src^="http://localhost:${new URL(site.url).port}/pair"]`)
      site.payments.length = 0
      await replay(handle.session, [
        { type: 'navigate', url: site.url + 'shadow', at: 0 },
        { type: 'click', selector: '#b', frame: [inShadow as string], at: 0 },
        // rotate: 0deg and translateZ(0) leave an iframe as it was
        { type: 'navigate', url: site.url + 'flat', at: 0 },
        { type: 'click', selector: '#a', frame: ['#layered'], at: 0 }
      ])
      expect(site.payments).toEqual(['b', 'a'])
      // two iframes a step's iframe selector matches: the recorded one can't be told apart, so the step fails
      const twins = await replay(handle.session, [
        { type: 'navigate', url: site.url + 'twins', at: 0 },
        { type: 'click', selector: '#a', frame: ['iframe[title="Card"]'], at: 0, waitMs: 1000 }
      ]).catch((e) => e)
      expect(twins).toMatchObject({ stepIndex: 1, message: expect.stringContaining('matches 2 elements') })
    } finally {
      await handle.close()
    }
  })

  it('scrolls an element inside a cross-site iframe', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      await replay(handle.session, [
        { type: 'navigate', url: site.url + 'scroll-frame', at: 0 },
        { type: 'scroll', selector: '#box', frame: ['#lists'], x: 0, y: 300, at: 0 }
      ])
      const box = handle.page!.frames().find((f) => f.url().endsWith('/scroll-box'))!
      expect(await box.$eval('#box', (e) => e.scrollTop)).toBe(300)
    } finally {
      await handle.close()
    }
  })

  it('picks in an iframe that reloads while picking', async () => {
    const c = controller()
    await c.startRecording({ name: 'Reload', startUrl: site.url + 'frames', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    const tip = page.frameLocator('iframe[name=tip]')
    await tip.locator('#add').waitFor()
    const picked = c.pickElement('check')
    await tip.locator('[data-retora-pick]').first().waitFor({ state: 'attached' })
    // the iframe is on the page's site, so the page can mark its document and reload it
    const tipWindow = (): Window & { old?: boolean } => document.querySelector<HTMLIFrameElement>('iframe[name=tip]')!.contentWindow!
    await page.evaluate(`(${tipWindow})().old = true; (${tipWindow})().location.reload()`)
    await page.waitForFunction(`!(${tipWindow})().old && (${tipWindow})().document.readyState === 'complete'`)
    await tip.locator('[data-retora-pick]').first().waitFor({ state: 'attached' })
    await clickIn(page, ['iframe[name=tip]'], '#add', false)
    expect(await picked).toMatchObject({ selector: '#add', frame: ['iframe[name="tip"]'] })
    await c.cancelRecording()
  })

  it('treats an element in an iframe that isn’t there as missing', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'frames', at: 0 },
        // nothing in an iframe that isn't there shows the text, and an element in it is hidden
        { type: 'check', selector: '#status', frame: ['#gone'], expected: 'Paid', match: 'excludes', at: 0 },
        { type: 'check', selector: '#status', frame: ['#card', '#gone'], expected: '', match: 'hidden', at: 0 },
        { type: 'check', selector: '#status', frame: ['#card', '#gone'], expected: '0', match: 'count', at: 0 },
        // the card's status is in the page, though hidden until paying
        { type: 'check', selector: '#status', frame: ['#card'], expected: '', match: 'hidden', at: 0 },
        { type: 'click', selector: '#save', frame: ['#card', '#gone'], at: 0, waitMs: 1000 }
      ]
      const err = await replay(handle.session, steps).catch((e) => e)
      expect(err).toBeInstanceOf(StepError)
      expect(err).toMatchObject({ stepIndex: 5, message: 'Element not found or not clickable: #save in iframe #card › #gone' })
    } finally {
      await handle.close()
    }
  })

  it('clicks in a cross-site iframe that loads only when seen, far down the page, once nothing covers it', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      site.payments.length = 0
      const started = Date.now()
      await replay(handle.session, [
        { type: 'navigate', url: site.url + 'covered', at: 0 },
        { type: 'click', selector: '#add', frame: ['#late'], at: 0 }
      ])
      expect(site.payments).toEqual(['tip'])
      expect(Date.now() - started).toBeGreaterThanOrEqual(1500) // it waited for the cover to go
    } finally {
      await handle.close()
    }
  })

  it('records where the browser’s own controls go, but not a navigation the user stopped', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const recorder = new Recorder(handle.session)
      await recorder.start(site.url + 'shop')
      const page = handle.page!
      await page.waitForSelector('#price')
      // a toolbar navigation stopped before it landed doesn't make the next page the user's
      recorder.userNavigated('go')
      recorder.userNavigated('stop')
      await page.click('#buy')
      await page.waitForSelector('#total')
      // going back straight after an action, to the page the first step went to, is a step
      recorder.userNavigated('go')
      await page.goBack()
      await page.waitForSelector('#price')
      await expect.poll(() => recorder.steps.length).toBe(3)
      expect(recorder.steps.map((s) => (s.type === 'navigate' ? s.url : s.type))).toEqual([site.url + 'shop', 'click', site.url + 'shop'])
    } finally {
      await handle.close()
    }
  })

  it('records the hovers that open a menu before a click in it, and replays them', async () => {
    site.picks.length = 0
    const c = controller()
    await c.startRecording({ name: 'Menu', startUrl: site.url + 'menu', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#products')
    // Wandering over the menus, then clicking something that was showing all along, adds no hover.
    await page.hover('#products')
    await page.hover('#mugs')
    await page.hover('#account')
    await page.waitForSelector('#account-menu button', { state: 'visible' })
    await page.click('[data-pick=Help]')
    // A CSS menu with a submenu, used straight after typing: the field's fill is sent as the click blurs it.
    await page.fill('#q', 'mug')
    await page.hover('#products')
    await page.hover('#mugs')
    await page.click('[data-pick="Blue mug"]')
    // A menu that opens a moment after the pointer arrives.
    await page.hover('#account')
    await page.click('[data-pick="Sign out"]')
    // A menu built on pointerenter.
    await page.hover('#tools')
    await page.click('[data-pick=Export]')
    // Content that a click opens isn't put down to where the pointer happens to be when it shows.
    await page.click('#open-cart')
    await page.hover('[data-pick=Help]')
    await page.mouse.move(20, 500) // the app's empty space
    expect(await page.evaluate(() => document.elementFromPoint(20, 500)?.id)).toBe('app')
    await page.click('[data-pick=Checkout]')
    // Hovering after the last click adds nothing.
    await page.hover('#products')
    await page.mouse.move(5, 400)
    await expect.poll(() => site.picks).toEqual(['Help', 'Blue mug', 'Sign out', 'Export', 'Checkout'])
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => [s.type, 'text' in s ? s.text : '-'])).toEqual([
      ['navigate', '-'],
      ['click', 'Help'],
      ['fill', '-'],
      ['hover', 'Products'],
      ['hover', 'Mugs'],
      ['click', 'Blue mug'],
      ['hover', 'Account'],
      ['click', 'Sign out'],
      ['hover', 'Tools'],
      ['click', 'Export'],
      ['click', 'Open cart'],
      ['click', 'Checkout']
    ])
    expect(result.test.steps.filter((s) => s.type === 'hover').map((s) => 'selector' in s && s.selector)).toEqual(['#products', '#mugs', '#account', '#tools'])

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    await expect.poll(() => site.picks).toEqual(['Help', 'Blue mug', 'Sign out', 'Export', 'Checkout', 'Help', 'Blue mug', 'Sign out', 'Export', 'Checkout'])
  })

  it('records hovers for menus of other shapes: plain boxes, group panels, collapsed and parked menus, a scrolled menu', async () => {
    site.picks.length = 0
    const c = controller()
    await c.startRecording({ name: 'Menus', startUrl: site.url + 'menus', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#shop')
    // A plain box that renders its menu of plain boxes (with click listeners) into the page.
    await page.hover('#shop')
    await page.click('#pop div:first-child')
    // A panel CSS shows on its group's hover, crossed on the way to its entry: the panel isn't taken for the trigger.
    await page.hover('.group span')
    const panel = (await page.locator('.group .panel').boundingBox())!
    await page.mouse.move(panel.x + 4, panel.y + 4)
    await page.click('[data-pick=Alice]')
    // A drawer collapsed to no height, and a menu parked off the page, until hovered.
    await page.hover('#more')
    await page.click('[data-pick=Settings]')
    await page.hover('#parked')
    await page.click('[data-pick=Flown]')
    // Typing, then scrolling in a menu and choosing from it: the field's fill comes first, then the hover that opens
    // the menu, then the scroll in it.
    await page.fill('#q', 'x')
    await page.hover('#long')
    const list = (await page.locator('#long .list').boundingBox())!
    await page.mouse.move(list.x + 20, list.y + 20)
    await page.mouse.wheel(0, 150)
    await expect.poll(() => page.evaluate(() => document.querySelector('#long .list')!.scrollTop)).toBeGreaterThan(100)
    await page.click('[data-pick="Item 7"]')
    // A disabled button's flyout, a fixed drawer parked past the window's edge, and a narrow trigger in a wide list
    // item: the hover is over what was entered, not the list item, whose middle is elsewhere.
    await page.hover('#locked')
    await page.click('[data-pick=Why]')
    await page.hover('#drawer-btn')
    await page.click('[data-pick=Drawn]')
    await page.hover('#narrow')
    await page.click('[data-pick=Thin]')
    // Wheeling a panel and going straight to a menu: the hover counts, though the panel was still scrolling.
    await page.hover('#side')
    await page.mouse.wheel(0, 100)
    await page.hover('#more')
    await page.click('[data-pick=Settings]')
    // A caret in a wide button opens its menu: the replay hovers where the pointer was, not the button's middle.
    await page.hover('#caret')
    await page.click('[data-pick="Caret item"]')
    // A menu clipped to nothing until hovered.
    await page.hover('#clipwrap')
    await page.click('[data-pick=Clipped]')
    const picked = ['Apples', 'Alice', 'Settings', 'Flown', 'Item 7', 'Why', 'Drawn', 'Thin', 'Settings', 'Caret item', 'Clipped']
    await expect.poll(() => site.picks).toEqual(picked)
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => [s.type, 'text' in s ? s.text : '-'])).toEqual([
      ['navigate', '-'],
      ['hover', 'Shop'],
      ['click', 'Apples'],
      ['hover', 'Team'],
      ['click', 'Alice'],
      ['hover', 'More'],
      ['click', 'Settings'],
      ['hover', 'Parked'],
      ['click', 'Flown'],
      ['fill', '-'],
      ['hover', 'Long'],
      ['scroll', '-'],
      ['click', 'Item 7'],
      ['hover', 'Locked'],
      ['click', 'Why'],
      ['hover', 'Drawer'],
      ['click', 'Drawn'],
      ['hover', 'Narrow'],
      ['click', 'Thin'],
      ['scroll', '-'],
      ['hover', 'More'],
      ['click', 'Settings'],
      ['hover', 'Options'],
      ['click', 'Caret item'],
      ['hover', 'Clip'],
      ['click', 'Clipped']
    ])
    const caret = result.test.steps.find((s) => s.type === 'hover' && s.text === 'Options')
    expect(caret).toMatchObject({ selector: '#caretbtn', point: { x: expect.any(Number), y: expect.any(Number) } })
    expect(caret?.type === 'hover' && caret.point!.x).toBeGreaterThan(0.8)
    expect(result.test.steps.filter((s) => s.type === 'hover').map((s) => 'selector' in s && s.selector)).toContain('#narrow')

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    await expect.poll(() => site.picks).toEqual([...picked, ...picked])
  })

  it('records each level of a hover menu on a page where watching what shows is slow', async () => {
    site.picks.length = 0
    const c = controller()
    await c.startRecording({ name: 'Heavy menu', startUrl: site.url + 'menu-heavy', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#products')
    // Give the recorder a full sample of the big page to learn it's slow.
    await page.mouse.move(5, 300)
    await page.waitForTimeout(700)
    await page.hover('#products')
    await page.hover('#mugs')
    await page.click('[data-pick="Blue mug"]')
    await expect.poll(() => site.picks).toEqual(['Blue mug'])
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => [s.type, 'text' in s ? s.text : '-'])).toEqual([
      ['navigate', '-'],
      ['hover', 'Products'],
      ['hover', 'Mugs'],
      ['click', 'Blue mug']
    ])
  })

  it('can’t reach a hover menu’s item without hovering first', async () => {
    const test = {
      id: Store.newId(),
      name: 'Menu without hovers',
      startUrl: site.url + 'menu',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + 'menu', at: 0 },
        { type: 'click' as const, selector: '[data-pick="Blue mug"]', at: 0 }
      ]
    }
    await store.saveTest(test)
    expect(await controller().replayTest(test.id)).toMatchObject({ ok: false, failedStepIndex: 1 })
  })

  it('removes the last step, such as a click made by mistake', async () => {
    const c = controller()
    await c.startRecording({ name: 'Oops', startUrl: site.url + 'shop', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#price')
    await page.click('h1') // a stray click
    await page.click('#buy')
    await page.waitForSelector('#total:has-text("Total")')
    expect(() => c.removeStep(1)).toThrow('Only the last step')
    expect(() => c.removeStep(0)).toThrow('can’t be removed') // the start URL
    c.removeStep(2)
    c.removeStep(1)
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s) => s.type)).toEqual(['navigate'])
  })

  it('checks the whole page for text that must not appear, even when it arrives late', async () => {
    site.loginBroken = false
    const c = controller()
    await c.startRecording({ name: 'Log in', startUrl: site.url + 'login', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#login')
    await page.fill('input[name=email]', 'ada@example.com')
    await page.fill('input[name=password]', 'hunter2')
    await page.click('button[type=submit]')
    await page.waitForSelector('#welcome')
    const whole = await c.pageText()
    expect(whole).toEqual({ selector: 'body', text: 'Welcome back' })
    const check = c.addStep({ type: 'check', selector: whole.selector, expected: 'Wrong email or password', match: 'excludes', actual: whole.text })
    expect(check).toMatchObject({ result: { ok: true } })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.at(-1)).toMatchObject({ type: 'check', selector: 'body', match: 'excludes' })

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    // The error shows up 400 ms after the click settles; a check that only looked once would miss it.
    site.loginBroken = true
    const r = await c.replayTest(result.test.id)
    site.loginBroken = false
    expect(r).toMatchObject({ ok: false, failedStepIndex: result.test.steps.length - 1 })
    expect(r.error).toBe('Expected the page not to show “Wrong email or password”, but it showed “Sign in Sign in Wrong email or password”.')
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('the page doesn’t show “Wrong email or password”')
    expect(html).toContain('Must not show “Wrong email or password”, but the page showed “Sign in Sign in Wrong email or password”')
  })

  it('checks that a request returned a status, picked from what the page made or written by hand', async () => {
    site.loginBroken = false
    const c = controller()
    await c.startRecording({ name: 'Log in by API', startUrl: site.url + 'login', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#login')
    await page.fill('input[name=email]', 'ada@example.com')
    await page.fill('input[name=password]', 'hunter2')
    await page.click('button[type=submit]')
    await page.waitForSelector('#welcome')
    // the requests since the click, with network capture off, to pick from
    const recent = await c.recentRequests()
    expect(recent.pageUrl).toBe(site.url + 'account')
    const login = recent.requests.find((r) => r.url.endsWith('/api/login'))
    expect(login).toEqual({ method: 'POST', url: site.url + 'api/login', status: 200, pageOrFetch: true })
    expect(recent.requests.map((r) => r.url)).toContain(site.url + 'account')
    expect(recent.afterStep).toBe(c['active']!.recorder.steps.length)
    // a request made while paused isn't one a replay repeats, so it doesn't count
    await c.pauseRecording()
    await page.evaluate(() => fetch('/api/stock'))
    await c.resumeRecording()
    expect((await c.recentRequests()).requests.map((r) => r.url)).not.toContain(site.url + 'api/stock')
    const paused = await c.addRequestCheck({ method: 'GET', url: '/api/stock', status: 200 })
    expect(paused).toMatchObject({ result: { ok: false } })
    expect(paused).not.toHaveProperty('result.request')
    c.removeStep(c['active']!.recorder.steps.length - 1)

    const picked = await c.addRequestCheck({ method: 'POST', url: '/api/login', status: 200 })
    expect(picked).toMatchObject({ type: 'request', result: { ok: true, request: { method: 'POST', url: site.url + 'api/login', status: 200 } } })
    // written by hand, and not met: the account page wasn't a POST
    const byHand = await c.addRequestCheck({ method: 'post', url: '/account', status: 200 })
    expect(byHand).toMatchObject({ method: 'POST', result: { ok: false } })
    await expect(c.addRequestCheck({ method: 'POST', url: '/x', status: 99 })).rejects.toThrow('status from 100 to 599')
    await expect(c.addRequestCheck({ method: 'POST', url: 'api/x', status: 200 })).rejects.toThrow('Start the URL with /')
    c.removeStep(c['active']!.recorder.steps.length - 1)
    // a step recorded while the check waits for a request under way would move the check after it
    const steps = c['active']!.recorder.steps.length
    await page.evaluate(() => void fetch('/api/login', { method: 'POST' }))
    const during = c.addRequestCheck({ method: 'POST', url: '/api/login', status: 201 })
    await page.click('#welcome')
    await expect(during).rejects.toThrow('A step was recorded while the check waited for its request.')
    expect(c['active']!.recorder.steps).toHaveLength(steps + 1)
    c.removeStep(steps)
    // a request's address can carry a typed password; the check keeps it masked, as a failed run's note quotes it
    await page.evaluate(() => fetch('/api/stock?pw=hunter2'))
    const masked = await c.addRequestCheck({ method: 'GET', url: '/api/stock?pw=*', status: 201 })
    expect(masked).toMatchObject({ result: { ok: false, request: { url: `${site.url}api/stock?pw=••••••`, status: 200 } } })
    c.removeStep(steps)
    // pausing, as judging does, lets a check waiting for its request finish first
    site.loginBroken = true
    await page.evaluate(() => void fetch('/api/login', { method: 'POST' }))
    const waiting = c.addRequestCheck({ method: 'POST', url: '/api/login', status: 401 })
    await c.pauseRecording()
    site.loginBroken = false
    expect(await waiting).toMatchObject({ type: 'request', result: { ok: true, request: { status: 401 } } })
    await c.resumeRecording()
    c.removeStep(steps)
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.at(-1)).toEqual({ type: 'request', method: 'POST', url: '/api/login', status: 200, at: expect.any(Number) })

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    site.loginBroken = true
    const r = await c.replayTest(result.test.id)
    site.loginBroken = false
    expect(r).toMatchObject({ ok: false, failedStepIndex: result.test.steps.length - 1, checks: { passed: 0, total: 1 } })
    expect(r.error).toBe(`Expected 200, but POST ${site.url}api/login returned 401.`)
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.steps.at(-1).result).toEqual({ ok: false, request: { method: 'POST', url: site.url + 'api/login', status: 401 } })
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Acceptance criteria (0 of 1 met)')
    expect(html).toContain('POST /api/login returned 200')
    expect(html).toContain(`Expected 200, but POST ${site.url}api/login returned 401`)
  })

  it('checks an element’s visibility, enabled state, attribute and count, waiting for the page', async () => {
    const c = controller()
    await c.startRecording({ name: 'Basket', startUrl: site.url + 'state', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#toast', { state: 'visible' })
    const picked = await pick(c, 'check', '#next')
    expect(picked.attributes).toEqual({ id: 'next', href: '/page/2', title: 'Next  sales' })
    // Whitespace collapses as in text checks, and nothing else changes: an “s” is kept.
    expect(await c.probeCheck({ selector: '#next', match: 'attribute', attribute: 'title', expected: 'Next sales' })).toEqual({ ok: true, actual: 'Next sales' })
    // judged as addStep saves it: 03 is 3
    expect(await c.probeCheck({ selector: '.item', match: 'count', expected: '03' })).toEqual({ ok: true, actual: '3' })
    const checks = [
      { selector: '#toast', match: 'visible', expected: '' },
      { selector: '#spinner', match: 'hidden', expected: '' },
      { selector: '#save', match: 'enabled', expected: '' },
      { selector: '#next', match: 'attribute', attribute: 'href', expected: '/page/2' },
      { selector: '.item', match: 'count', expected: '3' }
    ] as const
    for (const check of checks) {
      const now = await c.probeCheck(check)
      expect(now.ok).toBe(true)
      c.addStep({ type: 'check', ...check, actual: now.actual })
    }
    // judged against what the page showed: the button is enabled now, so a disabled check isn't met
    const disabled = await c.probeCheck({ selector: '#save', match: 'disabled', expected: '' })
    expect(disabled).toEqual({ ok: false, actual: 'enabled' })
    expect(c.addStep({ type: 'check', selector: '#save', match: 'disabled', expected: '', actual: disabled.actual })).toMatchObject({
      result: { ok: false, expected: '', actual: 'enabled' }
    })
    c.removeStep(6)
    expect(() => c.addStep({ type: 'check', selector: '.item', match: 'count', expected: 'three', actual: '3' })).toThrow('whole number')
    expect(() => c.addStep({ type: 'check', selector: '#next', match: 'attribute', expected: 'x', actual: '' })).toThrow('Name the attribute')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.slice(1).map(({ at, ...s }: Step) => s)).toEqual(checks.map((ch) => ({ type: 'check', ...ch })))

    // On replay the page starts unsettled (button disabled, spinner showing, two items); each check waits for it.
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 5, total: 5 } })

    const edit = { name: 'Basket', startUrl: site.url + 'state', browser: 'chrome' as const, steps: result.test.steps }
    await expect(
      c.updateTest(result.test.id, { ...edit, steps: edit.steps.map((s, i) => (i === 5 ? { ...s, expected: 'lots' } : s)) })
    ).rejects.toThrow('Step 6: enter how many elements')
    await c.updateTest(result.test.id, { ...edit, steps: edit.steps.map((s, i) => (i === 4 ? { ...s, expected: '/page/3' } : s)) })
    const r = await c.replayTest(result.test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 4, checks: { passed: 3, total: 5 } })
    expect(r.error).toBe('Expected #next to have href “/page/3”, but it was “/page/2”.')
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('#next has href “/page/3”')
    expect(html).toContain('Expected href “/page/3”, it was “/page/2”')
    expect(html).toContain('#toast is visible')
    expect(html).toContain('.item matches 3 elements')

    // a count that never comes, and an element that never goes
    const steps = [
      edit.steps[0],
      { type: 'check', selector: '.item', match: 'count', expected: '4', at: 0 },
      { type: 'check', selector: '#toast', match: 'hidden', expected: '', at: 0 }
    ] as Step[]
    await c.updateTest(result.test.id, { ...edit, steps })
    expect((await c.replayTest(result.test.id)).error).toBe('Expected .item to match 4 elements, but it matched 3.')
    await c.updateTest(result.test.id, { ...edit, steps: [steps[0], steps[2]] })
    expect((await c.replayTest(result.test.id)).error).toBe('Expected #toast to be hidden, but it was visible.')

    // A renamed element is found by its backup. A count is of what its selector matches, so it keeps no backups.
    const save = { kind: 'testid', attr: 'data-qa', value: 'save' } as const
    const toast = { kind: 'testid', attr: 'data-qa', value: 'toast' } as const
    const renamed = await c.updateTest(result.test.id, {
      ...edit,
      steps: [
        steps[0],
        { type: 'check', selector: '#save-old', match: 'enabled', expected: '', fallbacks: [save], at: 0 },
        { type: 'check', selector: '.item', match: 'count', expected: '3', fallbacks: [save], at: 0 }
      ] as Step[]
    })
    expect(renamed.steps[2]).not.toHaveProperty('fallbacks')
    expect(await c.replayTest(result.test.id)).toEqual({
      ok: true,
      checks: { passed: 2, total: 2 },
      foundBy: [{ stepIndex: 1, locator: save, selector: '[data-qa="save"]' }]
    })
    // A hidden check looks for its element by its backups too, so a renamed element that shows still fails it.
    await c.updateTest(result.test.id, {
      ...edit,
      steps: [steps[0], { type: 'check', selector: '#toast-old', match: 'hidden', expected: '', fallbacks: [toast], at: 0 }] as Step[]
    })
    expect((await c.replayTest(result.test.id)).error).toBe('Expected #toast-old to be hidden, but it was visible.')
    // The URL has no state to check.
    await expect(
      c.updateTest(result.test.id, { ...edit, steps: [steps[0], { type: 'check', selector: '@url', match: 'visible', expected: '', at: 0 }] as Step[] })
    ).rejects.toThrow('Step 2: the URL has no state to check')
  })

  it('pauses and resumes recording, and replays headless unless watched', async () => {
    const launches: { headless: boolean }[] = []
    const c = new Controller(
      store,
      async (_kind, opts) => {
        launches.push(opts)
        return (lastHandle = await launchExternal('chrome', { headless: true }))
      },
      () => undefined
    )
    await c.startRecording({ name: 'Paused order', startUrl: site.url, browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#order')
    await page.click('input[name=customer]')
    await page.keyboard.type('Ada')
    await c.pauseRecording()
    // typing so far is kept; what happens while paused isn't
    await page.keyboard.type(' Lovelace')
    await page.selectOption('select[name=size]', 'l')
    await page.click('.ping')
    await expect(c.pickElement('check')).rejects.toThrow('Resume recording')
    expect(await c.resumeRecording()).toBeUndefined() // still on the same page
    await page.click('button[type=submit]')
    await page.waitForSelector('#done')
    // moving to another page while paused adds a step there, so a replay follows
    await c.pauseRecording()
    await page.goto(site.url + 'shop')
    expect(await c.resumeRecording()).toMatchObject({ type: 'navigate', url: site.url + 'shop' })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(({ at, ...s }: Step) => s)).toEqual([
      { type: 'navigate', url: site.url },
      { type: 'click', selector: 'input[name="customer"]', fallbacks: NAME_FIELD },
      { type: 'fill', selector: 'input[name="customer"]', value: 'Ada', fallbacks: NAME_FIELD },
      { type: 'click', selector: '#order > div > button:nth-of-type(2)', text: 'Place order', fallbacks: buttonNamed('Place order') },
      { type: 'navigate', url: site.url + 'shop' }
    ])
    expect(site.orders.at(-1)).toBe('customer=Ada+Lovelace&pin=&size=l')

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    expect(site.orders.at(-1)).toBe('customer=Ada&pin=&size=s')
    expect(await c.replayTest(result.test.id, { visible: true })).toEqual({ ok: true })
    // recording shows the browser; replays run headless unless watched, and dismiss dialogs no one answers
    expect(launches).toEqual([{ headless: false }, { headless: true, replay: true }, { headless: false, replay: true }])
  })

  it('refuses a pick asked for while pausing', async () => {
    const c = controller()
    await c.startRecording({ name: 'Pick while pausing', startUrl: site.url, browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#order')
    const pausing = c.pauseRecording()
    const picked = c.pickElement('capture').then(
      () => 'pick went ahead',
      (e: Error) => e.message
    )
    await pausing
    const outcome = await Promise.race([picked, new Promise((r) => setTimeout(() => r('pick went ahead'), 1000))])
    expect(outcome).toMatch('Resume recording')
    await c.cancelRecording()
  })

  it('edits a saved test and replays the edited steps', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const c = controller()
    const test = {
      id: Store.newId(),
      name: 'Order',
      startUrl: site.url,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url, at: 1 },
        { type: 'fill', selector: 'input[name="customer"]', value: 'Ada', at: 2 },
        { type: 'click', selector: 'button[type=submit]', text: 'Place order', at: 3 },
        { type: 'navigate', url: site.url + 'shop', at: 4 },
        { type: 'capture', selector: '#price', name: 'price', value: '£100.00', at: 5 },
        { type: 'click', selector: '#buy', at: 6 },
        { type: 'check', selector: '#total', expected: 'Total: {{price}}', match: 'contains', at: 7 }
      ] as Step[]
    }
    await store.saveTest(test)
    const steps = test.steps.map((s) => ({ ...s }))
    const fill = steps[1] as Extract<Step, { type: 'fill' }>
    fill.value = 'Grace'
    const updated = await c.updateTest(test.id, {
      name: '  Order as Grace ',
      startUrl: site.url.replace('http://', ''),
      browser: 'chrome',
      // fields from the renderer that a step type doesn't have are dropped
      steps: steps.map((s, i) => (i === 6 ? { ...s, result: { ok: true, expected: '', actual: '' }, rect: { x: 0, y: 0, width: 1, height: 1, vw: 1, vh: 1 } } : s))
    })
    expect(updated).toMatchObject({ id: test.id, name: 'Order as Grace', startUrl: site.url, createdAt: test.createdAt })
    expect(updated.steps[6]).toEqual({ type: 'check', selector: '#total', expected: 'Total: {{price}}', match: 'contains', at: 7 })
    expect(await store.getTest(test.id)).toEqual(updated)
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
    expect(site.orders.at(-1)).toBe('customer=Grace&pin=&size=s')

    const edit = { name: 'Order', startUrl: site.url, browser: 'chrome' as const, steps: updated.steps }
    // a check can't come before the capture it uses
    const swapped = [...updated.steps]
    ;[swapped[4], swapped[6]] = [swapped[6], swapped[4]]
    await expect(c.updateTest(test.id, { ...edit, steps: swapped })).rejects.toThrow('Step 5 checks {{price}}, which isn’t a suite variable or captured before it.')
    await expect(c.updateTest(test.id, { ...edit, steps: updated.steps.slice(1) })).rejects.toThrow('first step')
    await expect(c.updateTest(test.id, { ...edit, name: ' ' })).rejects.toThrow('name')
    expect((await store.getTest(test.id)).replays?.at(-1)).toMatchObject({ ok: true })
    await expect(
      c.updateTest(test.id, { ...edit, steps: updated.steps.map((s, i) => (i === 5 ? { ...s, selector: ' ' } : s)) })
    ).rejects.toThrow('Step 6 needs a selector.')

    // an edited check that the page doesn't meet fails the replay
    await c.updateTest(test.id, { ...edit, steps: updated.steps.map((s, i) => (i === 6 ? { ...s, expected: 'Total: {{price}} incl. delivery' } : s)) })
    expect((await store.getTest(test.id)).replays).toBeUndefined() // they were of the old steps
    expect(await c.replayTest(test.id)).toMatchObject({ ok: false, failedStepIndex: 6 })
  })

  it('waits as long as a step says for its element', async () => {
    const c = controller()
    const test = {
      id: Store.newId(),
      name: 'Slow button',
      startUrl: site.url + 'slow',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url + 'slow', at: 0 },
        { type: 'click', selector: '#go', at: 0 }
      ] as Step[]
    }
    await store.saveTest(test)
    const edit = { name: test.name, startUrl: test.startUrl, browser: test.browser }
    const waiting = (waitMs: unknown): Step[] => test.steps.map((s, i) => (i === 1 ? ({ ...s, waitMs } as Step) : s))

    // The button turns clickable 800 ms after the page loads: a tenth of a second gives up first.
    const short = await c.updateTest(test.id, { ...edit, steps: waiting(100) })
    expect(short.steps[1]).toEqual({ type: 'click', selector: '#go', at: 0, waitMs: 100 })
    const r = await c.replayTest(test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 1 })
    expect(r.error).toContain('Element not found or not clickable: #go')

    await c.updateTest(test.id, { ...edit, steps: waiting(30_000) })
    const started = Date.now()
    expect(await c.replayTest(test.id)).toEqual({ ok: true })
    expect(Date.now() - started).toBeLessThan(15_000) // a step stops waiting once its element is ready

    for (const bad of [0, -1, 600_001, 'soon']) {
      await expect(c.updateTest(test.id, { ...edit, steps: waiting(bad) })).rejects.toThrow(
        'Step 2: wait more than 0 and at most 600 seconds, or leave it empty for the default.'
      )
    }
    // Emptied in the editor: back to the default.
    expect((await c.updateTest(test.id, { ...edit, steps: waiting(undefined) })).steps[1]).not.toHaveProperty('waitMs')
  })

  it('runs headless replays side by side, each in its own browser, but a watched one alone', async () => {
    const browsers = new Set<BrowserHandle>()
    let open = 0
    let mostOpen = 0
    const progress: { testId: string; index: number }[] = []
    const c = new Controller(
      store,
      async () => {
        const h = await launchExternal('chrome', { headless: true })
        browsers.add(h)
        mostOpen = Math.max(mostOpen, ++open)
        return { ...h, close: async () => (open--, h.close()) }
      },
      (channel, payload) => {
        if (channel === 'replay:progress') progress.push(payload as { testId: string; index: number })
      }
    )
    const make = (name: string, steps: Step[]) => ({
      id: Store.newId(),
      name,
      startUrl: site.url,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps
    })
    const passes = [1, 2, 3].map((n) =>
      make(`Order ${n}`, [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'click', selector: 'button[type=submit]', at: 0 },
        { type: 'check', selector: '#done', expected: 'Thanks', match: 'equals', at: 0 }
      ])
    )
    const broken = make('Broken', [
      { type: 'navigate', url: site.url, at: 0 },
      { type: 'click', selector: '#does-not-exist', at: 0 }
    ])
    for (const t of [...passes, broken]) await store.saveTest(t)

    const running = Promise.all([...passes, broken].map((t) => c.replayTest(t.id)))
    // a watched replay waits for the others
    await expect(c.replayTest(passes[0].id, { visible: true })).rejects.toThrow('A replay is already running.')
    const results = await running
    expect(mostOpen).toBeGreaterThan(1)
    expect(browsers.size).toBe(4)
    // each test's progress is told apart by its id
    for (const t of [...passes, broken])
      expect(progress.filter((p) => p.testId === t.id).map((p) => p.index)).toEqual(t.steps.map((_, i) => i))
    // the same results and reports as one at a time
    expect(results.slice(0, 3)).toEqual([1, 2, 3].map(() => ({ ok: true, checks: { passed: 1, total: 1 } })))
    expect(results[3]).toMatchObject({ ok: false, failedStepIndex: 1, reportId: expect.any(String) })
    const report = JSON.parse(await readFile(join(dir, 'reports', results[3].reportId!, 'report.json'), 'utf8'))
    expect(report).toMatchObject({ testId: broken.id, source: 'replay', failedStepIndex: 1 })
    for (const t of passes) expect((await store.getTest(t.id)).replays?.at(-1)).toMatchObject({ ok: true })
    expect((await store.getTest(broken.id)).replays?.at(-1)).toMatchObject({ ok: false, reportId: results[3].reportId })
    expect(open).toBe(0)
    // once they're done, one can be watched, and nothing else runs alongside it
    const watched = c.replayTest(passes[0].id, { visible: true })
    await expect(c.replayTest(passes[1].id)).rejects.toThrow('A replay is already running.')
    expect(await watched).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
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

  it('checks the page’s URL, with captured values, on the recorded site and against an environment', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const c = controller()
    await c.startRecording({ name: 'URL check', startUrl: site.url + 'shop', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#price')
    await page.click('#buy')
    await page.waitForSelector('#total:has-text("Total")')
    const url = await c.pageUrl()
    expect(url).toEqual({ selector: '@url', text: site.url + 'checkout' })
    // a path is compared with the URL without its origin, so it can be exact on any environment
    expect(c.addStep({ type: 'check', selector: url.selector, expected: '/checkout', match: 'equals', actual: url.text })).toMatchObject({
      result: { ok: true, expected: '/checkout', actual: '/checkout' }
    })
    expect(c.addStep({ type: 'check', selector: url.selector, expected: site.url + 'shop', match: 'equals', actual: url.text })).toMatchObject({
      result: { ok: false }
    })
    c.removeStep(3)
    c.addStep({ type: 'check', selector: url.selector, expected: site.url + 'checkout', match: 'equals', actual: url.text })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.slice(2).map(({ at, ...s }: Step) => s)).toEqual([
      { type: 'check', selector: '@url', expected: '/checkout', match: 'equals' },
      { type: 'check', selector: '@url', expected: site.url + 'checkout', match: 'equals' }
    ])
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 2, total: 2 } })

    // Against an environment the full URL is expected at the environment's address.
    const staging = await startFixture()
    try {
      const suite = await store.createSuite('URL checks')
      const env = await store.createEnvironment(suite.id, { name: 'Staging', baseUrl: staging.url })
      const test = { ...result.test, id: Store.newId(), suiteId: suite.id, groupId: undefined }
      await store.saveTest(test)
      expect(await c.replayTest(test.id, { environmentId: env.id })).toEqual({ ok: true, checks: { passed: 2, total: 2 } })
    } finally {
      await staging.close()
    }

    // A captured value in the URL, compared decoded; a wrong URL fails with both.
    const hash = {
      ...result.test,
      id: Store.newId(),
      steps: [
        { type: 'navigate', url: site.url + 'shop', at: 0 },
        { type: 'capture', selector: '#price', name: 'price', value: '', at: 0 },
        { type: 'navigate', url: site.url + 'shop#' + encodeURIComponent('£100.00'), at: 0 },
        { type: 'check', selector: '@url', expected: '/shop#{{price}}', match: 'contains', at: 0 },
        { type: 'check', selector: '@url', expected: '/orders', match: 'contains', at: 0 }
      ] satisfies Step[]
    }
    await store.saveTest(hash)
    const r = await c.replayTest(hash.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 4, checks: { passed: 1, total: 2 } })
    expect(r.error).toBe(`Expected the URL to contain “/orders”, but it was “/shop#£100.00”.`)
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Acceptance criteria (1 of 2 met)')
    expect(html).toContain('the URL contains “/shop#{{price}}”')
    expect(html).toContain('The URL contains “/shop#£100.00”')
  })

  it('records typing before a URL check', async () => {
    const c = controller()
    await c.startRecording({ name: 'URL after typing', startUrl: site.url, browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#order')
    await page.type('input[name=customer]', 'Ada')
    const url = await c.pageUrl()
    c.addStep({ type: 'check', selector: url.selector, expected: '/', match: 'equals', actual: url.text })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map((s: Step) => s.type)).toEqual(['navigate', 'fill', 'check'])
  })

  it('finds an element by a backup locator when its id and class change', async () => {
    site.search = 'recorded'
    const c = controller()
    await c.startRecording({ name: 'Search', startUrl: site.url + 'search', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#q-a')
    await page.click('#q-a')
    await page.keyboard.type('eggs')
    await page.selectOption('#sort-a', 'price')
    await page.press('#q-a', 'Enter')
    await page.waitForSelector('#out-a:has-text("Found")')
    await page.click('#go-a')
    const count = await pick(c, 'capture', '#count-a')
    c.addStep({ type: 'capture', selector: count.selector, name: 'count', value: count.text, fallbacks: count.fallbacks })
    const out = await pick(c, 'check', '#out-a')
    c.addStep({ type: 'check', selector: out.selector, expected: 'Found {{count}} for eggs by price', match: 'equals', actual: out.text, fallbacks: out.fallbacks })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('not saved')
    const field = { kind: 'role', role: 'textbox', name: 'Search' }
    const sort = { kind: 'role', role: 'combobox', name: 'Sort' }
    const byRole = { kind: 'role', role: 'button', name: 'Search now' }
    const byText = { kind: 'text', tag: 'button', text: 'Search now' }
    const byTestId = { kind: 'testid', attr: 'data-qa', value: 'result-count' }
    const results = { kind: 'role', role: 'status', name: 'Results' }
    // Captures and checks get no backups based on what the element shows.
    expect(result.test.steps.map(({ at, ...s }: Step) => s)).toEqual([
      { type: 'navigate', url: site.url + 'search' },
      { type: 'click', selector: '#q-a', fallbacks: [field] },
      { type: 'fill', selector: '#q-a', value: 'eggs', fallbacks: [field] },
      { type: 'select', selector: '#sort-a', value: 'price', fallbacks: [sort] },
      { type: 'press', selector: '#q-a', key: 'Enter', fallbacks: [field] },
      { type: 'click', selector: '#go-a', text: 'Search now', fallbacks: [byRole, byText] },
      { type: 'capture', selector: '[data-testid="count-a"]', name: 'count', value: '3', fallbacks: [byTestId] },
      { type: 'check', selector: '#out-a', expected: 'Found {{count}} for eggs by price', match: 'equals', fallbacks: [results] }
    ])

    // With the recorded page, the selectors find everything.
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    // Every id, class and test id changed, and the button's name: backups find the elements, and the result says which.
    site.search = 'renamed'
    const clicks = site.clicks
    expect(await c.replayTest(result.test.id)).toEqual({
      ok: true,
      checks: { passed: 1, total: 1 },
      foundBy: [
        { stepIndex: 1, locator: field, selector: '#q-b' },
        { stepIndex: 2, locator: field, selector: '#q-b' },
        { stepIndex: 3, locator: sort, selector: '#sort-b' },
        { stepIndex: 4, locator: field, selector: '#q-b' },
        { stepIndex: 5, locator: byText, selector: '#go-b' },
        { stepIndex: 6, locator: byTestId, selector: '[data-testid="count-b"]' },
        { stepIndex: 7, locator: results, selector: '#out-b' }
      ]
    })
    expect(site.clicks).toBe(clicks + 2) // Enter, then the button

    // Two buttons now match each backup, so nothing finds it: the replay fails as before, naming the
    // selector, and the report says which earlier steps a backup found.
    site.search = 'broken'
    const broken = await c.replayTest(result.test.id)
    expect(broken).toMatchObject({ ok: false, failedStepIndex: 5, error: expect.stringContaining('#go-a') })
    expect(broken.foundBy?.map((f) => f.stepIndex)).toEqual([1, 2, 3, 4])
    const report = JSON.parse(await readFile(join(dir, 'reports', broken.reportId!, 'report.json'), 'utf8'))
    expect(report.steps[1].foundBy).toEqual(field)
    expect(report.steps[5].foundBy).toBeUndefined()
    const html = await readFile(join(dir, 'reports', broken.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Selector matched nothing; found by textbox “Search”.')
    site.search = 'recorded'
  }, 180_000)

  it('waits for a late selector before trying backups that match an element still on the page', async () => {
    const c = controller()
    const next = [
      { kind: 'role' as const, role: 'button', name: 'Next' },
      { kind: 'text' as const, tag: 'button', text: 'Next' }
    ]
    const test = {
      id: Store.newId(),
      name: 'Wizard',
      startUrl: site.url + 'wizard',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + 'wizard', at: 0 },
        { type: 'click' as const, selector: '#next-1', text: 'Next', fallbacks: next, at: 0 },
        // #next-2 appears 600ms later; until then the backups match #next-1
        { type: 'click' as const, selector: '#next-2', text: 'Next', fallbacks: next, at: 0 },
        { type: 'navigate' as const, url: site.url + 'wizard', at: 0 }
      ]
    }
    await store.saveTest(test)
    const clicks = site.clicks
    expect(await c.replayTest(test.id)).toEqual({ ok: true })
    expect(site.clicks).toBe(clicks + 1)
  })

  it('looks for a “doesn’t show” check’s element by its backups before passing it', async () => {
    site.search = 'renamed'
    const c = controller()
    const field = [{ kind: 'role' as const, role: 'textbox', name: 'Search' }]
    const test = {
      id: Store.newId(),
      name: 'No results shown',
      startUrl: site.url + 'search',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + 'search', at: 0 },
        { type: 'fill' as const, selector: '#q-a', value: 'eggs', fallbacks: field, at: 0 },
        { type: 'press' as const, selector: '#q-a', key: 'Enter' as const, fallbacks: field, at: 0 },
        // #out-a was renamed: its backup finds it showing the text
        {
          type: 'check' as const,
          selector: '#out-a',
          expected: 'Found',
          match: 'excludes' as const,
          fallbacks: [{ kind: 'role' as const, role: 'status', name: 'Results' }],
          at: 0
        }
      ]
    }
    await store.saveTest(test)
    const r = await c.replayTest(test.id)
    site.search = 'recorded'
    expect(r).toMatchObject({ ok: false, failedStepIndex: 3 })
    expect(r.foundBy?.at(-1)).toEqual({ stepIndex: 3, locator: test.steps[3].fallbacks![0], selector: '#out-b' })
  })

  it('sets a value only in a lone form control of the right kind found by a backup', async () => {
    const c = controller()
    const sort = [{ kind: 'role' as const, role: 'combobox', name: 'Sort' }]
    const cases = [
      // only a custom combobox matches: it can't take a select's value
      { page: 'combo', step: { type: 'select' as const, selector: '#sort-a', value: 'price', fallbacks: sort, at: 0 } },
      // a native select matches too, so the backup is ambiguous
      { page: 'combo-and-select', step: { type: 'select' as const, selector: '#sort-a', value: 'price', fallbacks: sort, at: 0 } },
      // the test id moved to a hidden input
      {
        page: 'hidden-field',
        step: { type: 'fill' as const, selector: '#email', value: 'a@b.c', fallbacks: [{ kind: 'testid' as const, attr: 'data-qa' as const, value: 'email' }], at: 0 }
      },
      // ... or to a text field that isn't shown
      {
        page: 'hidden-text',
        step: { type: 'fill' as const, selector: '#email', value: 'a@b.c', fallbacks: [{ kind: 'testid' as const, attr: 'data-qa' as const, value: 'email' }], at: 0 }
      },
      // Enter was recorded in a one-line field; in a textarea it would add a line instead of submitting
      { page: 'textarea', step: { type: 'press' as const, selector: '#q', key: 'Enter' as const, fallbacks: [{ kind: 'role' as const, role: 'textbox', name: 'Search' }], at: 0 } },
      // a disabled field can't take focus, so Enter would go elsewhere
      { page: 'disabled', step: { type: 'press' as const, selector: '#q', key: 'Enter' as const, fallbacks: [{ kind: 'role' as const, role: 'textbox', name: 'Search' }], at: 0 } },
      { page: 'inert', step: { type: 'press' as const, selector: '#q', key: 'Enter' as const, fallbacks: [{ kind: 'role' as const, role: 'textbox', name: 'Search' }], at: 0 } }
    ]
    for (const { page, step } of cases) {
      const test = {
        id: Store.newId(),
        name: page,
        startUrl: site.url + page,
        browser: 'chrome' as const,
        capture: { network: false, database: null },
        createdAt: Date.now(),
        steps: [{ type: 'navigate' as const, url: site.url + page, at: 0 }, step]
      }
      await store.saveTest(test)
      expect(await c.replayTest(test.id), page).toMatchObject({ ok: false, failedStepIndex: 1, error: expect.stringContaining(step.selector) })
    }
  }, 180_000)

  it('finds an icon-only button by its image’s alt text', async () => {
    const c = controller()
    const saveOrder = { kind: 'role' as const, role: 'button', name: 'Save order' }
    const test = {
      id: Store.newId(),
      name: 'Icon',
      startUrl: site.url + 'icon',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + 'icon', at: 0 },
        { type: 'click' as const, selector: '#save', fallbacks: [saveOrder], at: 0 }
      ]
    }
    await store.saveTest(test)
    const clicks = site.clicks
    // The button has no test id, id, name or aria-label of its own, so no selector is offered: a path could later click another button.
    expect(await c.replayTest(test.id)).toEqual({ ok: true, foundBy: [{ stepIndex: 1, locator: saveOrder }] })
    expect(site.clicks).toBe(clicks + 1)
  })

  it('updates the selectors of steps a backup found, so the next replay finds them by selector', async () => {
    site.search = 'renamed'
    const c = controller()
    const field = [{ kind: 'role' as const, role: 'textbox', name: 'Search' }]
    const go = [{ kind: 'text' as const, tag: 'button', text: 'Search now' }]
    const results = [{ kind: 'role' as const, role: 'status', name: 'Results' }]
    const test = {
      id: Store.newId(),
      name: 'Search, redesigned',
      startUrl: site.url + 'search',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + 'search', at: 0 },
        { type: 'fill' as const, selector: '#q-a', value: 'eggs', fallbacks: field, at: 0 },
        { type: 'click' as const, selector: '#go-a', text: 'Search now', fallbacks: go, at: 0 },
        { type: 'check' as const, selector: '#out-a', expected: 'Found 3 for eggs', match: 'contains' as const, fallbacks: results, at: 0 }
      ]
    }
    await store.saveTest(test)
    const found = (await c.replayTest(test.id)).foundBy ?? []
    expect(found.map((f) => [f.stepIndex, f.selector])).toEqual([
      [1, '#q-b'],
      [2, '#go-b'],
      [3, '#out-b']
    ])

    const updated = await store.updateSelectors(test.id, found.map(({ stepIndex, selector }) => ({ stepIndex, selector: selector! })))
    expect(updated.steps.map((s) => ('selector' in s ? [s.selector, s.fallbacks] : s.type))).toEqual([
      'navigate',
      ['#q-b', field],
      ['#go-b', go],
      ['#out-b', results]
    ])
    expect(updated.replays?.at(-1)?.foundBy).toBeUndefined()

    // The next replay finds every element by its selector.
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
    // The backups are kept: on the old page, they find the elements again.
    site.search = 'recorded'
    expect((await c.replayTest(test.id)).foundBy?.map((f) => f.stepIndex)).toEqual([1, 2, 3])
  })

  it('keeps well-formed backup locators through an edit', () => {
    const fallbacks = [{ kind: 'role' as const, role: 'button', name: 'Go' }, { kind: 'bogus' }]
    const { steps } = validateEdit({
      name: 'Edited',
      startUrl: site.url,
      browser: 'chrome',
      steps: [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'click', selector: '#go', at: 1, fallbacks } as unknown as Step
      ]
    })
    expect(steps[1]).toEqual({ type: 'click', selector: '#go', at: 1, fallbacks: [fallbacks[0]] })
  })

  it('keeps the iframe a step is in through an edit, if it is a list of selectors', () => {
    const edited = (frame: unknown) =>
      validateEdit({
        name: 'Edited',
        startUrl: site.url,
        browser: 'chrome',
        steps: [
          { type: 'navigate', url: site.url, at: 0, frame } as unknown as Step,
          { type: 'click', selector: '#pay', at: 1, frame } as unknown as Step,
          { type: 'check', selector: '#status', expected: 'Paid', match: 'contains', at: 2, frame } as unknown as Step,
          { type: 'request', method: 'POST', url: '/api/pay', status: 200, at: 3, frame } as unknown as Step
        ]
      }).steps.map((s) => (s as Step).frame)
    expect(edited(['#card', 'iframe[title="Security code"]'])).toEqual([undefined, ['#card', 'iframe[title="Security code"]'], ['#card', 'iframe[title="Security code"]'], undefined])
    for (const bad of ['#card', [], ['#card', ''], ['#card', 3]]) expect(edited(bad)).toEqual([undefined, undefined, undefined, undefined])
  })

  it('fails a replay on console errors when the test checks for them, and lists them in the report', async () => {
    const c = controller()
    const basket = {
      id: Store.newId(),
      name: 'Add to basket',
      startUrl: site.url + 'basket',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url + 'basket', at: 0 },
        { type: 'click', selector: '#add', at: 0 },
        { type: 'check', selector: '#count', expected: '1 item', match: 'equals', at: 0 }
      ] as Step[]
    }
    await store.saveTest(basket)
    // off by default: the page works, so the replay passes
    expect(await c.replayTest(basket.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    const edit = { name: basket.name, startUrl: basket.startUrl, browser: basket.browser, steps: basket.steps }
    expect(await c.updateTest(basket.id, { ...edit, noConsoleErrors: true })).toMatchObject({ noConsoleErrors: true })
    const r = await c.replayTest(basket.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 1 })
    expect(r.error).toBe('The page threw an uncaught exception: “TypeError: basket.total is undefined”.')
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.consoleErrors).toEqual([
      { kind: 'exception', text: expect.stringMatching(/^TypeError: basket.total is undefined/), source: site.url + 'basket:5', at: expect.any(Number) }
    ])
    expect(consoleErrorsByStep(report).map((e) => e.step)).toEqual([1])
    const html = renderReportHtml(report)
    expect(html).toContain('Console errors (1)')
    expect(html).toContain('TypeError: basket.total is undefined')
    expect((await store.getTest(basket.id)).replays?.at(-1)).toMatchObject({ ok: false, failedStepIndex: 1 })

    // a console.error while the page loads fails the first step
    const noisy = { ...basket, id: Store.newId(), name: 'Prices', startUrl: site.url + 'noisy', noConsoleErrors: true, steps: [{ type: 'navigate', url: site.url + 'noisy', at: 0 }] as Step[] }
    await store.saveTest(noisy)
    expect(await c.replayTest(noisy.id)).toMatchObject({
      ok: false,
      failedStepIndex: 0,
      error: 'The page logged a console error: “Could not load prices 503”.'
    })

    // a page without errors passes, and turning the check off drops it
    const shop = { ...noisy, id: Store.newId(), name: 'Shop', startUrl: site.url + 'shop', steps: [{ type: 'navigate', url: site.url + 'shop', at: 0 }] as Step[] }
    await store.saveTest(shop)
    expect(await c.replayTest(shop.id)).toEqual({ ok: true })
    expect(await c.updateTest(basket.id, edit)).not.toHaveProperty('noConsoleErrors')
    expect(await c.replayTest(basket.id)).toMatchObject({ ok: true })
  })

  it('records chosen files as an upload step, keeps copies and replays the upload', async () => {
    const c = controller()
    await c.startRecording({ name: 'Send documents', startUrl: site.url + 'upload', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('label[for=docs]')
    // like a person: click the styled button, pick two files in the chooser
    const chooser = page.waitForEvent('filechooser')
    await page.click('label[for=docs]')
    await (await chooser).setFiles([
      { name: 'invoice.txt', mimeType: 'text/plain', buffer: Buffer.from('Invoice 42') },
      { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]) }
    ])
    await page.click('button[type=submit]')
    await page.waitForSelector('#sent')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')

    const steps = result.test.steps.map(({ at, ...s }: Step) => s)
    // clicking the label only opened the chooser, so it isn't a step
    expect(steps.map((s) => s.type)).toEqual(['navigate', 'upload', 'click'])
    const upload = steps[1] as Extract<Step, { type: 'upload' }>
    expect(upload).toEqual({
      type: 'upload',
      selector: '#docs',
      files: [
        { name: 'invoice.txt', type: 'text/plain', size: 10, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
        { name: 'photo.png', type: 'image/png', size: 8, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }
      ],
      multiple: true
    })
    expect(await readFile(store.uploadPath(result.test.id, upload.files[0]), 'utf8')).toBe('Invoice 42')
    expect(site.uploads).toHaveLength(1)

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    expect(site.uploads).toHaveLength(2)
    for (const body of site.uploads) {
      expect(body).toContain('filename="invoice.txt"\r\nContent-Type: text/plain\r\n\r\nInvoice 42')
      expect(body).toContain('filename="photo.png"\r\nContent-Type: image/png\r\n\r\n\x89PNG\x00\x01\x02\xff')
    }

    // a replaced file is uploaded instead, and the copy no step uses any more goes
    const other = join(dir, 'receipt.txt')
    await writeFile(other, 'Receipt 7')
    const replacement = await store.addUpload(result.test.id, other)
    expect(replacement).toEqual({ name: 'receipt.txt', type: 'text/plain', size: 9, sha256: expect.any(String) })
    const edited = await c.updateTest(result.test.id, {
      name: result.test.name,
      startUrl: result.test.startUrl,
      browser: 'chrome',
      steps: result.test.steps.map((s) => (s.type === 'upload' ? { ...s, files: [replacement] } : s))
    })
    expect(existsSync(store.uploadPath(result.test.id, upload.files[0]))).toBe(false)
    expect(await c.replayTest(edited.id)).toEqual({ ok: true })
    expect(site.uploads.at(-1)).toContain('filename="receipt.txt"\r\nContent-Type: text/plain\r\n\r\nReceipt 7')
    expect(site.uploads.at(-1)).not.toContain('invoice.txt')

    // a file whose copy is gone fails the step and says what to do
    await rm(store.uploadPath(result.test.id, replacement))
    expect(await c.replayTest(edited.id)).toMatchObject({
      ok: false,
      failedStepIndex: 1,
      error: 'No copy of “receipt.txt” is kept with the test. Choose the file again in the test editor.'
    })

    await store.deleteTest(edited.id)
    expect(existsSync(join(dir, 'files', edited.id))).toBe(false)
  })

  it('finds an upload’s file input by a backup locator, and only a file input', async () => {
    const c = controller()
    const docs = { kind: 'testid', attr: 'data-qa', value: 'docs' } as const
    const test = (path: string): TestCase => ({
      id: Store.newId(),
      name: 'Send documents',
      startUrl: site.url + path,
      browser: 'chrome',
      capture: { network: false, database: null },
      createdAt: 0,
      steps: [
        { type: 'navigate', url: site.url + path, at: 0 },
        { type: 'upload', selector: '#docs', fallbacks: [docs], files: [{ name: 'note.txt', type: 'text/plain', size: 0 }], at: 0 },
        { type: 'click', selector: 'button[type=submit]', at: 0 }
      ]
    })
    const kept = async (t: TestCase): Promise<TestCase> => {
      const sha256 = await store.saveUpload(t.id, 'note.txt', Buffer.from('Note 1'))
      const steps = t.steps.map((s) => (s.type === 'upload' ? { ...s, files: [{ name: 'note.txt', type: 'text/plain', size: 6, sha256 }] } : s))
      const saved = { ...t, steps }
      await store.saveTest(saved)
      return saved
    }

    const redesigned = await kept(test('upload-redesign'))
    expect(await c.replayTest(redesigned.id)).toEqual({ ok: true, foundBy: [{ stepIndex: 1, locator: docs, selector: '[data-qa="docs"]' }] })
    expect(site.uploads.at(-1)).toContain('filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nNote 1')

    const wrong = await kept(test('upload-wrong'))
    const uploads = site.uploads.length
    expect(await c.replayTest(wrong.id)).toMatchObject({ ok: false, failedStepIndex: 1, error: expect.stringContaining('Element not found: #docs') })
    expect(site.uploads).toHaveLength(uploads)
  }, 60_000)

  // Edge runs only where it's installed.
  const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Microsoft Edge.app'].some((p) => existsSync(p))
  /** Records and replays steps in a popup and a new tab, switching back when the popup closes. */
  async function popupFlow(browser: 'chrome' | 'msedge'): Promise<void> {
    site.signins.length = 0
    const c = controller(undefined, browser)
    await c.startRecording({ name: 'Sign in', startUrl: site.url + 'popup', browser, capture: { network: true, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#signin')
    const opened = page.waitForEvent('popup')
    await page.click('#signin')
    const popup = await opened
    await popup.waitForSelector('#name')
    // a pick can be made in the popup
    const picked = c.pickElement('check')
    await popup.waitForSelector('[data-retora-pick]', { state: 'attached' })
    await popup.click('h1')
    const heading = (await picked)!
    expect(heading).toMatchObject({ selector: 'body > h1', text: 'Sign in', tab: 1 })
    c.addStep({ type: 'check', selector: heading.selector, expected: 'Sign in', match: 'equals', actual: heading.text, tab: heading.tab })
    await popup.click('#name')
    await popup.keyboard.type('Ada')
    await Promise.all([popup.waitForEvent('close'), popup.click('#done')])
    await page.waitForSelector('#who:has-text("Ada")')
    // a network check sees the popup's requests
    expect(await c.addRequestCheck({ method: 'GET', url: '/api/signin', status: 200 })).toMatchObject({ result: { ok: true } })
    // back in the first tab once the popup closed
    expect((await c.pageText()).tab).toBeUndefined()
    const who = await pick(c, 'check', '#who')
    c.addStep({ type: 'check', selector: who.selector, expected: 'Signed in as Ada', match: 'equals', actual: who.text, tab: who.tab })
    // links the user opens in tabs of their own, with Ctrl or the middle button, aren't recorded, nor is what they do there
    for (const how of [{ modifiers: ['Control' as const] }, { button: 'middle' as const }]) {
      const own = page.context().waitForEvent('page')
      await page.click('#terms', how)
      const mine = await own
      await mine.waitForSelector('#buy')
      await mine.click('#price')
      await mine.close()
    }
    // a Ctrl-click on a link that the page takes over opens no tab: it's an action like any other
    await page.click('#select', { modifiers: ['Control'] })
    await page.waitForSelector('#select:has-text("Selected")')
    const tabOpened = page.waitForEvent('popup')
    await page.click('#terms')
    const terms = await tabOpened
    await terms.waitForSelector('#buy')
    await terms.click('#buy')
    await terms.waitForSelector('#total')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(({ at, fallbacks, ...s }: Step) => s)).toEqual([
      { type: 'navigate', url: site.url + 'popup' },
      { type: 'click', selector: '#signin', text: 'Sign in' },
      { type: 'check', selector: 'body > h1', expected: 'Sign in', match: 'equals', tab: 1 },
      { type: 'click', selector: '#name', tab: 1 },
      { type: 'fill', selector: '#name', value: 'Ada', tab: 1 },
      { type: 'click', selector: '#done', text: 'Continue', tab: 1 },
      { type: 'request', method: 'GET', url: '/api/signin', status: 200 },
      { type: 'check', selector: '#who', expected: 'Signed in as Ada', match: 'equals' },
      { type: 'click', selector: '#select', text: 'Select' },
      { type: 'click', selector: '#terms', text: 'Terms' },
      { type: 'click', selector: '#buy', text: 'Buy now', tab: 2 }
    ])
    expect(site.signins).toEqual(['Ada'])

    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 3, total: 3 } })
    expect(site.signins).toEqual(['Ada', 'Ada'])

    // a step in a tab that never opens fails, and the report says which tab each step ran in
    const steps = result.test.steps.map((s, i) => (i === 9 ? { ...s, selector: '#who' } : s))
    await c.updateTest(result.test.id, { name: 'Sign in', startUrl: result.test.startUrl, browser, steps })
    const r = await c.replayTest(result.test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 10, error: 'The page didn’t open tab 3.' })
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.steps.map((s: Step) => s.tab ?? 0)).toEqual([0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 2])
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Tab 1 · Click “Sign in” (#signin)')
    expect(html).toContain('Tab 2 · Type “Ada” into #name')
    expect(html).toContain('Tab 3 · Click “Buy now” (#buy)')
    // a network check isn't in a tab: it sees them all
    expect(html).toContain('Check GET /api/signin returned 200')
    expect(html).not.toContain('Tab 1 · Check GET')
  }
  it('records and replays steps in a popup and a new tab, switching back when the popup closes (Chrome)', () => popupFlow('chrome'), 120_000)
  it.skipIf(!EDGE)('records and replays steps in a popup and a new tab, switching back when the popup closes (Edge)', () => popupFlow('msedge'), 120_000)

  it('replays a suite’s test against one of its environments', async () => {
    const staging = await startFixture()
    try {
      const c = controller()
      const farm = await store.createSuite('Environments')
      const orders = await store.createGroup(farm.id, 'Orders')
      const env = await store.createEnvironment(farm.id, { name: 'Staging', baseUrl: staging.url })
      const down = await store.createEnvironment(farm.id, { name: 'Down', baseUrl: 'http://127.0.0.1:9' })
      const test = {
        id: Store.newId(),
        name: 'Order on staging',
        groupId: orders.id,
        startUrl: site.url,
        browser: 'chrome' as const,
        capture: { network: false, database: null },
        createdAt: Date.now(),
        steps: [
          { type: 'navigate' as const, url: site.url, at: 0 },
          { type: 'click' as const, selector: 'button[type=submit]', at: 0 },
          { type: 'check' as const, selector: '#done', expected: 'Thanks', match: 'equals' as const, at: 0 }
        ]
      }
      await store.saveTest(test)
      const before = site.orders.length

      expect(await c.replayTest(test.id, { environmentId: env.id })).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
      expect(staging.orders).toHaveLength(1)
      expect(site.orders).toHaveLength(before)
      // the saved test still opens the recorded site, and keeps how the replay went
      const saved = await store.getTest(test.id)
      expect(saved.steps[0]).toMatchObject({ url: site.url })
      expect(saved.replays).toEqual([{ ok: true, checks: { passed: 1, total: 1 }, env: 'Staging', at: expect.any(Number) }])

      const r = await c.replayTest(test.id, { environmentId: down.id })
      expect(r).toMatchObject({ ok: false, failedStepIndex: 0 })
      const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
      expect(report.environment).toEqual({ name: 'Down', baseUrl: 'http://127.0.0.1:9' })
      expect(report.startUrl).toBe('http://127.0.0.1:9/')
      expect(report.qaNote).toMatch(/^Automated replay against Down failed at step 1/)
      expect((await store.getTest(test.id)).replays?.map((p) => p.env)).toEqual(['Staging', 'Down'])
      expect((await store.getTest(test.id)).replays?.at(-1)).toEqual({ ...r, env: 'Down', at: expect.any(Number) })

      // an environment of another suite can't be used
      const other = await store.createEnvironment((await store.createSuite('Other')).id, { name: 'Elsewhere', baseUrl: staging.url })
      await expect(c.replayTest(test.id, { environmentId: other.id })).rejects.toThrow('isn’t in its suite')
    } finally {
      await staging.close()
    }
  })

  it('retries a failing step once when asked, and fails when the retry fails too', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      // "Ready" shows 1.2 s after load: after a 0.5 s check gives up, before its retry does.
      const steps: Step[] = [
        { type: 'navigate', url: `${site.url}late?ms=1200`, at: 0 },
        { type: 'check', selector: '#late', expected: 'Ready', match: 'equals', at: 0 }
      ]
      const opts = { timeoutMs: 500, checkTimeoutMs: 500 }
      await expect(replay(handle.session, steps, opts)).rejects.toMatchObject({ stepIndex: 1 })

      const retried: [number, string][] = []
      await replay(handle.session, steps, { ...opts, retryFailedSteps: true, onRetry: (i, e) => retried.push([i, e]) })
      expect(retried).toEqual([[1, expect.stringContaining('Ready')]])

      retried.length = 0
      const never: Step[] = [steps[0], { type: 'click', selector: '#never', at: 0 }]
      const err = await replay(handle.session, never, { ...opts, retryFailedSteps: true, onRetry: (i, e) => retried.push([i, e]) }).catch((e) => e)
      expect(err).toBeInstanceOf(StepError)
      expect(err).toMatchObject({ stepIndex: 1, message: expect.stringContaining('#never') })
      expect(retried).toEqual([[1, expect.stringContaining('#never')]]) // tried twice, retried once

      // a retry can't change unwanted text that showed, or a value never captured
      retried.length = 0
      const ready: Step[] = [
        { type: 'navigate', url: `${site.url}late?ms=0`, at: 0 },
        { type: 'check', selector: '#late', expected: 'Ready', match: 'contains', at: 0 },
        { type: 'check', selector: '#late', expected: 'Ready', match: 'excludes', at: 0 }
      ]
      await expect(replay(handle.session, ready, { ...opts, retryFailedSteps: true, onRetry: (i, e) => retried.push([i, e]) })).rejects.toMatchObject({ stepIndex: 2 })
      const uncaptured: Step[] = [ready[0], { type: 'check', selector: '#late', expected: '{{nope}}', match: 'contains', at: 0 }]
      await expect(replay(handle.session, uncaptured, { ...opts, retryFailedSteps: true, onRetry: (i, e) => retried.push([i, e]) })).rejects.toMatchObject({
        stepIndex: 1,
        message: expect.stringContaining('{{nope}}')
      })
      expect(retried).toEqual([])

      // a network check: the page fetches 1.3 s after load, after a 0.5 s check gives up (0.3 s after the load settles); its retry still
      // counts requests since the action, as does a check with its own longer wait
      const fetchLater: Step[] = [
        { type: 'navigate', url: `${site.url}fetch-later?ms=1300`, at: 0 },
        { type: 'request', method: 'GET', url: '/api/stock', status: 200, at: 0 }
      ]
      await expect(replay(handle.session, fetchLater, opts)).rejects.toMatchObject({ stepIndex: 1, message: 'No GET request to /api/stock was made.' })
      const outcomes: unknown[] = []
      await replay(handle.session, fetchLater, { ...opts, retryFailedSteps: true, onRetry: (i, e) => retried.push([i, e]), onOutcome: (_i, o) => outcomes.push(o) })
      expect(retried).toEqual([[1, 'No GET request to /api/stock was made.']])
      expect(outcomes.at(-1)).toEqual({ result: { ok: true, request: { method: 'GET', url: `${site.url}api/stock`, status: 200 } } })
      await replay(handle.session, [fetchLater[0], { ...fetchLater[1], waitMs: 3000 }], opts)
    } finally {
      await handle.close()
    }
  })

  it('hides a typed password in the address of a request a network check names', async () => {
    const c = controller()
    const test = {
      id: Store.newId(),
      name: 'Password in a query',
      startUrl: `${site.url}login`,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: `${site.url}login`, at: 0 },
        { type: 'fill' as const, selector: 'input[name=password]', value: 'hunter2', secret: true, at: 0 },
        { type: 'navigate' as const, url: `${site.url}api/stock?pw=hunter2`, at: 0 },
        { type: 'request' as const, method: 'GET', url: '/api/stock?pw=*', status: 201, at: 0 }
      ]
    }
    await store.saveTest(test)
    const r = await c.replayTest(test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 3, error: `Expected 201, but GET ${site.url}api/stock?pw=•••••• returned 200.` })
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.steps[3].result.request.url).toBe(`${site.url}api/stock?pw=••••••`)
    expect(report.error).not.toContain('hunter2')
    expect(report.qaNote).not.toContain('hunter2')
  })

  it('retries failed steps in a suite that says to, and marks them in the result and report', async () => {
    const c = controller()
    const suite = await store.createSuite('Flaky')
    const test = {
      id: Store.newId(),
      name: 'Flaky page',
      suiteId: suite.id,
      startUrl: `${site.url}flaky`,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: `${site.url}flaky`, at: 0 },
        { type: 'check' as const, selector: '#flaky', expected: 'Up', match: 'equals' as const, at: 0 }
      ]
    }
    await store.saveTest(test)

    // off by default: one dropped connection fails the replay
    site.dropFlaky = 1
    const off = await c.replayTest(test.id)
    expect(off).toMatchObject({ ok: false, failedStepIndex: 0 })
    expect(off.retried).toBeUndefined()

    await store.setRetryFailedSteps(suite.id, true)
    site.dropFlaky = 1
    const r = await c.replayTest(test.id)
    expect(r).toEqual({ ok: true, checks: { passed: 1, total: 1 }, retried: [0], reportId: expect.any(String) })
    expect((await store.getTest(test.id)).replays?.at(-1)).toMatchObject({ ok: true, retried: [0] })
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report).toMatchObject({ passed: true, qaNote: 'Automated replay passed after retrying step 1.' })
    expect(report.failedStepIndex).toBeUndefined()
    expect(report.steps[0].retried).toMatch(/ERR_/)
    expect(report.steps[1].retried).toBeUndefined()
    const html = renderReportHtml(report)
    expect(html).toContain('PASSED AFTER A RETRY')
    expect(html).toContain('Passed on a retry.')
    expect((await store.listReports()).find((s) => s.id === r.reportId)).toMatchObject({ passed: true, retried: 1 })

    // a step that fails twice fails the replay as before
    site.dropFlaky = 2
    const twice = await c.replayTest(test.id)
    expect(twice).toMatchObject({ ok: false, failedStepIndex: 0, retried: [0] })
    const failed = JSON.parse(await readFile(join(dir, 'reports', twice.reportId!, 'report.json'), 'utf8'))
    expect(failed.passed).toBeUndefined()
    expect(failed.qaNote).toMatch(/^Automated replay failed at step 1 after a retry: /)
    expect(renderReportHtml(failed)).toContain('Failed again on a retry.')

    // a pass without retries makes no report
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
  })

  it('masks typed passwords in why a retried step failed', async () => {
    const c = controller()
    const suite = await store.createSuite('Retry secrets')
    await store.setRetryFailedSteps(suite.id, true)
    const test = {
      id: Store.newId(),
      name: 'Check the PIN field',
      suiteId: suite.id,
      startUrl: site.url,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url, at: 0 },
        { type: 'fill' as const, selector: 'input[name="pin"]', value: 's3  cret', secret: true, at: 0 },
        { type: 'check' as const, selector: 'input[name="pin"]', expected: 'nope', match: 'equals' as const, at: 0 }
      ]
    }
    await store.saveTest(test)
    const r = await c.replayTest(test.id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 2, retried: [2] })
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.steps[2].retried).toContain('••••••')
    expect(report.steps[2].retried).not.toMatch(/s3 +cret/) // also as the check read it back, spaces collapsed
  })

  it('types and checks the suite’s variables, with the value for the environment', async () => {
    const staging = await startFixture()
    try {
      const c = controller()
      const suite = await store.createSuite('Variables')
      await store.setRetryFailedSteps(suite.id, true)
      const env = await store.createEnvironment(suite.id, { name: 'Staging', baseUrl: staging.url })
      await store.createVariable(suite.id, { name: 'customer', value: 'Ada', byEnv: { [env.id]: 'Bea' } })
      const steps = (customer: string): Step[] => [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'fill', selector: 'input[name=customer]', value: customer, at: 0 },
        { type: 'check', selector: 'input[name=customer]', expected: 'Customer {{customer}}', match: 'equals', at: 0 },
        { type: 'check', selector: 'input[name=customer]', match: 'attribute', attribute: 'name', expected: '{{customer}}', at: 0 },
        { type: 'click', selector: 'button[type=submit]', at: 0 }
      ]
      const test = {
        id: Store.newId(),
        name: 'Order as a customer',
        suiteId: suite.id,
        startUrl: site.url,
        browser: 'chrome' as const,
        capture: { network: false, database: null },
        createdAt: Date.now(),
        steps: steps('Customer {{customer}}').filter((s) => s.type !== 'check' || s.match !== 'attribute')
      }
      await store.saveTest(test)

      // on the recorded site, the value for it; against an environment, the environment's
      expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
      expect(site.orders.at(-1)).toContain('customer=Customer+Ada')
      expect(await c.replayTest(test.id, { environmentId: env.id })).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
      expect(staging.orders.at(-1)).toContain('customer=Customer+Bea')
      // the saved test keeps the variable
      expect((await store.getTest(test.id)).steps[1]).toMatchObject({ value: 'Customer {{customer}}' })

      // a state check fills it in too: the field's name attribute isn't “Ada”
      await store.saveTest({ ...test, steps: steps('Customer {{customer}}') })
      const state = await c.replayTest(test.id)
      expect(state).toMatchObject({ ok: false, failedStepIndex: 3 })
      expect(state.error).toContain('“Ada”')

      // a name the suite doesn't have fails the replay at that step, at once: a retry can't give it a value
      await store.saveTest({ ...test, steps: steps('{{nobody}}') })
      const r = await c.replayTest(test.id)
      expect(r).toMatchObject({ ok: false, failedStepIndex: 1, error: '{{nobody}} isn’t a suite variable or a value captured before this step.' })
      expect(r.retried).toBeUndefined()

      // the editor takes typed text that uses the suite's variables, and refuses names it doesn't have
      const edit = { name: test.name, startUrl: test.startUrl, browser: test.browser, steps: steps('Customer {{customer}}') }
      expect((await c.updateTest(test.id, edit)).steps[1]).toMatchObject({ value: 'Customer {{customer}}' })
      await expect(c.updateTest(test.id, { ...edit, steps: steps('{{nobody}}') })).rejects.toThrow(
        'Step 2 types {{nobody}}, which isn’t a suite variable or captured before it.'
      )
    } finally {
      await staging.close()
    }
  })

  it('saves a signed-in state while recording and starts tests from it, per environment', async () => {
    const staging = await startFixture()
    try {
      site.loginBroken = false
      const c = controller()
      /** Records signing in on `on`, saves the state as `name` partway, then discards the recording. */
      const signIn = async (on: typeof site, name: string): Promise<void> => {
        await c.startRecording({ name: 'Sign in', startUrl: on.url + 'login', browser: 'chrome', capture: { network: false, database: null } })
        const page = lastHandle!.page!
        await page.waitForSelector('#login')
        await page.fill('input[name=email]', 'ada@example.com')
        await page.fill('input[name=password]', 'hunter2')
        await page.click('button[type=submit]')
        await page.waitForSelector('#welcome')
        await c.pauseRecording() // saving works paused or not
        expect(await c.saveState(name)).toEqual({ id: expect.any(String), name, origin: new URL(on.url).origin, savedAt: expect.any(Number) })
        await c.resumeRecording()
        await c.cancelRecording()
      }
      await signIn(site, 'Signed in')
      await expect(c.saveState('Signed in')).rejects.toThrow('No recording in progress.')

      const suite = await store.createSuite('Signed in')
      const env = await store.createEnvironment(suite.id, { name: 'Staging', baseUrl: staging.url })
      const test: TestCase = {
        id: Store.newId(),
        name: 'Account',
        suiteId: suite.id,
        startUrl: site.url + 'me',
        browser: 'chrome',
        capture: { network: false, database: null },
        startState: 'signed in', // names match whatever their case
        createdAt: Date.now(),
        steps: [
          { type: 'navigate', url: site.url + 'me', at: 0 },
          { type: 'check', selector: '#who', expected: 'Signed in', match: 'equals', at: 0 },
          { type: 'check', selector: '#token', expected: 't-123', match: 'equals', at: 0 }
        ]
      }
      await store.saveTest(test)

      const seen = site.paths.length
      expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 2, total: 2 } })
      // The state went in before the first step, and the site never saw the page the storage was written on.
      expect(site.paths.slice(seen).filter((p) => p !== '/favicon.ico')).toEqual(['/me'])
      expect(site.paths).not.toContain('/__retora_state__')

      // Staging has no state of that name yet; the recorded site's isn't used there.
      const missing = await c.replayTest(test.id, { environmentId: env.id })
      expect(missing).toMatchObject({ ok: false, failedStepIndex: undefined, reportId: expect.any(String) })
      expect(missing.error).toBe(`No state called “signed in” is saved for Staging (${new URL(staging.url).origin}). Record on that site and save one.`)
      expect(staging.paths).toEqual([])

      await signIn(staging, 'Signed in')
      expect(await c.replayTest(test.id, { environmentId: env.id })).toEqual({ ok: true, checks: { passed: 2, total: 2 } })
      expect((await store.listStates()).filter((st) => st.name === 'Signed in').map((st) => st.origin)).toEqual([
        new URL(site.url).origin,
        new URL(staging.url).origin
      ])

      // Saving again under the name replaces that site's state: signed out now.
      await c.startRecording({ name: 'Signed out', startUrl: site.url + 'me', browser: 'chrome', capture: { network: false, database: null } })
      await lastHandle!.page!.waitForSelector('#who')
      await c.saveState('Signed in')
      await c.cancelRecording()
      expect((await store.listStates()).filter((st) => st.name === 'Signed in')).toHaveLength(2)
      expect(await c.replayTest(test.id)).toMatchObject({ ok: false, failedStepIndex: 1, error: 'Expected #who to be exactly “Signed in”, but it showed “Signed out”.' })
      expect(await c.replayTest(test.id, { environmentId: env.id })).toMatchObject({ ok: true })
    } finally {
      await staging.close()
    }
  })

  it('types values generated for each replay, which later checks and the report use', async () => {
    const c = controller()
    const suite = await store.createSuite('Sign-ups')
    const typed = 'Ada {{random.email}} #{{random.number}} #{{random.number.other}} at {{now}}'
    const steps = (done: string): Step[] => [
      { type: 'navigate', url: site.url, at: 0 },
      { type: 'fill', selector: 'input[name=customer]', value: typed, at: 0 },
      { type: 'check', selector: 'input[name=customer]', expected: typed, match: 'equals', at: 0 },
      { type: 'click', selector: 'button[type=submit]', at: 0 },
      { type: 'check', selector: '#done', expected: done, match: 'equals', at: 0 }
    ]
    const test = {
      id: Store.newId(),
      name: 'Sign up',
      suiteId: suite.id,
      startUrl: site.url,
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: steps('Thanks')
    }
    await store.saveTest(test)
    const customer = (): string | null => new URLSearchParams(site.orders.at(-1)).get('customer')
    const byName = (r: { generated?: { name: string; value: string }[] }): Record<string, string> => Object.fromEntries((r.generated ?? []).map((g) => [g.name, g.value]))

    // the later check sees what was typed: it passes
    const first = await c.replayTest(test.id)
    expect(first).toMatchObject({ ok: true, checks: { passed: 2, total: 2 } })
    expect(first.generated?.map((g) => g.name)).toEqual(['random.email', 'random.number', 'random.number.other', 'now'])
    const a = byName(first)
    expect(a['random.email']).toMatch(/^retora-[a-z0-9]{10}@example\.com$/)
    expect(a['random.number']).toMatch(/^[1-9]\d{7}$/)
    expect(a['random.number.other']).not.toBe(a['random.number'])
    expect(a.now).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    expect(customer()).toBe(`Ada ${a['random.email']} #${a['random.number']} #${a['random.number.other']} at ${a.now}`)
    // shown with the test's last replay
    expect((await store.getTest(test.id)).replays?.at(-1)?.generated).toEqual(first.generated)

    // new values on the next replay
    const second = await c.replayTest(test.id)
    expect(second.ok).toBe(true)
    expect(byName(second)['random.email']).not.toBe(a['random.email'])
    expect(customer()).toContain(byName(second)['random.email'])

    // a failed replay's report lists them, and the values its checks used
    await store.saveTest({ ...test, steps: steps('Thanks {{random.email}}') })
    const failed = await c.replayTest(test.id)
    expect(failed).toMatchObject({ ok: false, failedStepIndex: 4 })
    const email = byName(failed)['random.email']
    expect(failed.error).toContain(`“Thanks ${email}”`)
    const report = JSON.parse(await readFile(join(dir, 'reports', failed.reportId!, 'report.json'), 'utf8'))
    expect(report.generated).toEqual(failed.generated)
    const html = renderReportHtml(report)
    expect(html).toContain(`<tr><th><code>{{random.email}}</code></th><td>${email}</td></tr>`)
    expect(html).toContain(`<code>{{random.email}}</code> = “${email}”, generated for this run`)

    // a suite variable called now is that value, not the time
    await store.createVariable(suite.id, { name: 'now', value: 'yesterday' })
    await store.saveTest(test)
    const named = await c.replayTest(test.id)
    expect(named.ok).toBe(true)
    expect(named.generated?.map((g) => g.name)).toEqual(['random.email', 'random.number', 'random.number.other'])
    expect(customer()).toMatch(/ at yesterday$/)
  })

  it('replays once per row of its data, with a result per row and a report for a failed row naming its values', async () => {
    const progress: { row?: number; rows?: number }[] = []
    const c = new Controller(
      store,
      async () => (lastHandle = await launchExternal('chrome', { headless: true })),
      (channel, payload) => void (channel === 'replay:progress' && progress.push(payload as { row?: number; rows?: number }))
    )
    const suite = await store.createSuite('Customers')
    // A suite variable a column shares a name with: the row's value wins.
    await store.createVariable(suite.id, { name: 'customer', value: 'Suite' })
    const steps: Step[] = [
      { type: 'navigate', url: site.url, at: 0 },
      { type: 'fill', selector: 'input[name=customer]', value: '{{customer}} {{random.number}}', at: 0 },
      { type: 'check', selector: 'input[name=customer]', expected: '{{expected}}', match: 'contains', at: 0 },
      { type: 'click', selector: 'button[type=submit]', at: 0 },
      { type: 'check', selector: '#done', expected: 'Thanks', match: 'equals', at: 0 }
    ]
    const data = {
      file: 'customers.csv',
      columns: ['customer', 'expected'],
      rows: [
        ['Ada', 'Ada'],
        ['Grace', 'Hopper'],
        ['Hal, "the" computer', 'Hal']
      ]
    }
    const test: TestCase = {
      id: Store.newId(),
      name: 'Order per customer',
      suiteId: suite.id,
      startUrl: site.url,
      browser: 'chrome',
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps,
      data
    }
    await store.saveTest(test)
    const before = site.orders.length
    const r = await c.replayTest(test.id)
    expect(r.ok).toBe(false)
    expect(r.error).toBe('1 of 3 rows failed: row 2.')
    expect(r.rows?.map((row) => [row.row, row.ok, row.values])).toEqual([
      [1, true, { customer: 'Ada', expected: 'Ada' }],
      [2, false, { customer: 'Grace', expected: 'Hopper' }],
      [3, true, { customer: 'Hal, "the" computer', expected: 'Hal' }]
    ])
    // every row ran, even after one failed, each typing its own values (row 2 stopped at its check)
    const customers = site.orders.slice(before).map((o) => new URLSearchParams(o).get('customer'))
    expect(customers).toEqual([expect.stringMatching(/^Ada \d{8}$/), expect.stringMatching(/^Hal, "the" computer \d{8}$/)])
    // a value generated for each row's run
    expect(r.rows![0].generated?.[0].value).not.toBe(r.rows![2].generated?.[0].value)
    expect(r.rows![0]).toMatchObject({ checks: { passed: 2, total: 2 } })
    expect(r.rows![1]).toMatchObject({ failedStepIndex: 2, checks: { passed: 0, total: 2 } })
    expect(r.rows![0].reportId).toBeUndefined()
    expect(progress.filter((p) => p.row === 3 && p.rows === 3)).not.toHaveLength(0)

    // the failed row's report names the row and its values
    const report = JSON.parse(await readFile(join(dir, 'reports', r.rows![1].reportId!, 'report.json'), 'utf8'))
    expect(report.row).toEqual({ row: 2, of: 3, file: 'customers.csv', values: { customer: 'Grace', expected: 'Hopper' } })
    expect(report.qaNote).toBe(
      `Automated replay with row 2 of 3 (customer = “Grace”, expected = “Hopper”) failed at step 3: ${r.rows![1].error}`
    )
    const html = renderReportHtml(report)
    expect(html).toContain('<tr><th><code>{{customer}}</code></th><td>Grace</td></tr><tr><th><code>{{expected}}</code></th><td>Hopper</td></tr>')
    expect(html).toContain('<code>{{expected}}</code> = “Hopper”, from row 2 of the data')
    // kept with the test's replays, without the values its data holds
    expect((await store.getTest(test.id)).replays?.at(-1)).toEqual(expect.objectContaining({ rows: keptReplay(r).rows }))

    // a missing saved state fails the replay once, not once per row: one result, one report, kept in its history
    await store.saveTest({ ...test, startState: 'Nobody' })
    const ordersNow = site.orders.length
    const noState = await c.replayTest(test.id)
    expect(noState).toMatchObject({ ok: false, error: expect.stringMatching(/^No state called “Nobody” is saved for /) })
    expect(noState.rows).toBeUndefined()
    expect(noState.reportId).toBeDefined()
    expect((await store.getTest(test.id)).replays?.at(-1)).toMatchObject({ ok: false, reportId: noState.reportId })
    expect(site.orders.length).toBe(ordersNow)

    // any other failure before a step is that row's: the rows after it still run
    await store.saveTest(test)
    let launches = 0
    const flaky = new Controller(
      store,
      async () => {
        if (launches++ === 0) throw new Error('Target closed')
        return (lastHandle = await launchExternal('chrome', { headless: true }))
      },
      () => undefined
    )
    const ordersBefore = site.orders.length
    const r2 = await flaky.replayTest(test.id)
    expect(r2.rows?.map((row) => [row.row, row.ok])).toEqual([
      [1, false],
      [2, false],
      [3, true]
    ])
    expect(r2.rows![0]).toMatchObject({ error: 'Target closed' })
    expect(r2.rows![0].failedStepIndex).toBeUndefined()
    expect(site.orders.length).toBe(ordersBefore + 1)

    // without data, replay is as before: once, with the suite's value
    const { data: _data, ...plain } = test
    await store.saveTest({ ...plain, steps: steps.map((s) => (s.type === 'check' && s.selector !== '#done' ? { ...s, expected: 'Suite' } : s)) })
    const once = await c.replayTest(test.id)
    expect(once).toMatchObject({ ok: true, checks: { passed: 2, total: 2 } })
    expect(once.rows).toBeUndefined()
    expect(new URLSearchParams(site.orders.at(-1)).get('customer')).toMatch(/^Suite \d{8}$/)
  })

  it('lets checks added while recording use the suite’s variables, as they stand', async () => {
    site.price = '£100.00'
    site.checkoutTotal = undefined
    const suite = await store.createSuite('Recorded variables')
    const price = await store.createVariable(suite.id, { name: 'price', value: '£100.00' })
    const c = controller()
    await c.startRecording({ name: 'Buy', place: { suiteId: suite.id }, startUrl: site.url + 'shop', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#price')
    await page.click('#buy')
    await page.waitForSelector('#total:has-text("Total")')
    const total = await pick(c, 'check', '#total')
    expect(c.addStep({ type: 'check', selector: total.selector, expected: 'Total: {{price}}', match: 'equals', actual: total.text })).toMatchObject({
      result: { ok: true, expected: 'Total: £100.00' }
    })
    // a change made while recording counts for the checks added after it
    await store.updateVariable(suite.id, price.id, { name: 'price', value: '£1' })
    await c.reloadSuiteVariables()
    expect(c.addStep({ type: 'check', selector: total.selector, expected: 'Total: {{price}}', match: 'equals', actual: total.text })).toMatchObject({
      result: { ok: false, expected: 'Total: £1' }
    })
    expect(() => c.addStep({ type: 'check', selector: total.selector, expected: '{{nobody}}', match: 'equals', actual: total.text })).toThrow(
      '{{nobody}} isn’t a suite variable or a value captured before this step.'
    )
    // a capture of the same name replaces the variable from then on; removing it leaves the variable's value
    expect(c.addStep({ type: 'capture', selector: total.selector, name: 'price', value: total.text })).toMatchObject({ type: 'capture' })
    expect(c.addStep({ type: 'check', selector: total.selector, expected: '{{price}}', match: 'equals', actual: total.text })).toMatchObject({
      result: { ok: true, expected: 'Total: £100.00' }
    })
    expect(() => c.removeStep(4)).not.toThrow() // the capture: step 6 still has the suite's {{price}}
    await c.finishRecording({ verdict: 'fail', qaNote: 'The price changed.' })
  })

  it('types text recorded with {{name}} in it as it is, even when the suite has the variable', async () => {
    const suite = await store.createSuite('Typed braces')
    await store.createVariable(suite.id, { name: 'customer', value: 'Ada' })
    const c = controller()
    await c.startRecording({ name: 'Braces', place: { suiteId: suite.id }, startUrl: site.url, browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#order')
    await page.click('input[name=customer]')
    await page.keyboard.type('Dear {{customer}}')
    await page.keyboard.press('Enter')
    await page.waitForSelector('#done')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps[2]).toMatchObject({ type: 'fill', value: 'Dear \\{{customer}}' })
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true })
    expect(site.orders.at(-1)).toBe('customer=Dear+%7B%7Bcustomer%7D%7D&pin=&size=s')
  })

  it('lets a capture replace a suite variable of the same name on replay', async () => {
    site.price = '£42.50'
    const c = controller()
    const suite = await store.createSuite('Shadowed variable')
    await store.createVariable(suite.id, { name: 'price', value: '£1' })
    const test = {
      id: Store.newId(),
      name: 'Price shown',
      suiteId: suite.id,
      startUrl: site.url + 'shop',
      browser: 'chrome' as const,
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url + 'shop', at: 0 },
        { type: 'check', selector: '#price', expected: '{{price}}', match: 'excludes', at: 0 },
        { type: 'capture', selector: '#price', name: 'price', value: '', at: 0 },
        { type: 'check', selector: '#price', expected: '{{price}}', match: 'equals', at: 0 }
      ] satisfies Step[]
    }
    await store.saveTest(test)
    try {
      // before the capture, {{price}} is the suite's £1, which the page doesn't show; after it, what the page showed
      expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 2, total: 2 } })
    } finally {
      site.price = '£100.00'
    }
  })

  it('binds suite variables in a database check’s query', async () => {
    const db = fakeDatabase()
    const c = controller(db.queries)
    const suite = await store.createSuite('Database variables')
    const env = await store.createEnvironment(suite.id, { name: 'Staging', baseUrl: site.url })
    await store.createVariable(suite.id, { name: 'price', value: '£100.00', byEnv: { [env.id]: '£120.00' } })
    const test = {
      id: Store.newId(),
      name: 'Paid order',
      suiteId: suite.id,
      startUrl: site.url,
      browser: 'chrome' as const,
      capture: { network: false, database: DB },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'query', query: QUERY, expected: 'paid', match: 'equals', at: 0 }
      ] satisfies Step[]
    }
    await store.saveTest(test)
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
    expect(db.seen.at(-1)!.params).toEqual(['£100.00'])
    expect(await c.replayTest(test.id, { environmentId: env.id })).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
    expect(db.seen.at(-1)!.params).toEqual(['£120.00'])
  })

  it('records a test that starts from a saved state, and edits which state it starts from', async () => {
    site.loginBroken = false
    const c = controller()
    await c.startRecording({ name: 'Sign in', startUrl: site.url + 'login', browser: 'chrome', capture: { network: false, database: null } })
    const login = lastHandle!.page!
    await login.waitForSelector('#login')
    await login.fill('input[name=email]', 'ada@example.com')
    await login.fill('input[name=password]', 'hunter2')
    await login.click('button[type=submit]')
    await login.waitForSelector('#welcome')
    // Storage is read from the page in view, so it must be on the site the state is for.
    await login.goto('about:blank')
    await expect(c.saveState('Ada')).rejects.toThrow(`Go to a page of ${new URL(site.url).origin} to save its state`)
    await login.goto(site.url + 'account')
    await c.saveState('Ada')
    await c.cancelRecording()

    const start = { name: 'My token', startUrl: site.url + 'me', browser: 'chrome' as const, capture: { network: false, database: null } }
    await expect(c.startRecording({ ...start, startState: 'Nobody' })).rejects.toThrow(`No state called “Nobody” is saved for ${new URL(site.url).origin}.`)
    expect(c.isRecording).toBe(false)

    await c.startRecording({ ...start, startState: ' Ada ' })
    const page = lastHandle!.page!
    await page.waitForSelector('#token:has-text("t-123")')
    expect(await page.textContent('#who')).toBe('Signed in')
    c.addStep({ type: 'check', selector: '#token', expected: 't-123', match: 'equals', actual: (await page.textContent('#token'))! })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    // The page the storage went in on is not a step.
    expect(result.test.steps.map(({ at: _at, ...s }) => s)).toEqual([
      { type: 'navigate', url: site.url + 'me' },
      { type: 'check', selector: '#token', expected: 't-123', match: 'equals' }
    ])
    expect(result.test.startState).toBe('Ada')
    expect(await c.replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    // Starting from an empty browser instead: no token.
    const edit = { name: result.test.name, startUrl: result.test.startUrl, browser: result.test.browser, steps: result.test.steps }
    expect((await c.updateTest(result.test.id, { ...edit, startState: '  ' })).startState).toBeUndefined()
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: false, failedStepIndex: 1 })
    expect((await c.updateTest(result.test.id, { ...edit, startState: 'Ada' })).startState).toBe('Ada')
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true })
  })

  it('replaces the cookies and site data a browser already has when loading a state', async () => {
    const h = await launchExternal('chrome', { headless: true })
    try {
      const origin = new URL(site.url).origin
      const page = h.page!
      const auth = { name: 'auth', value: 'yes', domain: '127.0.0.1', path: '/', httpOnly: true, secure: false }
      await loadState(h.session, { name: 'Ada', origin, cookies: [auth], origins: [{ origin, localStorage: [{ name: 'token', value: 't-123' }] }] })
      await page.goto(site.url + 'me')
      expect([await page.textContent('#who'), await page.textContent('#token')]).toEqual(['Signed in', 't-123'])
      // Back goes to a blank page, as in a new browser, not to the page the storage was written on.
      await page.goBack()
      expect(page.url()).toBe('about:blank')
      expect(site.paths).not.toContain('/__retora_state__')
      // A state with no storage still takes away what the last one left, as in the in-app browser, which keeps its data.
      await loadState(h.session, { name: 'Guest', origin, cookies: [], origins: [] })
      await page.goto(site.url + 'me')
      expect([await page.textContent('#who'), await page.textContent('#token')]).toEqual(['Signed out', 'No token'])
    } finally {
      await h.close()
    }
  })

  it('saves a sign-in that ends on another site than the test starts on, and waits for a dialog to be answered', async () => {
    site.loginBroken = false
    const c = controller()
    // The same fixture under two names: the test starts on localhost, the sign-in happens on 127.0.0.1,
    // in a sign-in window opened while paused, so not recorded; its storage is kept all the same.
    const other = site.url.replace('127.0.0.1', 'localhost')
    await c.startRecording({ name: 'Sign in elsewhere', startUrl: other + 'me', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#who')
    await c.pauseRecording()
    const [popup] = await Promise.all([page.context().waitForEvent('page'), page.evaluate((u) => void window.open(u), site.url + 'login')])
    await popup.waitForSelector('#login')
    await popup.fill('input[name=email]', 'ada@example.com')
    await popup.fill('input[name=password]', 'hunter2')
    await popup.click('button[type=submit]')
    await popup.waitForSelector('#welcome')
    await c.resumeRecording()

    // a dialog stops the page from running anything, so saving waits for it to be answered
    void page.evaluate(() => setTimeout(() => alert('Hello'))).catch(() => undefined)
    await expect.poll(() => c.saveState('Elsewhere').then(() => 'saved', (e: Error) => e.message)).toBe('Answer the dialog in the browser first.')
    await lastHandle!.session.send('Page.handleJavaScriptDialog', { accept: true })

    // kept for the site the test starts on, with the other site's storage
    expect(await c.saveState(' Else\nwhere ')).toMatchObject({ name: 'Else where', origin: new URL(other).origin })
    expect(await c.saveState('Elsewhere')).toMatchObject({ name: 'Elsewhere', origin: new URL(other).origin })
    await expect(c.saveState('x'.repeat(101))).rejects.toThrow('Keep the state’s name to 100 characters.')
    await c.cancelRecording()
    expect((await store.findState('elsewhere', new URL(other).origin))!.origins).toEqual([
      { origin: new URL(site.url).origin, localStorage: [{ name: 'token', value: 't-123' }] }
    ])
    const listed = (await store.listStates()).find((st) => st.name === 'Elsewhere')!
    expect(Object.keys(listed).sort()).toEqual(['id', 'name', 'origin', 'savedAt']) // no cookies or tokens
    if (process.platform !== 'win32') expect((await stat(join(dir, 'states.json'))).mode & 0o777).toBe(0o600)

    const test: TestCase = {
      id: Store.newId(),
      name: 'Signed in elsewhere',
      startUrl: other + 'me',
      browser: 'chrome',
      capture: { network: false, database: null },
      startState: 'Elsewhere',
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: other + 'me', at: 0 },
        { type: 'navigate', url: site.url + 'me', at: 0 },
        { type: 'check', selector: '#who', expected: 'Signed in', match: 'equals', at: 0 },
        { type: 'check', selector: '#token', expected: 't-123', match: 'equals', at: 0 }
      ]
    }
    await store.saveTest(test)
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 2, total: 2 } })
  })

  it('says when the saved states file is damaged', async () => {
    const d = await mkdtemp(join(tmpdir(), 'retora-states-'))
    try {
      const s = new Store(d, new MemoryVault())
      await writeFile(join(d, 'states.json'), '{ not json')
      await expect(s.listStates()).rejects.toThrow(`The saved states file is damaged: ${join(d, 'states.json')}.`)
      await expect(s.findState('Ada', 'https://shop.example')).rejects.toThrow('damaged')
      await writeFile(join(d, 'states.json'), '[null]')
      await expect(s.listStates()).rejects.toThrow('damaged')
      const ok = { id: 'a', name: 'Ada', origin: 'https://shop.example', savedAt: 1, cookies: [], origins: [] }
      await writeFile(join(d, 'states.json'), JSON.stringify([{ ...ok, origins: [null] }]))
      await expect(s.listStates()).rejects.toThrow('damaged')
      await writeFile(join(d, 'states.json'), JSON.stringify([ok]))
      expect(await s.listStates()).toEqual([{ id: 'a', name: 'Ada', origin: 'https://shop.example', savedAt: 1 }])
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('fails a save when a tab doesn’t give its storage in time', async () => {
    const stuck: CdpSession = { send: () => new Promise(() => undefined), on: () => undefined }
    await expect(captureState([stuck], 'https://shop.example', 50)).rejects.toThrow('A tab didn’t give its storage')
  })

  it('keeps a start state only on a test that opens a site', () => {
    const edit = { name: 'Local file', startUrl: 'file:///C:/shop.html', browser: 'chrome' as const, steps: [{ type: 'navigate' as const, url: 'file:///C:/shop.html', at: 0 }] }
    expect(() => validateEdit({ ...edit, startState: 'Ada' })).toThrow('A test that opens a file can’t save or start from a state.')
    expect(validateEdit(edit).startState).toBeUndefined()
  })

  const sizeCheck = (expected: string): Step => ({ type: 'check', selector: '#size', expected, match: 'equals', at: 0 })

  it('records and replays at the test’s device', async () => {
    const c = controller()
    const iphone = DEVICES.find((d) => d.device === 'iPhone 15')!
    await c.startRecording({ name: 'On a phone', startUrl: site.url + 'screen', browser: 'chrome', screen: iphone, capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#size:has-text("x")')
    expect(await page.textContent('#size')).toBe('393x659 touch:true ua:iPhone')
    expect(await page.textContent('#device')).toBe('portrait-primary mobile:true')
    expect(await page.textContent('#hints')).toBe('?1 "iOS"')
    await page.click('#go')
    const recorded = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (recorded.kind !== 'test') throw new Error('expected a test')
    expect(recorded.test.screen).toEqual(iphone)

    // the replay runs at the same device; a check sees the phone's size
    const test = await store.getTest(recorded.test.id)
    await store.saveTest({ ...test, steps: [...test.steps, sizeCheck('393x659 touch:true ua:iPhone')] })
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
  })

  it('runs a popup the page opens at the test’s device too', async () => {
    const c = controller()
    const test = {
      id: Store.newId(),
      name: 'Phone popup',
      startUrl: site.url + 'screen-popup',
      browser: 'chrome' as const,
      screen: DEVICES.find((d) => d.device === 'iPhone 15'),
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate' as const, url: site.url + 'screen-popup', at: 0 },
        { type: 'click' as const, selector: '#open', at: 0 },
        { ...sizeCheck('393x659 touch:true ua:iPhone'), tab: 1 },
        // it opened at that size, not the 500 × 400 it asked for
        { type: 'check' as const, selector: '#first', expected: '393x659', match: 'equals' as const, at: 0, tab: 1 }
      ]
    }
    await store.saveTest(test)
    expect(await c.replayTest(test.id)).toEqual({ ok: true, checks: { passed: 2, total: 2 } })
  })

  it('notes the size a recording had in its report, even once its browser has closed', async () => {
    const recorded: Step[] = []
    const c = new Controller(
      store,
      async () => (lastHandle = await launchExternal('chrome', { headless: true })),
      (channel, step) => channel === 'record:step' && recorded.push(step as Step)
    )
    await c.startRecording({ name: 'Closed early', startUrl: site.url + 'screen', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#size:has-text("x")')
    await page.click('#go')
    await expect.poll(() => recorded.some((s) => s.type === 'click')).toBe(true)
    await lastHandle!.close()
    const result = await c.finishRecording({ verdict: 'fail', qaNote: 'Closed' })
    if (result.kind !== 'report') throw new Error('expected a report')
    const report = JSON.parse(await readFile(join(dir, 'reports', result.report.id, 'report.json'), 'utf8'))
    expect(report.screenshot).toBeUndefined()
    expect(report.screen).toEqual({ width: 1280, height: 800 })

    // with no step to measure, the size the page had as recording began
    await c.startRecording({ name: 'Closed at once', startUrl: site.url + 'screen', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#size:has-text("x")')
    await lastHandle!.close()
    const early = await c.finishRecording({ verdict: 'fail', qaNote: 'Closed' })
    if (early.kind !== 'report') throw new Error('expected a report')
    expect(JSON.parse(await readFile(join(dir, 'reports', early.report.id, 'report.json'), 'utf8')).screen).toEqual({ width: 1280, height: 800 })
  })

  it('replays at an edited screen size, and reports the size used', async () => {
    const c = controller()
    const test = {
      id: Store.newId(),
      name: 'Sized',
      startUrl: site.url + 'screen',
      browser: 'chrome' as const,
      screen: DEVICES.find((d) => d.device === 'iPhone 15'),
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [{ type: 'navigate' as const, url: site.url + 'screen', at: 0 }, sizeCheck('wide')]
    }
    await store.saveTest(test)
    const report = async (id: string): Promise<{ json: { screen?: unknown }; html: string }> => ({
      json: JSON.parse(await readFile(join(dir, 'reports', id, 'report.json'), 'utf8')),
      html: await readFile(join(dir, 'reports', id, 'report.html'), 'utf8')
    })

    // a failing replay's report names the device
    const phone = await c.replayTest(test.id)
    expect(phone.error).toContain('it showed “393x659 touch:true ua:iPhone”')
    const r1 = await report(phone.reportId!)
    expect(r1.json.screen).toEqual(test.screen)
    expect(r1.html).toContain('iPhone 15 (393 × 659)')

    // a plain window size, set in the editor
    const edit = { name: test.name, startUrl: test.startUrl, browser: 'chrome' as const, steps: test.steps }
    await c.updateTest(test.id, { ...edit, screen: { width: 1024, height: 700 } })
    const sized = await c.replayTest(test.id)
    expect(sized.error).toContain('it showed “1024x700 touch:false ua:desktop”')
    expect((await report(sized.reportId!)).html).toContain('1024 × 700 screen')

    // without one, the report notes the size the browser had
    await c.updateTest(test.id, { ...edit, screen: null })
    expect((await store.getTest(test.id)).screen).toBeUndefined()
    const unsized = await c.replayTest(test.id)
    const r3 = await report(unsized.reportId!)
    expect(r3.json.screen).toEqual({ width: 1280, height: 800 })
    expect(r3.html).toContain('1280 × 800 screen')
  }, 120_000)

  /** Every pixel of a PNG, as #rrggbb, with how many there are of each. */
  const colours = (png: Buffer | string): Map<string, number> => {
    const img = PNG.sync.read(typeof png === 'string' ? Buffer.from(png, 'base64') : png)
    const out = new Map<string, number>()
    for (let i = 0; i < img.data.length; i += 4) {
      const hex = '#' + [0, 1, 2].map((k) => img.data[i + k].toString(16).padStart(2, '0')).join('')
      out.set(hex, (out.get(hex) ?? 0) + 1)
    }
    return out
  }

  it('checks how an element looks against its baseline, shows the difference and accepts a new baseline', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120 })
    await c.startRecording({ name: 'Badge', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#badge')
    const shot = await c.screenshot({ selector: '#badge' })
    expect(shot).toMatchObject({ width: 120, height: 40 })
    // the picture is of the badge, and only the badge
    expect([...colours(shot.image)]).toEqual([['#0891b2', 120 * 40]])
    await expect(c.screenshot({ selector: '#nothing' })).rejects.toThrow('#nothing was not found, so no picture was taken.')
    await expect(c.screenshot({ selector: '@url' })).rejects.toThrow('Pick an element, or the page')
    expect(() => c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 1.5 })).toThrow('between 0% and 100%')
    expect(c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 0.01 })).toMatchObject({
      type: 'screenshot',
      selector: '#badge',
      baseline: shot.shot,
      viewport: { width: 1280, height: 800, scale: 1 },
      result: { ok: true, diff: 0 }
    })
    expect(() => c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 0.01 })).toThrow('already a check')
    expect(() => c.addStep({ type: 'screenshot', shot: 'made-up', threshold: 0.01 })).toThrow('Take the picture again')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    const id = result.test.id
    expect(result.test.steps[1]).not.toHaveProperty('result')
    expect(describeStep(result.test.steps[1])).toBe('Check #badge looks like its baseline screenshot (up to 1% different)')
    expect((await store.readBaseline(id, shot.shot)).png.toString('base64')).toBe(shot.image)

    expect(await c.replayTest(id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })

    // the badge changes colour: every pixel of it differs
    site.look.color = '#b91c1c'
    const failed = await c.replayTest(id)
    expect(failed).toMatchObject({ ok: false, failedStepIndex: 1, checks: { passed: 0, total: 1 } })
    expect(failed.error).toBe('Expected #badge to look like its baseline screenshot. 100% of pixels differ from the baseline, more than the 1% allowed.')
    const reportDir = join(dir, 'reports', failed.reportId!)
    const report = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'))
    expect(report.shots).toBeUndefined() // pictures stay out of report.json
    expect(report.newBaselines).toEqual([1])
    expect(report.steps[1].result).toEqual({ ok: false, diff: 1 })
    const html = await readFile(join(reportDir, 'report.html'), 'utf8')
    for (const label of ['Baseline', 'Actual', 'Difference']) expect(html).toContain(`alt="${label} picture, step 2"`)
    expect(html).toContain('Accept step 2 as new baseline')
    const pictures = [...html.matchAll(/alt="(\w+) picture, step 2" src="data:image\/png;base64,([^"]+)"/g)].map((m) => [m[1], m[2]])
    expect(pictures.map(([label]) => label)).toEqual(['Baseline', 'Actual', 'Difference'])
    expect(colours(pictures[0][1]).get('#0891b2')).toBe(120 * 40)
    expect(colours(pictures[1][1]).get('#b91c1c')).toBe(120 * 40)
    expect(colours(pictures[2][1]).get('#ff0000')).toBe(120 * 40) // every pixel differs, in red
    expect((await store.listReports()).find((r) => r.id === failed.reportId)).toMatchObject({ unmetChecks: 1, newBaselines: [1] })

    // the badge changes again before anyone looks: a later replay fails with a green badge
    site.look.color = '#15803d'
    const later = await c.replayTest(id)
    expect(later).toMatchObject({ ok: false, failedStepIndex: 1 })
    await expect(c.acceptBaseline(failed.reportId!, 0)).rejects.toThrow('no new picture')
    // a picture that can't be read isn't accepted, and stays on offer
    const laterShot = join(dir, 'reports', later.reportId!, 'shot-1.png')
    const whole = await readFile(laterShot)
    await writeFile(laterShot, whole.subarray(0, 100))
    await expect(c.acceptBaseline(later.reportId!, 1)).rejects.toThrow('can’t be read')
    await writeFile(laterShot, whole)
    // accepting the newer picture makes the replay pass
    await c.acceptBaseline(later.reportId!, 1)
    expect((await store.listReports()).find((r) => r.id === later.reportId)).not.toHaveProperty('newBaselines')
    expect(await c.replayTest(id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
    await expect(c.acceptBaseline(later.reportId!, 1)).rejects.toThrow('no new picture') // accepted once
    // the older report's picture can't undo it
    await expect(c.acceptBaseline(failed.reportId!, 1)).rejects.toThrow('The baseline changed since this replay.')
    expect((await store.readBaseline(id, shot.shot)).png.equals(whole)).toBe(true)
    // back to blue, accepted from a report that compared with green: the first report, which compared with the
    // earlier blue, still can't be accepted
    site.look.color = '#0891b2'
    const back = await c.replayTest(id)
    expect(back).toMatchObject({ ok: false, failedStepIndex: 1 })
    await c.acceptBaseline(back.reportId!, 1)
    await expect(c.acceptBaseline(failed.reportId!, 1)).rejects.toThrow('The baseline changed since this replay.')
    // a hidden badge isn't taken for the page behind it
    site.look.hidden = true
    expect((await c.replayTest(id)).error).toBe('Expected #badge to look like its baseline screenshot. #badge is hidden, so no picture was taken.')
    site.look.hidden = false

    // a few pixels differ: within the threshold it passes, beyond it fails
    site.look.width = 121
    const edit = (threshold: unknown, extra: object = {}) => ({
      ...result.test,
      steps: result.test.steps.map((s) => (s.type === 'screenshot' ? { ...s, threshold, ...extra } : s)) as Step[]
    })
    const resized = await c.replayTest(id)
    expect(resized.error).toContain('The picture is 121×40 pixels, but the baseline is 120×40.')
    // a change in size fails whatever the threshold
    await c.updateTest(id, edit(1))
    expect((await c.replayTest(id)).error).toContain('The picture is 121×40 pixels')

    // an edit keeps the baseline and page size, and can't point at another picture or another page size
    await c.updateTest(id, edit(0.5, { viewport: { width: 10, height: 10, scale: 1 } }))
    const edited = await store.getTest(id)
    expect(edited.steps[1]).toMatchObject({ baseline: shot.shot, viewport: { width: 1280, height: 800, scale: 1 }, threshold: 0.5 })
    await expect(c.updateTest(id, edit(0.5, { baseline: 'other' }))).rejects.toThrow('no such baseline picture')
    await expect(c.updateTest(id, edit(2))).rejects.toThrow('Step 2: Allow between 0% and 100% of pixels to differ.')
    await expect(c.updateTest(id, edit('1.5'))).rejects.toThrow('between 0% and 100%')
    await expect(c.updateTest(id, { ...edit(0.5), steps: [...edit(0.5).steps, edit(0.5).steps[1]] })).rejects.toThrow(
      'Step 3 has the same baseline picture as step 2.'
    )

    // removing the check removes its picture, as does deleting the test
    await c.updateTest(id, { ...edited, steps: edited.steps.slice(0, 1) })
    await expect(store.readBaseline(id, shot.shot)).rejects.toThrow()
    await expect(c.acceptBaseline(failed.reportId!, 1)).rejects.toThrow()
    await store.deleteTest(id)
    expect(existsSync(join(dir, 'baselines', id))).toBe(false)
  }, 180_000)

  it('pictures the page where it was scrolled to, with the pointer off the page', async () => {
    const recorded: unknown[] = []
    const c = new Controller(
      store,
      async () => (lastHandle = await launchExternal('chrome', { headless: true })),
      (channel, step) => void (channel === 'record:step' && recorded.push(step))
    )
    Object.assign(site.look, { color: '#0891b2', width: 120 })
    await c.startRecording({ name: 'Scrolled badge', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.click('#badge')
    // the user goes to Retora to add the check, so the badge isn't hovered
    await page.mouse.move(600, 700)
    await page.evaluate(() => scrollTo({ top: 10, behavior: 'instant' }))
    const shot = await c.screenshot({ selector: PAGE })
    expect(shot).toMatchObject({ width: 1280, height: 800 })
    expect(c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 0 })).toMatchObject({ selector: PAGE, scroll: { x: 0, y: 10 } })

    // a picture taken before more steps were recorded can't be added after them
    const stale = await c.screenshot({ selector: PAGE })
    const before = recorded.length
    await page.click('h1')
    await expect.poll(() => recorded.length).toBeGreaterThan(before)
    expect(() => c.addStep({ type: 'screenshot', shot: stale.shot, threshold: 0 })).toThrow('Take it again')

    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(describeStep(result.test.steps[2])).toBe('Check the page looks like its baseline screenshot (up to 0% different)')
    // the replay clicks the badge, leaving the pointer on it, and starts at the top of the page
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
  }, 180_000)

  it('pictures an element inside a cross-site iframe where it shows on the page', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120 })
    await c.startRecording({ name: 'Framed badge', startUrl: site.url + 'look-frame', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.frameLocator('#shop').locator('#badge').waitFor()
    const picked = c.pickElement('check')
    await page.frameLocator('#shop').locator('[data-retora-pick]').first().waitFor({ state: 'attached' })
    await clickIn(page, ['#shop'], '#badge', false)
    const badge = await picked
    expect(badge).toMatchObject({ selector: '#badge', frame: ['#shop'] })
    const shot = await c.screenshot(badge!)
    expect(shot).toMatchObject({ width: 120, height: 40 })
    expect([...colours(shot.image)]).toEqual([['#0891b2', 120 * 40]])
    // the same selector on the top page finds nothing
    await expect(c.screenshot({ selector: '#badge' })).rejects.toThrow('#badge was not found')
    const shot2 = await c.screenshot(badge!)
    expect(c.addStep({ type: 'screenshot', shot: shot2.shot, threshold: 0 })).toMatchObject({ selector: '#badge', frame: ['#shop'] })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
    site.look.color = '#b91c1c'
    const failed = await c.replayTest(result.test.id)
    expect(failed.error).toBe('Expected #badge in iframe #shop to look like its baseline screenshot. 100% of pixels differ from the baseline, more than the 0% allowed.')
    site.look.color = '#0891b2'
  }, 180_000)

  it('compares pictures by colour, ignoring anti-aliasing, over the larger size', () => {
    const png = (w: number, h: number, paint: (x: number, y: number) => [number, number, number]): Buffer => {
      const img = new PNG({ width: w, height: h })
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const [r, g, b] = paint(x, y)
          img.data.set([r, g, b, 255], (y * w + x) * 4)
        }
      return PNG.sync.write(img)
    }
    const white = png(10, 10, () => [255, 255, 255])
    expect(compareShots(white, white)).toEqual({ diff: 0 })
    // a barely different white doesn't count
    expect(compareShots(white, png(10, 10, () => [250, 250, 250])).diff).toBe(0)
    // one black pixel in a hundred
    expect(compareShots(white, png(10, 10, (x, y) => (x === 4 && y === 4 ? [0, 0, 0] : [255, 255, 255]))).diff).toBe(0.01)
    // a wider picture: the extra column differs, over 11×10 pixels
    expect(compareShots(white, png(11, 10, () => [255, 255, 255]))).toEqual({ diff: 10 / 110, resized: { from: '10×10', to: '11×10' } })
    // turned on its side: the pixels only one has differ, not those neither has
    expect(compareShots(png(40, 10, () => [255, 255, 255]), png(10, 40, () => [255, 255, 255])).diff).toBe(600 / 700)
  }, 10_000)

  it('leaves regions drawn on a baseline out of the comparison, and outlines them in the report', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    await c.startRecording({ name: 'Changing badge', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#badge')
    // the badge stands in for a date or an ad that changes on every run
    const badge = await page.evaluate(() => {
      const r = document.getElementById('badge')!.getBoundingClientRect()
      return { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) }
    })
    const whole = await c.screenshot({ selector: PAGE })
    expect(whole).toMatchObject({ width: 1280, height: 800 })
    // a region must be on the picture
    expect(() => c.addStep({ type: 'screenshot', shot: whole.shot, threshold: 0, ignore: [{ x: 1280, y: 0, width: 10, height: 10 }] })).toThrow(
      'Ignored region 1 is outside the picture.'
    )
    expect(() => c.addStep({ type: 'screenshot', shot: whole.shot, threshold: 0, ignore: [{ x: -1, y: 0, width: 10, height: 10 }] })).toThrow(
      'Ignored region 1 isn’t a rectangle on the picture.'
    )
    // one reaching past it is cut to it
    const around = { x: badge.x - 2, y: badge.y - 2, width: badge.width + 4, height: badge.height + 4 }
    expect(c.addStep({ type: 'screenshot', shot: whole.shot, threshold: 0, ignore: [around, { x: 1270, y: 790, width: 50, height: 50 }] })).toMatchObject({
      ignore: [around, { x: 1270, y: 790, width: 10, height: 10 }]
    })
    // the badge's own check ignores its left half
    const half = await c.screenshot({ selector: '#badge' })
    c.addStep({ type: 'screenshot', shot: half.shot, threshold: 0, ignore: [{ x: 0, y: 0, width: 60, height: 40 }] })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    const id = result.test.id
    expect(describeStep(result.test.steps[1])).toBe('Check the page looks like its baseline screenshot (up to 0% different, 2 regions ignored)')
    expect(describeStep(result.test.steps[2])).toBe('Check #badge looks like its baseline screenshot (up to 0% different, 1 region ignored)')
    expect(await c.replayTest(id)).toMatchObject({ ok: true, checks: { passed: 2, total: 2 } })

    // the badge turns red: the page's check doesn't see it; the badge's sees its right half, all of what it compares
    site.look.color = '#b91c1c'
    const failed = await c.replayTest(id)
    expect(failed).toMatchObject({ ok: false, failedStepIndex: 2, checks: { passed: 1, total: 2 } })
    expect(failed.error).toBe('Expected #badge to look like its baseline screenshot. 100% of the pixels compared differ from the baseline, more than the 0% allowed.')
    const reportDir = join(dir, 'reports', failed.reportId!)
    const json = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'))
    expect(json.steps[1].result).toEqual({ ok: true, diff: 0 })
    expect(json.steps[2].result).toEqual({ ok: false, diff: 1 })
    const html = await readFile(join(reportDir, 'report.html'), 'utf8')
    expect(html).toContain('#badge looks like its baseline screenshot (up to 0% different, 1 region ignored)')
    expect(html).toContain('100% of the pixels compared differ from the baseline, more than the 0% allowed')
    expect(html).toContain('Looks like the baseline (0% of the pixels compared differ, up to 0% allowed)')
    // each picture of the badge has its left half outlined
    const outlined = [...html.matchAll(/alt="(\w+) picture, step 3, 1 region outlined as ignored" src="data:image\/png;base64,([^"]+)">(<span class="ign"[^>]*><\/span>)/g)]
    expect(outlined.map((m) => m[1])).toEqual(['Baseline', 'Actual', 'Difference'])
    for (const m of outlined) expect(m[3]).toContain('style="left:0%;top:0%;width:50%;height:100%"')
    expect(colours(outlined[2][2]).get('#ff0000')).toBe(60 * 40) // only the right half differs, in red
    // the page's met check shows its baseline with both regions
    const pageShot = /alt="Baseline picture, step 2, 2 regions outlined as ignored" src="[^"]+">((?:<span class="ign"[^>]*><\/span>)+)/.exec(html)
    expect(pageShot?.[1].match(/class="ign"/g)).toHaveLength(2)
    expect(html).toContain('2 regions ignored: what shows there doesn’t count.')

    // a new baseline keeps the regions
    await c.acceptBaseline(failed.reportId!, 2)
    expect(await c.replayTest(id)).toMatchObject({ ok: true, checks: { passed: 2, total: 2 } })
    expect((await store.getTest(id)).steps[2]).toMatchObject({ ignore: [{ x: 0, y: 0, width: 60, height: 40 }] })

    // the badge narrows to 50px: the report outlines only what the run left out (the 50×40 both pictures have), and
    // accepting the narrower picture cuts the region to it
    site.look.width = 50
    const narrower = await c.replayTest(id)
    expect(narrower).toMatchObject({ ok: false, failedStepIndex: 2 })
    expect(narrower.error).toContain('The picture is 50×40 pixels, but the baseline is 120×40.')
    const narrowHtml = await readFile(join(dir, 'reports', narrower.reportId!, 'report.html'), 'utf8')
    const outlines = (label: string) => new RegExp(`alt="${label} picture, step 3, 1 region outlined as ignored" src="[^"]+">(<span class="ign" style="([^"]+)")`).exec(narrowHtml)?.[2]
    expect(outlines('Baseline')).toBe('left:0%;top:0%;width:41.6667%;height:100%')
    expect(outlines('Actual')).toBe('left:0%;top:0%;width:100%;height:100%')
    expect(outlines('Difference')).toBe('left:0%;top:0%;width:41.6667%;height:100%')
    await c.acceptBaseline(narrower.reportId!, 2)
    expect((await store.getTest(id)).steps[2]).toMatchObject({ ignore: [{ x: 0, y: 0, width: 50, height: 40 }] })
    expect((await store.getTest(id)).name).toBe('Changing badge')
    expect(await c.replayTest(id)).toMatchObject({ ok: true })
    site.look.width = 120

    // without its regions, the page's check sees the badge changed
    const saved = await store.getTest(id)
    const withRegions = (ignore: unknown) => ({ ...saved, steps: saved.steps.map((s, i) => (i === 1 ? { ...s, ignore } : s)) as Step[] })
    site.look.color = '#15803d'
    await c.updateTest(id, withRegions(undefined))
    expect((await store.getTest(id)).steps[1]).not.toHaveProperty('ignore')
    const unmasked = await c.replayTest(id)
    expect(unmasked).toMatchObject({ ok: false, failedStepIndex: 1 })
    expect(unmasked.error).toMatch(/^Expected the page to look like its baseline screenshot\. [\d.]+% of pixels differ from the baseline, more than the 0% allowed\.$/)
    // an edit draws them again, cut to the picture; one off the picture goes
    await c.updateTest(id, withRegions([{ ...around, width: 5000 }, { x: 0, y: 800, width: 1, height: 1 }]))
    expect((await store.getTest(id)).steps[1]).toMatchObject({ ignore: [{ ...around, width: 1280 - around.x }] })
    await expect(c.updateTest(id, withRegions([{ x: 0, y: 0, width: 0, height: 1 }]))).rejects.toThrow('Step 2: Ignored region 1 isn’t a rectangle on the picture.')
    expect((await c.replayTest(id)).failedStepIndex).toBe(2) // the page passes again; the badge is wider than its baseline
    // the editor reads the baseline to draw on
    expect(await c.baselinePicture(id, saved.steps[1].type === 'screenshot' ? saved.steps[1].baseline : '')).toMatchObject({ width: 1280, height: 800 })
    expect(await c.baselinePicture(id, 'missing')).toBeNull()
    expect(await c.baselinePicture(id, '../x')).toBeNull()

    // a smaller baseline, accepted since the regions were drawn: an edit cuts them to it, drops one wholly off it, and
    // still saves; replays skip what's off the picture meanwhile
    const badgeBaseline = saved.steps[2].type === 'screenshot' ? saved.steps[2].baseline : ''
    await store.saveBaseline(id, badgeBaseline, PNG.sync.write(new PNG({ width: 50, height: 20 })))
    const now = await store.getTest(id)
    await c.updateTest(id, {
      ...now,
      name: 'Changing badge, renamed',
      steps: now.steps.map((s, i) => (i === 2 ? { ...s, ignore: [{ x: 0, y: 0, width: 60, height: 40 }, { x: 55, y: 0, width: 5, height: 5 }] } : s)) as Step[]
    })
    expect((await store.getTest(id)).steps[2]).toMatchObject({ ignore: [{ x: 0, y: 0, width: 50, height: 20 }] })
    await c.updateTest(id, { ...now, steps: now.steps.map((s, i) => (i === 2 ? { ...s, ignore: [{ x: 55, y: 0, width: 5, height: 5 }] } : s)) as Step[] })
    expect((await store.getTest(id)).steps[2]).not.toHaveProperty('ignore')
    // a baseline that doesn't say its size (corrupt) leaves an edit's regions as they are
    await store.saveBaseline(id, badgeBaseline, Buffer.alloc(40))
    await c.updateTest(id, { ...now, steps: now.steps.map((s, i) => (i === 2 ? { ...s, ignore: [{ x: 1, y: 2, width: 3, height: 4 }] } : s)) as Step[] })
    expect((await store.getTest(id)).steps[2]).toMatchObject({ ignore: [{ x: 1, y: 2, width: 3, height: 4 }] })
    site.look.color = '#0891b2'
  }, 180_000)
  it('pictures only what shows of an element a scrolling box clips, and hides scrollbars while it does', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff' })
    await c.startRecording({ name: 'Clipped', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#tall')
    const shot = await c.screenshot({ selector: '#tall' })
    // the box's inside, without its border or scrollbar, not the whole 250px-tall element
    expect(shot).toMatchObject({ width: 200, height: 100 })
    expect(await page.evaluate(() => document.getElementById('__retora-no-scrollbars'))).toBeNull() // shown again after
    c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 0 })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    // what's under the box changes, not what shows of the element
    site.look.below = '#b91c1c'
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
    site.look.below = '#ffffff'
  }, 180_000)

  it('pictures only what shows of an element in an iframe that a box on the page clips', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    await c.startRecording({ name: 'Clipped frame', startUrl: site.url + 'look-clipped-frame', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.frameLocator('#shop').locator('#badge').waitFor()
    const shot = await c.screenshot({ selector: '#badge', frame: ['#shop'] })
    // the box is 100px wide: scrolled to show as much of the 120px badge as it can, it shows 100px of it
    expect(shot).toMatchObject({ width: 100, height: 40 })
    expect([...colours(shot.image)].map(([hex]) => hex)).toEqual(['#0891b2'])
    await c.cancelRecording()
  }, 60_000)

  it('fails a page check with backup locators once its wait is over', async () => {
    const c = controller()
    const id = Store.newId()
    const img = new PNG({ width: 10, height: 10 })
    await store.saveBaseline(id, 'b1', PNG.sync.write(img))
    await store.saveTest({
      id,
      name: 'Page with backups',
      startUrl: site.url + 'look',
      browser: 'chrome',
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url + 'look', at: 1 },
        {
          type: 'screenshot',
          selector: PAGE,
          fallbacks: [{ kind: 'role', role: 'main', name: 'Shop' }],
          baseline: 'b1',
          viewport: { width: 1280, height: 800, scale: 1 },
          threshold: 0.01,
          waitMs: 1000,
          at: 2
        }
      ]
    })
    const started = Date.now()
    const result = await c.replayTest(id)
    expect(result).toMatchObject({ ok: false, failedStepIndex: 1 })
    expect(result.error).toContain('The picture is 1280×800 pixels, but the baseline is 10×10.')
    expect(Date.now() - started).toBeLessThan(30_000)
  }, 60_000)

  it('lists only well-formed new baselines of a report', () => {
    const r = { id: 'r', testName: 'T', source: 'replay', qaNote: '', createdAt: 1, steps: [] } as unknown as Parameters<typeof reportSummary>[0]
    expect(reportSummary({ ...r, newBaselines: '1' as unknown as number[] }, false)).not.toHaveProperty('newBaselines')
    expect(reportSummary({ ...r, newBaselines: [1, -1, 1.5, 'x' as unknown as number] }, false)).toMatchObject({ newBaselines: [1] })
  })
  it('pictures a field being typed in the same each time, without its blinking caret', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff' })
    await c.startRecording({ name: 'Typed field', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.click('#email')
    await page.keyboard.type('ada@farm.example')
    const shot = await c.screenshot({ selector: '#email' })
    c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 0 })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    // the replay types and leaves the field focused, its caret blinking
    for (let i = 0; i < 3; i++) expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
  }, 180_000)
  it('pictures what shows of an element in a scaled box, and of a fixed one half off the page', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    await c.startRecording({ name: 'Scaled and fixed', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#scaled')
    // the 50px box is drawn at 100px, so 100px of the element show, and all of them are its own
    const scaled = await c.screenshot({ selector: '#scaled' })
    expect(scaled).toMatchObject({ width: 100, height: 100 })
    expect([...colours(scaled.image)].map(([hex]) => hex)).toEqual(['#15803d'])
    // half of the fixed corner is off the page: only the half that shows
    const corner = await c.screenshot({ selector: '#corner' })
    expect(corner).toMatchObject({ width: 50, height: 40 })
    expect([...colours(corner.image)].map(([hex]) => hex)).toEqual(['#b91c1c'])
    await c.cancelRecording()
  }, 60_000)
  it('pictures a menu that shows outside the box it’s in, and leaves the page where the user had it', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    await c.startRecording({ name: 'Menu', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#menu')
    // absolutely positioned against a box outside the overflow: hidden one, so all of it shows
    const menu = await c.screenshot({ selector: '#menu' })
    expect(menu).toMatchObject({ width: 80, height: 60 })
    expect([...colours(menu.image)].map(([hex]) => hex)).toEqual(['#7c3aed'])
    // the footer is scrolled into view for its picture, then the page goes back to the top
    const footer = await c.screenshot({ selector: '#footer' })
    expect(footer).toMatchObject({ height: 40 })
    expect(await page.evaluate(() => scrollY)).toBe(0)
    await c.cancelRecording()
  }, 60_000)
  it('pictures what a display: contents box and an overflow-clip-margin let show', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    await c.startRecording({ name: 'Boxes', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#spill')
    // a box that isn't one doesn't clip
    expect(await c.screenshot({ selector: '#contents' })).toMatchObject({ width: 60, height: 30 })
    // the 130px element shows 30px past its 100px box, all 130px of it
    const spill = await c.screenshot({ selector: '#spill' })
    expect(spill).toMatchObject({ width: 130, height: 30 })
    expect([...colours(spill.image)].map(([hex]) => hex)).toEqual(['#15803d'])
    await c.cancelRecording()
  }, 60_000)

  it('leaves the page where it was after a replay pictures an element, as recording does', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    await c.startRecording({ name: 'Footer', startUrl: site.url + 'look', browser: 'chrome', capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#footer')
    const footer = await c.screenshot({ selector: '#footer' })
    await c.cancelRecording()
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'look', at: 1 },
        { type: 'screenshot', selector: '#footer', baseline: 'f', viewport: { width: 1280, height: 800, scale: 1 }, threshold: 0, at: 2 }
      ]
      await replay(handle.session, steps, { baseline: async () => ({ png: Buffer.from(footer.image, 'base64') }) })
      expect(await handle.page!.evaluate(() => scrollY)).toBe(0)
    } finally {
      await handle.close()
    }
  }, 60_000)
  it('replays a screenshot check at the test’s device, as it was recorded', async () => {
    const c = controller()
    Object.assign(site.look, { color: '#0891b2', width: 120, below: '#ffffff', hidden: false })
    const iphone = DEVICES.find((d) => d.device === 'iPhone 15')!
    await c.startRecording({ name: 'Badge on a phone', startUrl: site.url + 'look', browser: 'chrome', screen: iphone, capture: { network: false, database: null } })
    await lastHandle!.page!.waitForSelector('#badge')
    const shot = await c.screenshot({ selector: '#badge' })
    expect(c.addStep({ type: 'screenshot', shot: shot.shot, threshold: 0 })).toMatchObject({ viewport: { scale: 3 } })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    // the page stays a phone's (a mobile layout), rather than a 393px desktop window
    expect(await c.replayTest(result.test.id)).toMatchObject({ ok: true, checks: { passed: 1, total: 1 } })
  }, 120_000)

  it('replays with mocked responses: a different body, a delay, an error, and lists them in the report', async () => {
    const c = controller()
    const stock = `${site.url}api/stock`
    const test: TestCase = {
      id: Store.newId(),
      name: 'Sold out',
      startUrl: site.url,
      browser: 'chrome',
      capture: { network: true, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'click', selector: '.ping', at: 0 },
        { type: 'check', selector: '#stock', expected: 'Sold out', match: 'equals', at: 0 }
      ]
    }
    await store.saveTest(test)
    const { id, createdAt: _c, capture: _cap, ...edit } = test
    // the site says in stock; the mock says sold out
    const soldOut = { method: 'GET', url: stock, status: 200, headers: [{ name: 'content-type', value: 'application/json' }], body: '{"inStock":false}' }
    await c.updateTest(id, { ...edit, mocks: [soldOut] })
    expect(await c.replayTest(id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    // a slow backend: the answer waits, and the check still sees it
    await c.updateTest(id, { ...edit, mocks: [{ ...soldOut, delayMs: 1500 }] })
    const started = Date.now()
    expect(await c.replayTest(id)).toMatchObject({ ok: true })
    expect(Date.now() - started).toBeGreaterThan(1500)

    // a failing backend: an HTTP error, then a network error; each report lists the mocked request
    await c.updateTest(id, { ...edit, mocks: [{ ...soldOut, status: 503, body: 'down' }] })
    let r = await c.replayTest(id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 2 })
    let report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.mocked).toEqual([{ method: 'GET', url: stock, at: expect.any(Number), status: 503 }])
    expect(report.network.find((e: { url: string }) => e.url === stock)).toMatchObject({ status: 503, mocked: true })
    expect(report.network.find((e: { url: string }) => e.url === site.url).mocked).toBeUndefined()
    const html = await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')
    expect(html).toContain('Mocked responses (1)')
    expect(html).toContain('503</span> <span class="u">' + stock)
    expect((await store.listReports()).find((x) => x.id === r.reportId)?.mocked).toBe(1)

    await c.updateTest(id, { ...edit, mocks: [{ ...soldOut, fail: true, delayMs: 200 }] })
    r = await c.replayTest(id)
    report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.mocked).toEqual([{ method: 'GET', url: stock, at: expect.any(Number), failed: true, delayMs: 200 }])
    expect(report.network.find((e: { url: string }) => e.url === stock).failed).toBeTruthy()
    expect(await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')).toContain('network error after 200 ms')

    // a backend too slow for the check: the report says the page never got the answer
    const impatient = { ...edit, steps: edit.steps.map((s, i) => (i === 2 ? { ...s, waitMs: 1000 } : s)) }
    await c.updateTest(id, { ...impatient, mocks: [{ ...soldOut, delayMs: 8000 }] })
    r = await c.replayTest(id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 2 })
    report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.mocked).toEqual([{ method: 'GET', url: stock, at: expect.any(Number), delayMs: 8000, pending: true }])
    expect(await readFile(join(dir, 'reports', r.reportId!, 'report.html'), 'utf8')).toContain('no answer yet (delayed 8000 ms)')

    // a change to the mocks clears the history, as other replays saw other answers
    expect((await store.getTest(id)).replays).toHaveLength(1)
    // mocks are checked when saved; an edit without them drops them
    await expect(c.updateTest(id, { ...edit, mocks: [soldOut, { ...soldOut, url: `${stock}#x` }] })).rejects.toThrow('already answers GET')
    await expect(c.updateTest(id, { ...edit, mocks: [{ ...soldOut, status: 99 }] })).rejects.toThrow('Mocked response 1: the status must be from 200 to 599.')
    expect((await c.updateTest(id, edit)).mocks).toBeUndefined()
  }, 180_000) // four replays, two of them waiting out a failing check

  it('mocks only requests with the mocked method and URL, and answers a cross-site request and its preflight', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const s = handle.session
      const other = site.url.replace('127.0.0.1', 'localhost')
      const mocks = new ResponseMocks([
        { method: 'GET', url: `${site.url}api/stock?q=a*b`, status: 200, headers: [], body: 'mocked' },
        { method: 'POST', url: `${site.url}api/clicked`, status: 201, headers: [], body: 'posted' },
        // another site, asked with a header that needs a preflight, which that site doesn't answer for CORS
        { method: 'PUT', url: `${other}api/stock`, status: 202, headers: [{ name: 'X-Mock', value: 'yes' }], body: 'cross' }
      ])
      await mocks.add(s)
      await s.send('Page.navigate', { url: site.url })
      await handle.page!.waitForSelector('#order')
      const get = (url: string, method = 'GET', headers: Record<string, string> = {}): Promise<string> =>
        evaluate<string>(
          s,
          `fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: ${JSON.stringify(headers)} }).then(async (r) => r.status + ' ' + (await r.text()), (e) => 'error ' + e.message)`
        )
      expect(await get('/api/stock?q=a*b')).toBe('200 mocked')
      expect(await get('/api/stock?q=aXb')).toMatch(/^200 <!doctype/) // * is not a wildcard: the site answers
      expect(await get('/api/clicked', 'POST')).toBe('201 posted')
      expect(await get('/api/clicked')).toBe('200 ok') // another method goes to the site
      expect(await get(`${other}api/stock`, 'PUT', { 'Content-Type': 'application/json', 'X-Token': 'a' })).toBe('202 cross')
      expect(await get(`${other}api/stock`)).toBe('error Failed to fetch') // not mocked: the site doesn't allow it
      expect(mocks.snapshot().map((m) => `${m.method} ${m.status}`)).toEqual(['GET 200', 'POST 201', 'PUT 202'])
    } finally {
      await handle.close()
    }
  })

  it.each(['playwright', 'cdp'] as const)('mocks a request the site’s service worker would answer, through %s', async (how) => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const mocks = new ResponseMocks([{ method: 'GET', url: `${site.url}api/sw-stock`, status: 200, headers: [], body: 'mocked' }])
      if (how === 'playwright') await mocks.attach(handle)
      else await mocks.add(handle.session)
      const page = handle.page!
      await page.goto(`${site.url}sw`)
      await page.waitForSelector('#sw:has-text("controlled")')
      // without mocks, the worker now answers: a second browser shows it does
      const stock = (): Promise<string> => page.evaluate(() => fetch('/api/sw-stock').then((r) => r.text()))
      expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
      expect(await stock()).toBe('mocked')
      await page.reload()
      expect(await stock()).toBe('mocked')
    } finally {
      await handle.close()
    }
  })

  it('in Chrome, a service worker answers /api/sw-stock when no mocks are set', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const page = handle.page!
      await page.goto(`${site.url}sw`)
      await page.waitForSelector('#sw:has-text("controlled")')
      expect(await page.evaluate(() => fetch('/api/sw-stock').then((r) => r.text()))).toBe('from worker')
    } finally {
      await handle.close()
    }
  })

  it('in Chrome, answers a cross-site mocked request and its preflight through Playwright, which mocks from a test file as written', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const other = site.url.replace('127.0.0.1', 'localhost')
      // as a test file written by hand might have them: a lowercase method and a #fragment
      const mocks = new ResponseMocks([
        { method: 'put', url: `${other}api/stock#x`, status: 202, headers: [{ name: 'X-Mock', value: 'yes' }], body: 'cross' },
        { method: 'GET', url: `${other}api/clicked`, status: 200, headers: [], body: 'simple' }
      ])
      await mocks.attach(handle)
      const page = handle.page!
      await page.goto(site.url)
      const call = (url: string, method: string, headers: Record<string, string> = {}): Promise<string> =>
        page.evaluate(
          ([url, method, headers]) =>
            fetch(url, { method, headers }).then(
              async (r) => `${r.status} ${await r.text()}`,
              (e: Error) => `error ${e.message}`
            ),
          [url, method, headers] as const
        )
      const before = site.paths.length
      expect(await call(`${other}api/stock`, 'PUT', { 'Content-Type': 'application/json', 'X-Token': 'a' })).toBe('202 cross')
      expect(await call(`${other}api/clicked`, 'GET')).toBe('200 simple')
      expect(site.paths.slice(before)).toEqual([]) // neither the request nor its preflight reached the site
      expect(mocks.snapshot().map((m) => `${m.method} ${m.url}`)).toEqual([`PUT ${other}api/stock`, `GET ${other}api/clicked`])
    } finally {
      await handle.close()
    }
  })

  it('mocks requests in a popup and its cross-site iframe, and moves mocks of the site to an environment', async () => {
    site.payments.length = 0
    const c = controller()
    const card = `${site.url.replace('127.0.0.1', 'localhost')}api/pay`
    const test: TestCase = {
      id: Store.newId(),
      name: 'Pay in a mocked popup',
      startUrl: `${site.url}pay-popup`,
      browser: 'chrome',
      capture: { network: false, database: null },
      createdAt: Date.now(),
      steps: [
        { type: 'navigate', url: `${site.url}pay-popup`, at: 0 },
        { type: 'click', selector: '#pay', at: 0 },
        { type: 'fill', selector: 'input[name=number]', value: '4242424242424242', frame: ['#card'], tab: 1, at: 0 },
        { type: 'press', selector: 'input[name=number]', key: 'Enter', frame: ['#card'], tab: 1, at: 0 },
        { type: 'check', selector: '#status', expected: 'ending 4242', match: 'contains', frame: ['#card'], tab: 1, at: 0 },
        { type: 'check', selector: '#tipped', expected: 'Mocked tip', match: 'equals', frame: ['iframe[name="tip"]'], tab: 1, at: 0 },
        // fails, so the replay writes a report listing the mocked requests
        { type: 'check', selector: '#nothing', expected: 'x', match: 'equals', tab: 1, at: 0, waitMs: 500 }
      ]
    }
    await store.saveTest(test)
    // the page of the popup's same-site iframe, which loads as the popup opens, and what its cross-site card iframe sends
    // (Chrome won't let a mocked page itself frame a site on this computer: it counts as a public page)
    const { id, createdAt: _c, capture: _cap, ...edit } = test
    await c.updateTest(id, {
      ...edit,
      mocks: [
        { method: 'GET', url: `${site.url}tip`, status: 200, headers: [{ name: 'Content-Type', value: 'text/html' }], body: '<h1 id="tipped">Mocked tip</h1>' },
        { method: 'POST', url: card, status: 200, headers: [], body: 'ok', delayMs: 300 }
      ]
    })
    const r = await c.replayTest(id)
    expect(r).toMatchObject({ ok: false, failedStepIndex: 6 })
    expect(site.payments).toEqual([]) // the card's payment never reached the site
    const report = JSON.parse(await readFile(join(dir, 'reports', r.reportId!, 'report.json'), 'utf8'))
    expect(report.mocked.map((m: { method: string; url: string }) => `${m.method} ${m.url}`)).toEqual([`GET ${site.url}tip`, `POST ${card}`])

    // against an environment (the same site by another name), the mock of the test's own site moves with it
    const suite = await store.createSuite('Mocks')
    const staging = site.url.replace('127.0.0.1', 'localhost').replace(/\/$/, '')
    const stg = await store.createEnvironment(suite.id, { name: 'Staging', baseUrl: staging })
    await store.saveTest({ ...(await store.getTest(id)), suiteId: suite.id })
    const env = await c.replayTest(id, { environmentId: stg.id })
    const moved = JSON.parse(await readFile(join(dir, 'reports', env.reportId!, 'report.json'), 'utf8'))
    expect(moved.mocked.map((m: { url: string }) => m.url)).toEqual([`${staging}/tip`, card])
    expect(site.payments).toEqual([])
  }, 120_000)
})
