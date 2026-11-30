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
