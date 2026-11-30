import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startFixture } from '../tests/fixture'

// Drives the built app. Run with `npm run e2e`.
let app: ElectronApplication
let ui: Page
let site: Awaited<ReturnType<typeof startFixture>>
let dataDir: string
const shots = process.env.RETORA_SHOTS

beforeAll(async () => {
  site = await startFixture()
  dataDir = await mkdtemp(join(tmpdir(), 'retora-e2e-'))
  app = await electron.launch({
    args: ['.'],
    executablePath: require('electron') as unknown as string,
    env: { ...process.env, RETORA_DATA_DIR: dataDir }
  })
  ui = await app.firstWindow()
  await ui.waitForSelector('text=New recording')
})
afterAll(async () => {
  await app?.close()
  await site?.close()
  await rm(dataDir, { recursive: true, force: true })
})

async function recordInApp(name: string, dbUrl?: string): Promise<Page> {
  await ui.getByRole('button', { name: 'Record', exact: true }).click()
  await ui.getByLabel('Test name').fill(name)
  await ui.getByLabel('Start URL').fill(site.url)
  await ui.getByText('In-app browser', { exact: true }).click()
  if (dbUrl) {
    await ui.getByLabel('Database snapshot').check()
    await ui.getByLabel('Connection string').fill(dbUrl)
    await ui.getByLabel(/^Queries, one per line/).fill('SELECT 1 AS ok')
    await ui.getByRole('button', { name: 'Test connection' }).click()
    await ui.waitForSelector('text=Connected.')
  }
  if (shots) await ui.screenshot({ path: join(shots, '1-new-recording.png') })
  const [browserWin] = await Promise.all([app.waitForEvent('window'), ui.getByRole('button', { name: 'Start recording' }).click()])
  await browserWin.waitForSelector('#order')
  await browserWin.click('input[name=customer]')
  await browserWin.keyboard.type('Grace')
  await browserWin.selectOption('select[name=size]', 's')
  await browserWin.click('.ping')
  await browserWin.waitForSelector('#stock:has-text("In stock")')
  await browserWin.click('button[type=submit]')
  await browserWin.waitForSelector('#done')
  await ui.waitForSelector('.steps li:nth-child(6)')
  return browserWin
}

it('records in the in-app browser, saves on pass, and replays', async () => {
  await recordInApp('Order as Grace')
  const stepTexts = await ui.locator('.steps .desc').allTextContents()
  expect(stepTexts).toEqual([
    `Go to ${site.url}`,
    'Click (input[name="customer"])',
    'Type “Grace” into input[name="customer"]',
    'Select “s” in select[name="size"]',
    'Click “Check stock” (#order > div > button:nth-of-type(1))',
    'Click “Place order” (#order > div > button:nth-of-type(2))'
  ])
  if (shots) await ui.screenshot({ path: join(shots, '2-recording.png') })
  // switching tabs mid-recording keeps the recording
  await ui.getByRole('button', { name: 'Tests', exact: true }).click()
  await ui.getByRole('button', { name: 'Record', exact: true }).click()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  await ui.waitForSelector('text=Order as Grace')
  expect(site.orders).toEqual(['customer=Grace&pin=&size=s'])

  await ui.getByRole('button', { name: 'Replay', exact: true }).click()
  await ui.waitForSelector('.ok:has-text("Passed")')
  expect(site.orders).toEqual(['customer=Grace&pin=&size=s', 'customer=Grace&pin=&size=s'])
  if (shots) await ui.screenshot({ path: join(shots, '3-tests.png') })

  await ui.getByRole('button', { name: 'Rename', exact: true }).click()
  await ui.getByRole('textbox', { name: 'Test name' }).fill('Order as Grace, small')
  await ui.getByRole('button', { name: 'Save', exact: true }).click()
  await ui.waitForSelector('.title:has-text("Order as Grace, small")')
})

