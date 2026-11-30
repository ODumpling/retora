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