it('creates a failure report with the QA note', async () => {
  const pg = process.env.RETORA_PG_URL // optional: also proves the database snapshot
  await recordInApp('Order fails', pg)
  await ui.getByRole('button', { name: 'Mark failed' }).click()
  await ui.getByLabel('What failed?').fill('Confirmation page is missing the order number.')
  if (shots) await ui.screenshot({ path: join(shots, '4-fail-note.png') })
  await ui.getByRole('button', { name: 'Create failure report' }).click()
  await ui.waitForSelector('h1:has-text("Reports")')
  await ui.waitForSelector('text=Confirmation page is missing the order number.')
  if (shots) await ui.screenshot({ path: join(shots, '5-reports.png') })

  const reportsDir = join(dataDir, 'reports')
  const [id] = await readdir(reportsDir)
  const report = JSON.parse(await readFile(join(reportsDir, id, 'report.json'), 'utf8'))
  expect(report.browser).toBe('inapp')
  expect(report.screenshot).toMatch(/^iVBOR/)
  if (pg) expect(report.database).toEqual([{ query: 'SELECT 1 AS ok', rows: [{ ok: 1 }] }])
  if (shots) await copyFile(join(reportsDir, id, 'report.html'), join(shots, 'report.html'))
  // the in-app browser is screencast for the guide and video
  const html = await readFile(join(reportsDir, id, 'report.html'), 'utf8')
  const video = JSON.parse(html.match(/<script type="application\/json" id="vdata">(.*?)<\/script>/s)![1])
  expect(video.frames.length).toBeGreaterThan(0)
  expect(video.steps).toHaveLength(report.steps.length)
  expect(html.match(/<img loading="lazy"/g)).toHaveLength(report.steps.length)
  expect(report.network.some((n: { url: string; status: number }) => n.url.endsWith('/api/stock') && n.status === 200)).toBe(true)
})

it('captures a value and checks it at checkout', async () => {
  await ui.getByRole('button', { name: 'Record', exact: true }).click()
  await ui.getByLabel('Test name').fill('Buy mug')
  await ui.getByLabel('Start URL').fill(site.url + 'shop')
  await ui.getByText('In-app browser', { exact: true }).click()
  const [browserWin] = await Promise.all([app.waitForEvent('window'), ui.getByRole('button', { name: 'Start recording' }).click()])
  await browserWin.waitForSelector('#price')

  await ui.getByRole('button', { name: 'Capture a value' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#price')
  await ui.getByLabel('Name').fill('price')
  await ui.getByRole('button', { name: 'Capture as {{price}}' }).click()

  await browserWin.click('#buy')
  await browserWin.waitForSelector('#total:has-text("Total")')
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#total')
  // the price on the checkout page is linked to the captured value
  expect(await ui.getByLabel('Must show', { exact: true }).inputValue()).toBe('Total: {{price}}')
  await ui.waitForSelector('text=Matches the page now')
  if (shots) await ui.screenshot({ path: join(shots, '6-add-check.png') })
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met')
  // text that must not appear anywhere on the page
  await ui.getByRole('button', { name: 'Check the whole page' }).click()
  await ui.getByLabel('Page must not show').fill('Out of stock')
  await ui.waitForSelector('text=Matches the page now')
  if (shots) await ui.screenshot({ path: join(shots, '7-page-check.png') })
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(5)')
  if (shots) await ui.screenshot({ path: join(shots, '8-checks.png') })
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  await ui.waitForSelector('text=Buy mug')

  site.price = '£120.00'
  const row = ui.locator('.list li', { hasText: 'Buy mug' })
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 2 of 2 checks met")').waitFor()
  site.price = '£100.00'
})

it('offers only failing verdicts when a check is not met, and can save the test anyway', async () => {
  await ui.getByRole('button', { name: 'Record', exact: true }).click()
  await ui.getByLabel('Test name').fill('Mug page has no errors')
  await ui.getByLabel('Start URL').fill(site.url + 'shop')
  await ui.getByText('In-app browser', { exact: true }).click()
  const [browserWin] = await Promise.all([app.waitForEvent('window'), ui.getByRole('button', { name: 'Start recording' }).click()])
  await browserWin.waitForSelector('#price')
  await ui.getByRole('button', { name: 'Check the whole page' }).click()
  await ui.getByLabel('Page must not show').fill('Blue mug') // it does show it
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.unmet')

  expect(await ui.getByRole('button', { name: 'Mark passed and save test' }).count()).toBe(0)
  if (shots) await ui.screenshot({ path: join(shots, '9-unmet.png') })
  await ui.getByRole('button', { name: 'Mark failed and save test' }).click()
  expect(await ui.getByLabel('What failed?').inputValue()).toBe('Check not met: Must not show “Blue mug”, but the page showed “Blue mug Price: £100.00 Buy now”.')
  await ui.getByRole('button', { name: 'Create report and save test' }).click()
  await ui.waitForSelector('h1:has-text("Reports")')
  await ui.locator('nav .nav', { hasText: 'Tests' }).click() // its name includes the count
  await ui.locator('.list li:visible', { hasText: 'Mug page has no errors' }).waitFor()
})

it('pauses recording, edits the test, and replays it headless or watched', async () => {
  await ui.getByRole('button', { name: 'Record', exact: true }).click()
  await ui.getByLabel('Test name').fill('Order with a pause')
  await ui.getByLabel('Start URL').fill(site.url)
  await ui.getByText('In-app browser', { exact: true }).click()
  const [browserWin] = await Promise.all([app.waitForEvent('window'), ui.getByRole('button', { name: 'Start recording' }).click()])
  await browserWin.waitForSelector('#order')
  await browserWin.click('input[name=customer]')
  await browserWin.keyboard.type('Grace')
  await ui.getByRole('button', { name: 'Pause recording' }).click()
  await ui.waitForSelector('text=Paused. What you do in the browser isn’t recorded until you resume.')
  expect(await ui.getByRole('button', { name: 'Add a check' }).isDisabled()).toBe(true)
  await browserWin.keyboard.type(' Hopper')
  await browserWin.selectOption('select[name=size]', 'l')
  if (shots) await ui.screenshot({ path: join(shots, '10-paused.png') })
  await ui.getByRole('button', { name: 'Resume recording' }).click()
  await ui.getByRole('button', { name: 'Pause recording' }).waitFor()
  await browserWin.click('button[type=submit]')
  await browserWin.waitForSelector('#done')
  await ui.waitForSelector('.steps li:nth-child(4)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}`,
    'Click (input[name="customer"])',
    'Type “Grace” into input[name="customer"]',
    'Click “Place order” (#order > div > button:nth-of-type(2))'
  ])
  expect(site.orders.at(-1)).toBe('customer=Grace+Hopper&pin=&size=l')
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Order with a pause' })
  await row.waitFor()

  // edit the typed name
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  await editor.getByRole('group', { name: 'Step 3' }).getByLabel('Text').fill('Ada')
  await editor.getByLabel('Test name').fill('Order as Ada')
  if (shots) await ui.screenshot({ path: join(shots, '11-edit.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  const edited = ui.locator('.list li', { hasText: 'Order as Ada' })
  await edited.waitFor()

  // Record which windows the replays show.
  await app.evaluate(({ app }) => {
    const g = globalThis as unknown as { shown: boolean[] }
    g.shown = []
    app.on('browser-window-created', (_e, w) => {
      const i = g.shown.push(w.isVisible()) - 1
      w.on('show', () => (g.shown[i] = true))
    })
  })
  const shown = (): Promise<boolean[]> => app.evaluate(() => (globalThis as unknown as { shown: boolean[] }).shown)

  await edited.getByRole('button', { name: 'Replay', exact: true }).click()
  await edited.locator('.ok:has-text("Passed")').waitFor()
  expect(site.orders.at(-1)).toBe('customer=Ada&pin=&size=s')
  expect(await shown()).toEqual([false]) // headless: the browser window stays hidden

  await edited.getByRole('button', { name: 'Watch replay' }).click()
  await edited.getByRole('button', { name: 'Replay', exact: true }).waitFor() // done replaying
  await edited.locator('.ok:has-text("Passed")').waitFor()
  expect(await shown()).toEqual([false, true])

  // a broken step fails a headless replay, and its report still has the video
  await edited.getByRole('button', { name: 'Edit' }).click()
  await editor.getByRole('group', { name: 'Step 4' }).getByLabel('Selector').fill('#nope')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await edited.getByRole('button', { name: 'Replay', exact: true }).click()
  await edited.locator('.error:has-text("Failed at step 4")').waitFor()
  const reportsDir = join(dataDir, 'reports')
  const reports = await Promise.all(
    (await readdir(reportsDir)).map(async (d) => JSON.parse(await readFile(join(reportsDir, d, 'report.json'), 'utf8')))
  )
  const report = reports.find((r) => r.testName === 'Order as Ada')
  expect(report).toMatchObject({ source: 'replay', failedStepIndex: 3 })
  expect(report.screenshot).toMatch(/^iVBOR/)
  const html = await readFile(join(reportsDir, report.id, 'report.html'), 'utf8')
  const video = JSON.parse(html.match(/<script type="application\/json" id="vdata">(.*?)<\/script>/s)![1])
  expect(video.frames.length).toBeGreaterThan(0)
  if (shots) await ui.screenshot({ path: join(shots, '12-tests.png') })
})

it('groups tests in suites and groups', async () => {
  await ui.locator('nav .nav', { hasText: 'Tests' }).click()
  await ui.getByRole('button', { name: 'New suite' }).click()
  await ui.getByLabel('Suite name').fill('Farm House')
  await ui.getByRole('button', { name: 'Create suite' }).click()
  const farm = ui.getByRole('region', { name: 'Farm House' })
  await farm.getByRole('button', { name: 'New group in Farm House' }).click()
  await farm.getByLabel('Group name').fill('Eggs')
  await farm.getByRole('button', { name: 'Create group' }).click()
  const eggs = farm.getByRole('region', { name: /^Eggs/ })
  await eggs.getByText('No tests in this group').waitFor()
  // a second group with the same name is refused
  await farm.getByRole('button', { name: 'New group in Farm House' }).click()
  await farm.getByLabel('Group name').fill('eggs')
  await farm.getByRole('button', { name: 'Create group' }).click()
  await farm.getByText('“Farm House” already has a group called “eggs”.').waitFor()
  await farm.getByRole('button', { name: 'Cancel' }).click()

  await ui.getByRole('button', { name: 'Record', exact: true }).click()
  await ui.getByLabel('Test name').fill('Add an egg to the basket')
  await ui.getByLabel('Start URL').fill(site.url + 'shop')
  await ui.getByText('In-app browser', { exact: true }).click()
  await ui.getByLabel('Suite', { exact: true }).selectOption({ label: 'Farm House › Eggs' })
  const [browserWin] = await Promise.all([app.waitForEvent('window'), ui.getByRole('button', { name: 'Start recording' }).click()])
  await browserWin.waitForSelector('#price')
  await ui.locator('.sub', { hasText: 'Farm House › Eggs' }).waitFor()
  await browserWin.click('#buy')
  await ui.waitForSelector('.steps li:nth-child(2)')
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()

  // saved under Farm House › Eggs; earlier tests are in no suite
  await eggs.locator('.list li', { hasText: 'Add an egg to the basket' }).waitFor()
  await ui.getByRole('region', { name: 'No suite' }).locator('li', { hasText: 'Order as Grace' }).waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '13-suites.png') })
  await eggs.getByRole('button', { name: 'Delete group Eggs' }).click()
  await ui.getByText('“Eggs” has tests. Move or delete them first.').waitFor()

  // move an older test into the group, and the new one into the suite without a group, then out of it
  await ui.getByLabel('Suite for Order as Grace').selectOption({ label: 'Farm House › Eggs' })
  await eggs.locator('li', { hasText: 'Order as Grace' }).waitFor()
  await ui.getByLabel('Suite for Add an egg to the basket').selectOption({ label: 'Farm House' })
  await farm.locator(':scope > .list li', { hasText: 'Add an egg to the basket' }).waitFor()
  await farm.getByRole('button', { name: 'Delete suite Farm House' }).click()
  await ui.getByText('“Farm House” has tests. Move or delete them first.').waitFor()
  await ui.getByLabel('Suite for Add an egg to the basket').selectOption({ label: 'No suite' })
  await ui.getByRole('region', { name: 'No suite' }).locator('li', { hasText: 'Add an egg to the basket' }).waitFor()
  const eggsRow = eggs.locator('li', { hasText: 'Order as Grace' })
  await eggsRow.getByRole('button', { name: 'Replay', exact: true }).click()
  await eggsRow.locator('.ok:has-text("Passed")').waitFor()
})

it('runs a suite against one of its environments', async () => {
  const staging = await startFixture()
  try {
    const farm = ui.getByRole('region', { name: 'Farm House' })
    await farm.getByRole('button', { name: 'New environment in Farm House' }).click()
    await farm.getByLabel('Environment name').fill('Staging')
    await farm.getByLabel('Address').fill(staging.url + 'eggs')
    await farm.getByRole('button', { name: 'Add environment' }).click()
    await farm.getByText(/Enter just the site’s address/).waitFor()
    await farm.getByLabel('Address').fill(staging.url)
    await farm.getByRole('button', { name: 'Add environment' }).click()
    await farm.getByRole('list', { name: 'Environments of Farm House' }).getByText(staging.url.replace(/\/$/, '')).waitFor()

    // the new environment is picked; the suite's one test places its order on staging
    await expect(farm.getByLabel('Run against').inputValue()).resolves.not.toBe('')
    const before = site.orders.length
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 of 1 passed on Staging').waitFor({ timeout: 60_000 })
    expect(staging.orders).toEqual(['customer=Grace&pin=&size=s'])
    expect(site.orders).toHaveLength(before)
    await farm.locator('li', { hasText: 'Order as Grace' }).locator('.ok:has-text("Passed on Staging")').waitFor()
    if (shots) await ui.screenshot({ path: join(shots, '14-environments.png') })

    // back on the recorded site
    await farm.getByLabel('Run against').selectOption({ label: 'Recorded site' })
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 of 1 passed', { exact: true }).waitFor({ timeout: 60_000 })
    expect(site.orders).toHaveLength(before + 1)

    ui.once('dialog', (d) => void d.accept())
    await farm.getByRole('button', { name: 'Delete environment Staging' }).click()
    await farm.getByLabel('Run against').waitFor({ state: 'detached' })
  } finally {
    await staging.close()
  }
})
