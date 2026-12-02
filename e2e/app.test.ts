import { AsyncEntry } from '@napi-rs/keyring'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, type ElectronApplication, type Locator, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { clickIn, startFixture, startSlackHook } from '../tests/fixture'

// Drives the built app. Run with `npm run e2e`.
let app: ElectronApplication
let ui: Page
let site: Awaited<ReturnType<typeof startFixture>>
let dataDir: string
const shots = process.env.RETORA_SHOTS
const KEYCHAIN = 'Retora e2e'

async function launch(): Promise<void> {
  app = await electron.launch({
    args: ['.'],
    executablePath: require('electron') as unknown as string,
    env: { ...process.env, RETORA_DATA_DIR: dataDir, RETORA_KEYCHAIN_SERVICE: KEYCHAIN, RETORA_SCHEDULE_TICK_MS: '1000' }
  })
  ui = await app.firstWindow()
  await ui.waitForSelector('text=New recording')
}

beforeAll(async () => {
  site = await startFixture()
  dataDir = await mkdtemp(join(tmpdir(), 'retora-e2e-'))
  await launch()
})
afterAll(async () => {
  await app?.close()
  await site?.close()
  await rm(dataDir, { recursive: true, force: true })
})

const nav = (name: string) => ui.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: new RegExp(`^${name}`) })
const tree = (name: string) => ui.getByRole('navigation', { name: 'Suites' }).getByRole('button', { name: new RegExp(`^${name}`) })
const judge = async () => {
  await ui.getByRole('button', { name: 'Finish and judge' }).click()
  await ui.getByRole('heading', { name: 'Judge the run' }).waitFor()
}
/** Opens the new recording dialog and fills it in. */
async function newRecording(name: string, url: string): Promise<void> {
  await ui.getByRole('button', { name: 'New recording', exact: true }).click()
  const dialog = ui.getByRole('dialog')
  await dialog.getByLabel('Test name').fill(name)
  await dialog.getByLabel('Start URL').fill(url)
  await dialog.getByText('In-app browser', { exact: true }).click()
}
/** Starts the recording and returns the in-app browser's page and its toolbar. */
async function startRecording(): Promise<{ page: Page; toolbar: Page }> {
  const before = new Set(app.windows())
  await ui.getByRole('button', { name: 'Start recording' }).click()
  const opened = (test: (url: string) => boolean) => app.windows().find((w) => !before.has(w) && test(w.url()))
  for (const until = Date.now() + 30_000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    const page = opened((url) => /^https?:/.test(url))
    const toolbar = opened((url) => url.endsWith('/toolbar.html'))
    if (page && toolbar) return { page, toolbar }
  }
  throw new Error('The in-app browser did not open.')
}
/** Picks an item in a test's ⋯ menu. */
async function testMenu(testName: string, item: string): Promise<void> {
  await ui.getByRole('button', { name: `More actions for ${testName}` }).click()
  await ui.getByRole('menuitem', { name: item }).click()
}

async function recordInApp(name: string, dbUrl?: string): Promise<Page> {
  await newRecording(name, site.url)
  if (dbUrl) {
    await ui.getByLabel('Database snapshot').check()
    await ui.getByLabel('Connection string').fill(dbUrl)
    await ui.getByLabel(/^Queries, one per line/).fill('SELECT 1 AS ok')
    await ui.getByRole('button', { name: 'Test connection' }).click()
    await ui.waitForSelector('text=Connected.')
  }
  if (shots) await ui.screenshot({ path: join(shots, '1-new-recording.png') })
  const { page: browserWin } = await startRecording()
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
  // screen readers hear only the newest step, not the whole list
  expect(await ui.locator('.steps').getAttribute('aria-live')).toBeNull()
  await ui.locator('.step-announcer').filter({ hasText: 'Step 6: Click “Place order” (#order > div > button:nth-of-type(2))' }).waitFor({ state: 'attached' })
  if (shots) await ui.screenshot({ path: join(shots, '2-recording.png') })
  // switching tabs mid-recording keeps the recording
  await nav('Tests').click()
  await nav('Recording').click()
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  await ui.waitForSelector('text=Order as Grace')
  expect(site.orders).toEqual(['customer=Grace&pin=&size=s'])

  await ui.getByRole('button', { name: 'Replay', exact: true }).click()
  await ui.waitForSelector('.ok:has-text("Passed")')
  expect(site.orders).toEqual(['customer=Grace&pin=&size=s', 'customer=Grace&pin=&size=s'])
  if (shots) await ui.screenshot({ path: join(shots, '3-tests.png') })

  await testMenu('Order as Grace', 'Rename…')
  await ui.getByRole('textbox', { name: 'Test name' }).fill('Order as Grace, small')
  await ui.getByRole('button', { name: 'Save', exact: true }).click()
  await ui.waitForSelector('.title:has-text("Order as Grace, small")')
})

it('creates a failure report with the QA note', async () => {
  const pg = process.env.RETORA_PG_URL // optional: also proves the database snapshot
  await recordInApp('Order fails', pg)
  await judge()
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
  // the list says what the report holds
  const pills = await ui.getByRole('list', { name: 'Report contents' }).first().getByRole('listitem').allTextContents()
  const listed = html.match(/<h2>Requests by step \((\d+)\)<\/h2>/)![1]
  expect(pills).toEqual([`${report.steps.length} steps`, 'Step-by-step + Video', `Network (${listed})`, ...(pg ? ['DB snapshot'] : [])])
})

it('captures a value and checks it at checkout', async () => {
  await newRecording('Buy mug', site.url + 'shop')
  const { page: browserWin } = await startRecording()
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
  await ui.locator('.step-announcer').filter({ hasText: /^Step 4: Check .+\. Check met$/ }).waitFor({ state: 'attached' })
  // text that must not appear anywhere on the page
  await ui.getByRole('button', { name: 'Check the whole page' }).click()
  await ui.getByLabel('Page must not show').fill('Out of stock')
  await ui.waitForSelector('text=Matches the page now')
  if (shots) await ui.screenshot({ path: join(shots, '7-page-check.png') })
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(5)')
  // where the page is: its path, which holds on any environment, contains or is exactly
  await ui.getByRole('button', { name: 'Check the URL' }).click()
  expect(await ui.getByLabel('URL must contain').inputValue()).toBe('/checkout')
  await ui.getByLabel('Match').click()
  await ui.getByRole('option', { name: 'Is exactly' }).click()
  await ui.getByRole('listbox').waitFor({ state: 'detached' })
  expect(await ui.getByLabel('URL must be').inputValue()).toBe('/checkout')
  await ui.waitForSelector('text=Matches the page now')
  if (shots) await ui.screenshot({ path: join(shots, '7b-url-check.png') })
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(6)')
  if (shots) await ui.screenshot({ path: join(shots, '8-checks.png') })
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  await ui.waitForSelector('text=Buy mug')

  site.price = '£120.00'
  const row = ui.locator('.list li', { hasText: 'Buy mug' })
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 3 of 3 checks met")').waitFor()
  site.price = '£100.00'
})

it('records steps and checks inside iframes, cross-site ones included, and replays them', async () => {
  await newRecording('Pay by card', site.url + 'frames')
  const { page: browserWin } = await startRecording()
  site.payments.length = 0
  // #card is cross-site, the security code's iframe inside it is cross-site to it, and the tip iframe is on the page's own site
  await clickIn(browserWin, ['#card'], 'input[name=number]')
  await browserWin.keyboard.type('4242424242424242')
  await browserWin.keyboard.press('Enter')
  await browserWin.frameLocator('#card').locator('#status:has-text("Paid")').waitFor()
  await clickIn(browserWin, ['#card', 'iframe[title="Security code"]'], 'input')
  await browserWin.keyboard.type('123')
  await clickIn(browserWin, ['#card', 'iframe[title="Security code"]'], '#save')
  await clickIn(browserWin, ['iframe[name=tip]'], '#add')
  await ui.waitForSelector('.steps li:nth-child(8)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}frames`,
    'Click (input[name="number"]) in iframe #card',
    'Type “4242424242424242” into input[name="number"] in iframe #card',
    'Press Enter in input[name="number"] in iframe #card',
    'Click (input[name="cvc"]) in iframe #card › iframe[title="Security code"]',
    'Type “123” into input[name="cvc"] in iframe #card › iframe[title="Security code"]',
    'Click “Save” (#save) in iframe #card › iframe[title="Security code"]',
    'Click “Add a tip” (#add) in iframe iframe[name="tip"]'
  ])

  // a check picks an element inside the cross-site iframe
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.frameLocator('#card').locator('[data-retora-pick]').first().waitFor({ state: 'attached' })
  await clickIn(browserWin, ['#card'], '#status', false)
  expect(await ui.getByLabel('Must show', { exact: true }).inputValue()).toBe('Paid with card ending 4242')
  await ui.getByText('in iframe #card').first().waitFor()
  await ui.waitForSelector('text=Matches the page now')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(9)')
  if (shots) await ui.screenshot({ path: join(shots, '8b-iframe-check.png') })
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  await ui.waitForSelector('text=Pay by card')
  expect(site.payments).toEqual(['4242424242424242 exp 01', 'cvc 123', 'tip'])

  // headless, then watched
  const row = ui.locator('.list li', { hasText: 'Pay by card' })
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()
  expect(site.payments.slice(3)).toEqual(['4242424242424242 exp 01', 'cvc 123', 'tip'])
  await row.getByRole('button', { name: 'Watch', exact: true }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).waitFor() // done replaying
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()
  expect(site.payments.slice(6)).toEqual(['4242424242424242 exp 01', 'cvc 123', 'tip'])
})

it('checks a request picked from the ones the page made, or written by hand, and edits it', async () => {
  await newRecording('Stock lookup', site.url)
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#order')
  await browserWin.click('.ping')
  await browserWin.waitForSelector('#stock:has-text("In stock")')

  await ui.getByRole('button', { name: 'Check a request' }).click()
  await ui.getByText('Requests since step 2').waitFor()
  await ui.getByRole('button', { name: /GET\s*200\s*\/api\/stock/ }).click()
  expect(await ui.getByLabel('Method').inputValue()).toBe('GET')
  expect(await ui.getByLabel('URL').inputValue()).toBe('/api/stock')
  expect(await ui.getByLabel('Status').inputValue()).toBe('200')
  await ui.waitForSelector(`text=Met now: GET ${site.url}api/stock returned 200.`)
  if (shots) await ui.screenshot({ path: join(shots, '8b-request-check.png') })
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(3)')
  expect(await ui.locator('.steps li:nth-child(3) .desc').textContent()).toBe('Check GET /api/stock returned 200')

  // written by hand: no request to /api/order was made
  await ui.getByRole('button', { name: 'Check a request' }).click()
  await ui.getByLabel('Method').fill('post')
  await ui.getByLabel('URL').fill('/api/order')
  await ui.getByLabel('Status').fill('201')
  await ui.waitForSelector('text=Not met now: No POST request to /api/order was made.')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.unmet:nth-child(4)')
  await judge()
  expect(await ui.getByLabel('What failed?').inputValue()).toBe('Check not met: No POST request to /api/order was made.')
  if (shots) await ui.screenshot({ path: join(shots, '8c-request-judge.png') })
  await ui.getByRole('region', { name: 'Recording' }).getByRole('button', { name: 'Back to recording' }).click()
  await ui.getByRole('button', { name: 'Remove step 4' }).click()
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Stock lookup' })
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()

  // the editor changes the expected status; the replay then fails at the check
  await row.getByRole('button', { name: 'Edit' }).click()
  const check = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') }).getByRole('group', { name: 'Step 3' })
  expect(await check.getByLabel('URL (* matches anything)').inputValue()).toBe('/api/stock')
  await check.getByLabel('Status').fill('204')
  if (shots) await ui.screenshot({ path: join(shots, '8d-request-edit.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator(`.error:has-text("Failed at step 3: Expected 204, but GET ${site.url}api/stock returned 200.")`).waitFor()
})

it('checks an element’s visibility, enabled state, attribute and count, and edits one', async () => {
  await newRecording('Basket state', site.url + 'state')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#toast', { state: 'visible' })
  /** Picks an element to check and chooses what to check about it. */
  const checkOn = async (selector: string, kind: string): Promise<void> => {
    await ui.getByRole('button', { name: 'Add a check' }).click()
    await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
    await browserWin.click(selector)
    await ui.getByLabel('Check', { exact: true }).click()
    await ui.getByRole('option', { name: kind, exact: true }).click()
    await ui.getByRole('listbox').waitFor({ state: 'detached' })
  }
  const add = async (n: number, met = true): Promise<void> => {
    await ui.getByRole('button', { name: 'Add check' }).click()
    await ui.waitForSelector(`.steps li.${met ? 'met' : 'unmet'}:nth-child(${n})`)
  }

  await checkOn('#toast', 'Visibility')
  await ui.waitForSelector('text=Matches the page now: is visible.')
  await add(2)
  await checkOn('#save', 'Enabled')
  await ui.getByLabel('Must be').click()
  await ui.getByRole('option', { name: 'Disabled' }).click()
  await ui.getByRole('listbox').waitFor({ state: 'detached' })
  await ui.waitForSelector('text=Doesn’t match the page now: expected disabled, the element was enabled. Add it anyway to record a failed criterion.')
  await ui.getByLabel('Must be').click()
  await ui.getByRole('option', { name: 'Enabled' }).click()
  await ui.waitForSelector('text=Matches the page now: is enabled.')
  await add(3)
  // offered the element's attributes; picking one fills in its value
  await checkOn('#next', 'Attribute')
  expect(await ui.getByLabel('Attribute', { exact: true }).inputValue()).toBe('id')
  await ui.getByLabel('Attribute', { exact: true }).fill('href')
  expect(await ui.getByLabel('Must equal').inputValue()).toBe('/page/2')
  await ui.waitForSelector('text=Matches the page now: href is “/page/2”.')
  if (shots) await ui.screenshot({ path: join(shots, '8e-attribute-check.png') })
  await add(4)
  // a count widens the picked element's selector to the list
  await checkOn('.item', 'Count')
  await ui.getByLabel('Elements matching').fill('.item')
  await ui.getByLabel('How many').fill('3')
  await ui.waitForSelector('text=Matches the page now: matches 3 elements.')
  if (shots) await ui.screenshot({ path: join(shots, '8f-count-check.png') })
  await add(5)
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}state`,
    'Check [data-qa="toast"] is visible',
    'Check [data-qa="save"] is enabled',
    'Check #next has href “/page/2”',
    'Check .item matches 3 elements'
  ])
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Basket state' })
  // On replay the page starts unsettled; each check waits for it.
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 4 of 4 checks met")').waitFor()

  // the editor changes how many elements the count expects; the replay then fails at it
  await row.getByRole('button', { name: 'Edit' }).click()
  const check = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') }).getByRole('group', { name: 'Step 5' })
  expect(await check.getByLabel('How many').inputValue()).toBe('3')
  await check.getByLabel('How many').fill('4')
  if (shots) await ui.screenshot({ path: join(shots, '8g-count-edit.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 5: Expected .item to match 4 elements, but it matched 3.")').waitFor()
})

it.skipIf(!process.env.RETORA_PG_URL)('checks what a database query returns, using a captured value, and edits the check', async () => {
  await newRecording('Mug is paid', site.url + 'shop')
  await ui.getByLabel('Database snapshot').check()
  await ui.getByLabel('Connection string').fill(process.env.RETORA_PG_URL!)
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#price')
  await ui.getByRole('button', { name: 'Capture a value' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#price')
  await ui.getByLabel('Name').fill('price')
  await ui.getByRole('button', { name: 'Capture as {{price}}' }).click()

  await ui.getByRole('button', { name: 'Check the database' }).click()
  // the field's name includes what's typed in it
  const query = ui.getByRole('textbox', { name: /^Query/ })
  await query.fill("SELECT 'paid' AS status WHERE ")
  await ui.getByRole('button', { name: '{{price}}' }).click() // inserted at the cursor in the query
  await query.press('End')
  await query.pressSequentially(" = '£100.00'")
  expect(await query.inputValue()).toBe("SELECT 'paid' AS status WHERE {{price}} = '£100.00'")
  await ui.getByLabel('Must return').fill('paid')
  if (shots) await ui.screenshot({ path: join(shots, '8h-db-check.png') })
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(3)')
  expect(await ui.locator('.steps li:nth-child(3) .desc').textContent()).toBe(
    "Check the query “SELECT 'paid' AS status WHERE {{price}} = '£100.00'” returns “paid”"
  )
  await ui.locator('.steps li:nth-child(3)').getByText('Met: The query returned “paid”').waitFor()

  // a query that fails isn't added
  await ui.getByRole('button', { name: 'Check the database' }).click()
  await ui.getByRole('textbox', { name: /^Query/ }).fill('SELECT status FROM nowhere')
  await ui.getByLabel('Must return').fill('paid')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.getByText(/^The query failed: .*nowhere/).waitFor()
  await ui.getByRole('button', { name: 'Back', exact: true }).click()
  expect(await ui.locator('.steps li').count()).toBe(3)

  await judge()
  await ui.getByText('Step 3 · database').waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '8i-db-judge.png') })
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Mug is paid' })
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()

  // the editor changes the expected value; the replay then fails at the check, saying what the query returned
  await row.getByRole('button', { name: 'Edit' }).click()
  const check = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') }).getByRole('group', { name: 'Step 3' })
  expect(await check.getByRole('textbox', { name: /^Query/ }).inputValue()).toBe("SELECT 'paid' AS status WHERE {{price}} = '£100.00'")
  await check.getByLabel('Expected value').fill('refunded')
  if (shots) await ui.screenshot({ path: join(shots, '8j-db-edit.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 3: Expected the query to return “refunded”, but it returned “paid”.")').waitFor()
})

it('records answers to dialogs in the in-app browser and replays them', async () => {
  // Playwright dismisses dialogs nobody listens for; leave them to this test, as the user, and to Retora's replay.
  const leave = (): void => undefined
  app.context().on('dialog', leave)
  try {
    await newRecording('Delete mug', site.url + 'dialogs')
    const { page: browserWin } = await startRecording()
    await browserWin.waitForSelector('#del')
    browserWin.once('dialog', (d) => void d.accept())
    await browserWin.click('#del')
    browserWin.once('dialog', (d) => void d.accept())
    await browserWin.click('#greet')
    await browserWin.waitForSelector('#log:has-text("greeted")')
    await ui.waitForSelector('.steps li:nth-child(5)')
    expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
      `Go to ${site.url}dialogs`,
      'Click “Delete” (#del)',
      'Click OK on the confirm “Delete the mug?”',
      'Click “Greet” (#greet)',
      'Close the alert “Hello!”'
    ])
    await ui.getByRole('button', { name: 'Add a check' }).click()
    await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
    await browserWin.click('#log')
    expect(await ui.getByLabel('Must show', { exact: true }).inputValue()).toBe('deleted;greeted;')
    await ui.getByRole('button', { name: 'Add check' }).click()
    await ui.waitForSelector('.steps li.met')
    await judge()
    await ui.getByRole('button', { name: 'Mark passed and save test' }).click()

    const row = ui.locator('.list li', { hasText: 'Delete mug' })
    await row.getByRole('button', { name: 'Replay', exact: true }).click()
    await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()

    site.dialogsOff = true
    await row.getByRole('button', { name: 'Replay', exact: true }).click()
    await row.locator('.error:has-text("Failed at step 3: Expected the page to show the confirm “Delete the mug?”, but it showed no dialog.")').waitFor()
  } finally {
    site.dialogsOff = false
    app.context().off('dialog', leave)
  }
})

it('offers only failing verdicts when a check is not met, and can save the test anyway', async () => {
  await newRecording('Mug page has no errors', site.url + 'shop')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#price')
  await ui.getByRole('button', { name: 'Check the whole page' }).click()
  await ui.getByLabel('Page must not show').fill('Blue mug') // it does show it
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.unmet')
  await ui.locator('.step-announcer').filter({ hasText: /^Step 2: .+\. Check not met$/ }).waitFor({ state: 'attached' })
  // removing it clears the announcement, so the same check added again is heard again
  await ui.getByRole('button', { name: 'Remove step 2' }).click()
  await ui.locator('.step-announcer:empty').waitFor({ state: 'attached' })
  await ui.getByRole('button', { name: 'Check the whole page' }).click()
  await ui.getByLabel('Page must not show').fill('Blue mug')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.locator('.step-announcer').filter({ hasText: /^Step 2: .+\. Check not met$/ }).waitFor({ state: 'attached' })

  await judge()
  expect(await ui.getByRole('button', { name: 'Mark passed and save test' }).count()).toBe(0)
  if (shots) await ui.screenshot({ path: join(shots, '9-unmet.png') })
  expect(await ui.getByLabel('What failed?').inputValue()).toBe('Check not met: Must not show “Blue mug”, but the page showed “Blue mug Price: £100.00 Buy now”.')
  await ui.getByRole('button', { name: 'Create report and save test' }).click()
  await ui.waitForSelector('h1:has-text("Reports")')
  await nav('Tests').click()
  await ui.locator('.list li:visible', { hasText: 'Mug page has no errors' }).waitFor()
})

it('pauses recording, edits the test, and replays it headless or watched', async () => {
  await newRecording('Order with a pause', site.url)
  const { page: browserWin } = await startRecording()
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
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Order with a pause' })
  await row.waitFor()

  // edit the typed name
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  await editor.getByRole('group', { name: 'Step 3' }).getByLabel('Text').fill('Ada')
  await editor.getByLabel('Test name').fill('Order as Ada')
  // a step's own wait, in seconds: text that isn't a number of seconds can't be saved
  const wait = editor.getByRole('group', { name: 'Step 4' }).getByLabel('Wait (seconds)')
  expect(await wait.getAttribute('placeholder')).toBe('10')
  await wait.fill('soon')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  expect(await wait.evaluate((el: HTMLInputElement) => el.validity.patternMismatch)).toBe(true)
  await wait.fill('2.5')
  if (shots) await ui.screenshot({ path: join(shots, '11-edit.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  const edited = ui.locator('.list li', { hasText: 'Order as Ada' })
  await edited.waitFor()
  const testsDir = join(dataDir, 'tests')
  const saved = await Promise.all((await readdir(testsDir)).map(async (f) => JSON.parse(await readFile(join(testsDir, f), 'utf8'))))
  expect(saved.find((t) => t.name === 'Order as Ada').steps[3]).toMatchObject({ waitMs: 2500 })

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

  await edited.getByRole('button', { name: 'Watch', exact: true }).click()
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

it('records chosen files in the in-app browser, replays the upload, and replaces the file in the editor', async () => {
  await newRecording('Send documents', site.url + 'upload')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('label[for=docs]')
  await browserWin.setInputFiles('#docs', [
    { name: 'invoice.txt', mimeType: 'text/plain', buffer: Buffer.from('Invoice 42') },
    { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
  ])
  await browserWin.click('button[type=submit]')
  await browserWin.waitForSelector('#sent')
  await ui.waitForSelector('.steps li:nth-child(3)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}upload`,
    'Upload “invoice.txt”, “photo.png” to #docs',
    'Click “Send” (body > form > button)'
  ])
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Send documents' })
  await row.waitFor()
  expect(site.uploads).toHaveLength(1)

  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()
  expect(site.uploads).toHaveLength(2)
  expect(site.uploads[1]).toContain('filename="invoice.txt"\r\nContent-Type: text/plain\r\n\r\nInvoice 42')
  expect(site.uploads[1]).toContain('filename="photo.png"\r\nContent-Type: image/png\r\n\r\n\x89PNG')

  // replace the files with one chosen in the editor (the open dialog answers with it)
  const receipt = join(dataDir, 'receipt.txt')
  await writeFile(receipt, 'Receipt 7')
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog
  }, receipt)
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  const step = editor.getByRole('group', { name: 'Step 2' })
  expect(await step.getByRole('list', { name: 'Files' }).textContent()).toBe('invoice.txt (10 B)photo.png (4 B)')
  await step.getByRole('button', { name: 'Replace files…' }).click()
  await step.getByRole('list', { name: 'File' }).filter({ hasText: 'receipt.txt (9 B)' }).waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '13-edit-upload.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.waitFor()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()
  expect(site.uploads).toHaveLength(3)
  expect(site.uploads[2]).toContain('filename="receipt.txt"\r\nContent-Type: text/plain\r\n\r\nReceipt 7')
  expect(site.uploads[2]).not.toContain('invoice.txt')
})

it('replays a test once per row of a CSV file attached in the editor, with a result and report per row', async () => {
  await newRecording('Order per customer', site.url)
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#order')
  await browserWin.click('input[name=customer]')
  await browserWin.keyboard.type('Grace')
  // the typed name must show in the field
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('input[name=customer]')
  await ui.waitForSelector('text=Matches the page now')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met')
  await browserWin.click('button[type=submit]')
  await browserWin.waitForSelector('#done')
  await ui.waitForSelector('.steps li:nth-child(5)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Order per customer', has: ui.getByRole('button', { name: 'Replay', exact: true }) })
  await row.waitFor()

  // the open dialog answers with the file written last
  const csv = join(dataDir, 'customers.csv')
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog
  }, csv)
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  const data = editor.getByRole('group', { name: 'Data' })
  // a file that isn't such CSV says why
  await writeFile(csv, 'customer,expected\nAda\n')
  await data.getByRole('button', { name: 'Attach CSV…' }).click()
  await data.getByText('“customers.csv”: Line 2 has 1 value, but the header names 2 columns.').waitFor()
  await writeFile(csv, 'customer,expected\r\nAda,Ada\r\nGrace,Hopper\r\n')
  await data.getByRole('button', { name: 'Attach CSV…' }).click()
  await data.getByText('customers.csv · 2 rows. Replay runs once per row, with {{customer}}, {{expected}}.').waitFor()
  expect(await data.getByRole('table', { name: 'Rows of customers.csv' }).locator('tbody tr').allInnerTexts()).toEqual(['1\tAda\tAda', '2\tGrace\tHopper'])
  // the columns are names typed text and checks use
  await editor.getByRole('group', { name: 'Step 3' }).getByLabel('Text').fill('{{customer}}')
  const expected = editor.getByRole('group', { name: 'Step 4' }).getByLabel('Expected text')
  await expected.fill('{{expectd}}')
  await editor.getByText('{{expectd}} isn’t a suite variable or a column of the data, and no earlier step captures it.').waitFor()
  await expected.fill('{{expected}}')
  if (shots) await ui.screenshot({ path: join(shots, '25-data.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.waitFor()
  await row.getByText('5 steps · 1 check · 2 data rows', { exact: false }).waitFor()

  const before = site.orders.length
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error', { hasText: /^Failed in 1 of 2 rows/ }).waitFor({ timeout: 60_000 })
  // failed rows are listed; passed ones fold under a line
  await row
    .getByRole('list', { name: 'Failed rows of Order per customer' })
    .locator('.error', { hasText: 'Row 2 (customer = “Grace”, expected = “Hopper”): Failed at step 4: ' })
    .getByRole('button', { name: 'Open row 2’s report' })
    .waitFor()
  const passedRows = row.getByRole('list', { name: 'Passed rows of Order per customer' })
  expect(await passedRows.isVisible()).toBe(false)
  await row.getByText('1 row passed', { exact: true }).click()
  await passedRows.locator('.ok', { hasText: 'Row 1 (customer = “Ada”, expected = “Ada”): Passed · 1 of 1 checks met' }).waitFor()
  // row 1 ordered; row 2 stopped at its check
  expect(site.orders.slice(before)).toEqual(['customer=Ada&pin=&size=s'])
  if (shots) await ui.screenshot({ path: join(shots, '26-data-rows.png'), fullPage: true })

  // the failed row's report names its values
  await nav('Reports').click()
  const report = ui.locator('.list li', { hasText: 'Automated replay with row 2 of 2 (customer = “Grace”, expected = “Hopper”) failed at step 4' })
  await report.getByText('Order per customer').waitFor()
  const reportsDir = join(dataDir, 'reports')
  const reports = await Promise.all((await readdir(reportsDir)).map(async (id) => JSON.parse(await readFile(join(reportsDir, id, 'report.json'), 'utf8'))))
  expect(reports.filter((r) => r.testName === 'Order per customer').map((r) => r.row)).toEqual([
    { row: 2, of: 2, file: 'customers.csv', values: { customer: 'Grace', expected: 'Hopper' } }
  ])
  await nav('Tests').click()

  // without the data, the test replays once as before (here with the names typed as they are)
  await row.getByRole('button', { name: 'Edit' }).click()
  await data.getByRole('button', { name: 'Remove data' }).click()
  await editor.getByRole('group', { name: 'Step 3' }).getByLabel('Text').fill('Grace')
  await expected.fill('Grace')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.waitFor()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor({ timeout: 60_000 })
  expect(await row.getByRole('list', { name: /rows of Order per customer$/ }).count()).toBe(0)
  expect(site.orders.at(-1)).toBe('customer=Grace&pin=&size=s')
})

it('pauses recording while judging and resumes on going back', async () => {
  await newRecording('Judge pauses', site.url)
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#order')
  await browserWin.click('input[name=customer]')
  await browserWin.keyboard.type('Ada')
  const recorded = [`Go to ${site.url}`, 'Click (input[name="customer"])', 'Type “Ada” into input[name="customer"]']
  await judge()
  await ui.waitForSelector('text=Paused while you judge. What you do in the browser isn’t added to the test.')
  // the typing shows up on the Judge screen; what's done while judging doesn't
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual(recorded)
  await browserWin.selectOption('select[name=size]', 'l')
  await browserWin.click('.ping')
  await browserWin.waitForSelector('#stock:has-text("In stock")')
  if (shots) await ui.screenshot({ path: join(shots, '12b-judge-paused.png') })

  await ui.getByRole('region', { name: 'Recording' }).getByRole('button', { name: 'Back to recording' }).click()
  await ui.getByRole('button', { name: 'Pause recording' }).waitFor() // recording again
  await browserWin.click('button[type=submit]')
  await ui.waitForSelector('.steps li:nth-child(4)')
  // nothing from judging, and no step to the page since it didn't change
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([...recorded, 'Click “Place order” (#order > div > button:nth-of-type(2))'])

  // paused by hand, it stays paused after judging
  await ui.getByRole('button', { name: 'Pause recording' }).click()
  await judge()
  await ui.waitForSelector('text=Paused. What you do in the browser isn’t recorded until you resume.')
  await ui.getByRole('region', { name: 'Recording' }).getByRole('button', { name: 'Back to recording' }).click()
  await ui.getByRole('button', { name: 'Resume recording' }).waitFor()
  await ui.getByRole('button', { name: 'Discard' }).click()
  await ui.getByRole('button', { name: 'New recording', exact: true }).waitFor()
})

it('moves around with the in-app browser’s back, forward, reload and address bar, and records where it went', async () => {
  await newRecording('Browse with the toolbar', site.url + 'shop')
  const { page, toolbar } = await startRecording()
  await page.waitForSelector('#price')
  const button = (name: string) => toolbar.getByRole('button', { name, exact: true })
  const address = toolbar.getByRole('textbox', { name: 'Address' })
  await expect.poll(() => address.inputValue()).toBe(site.url + 'shop')
  // the blank page the browser opened on isn't in its history
  expect(await button('Back').isDisabled()).toBe(true)
  expect(await button('Forward').isDisabled()).toBe(true)

  await page.click('#buy')
  await page.waitForSelector('#total')
  await expect.poll(() => address.inputValue()).toBe(site.url + 'checkout')
  if (shots) await toolbar.screenshot({ path: join(shots, '16-toolbar.png') })
  // back to the start page straight after a click is still a step, so the replay goes there too
  await button('Back').click()
  await page.waitForSelector('#price')
  await expect.poll(() => address.inputValue()).toBe(site.url + 'shop')
  await button('Forward').click()
  await page.waitForSelector('#total')
  await address.fill(site.url.replace(/^http:\/\//, '') + 'login')
  await address.press('Enter')
  await page.waitForSelector('#login')
  await expect.poll(() => address.inputValue()).toBe(site.url + 'login')
  // reloading the page a step just went to adds nothing
  await Promise.all([page.waitForEvent('framenavigated'), button('Reload').click()])
  await page.waitForSelector('#login')
  await button('Back').click()
  await page.waitForSelector('#total')
  await ui.waitForSelector('.steps li:nth-child(6)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}shop`,
    'Click “Buy now” (#buy)',
    `Go to ${site.url}shop`,
    `Go to ${site.url}checkout`,
    `Go to ${site.url}login`,
    `Go to ${site.url}checkout`
  ])
  // an address that isn't one says so and keeps the typing
  await address.fill('ftp://nope')
  await address.press('Enter')
  await toolbar.locator('[aria-invalid="true"]').waitFor()
  await expect(address.inputValue()).resolves.toBe('ftp://nope')
  await ui.getByRole('button', { name: 'Discard' }).click()
  await ui.getByRole('button', { name: 'New recording', exact: true }).waitFor()
})

it('groups tests in suites and groups', async () => {
  await ui.getByRole('button', { name: 'New suite' }).click()
  await ui.getByLabel('Suite name').fill('Farm House')
  await ui.getByRole('button', { name: 'Create suite' }).click()
  const farm = ui.getByRole('region', { name: 'Farm House' })
  await farm.getByRole('button', { name: 'New group in Farm House' }).click()
  await ui.getByLabel('Group name').fill('Eggs')
  await ui.getByRole('button', { name: 'Create group' }).click()
  const eggs = farm.getByRole('region', { name: /^Eggs/ })
  await eggs.getByText('No tests in this group').waitFor()
  // a second group with the same name is refused
  await farm.getByRole('button', { name: 'New group in Farm House' }).click()
  await ui.getByLabel('Group name').fill('eggs')
  await ui.getByRole('button', { name: 'Create group' }).click()
  await ui.getByText('“Farm House” already has a group called “eggs”.').waitFor()
  await ui.getByRole('button', { name: 'Cancel' }).click()

  await newRecording('Add an egg to the basket', site.url + 'shop')
  await ui.getByLabel('Suite', { exact: true }).click()
  await ui.getByRole('option', { name: 'Farm House › Eggs' }).click()
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#price')
  await ui.locator('.sub', { hasText: 'Farm House › Eggs' }).waitFor()
  await browserWin.click('#buy')
  await ui.waitForSelector('.steps li:nth-child(2)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()

  // saved under Farm House › Eggs, which is shown; earlier tests are in no suite
  await ui.getByRole('region', { name: 'Eggs', exact: true }).locator('.list li', { hasText: 'Add an egg to the basket' }).waitFor()
  await tree('All tests').click()
  await ui.getByRole('region', { name: /^No suite/ }).locator('li', { hasText: 'Order as Grace' }).waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '13-suites.png') })
  await tree('Farm House').click()
  await eggs.getByRole('button', { name: 'Delete group Eggs' }).click()
  await ui.getByText('“Eggs” has tests. Move or delete them first.').waitFor()

  // move an older test into the group, and the new one into the suite without a group, then out of it
  const moveTo = async (testName: string, place: string): Promise<void> => {
    await ui.getByRole('button', { name: `More actions for ${testName}` }).click()
    await ui.getByRole('menuitem', { name: 'Move to' }).click()
    await ui.getByRole('menuitemradio', { name: place, exact: true }).click()
  }
  await tree('All tests').click()
  await moveTo('Order as Grace', 'Farm House › Eggs')
  await tree('Farm House').click()
  await eggs.locator('li', { hasText: 'Order as Grace' }).waitFor()
  await moveTo('Add an egg to the basket', 'Farm House')
  await farm.getByRole('region', { name: /^Not in a group/ }).locator('li', { hasText: 'Add an egg to the basket' }).waitFor()
  await farm.getByRole('button', { name: 'Delete suite Farm House' }).click()
  await ui.getByText('“Farm House” has tests. Move or delete them first.').waitFor()
  await moveTo('Add an egg to the basket', 'No suite')
  await tree('No suite').click()
  await ui.locator('.list li', { hasText: 'Add an egg to the basket' }).waitFor()
  await tree('Farm House').click()
  const eggsRow = eggs.locator('li', { hasText: 'Order as Grace' })
  await eggsRow.getByRole('button', { name: 'Replay', exact: true }).click()
  await eggsRow.locator('.ok:has-text("Passed")').waitFor()
})

it('searches tests by name, start URL and steps', async () => {
  await tree('All tests').click()
  const search = ui.getByRole('searchbox', { name: 'Search tests' })
  const results = ui.getByRole('region', { name: 'Search results' })
  const hit = (name: string) => results.locator('.list > li', { hasText: name })

  // a selector inside a step: the matching step is shown, with where the test is
  await search.fill('SELECT[name')
  await hit('Order as Grace').getByRole('list', { name: /^Matching steps in Order as Grace/ }).getByText('Step 4: Select “s” in select[name="size"]').waitFor()
  await hit('Order as Grace').getByText('Farm House › Eggs ·').waitFor()
  expect(await hit('Buy mug').count()).toBe(0)

  // a name, then a start URL
  await search.fill('egg to the')
  await results.getByText('1 test matches “egg to the”', { exact: true }).waitFor()
  // and screen readers hear the count from a live region that was there before the search
  await ui.getByRole('status').filter({ hasText: '1 test matches “egg to the”' }).waitFor({ state: 'attached' })
  await hit('Add an egg to the basket').locator('mark', { hasText: 'egg to the' }).waitFor()
  await search.fill('/shop')
  await hit('Buy mug').getByText(`Starts at ${site.url}shop`).waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '14-search.png') })

  // only the tests in view are searched
  await tree('Farm House').click()
  await search.fill('egg')
  await results.getByText('No tests match “egg”.', { exact: false }).waitFor()
  await search.press('Escape')
  expect(await search.inputValue()).toBe('')
  await ui.getByRole('region', { name: /^Eggs/ }).locator('li', { hasText: 'Order as Grace' }).waitFor()
})

it('runs a suite against one of its environments', async () => {
  const staging = await startFixture()
  try {
    const farm = ui.getByRole('region', { name: 'Farm House' })
    await farm.getByRole('button', { name: 'Add environment' }).click()
    await ui.getByLabel('Environment name').fill('Staging')
    await ui.getByLabel('Address').fill(staging.url + 'eggs')
    await ui.getByRole('button', { name: 'Add environment' }).click()
    await ui.getByText(/Enter just the site’s address/).waitFor()
    await ui.getByLabel('Address').fill(staging.url)
    await ui.getByRole('button', { name: 'Add environment' }).click()
    await farm.getByRole('list', { name: 'Environments of Farm House' }).getByText(staging.url.replace(/\/$/, '')).waitFor()

    // the new environment is picked; the suite's one test places its order on staging
    await expect(farm.getByLabel('Run against').textContent()).resolves.toContain('Staging')
    const before = site.orders.length
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 of 1 passed on Staging').waitFor({ timeout: 60_000 })
    expect(staging.orders).toEqual(['customer=Grace&pin=&size=s'])
    expect(site.orders).toHaveLength(before)
    await farm.locator('li', { hasText: 'Order as Grace' }).locator('.ok:has-text("Passed on Staging")').waitFor()
    if (shots) await ui.screenshot({ path: join(shots, '14-environments.png') })

    // a group's run replays only its tests, on the suite's environment
    await tree('No suite').click()
    await testMenu('Add an egg to the basket', 'Move to')
    await ui.getByRole('menuitemradio', { name: 'Farm House', exact: true }).click()
    await tree('Farm House').click()
    await farm.getByRole('region', { name: /^Not in a group/ }).locator('li', { hasText: 'Add an egg to the basket' }).waitFor()
    await tree('Eggs').click()
    const eggsPage = ui.getByRole('region', { name: 'Eggs', exact: true })
    await expect(eggsPage.getByLabel('Run against').textContent()).resolves.toContain('Staging')
    await eggsPage.getByRole('button', { name: 'Run all 2 in Farm House' }).waitFor()
    await eggsPage.getByRole('button', { name: 'Run group' }).click()
    await eggsPage.getByText('1 of 1 passed on Staging').waitFor({ timeout: 60_000 })
    expect(staging.orders).toHaveLength(2)
    if (shots) await ui.screenshot({ path: join(shots, '15-run-group.png') })
    await tree('Farm House').click()
    const egg = farm.getByRole('region', { name: /^Not in a group/ }).locator('li', { hasText: 'Add an egg to the basket' })
    expect(await egg.getByRole('status').count()).toBe(0)
    // the whole suite still runs from the group's page
    await tree('Eggs').click()
    await eggsPage.getByRole('button', { name: 'Run all 2 in Farm House' }).click()
    await eggsPage.getByText('2 of 2 passed in Farm House on Staging').waitFor({ timeout: 60_000 })
    expect(staging.orders).toHaveLength(3)
    await tree('Farm House').click()
    await farm.getByText('2 of 2 passed on Staging').waitFor()
    // in-app browser tests share a session, so they still run one at a time, with the same results
    await farm.getByLabel('Tests at once').click()
    await ui.getByRole('option', { name: '2', exact: true }).click()
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 running · 0 of 2 done…').waitFor()
    await farm.getByText('1 running · 1 of 2 done…').waitFor({ timeout: 60_000 })
    await farm.getByText('2 of 2 passed on Staging').waitFor({ timeout: 60_000 })
    expect(staging.orders).toHaveLength(4)
    for (const name of ['Order as Grace', 'Add an egg to the basket'])
      await farm.locator('li', { hasText: name }).locator('.ok:has-text("Passed on Staging")').waitFor()
    await testMenu('Add an egg to the basket', 'Move to')
    await ui.getByRole('menuitemradio', { name: 'No suite', exact: true }).click()
    await farm.getByRole('region', { name: /^Not in a group/ }).waitFor({ state: 'detached' })

    // back on the recorded site
    await farm.getByLabel('Run against').click()
    await ui.getByRole('option', { name: 'Recorded site' }).click()
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 of 1 passed', { exact: true }).waitFor({ timeout: 60_000 })
    expect(site.orders).toHaveLength(before + 1)

    // a suite variable with its own value on Staging, typed by the test as {{customer}}
    await farm.getByRole('button', { name: 'Add variable' }).click()
    await ui.getByLabel('Name', { exact: true }).fill('customer')
    await ui.getByLabel('Value on the recorded site').fill('Grace')
    await ui.getByLabel('Value on Staging').fill('Hal')
    await ui.getByRole('button', { name: 'Add variable' }).click()
    await farm.getByRole('list', { name: 'Variables of Farm House' }).getByText('Grace · Staging: Hal').waitFor()
    const graceRow = farm.locator('li', { hasText: 'Order as Grace' })
    await graceRow.getByRole('button', { name: 'Edit' }).click()
    const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
    // Step 3 types the customer's name.
    const typed = editor.getByRole('group', { name: 'Step 3' }).getByLabel('Text')
    await expect(typed.inputValue()).resolves.toBe('Grace')
    await typed.fill('{{customr}}')
    await editor.getByText('{{customr}} isn’t a suite variable, and no earlier step captures it.').waitFor()
    await typed.fill('{{customer}}')
    if (shots) await ui.screenshot({ path: join(shots, '16-variables.png'), fullPage: true })
    await ui.getByRole('button', { name: 'Save changes' }).click()
    await graceRow.waitFor()
    await farm.getByLabel('Run against').click()
    await ui.getByRole('option', { name: 'Staging' }).click()
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 of 1 passed on Staging').waitFor({ timeout: 60_000 })
    expect(staging.orders.at(-1)).toBe('customer=Hal&pin=&size=s')
    await farm.getByLabel('Run against').click()
    await ui.getByRole('option', { name: 'Recorded site' }).click()
    await farm.getByRole('button', { name: 'Run suite' }).click()
    await farm.getByText('1 of 1 passed', { exact: true }).waitFor({ timeout: 60_000 })
    expect(site.orders.at(-1)).toBe('customer=Grace&pin=&size=s')
    // a value generated for each replay: one Retora doesn't make is refused, and the result shows the one typed
    await graceRow.getByRole('button', { name: 'Edit' }).click()
    await typed.fill('Grace {{random.mail}}')
    await editor.getByText('{{random.mail}} isn’t a value Retora generates: use {{random.email}}, {{random.number}}, {{now}}.').waitFor()
    await typed.fill('Grace {{random.email}}')
    await ui.getByRole('button', { name: 'Save changes' }).click()
    await graceRow.waitFor()
    const used: string[] = []
    for (let run = 0; run < 2; run++) {
      await graceRow.getByRole('button', { name: 'Replay', exact: true }).click()
      // the second run's result, once it replaces the first's
      const shown = graceRow.locator('.ok', { hasText: 'Generated {{random.email}} = “retora-' })
      const result = used.length ? shown.filter({ hasNotText: used[0] }) : shown
      await result.waitFor({ timeout: 60_000 })
      const email = /“(retora-[a-z0-9]{10}@example\.com)”/.exec((await result.textContent())!)![1]
      expect(new URLSearchParams(site.orders.at(-1)).get('customer')).toBe(`Grace ${email}`)
      used.push(email)
    }
    expect(used[1]).not.toBe(used[0])
    if (shots) await ui.screenshot({ path: join(shots, '24-generated.png'), fullPage: true })
    // back to typing the name as it is, then the variable goes
    await graceRow.getByRole('button', { name: 'Edit' }).click()
    await typed.fill('Grace')
    await ui.getByRole('button', { name: 'Save changes' }).click()
    await graceRow.waitFor()
    // saving cleared its last replay, which a later test shows after a restart
    await graceRow.getByRole('button', { name: 'Replay', exact: true }).click()
    await graceRow.locator('.ok:has-text("Passed")').waitFor({ timeout: 60_000 })
    await farm.getByRole('button', { name: 'Delete variable customer' }).click()
    await ui.getByRole('button', { name: 'Delete variable' }).click()
    await farm.getByRole('button', { name: 'Add variable' }).waitFor()

    await farm.getByRole('button', { name: 'Delete environment Staging' }).click()
    await ui.getByRole('button', { name: 'Delete environment' }).click()
    await farm.getByLabel('Run against').waitFor({ state: 'detached' })
  } finally {
    await staging.close()
  }
})

it('retries a failing step once in a suite that says to', async () => {
  await tree('Farm House').click()
  const farm = ui.getByRole('region', { name: 'Farm House' })
  await newRecording('Flaky page', site.url + 'flaky')
  await expect(ui.getByRole('dialog').getByLabel('Suite').textContent()).resolves.toContain('Farm House')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#flaky')
  await ui.waitForSelector('.steps li:nth-child(1)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = farm.locator('li', { hasText: 'Flaky page' })
  await row.waitFor()

  // off by default: a dropped connection fails the replay
  const retry = farm.getByRole('checkbox', { name: 'Retry failed steps once' })
  await expect(retry.isChecked()).resolves.toBe(false)
  site.dropFlaky = 1
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 1:")').waitFor({ timeout: 60_000 })

  // shows the saved setting once it's stored
  await retry.click()
  await farm.getByRole('checkbox', { name: 'Retry failed steps once', checked: true }).waitFor()
  site.dropFlaky = 1
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed after retrying step 1")').getByRole('button', { name: 'Open report' }).waitFor({ timeout: 60_000 })
  if (shots) await ui.screenshot({ path: join(shots, '16-retry.png') })

  // twice fails as before, and says it was retried
  site.dropFlaky = 2
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 1 after a retry:")').waitFor({ timeout: 60_000 })

  await nav('Reports').click()
  const passed = ui.locator('.list li', { hasText: 'Passed after a retry' })
  await passed.getByText('Flaky page').waitFor()
  await passed.getByText('1 retried step').waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '17-retry-report.png') })
  await nav('Tests').click()
  await tree('Farm House').click()
  await retry.click()
  await farm.getByRole('checkbox', { name: 'Retry failed steps once', checked: false }).waitFor()
})

it('finds a renamed element by a backup and says which one', async () => {
  site.search = 'recorded'
  await newRecording('Search', site.url + 'search')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#go-a')
  await browserWin.click('#go-a')
  await ui.waitForSelector('.steps li:nth-child(2)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('li', { hasText: 'Search' }).filter({ has: ui.getByRole('button', { name: 'Replay', exact: true }) }).last()
  await row.waitFor()

  // every id and class changed, and the button's accessible name: its visible text still finds it
  site.search = 'renamed'
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · Step 2’s selector matched nothing; found by text “Search now”.")').waitFor({ timeout: 60_000 })
  if (shots) await ui.screenshot({ path: join(shots, '18-found-by-backup.png') })

  // a replay saved outside the app since (say, `retora run` on the old page): the offer on screen is refused,
  // and the row shows the saved result instead
  for (const f of await readdir(join(dataDir, 'tests'))) {
    const saved = JSON.parse(await readFile(join(dataDir, 'tests', f), 'utf8'))
    if (saved.name === 'Search') await writeFile(join(dataDir, 'tests', f), JSON.stringify({ ...saved, replays: [...saved.replays, { ok: true, at: Date.now() }] }))
  }
  await row.getByRole('button', { name: 'Update selectors' }).click()
  await ui.getByText('The test was replayed again since this result.').waitFor()
  await row.getByRole('button', { name: 'Update selectors' }).waitFor({ state: 'detached' })
  expect(await row.locator('[role=status]').innerText()).toBe('Passed')
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · Step 2’s selector matched nothing; found by text “Search now”.")').waitFor({ timeout: 60_000 })

  // taking the selector that matched now: the next replay finds the button by it
  await row.getByRole('button', { name: 'Update selectors' }).click()
  await row.getByRole('button', { name: 'Update selectors' }).waitFor({ state: 'detached' })
  // (the Replay button is renamed while it runs, so this row is found by its Watch button)
  const running = ui.locator('li', { hasText: 'Search' }).filter({ has: ui.getByRole('button', { name: 'Watch' }) }).last()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await running.getByRole('button', { name: 'Replaying…' }).waitFor()
  await running.getByRole('button', { name: 'Replaying…' }).waitFor({ state: 'detached', timeout: 60_000 })
  expect(await running.locator('[role=status]').innerText()).toBe('Passed')
  if (shots) await ui.screenshot({ path: join(shots, '19-selectors-updated.png') })
  site.search = 'recorded'
})

it('tags tests, filters the list by tag, and runs every test with a tag', async () => {
  await tree('All tests').click()
  const setTags = async (testName: string, tags: string): Promise<void> => {
    await testMenu(testName, 'Tags…')
    await ui.getByRole('textbox', { name: 'Tags' }).fill(tags)
    await ui.getByRole('button', { name: 'Save tags' }).click()
    await ui.getByRole('dialog').waitFor({ state: 'detached' })
  }
  // tags across a suite's group and no suite, tidied as they're saved
  await setTags('Order as Grace', ' Smoke, #checkout ')
  await setTags('Add an egg to the basket', 'smoke')
  await expect(ui.getByRole('list', { name: 'Tags of Order as Grace' }).getByRole('listitem').allTextContents()).resolves.toEqual(['checkout', 'smoke'])

  const pickTag = async (tag: string): Promise<void> => {
    await ui.getByLabel('Tag', { exact: true }).click()
    await ui.getByRole('option', { name: tag, exact: true }).click()
    await ui.getByRole('listbox').waitFor({ state: 'detached' })
  }
  const rows = ui.locator('.list li').filter({ visible: true })
  await pickTag('checkout')
  await expect.poll(() => rows.allTextContents()).toEqual([expect.stringContaining('Order as Grace')])
  await pickTag('smoke')
  await expect.poll(() => rows.count()).toBe(2)
  if (shots) await ui.screenshot({ path: join(shots, '25-tags.png') })

  // search keeps to the tests with the picked tag
  const search = ui.getByRole('searchbox', { name: 'Search tests' })
  const results = ui.getByRole('region', { name: 'Search results' })
  await search.fill('egg')
  await results.getByText('1 test tagged “smoke” matches “egg”', { exact: true }).waitFor()
  // Run tagged says it runs both, not just the one shown
  await ui.getByRole('button', { name: 'Run all 2 tagged' }).waitFor()
  await pickTag('checkout')
  await results.getByText('No tests tagged “checkout” match “egg”.', { exact: false }).waitFor()
  await search.fill('grace')
  await expect.poll(() => results.locator('.list > li').allTextContents()).toEqual([expect.stringContaining('Order as Grace')])
  await search.press('Escape')
  await pickTag('smoke')
  await expect.poll(() => rows.count()).toBe(2)

  // Run tagged replays both, from their suite and from no suite
  const before = site.orders.length
  await ui.getByRole('button', { name: 'Run tagged' }).click()
  await ui.getByText('2 of 2 tagged “smoke” passed').waitFor({ timeout: 60_000 })
  expect(site.orders).toHaveLength(before + 1)
  await rows.filter({ hasText: 'Add an egg to the basket' }).locator('.ok:has-text("Passed")').waitFor()

  // on a suite's page the filter keeps to its tests
  await tree('Farm House').click()
  await expect.poll(() => rows.allTextContents()).toEqual([expect.stringContaining('Order as Grace')])
  await pickTag('checkout')
  // and Run tagged there runs its tests with the tag, on the suite's environment and tests at once
  await ui.getByRole('button', { name: 'Run tagged' }).click()
  await ui.getByText(/^1 of 1 tagged “checkout” passed/).waitFor({ timeout: 60_000 })
  await setTags('Order as Grace', '')
  await ui.getByRole('list', { name: 'Tags of Order as Grace' }).waitFor({ state: 'detached' })
  // the tag no test has any more is gone, so every test in the suite shows again
  await expect.poll(() => ui.getByLabel('Tag', { exact: true }).textContent()).toBe('Any or none')
  await expect.poll(() => rows.allTextContents()).toEqual(expect.arrayContaining([expect.stringContaining('Order as Grace'), expect.stringContaining('Flaky page')]))
  await tree('All tests').click()
  await expect.poll(() => ui.getByLabel('Tag', { exact: true }).textContent()).toBe('Any or none')
  // a long tag shrinks to fit its row, short of the test's buttons
  await setTags('Add an egg to the basket', 'smoke, checkout-regression-europe-mobile-safari')
  const egg = rows.filter({ hasText: 'Add an egg to the basket' })
  const chip = await egg.getByRole('listitem').filter({ hasText: 'checkout-regression' }).boundingBox()
  const replay = await egg.getByRole('button', { name: 'Replay', exact: true }).boundingBox()
  expect(chip!.x + chip!.width).toBeLessThanOrEqual(replay!.x)
  if (shots) await ui.screenshot({ path: join(shots, '25a-long-tag.png') })
  await setTags('Add an egg to the basket', '')
  await ui.getByLabel('Tag', { exact: true }).waitFor({ state: 'detached' })
})

it('saving a recording leaves an editor with unsaved changes open, without asking', async () => {
  await tree('All tests').click()
  await ui.locator('.list li', { hasText: 'Order as Ada' }).getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  await editor.getByLabel('Test name').fill('Order as Ada, unsaved')

  await newRecording('Buy an egg', site.url + 'shop')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#price')
  await browserWin.click('#buy')
  await ui.waitForSelector('.steps li:nth-child(2)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()

  // back on the Tests tab, still in the editor with its changes, and nothing asked
  await editor.waitFor()
  expect(await editor.getByLabel('Test name').inputValue()).toBe('Order as Ada, unsaved')
  expect(await ui.getByText('Discard your changes to this test?').count()).toBe(0)

  // leaving it still asks, and the saved recording is listed
  await editor.getByRole('button', { name: 'Cancel' }).click()
  await ui.getByRole('button', { name: 'Discard changes' }).click()
  await editor.waitFor({ state: 'detached' })
  await ui.locator('.list li', { hasText: 'Buy an egg' }).waitFor()
})

it('records HTML5 and pointer-event drags in the in-app browser and replays them', async () => {
  site.drops.length = 0
  await newRecording('Fill the basket and coop', site.url + 'drag')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#coop')
  const drag = async (from: string, to: string): Promise<void> => {
    const a = (await browserWin.locator(from).boundingBox())!
    const b = (await browserWin.locator(to).boundingBox())!
    await browserWin.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await browserWin.mouse.down()
    await browserWin.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 })
    await browserWin.mouse.up()
  }
  await drag('#egg', '#basket')
  await browserWin.waitForSelector('#basket:has-text("Basket: egg")')
  await drag('#hen', '#coop')
  await browserWin.waitForSelector('#coop:has-text("Coop: hen")')
  await ui.waitForSelector('.steps li:nth-child(3)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}drag`,
    'Drag “Egg” (#egg) onto “Basket” (#basket)',
    'Drag “Hen” (#hen) onto “Coop” (#coop)'
  ])
  if (shots) await ui.screenshot({ path: join(shots, '22-drag-recording.png') })
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Fill the basket and coop' })
  await row.waitFor()
  expect(site.drops).toEqual(['egg=basket', 'hen=coop'])

  // the editor shows both ends of a drag
  await row.getByRole('button', { name: 'Edit' }).click()
  const step2 = ui.getByRole('group', { name: 'Step 2' })
  await expect(step2.getByLabel('Drag (“Egg”)').inputValue()).resolves.toBe('#egg')
  await expect(step2.getByLabel('Onto (“Basket”)').inputValue()).resolves.toBe('#basket')
  if (shots) await ui.screenshot({ path: join(shots, '23-drag-edit.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Cancel' }).click()

  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()
  expect(site.drops).toEqual(['egg=basket', 'hen=coop', 'egg=basket', 'hen=coop'])
})

it('shows each test’s replay history after a restart, and marks flaky tests', async () => {
  await app.close()
  // Order as Grace's last replays passed, failed, then passed again: flaky
  const testsDir = join(dataDir, 'tests')
  for (const f of await readdir(testsDir)) {
    const t = JSON.parse(await readFile(join(testsDir, f), 'utf8'))
    if (!t.name.startsWith('Order as Grace')) continue
    const last = t.replays.at(-1)
    t.replays = [{ ok: true, at: last.at - 2000 }, { ok: false, error: 'Timed out', failedStepIndex: 1, at: last.at - 1000 }, last]
    await writeFile(join(testsDir, f), JSON.stringify(t))
  }
  await launch()
  await tree('All tests').click()
  const row = (name: string) => ui.locator('.list li', { hasText: name })
  await row('Buy mug').locator('.ok:has-text("Passed · 3 of 3 checks met")').waitFor()
  await row('Order as Grace').locator('.ok:has-text("Passed")').waitFor()
  await row('Order as Ada').locator('.error:has-text("Failed at step 4")').getByRole('button', { name: 'Open report' }).waitFor()
  await expect(row('Order as Ada').locator('[title^="Last replayed "]').count()).resolves.toBe(1)
  await expect(row('Mug page has no errors').locator('[title="Not replayed yet"]').count()).resolves.toBe(1)
  // recent results per test; a test that flips between pass and fail is flaky, one that broke or passes isn't
  await expect(row('Order as Grace').getByRole('img', { name: '3 replays, oldest first: passed, failed, passed' }).count()).resolves.toBe(1)
  await row('Order as Grace').getByText('Flaky', { exact: true }).waitFor()
  // replayed in the app: failed, passed after a retry, then failed after one
  await row('Flaky page').getByRole('img', { name: '3 replays, oldest first: failed, passed, failed' }).waitFor()
  await row('Flaky page').getByText('Flaky', { exact: true }).waitFor()
  for (const steady of ['Buy mug', 'Order as Ada', 'Mug page has no errors'])
    await expect(row(steady).getByText('Flaky', { exact: true }).count()).resolves.toBe(0)
  if (shots) await ui.screenshot({ path: join(shots, '15-after-restart.png') })

  // a test's page lists its replays, newest first, with links to their reports
  await row('Order as Grace').getByRole('button', { name: 'Order as Grace, small', exact: true }).click()
  await ui.getByRole('heading', { name: 'Order as Grace, small' }).waitFor()
  await ui.getByText('Flakiness 100%: changed between pass and fail 2 times in the last 3 replays.', { exact: false }).waitFor()
  await expect(ui.evaluate(() => document.activeElement?.id)).resolves.toBe('history-title')
  const history = ui.getByRole('list', { name: 'Replays, newest first' }).getByRole('listitem')
  await expect(history.allInnerTexts()).resolves.toEqual([expect.stringMatching(/^Passed/), expect.stringMatching(/^Failed at step 2\s+Timed out/), expect.stringMatching(/^Passed/)])
  if (shots) await ui.screenshot({ path: join(shots, '15a-history.png') })
  await ui.getByRole('button', { name: 'Back to tests' }).click()
  await expect.poll(() => ui.evaluate(() => document.activeElement?.textContent)).toBe('Order as Grace, small')
  await row('Order as Ada').getByRole('button', { name: 'Order as Ada', exact: true }).click()
  await ui
    .getByRole('list', { name: 'Replays, newest first' })
    .getByRole('listitem')
    .filter({ hasText: 'Failed at step 4' })
    .getByRole('button', { name: 'Open report' })
    .waitFor()
  await expect(ui.getByText('Flaky', { exact: true }).count()).resolves.toBe(0)
  await tree('All tests').click()

  // renaming a recorded test in the editor keeps its history and its last result
  await row('Order as Grace').getByRole('button', { name: 'Edit' }).click()
  await ui.getByLabel('Test name').fill('Order as Grace, renamed')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row('Order as Grace, renamed').getByRole('img', { name: '3 replays, oldest first: passed, failed, passed' }).waitFor()
  await row('Order as Grace, renamed').getByText('Flaky', { exact: true }).waitFor()
  await row('Order as Grace, renamed').locator('.ok:has-text("Passed")').waitFor()

  // with its report deleted, the result stays but doesn't link to it
  await nav('Reports').click()
  await ui.getByRole('button', { name: 'Delete report for Order as Ada' }).click()
  await ui.getByRole('button', { name: 'Delete report', exact: true }).click()
  await ui.getByRole('button', { name: 'Delete report for Order as Ada' }).waitFor({ state: 'detached' })
  await nav('Tests').click()
  await row('Order as Ada').locator('.error:has-text("Failed at step 4")').waitFor()
  await expect(row('Order as Ada').getByRole('button', { name: 'Open report' }).count()).resolves.toBe(0)

  // editing the steps clears it
  await row('Order as Ada').getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  await editor.getByRole('group', { name: 'Step 4' }).getByLabel('Selector').fill('button[type=submit]')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row('Order as Ada').locator('[title="Not replayed yet"]').waitFor()
  await expect(row('Order as Ada').locator('.error').count()).resolves.toBe(0)
})

it('undoes and redoes edits to a test until it is saved', async () => {
  const undoKey = 'ControlOrMeta+z'
  const redoKey = process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y'
  // On a Mac, End scrolls the page rather than moving the caret once the editor is taller than the window.
  const lineEnd = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End'
  await tree('All tests').click()
  const row = ui.locator('.list li', { hasText: 'Order as Ada' })
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  const step = (n: number) => editor.getByRole('group', { name: `Step ${n}` })
  const steps = () => editor.getByRole('group', { name: /^Step \d+$/ }).count()
  const text = step(3).getByLabel('Text')
  expect(await steps()).toBe(4)

  // type into a step, then remove another
  await text.click()
  await text.press(lineEnd)
  await text.pressSequentially(' Lovelace')
  await step(2).getByRole('button', { name: 'Remove step 2' }).click()
  expect(await steps()).toBe(3)
  if (shots) await ui.screenshot({ path: join(shots, '16-before-undo.png'), fullPage: true })

  // undo brings the step back, then the typing as one edit
  await ui.keyboard.press(undoKey)
  expect(await steps()).toBe(4)
  expect(await text.inputValue()).toBe('Ada Lovelace')
  await text.press(undoKey)
  expect(await text.inputValue()).toBe('Ada')
  expect(await editor.getByRole('button', { name: 'Undo' }).isDisabled()).toBe(true)

  // redo puts both back
  await ui.keyboard.press(redoKey)
  expect(await text.inputValue()).toBe('Ada Lovelace')
  await editor.getByRole('button', { name: 'Redo' }).click()
  expect(await steps()).toBe(3)

  // reordering undoes too
  await step(3).getByRole('button', { name: 'Move step 3 up' }).click()
  expect(await step(2).getByLabel('Selector').inputValue()).toMatch(/button/)
  await ui.keyboard.press(undoKey)
  expect(await step(2).getByLabel('Text').inputValue()).toBe('Ada Lovelace')

  // saving clears the history
  await editor.getByRole('button', { name: 'Undo' }).click()
  await editor.getByLabel('Test name').fill('Order as Ada Lovelace')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  const saved = ui.locator('.list li', { hasText: 'Order as Ada Lovelace' })
  await saved.getByRole('button', { name: 'Edit' }).click()
  expect(await editor.getByRole('button', { name: 'Undo' }).isDisabled()).toBe(true)
  await ui.keyboard.press(undoKey)
  expect(await steps()).toBe(4)
  expect(await editor.getByLabel('Test name').inputValue()).toBe('Order as Ada Lovelace')

  // typing into a field again after leaving it is a separate edit
  const nameField = editor.getByLabel('Test name')
  await nameField.press(lineEnd)
  await nameField.pressSequentially(' 1')
  await editor.getByLabel('Start URL').focus()
  await nameField.press(lineEnd)
  await nameField.pressSequentially(' 2')
  await nameField.press(undoKey)
  expect(await nameField.inputValue()).toBe('Order as Ada Lovelace 1')
  await nameField.press(undoKey)
  expect(await nameField.inputValue()).toBe('Order as Ada Lovelace')
  await editor.getByRole('button', { name: 'Cancel' }).click()
  await editor.waitFor({ state: 'detached' }) // nothing changed, so nothing to ask
})

it('fails a replay when the page logs a console error, if the test checks for it', async () => {
  await tree('All tests').click()
  await newRecording('Prices page', site.url + 'noisy')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#title')
  await ui.waitForSelector('.steps li:nth-child(1)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Prices page' })
  await row.waitFor()

  // off by default: the page logs an error, but the replay passes
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()

  // turned on in the editor, the same replay fails naming the error
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  const check = editor.getByRole('checkbox', { name: 'Fail if the page logs a console error or throws an uncaught exception' })
  await check.click()
  if (shots) await ui.screenshot({ path: join(shots, '18-console-check.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 1: The page logged a console error: “Could not load prices 503”.")').waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '19-console-failed.png') })

  // the report lists it
  const reportsDir = join(dataDir, 'reports')
  const reports = await Promise.all(
    (await readdir(reportsDir)).map(async (d) => JSON.parse(await readFile(join(reportsDir, d, 'report.json'), 'utf8')))
  )
  const report = reports.find((r) => r.testName === 'Prices page')
  expect(report.consoleErrors).toEqual([{ kind: 'console', text: 'Could not load prices 503', source: site.url + 'noisy:2', at: expect.any(Number) }])
  const html = await readFile(join(reportsDir, report.id, 'report.html'), 'utf8')
  expect(html).toContain('Console errors (1)')
  if (shots) await copyFile(join(reportsDir, report.id, 'report.html'), join(shots, 'console-report.html'))
})

it('runs a suite’s tests at once, each in its own headless browser', async () => {
  await ui.getByRole('button', { name: 'New suite' }).click()
  await ui.getByLabel('Suite name').fill('Barn')
  await ui.getByRole('button', { name: 'Create suite' }).click()
  const barn = ui.getByRole('region', { name: 'Barn' })
  await barn.waitFor()
  const suites: { id: string; name: string }[] = JSON.parse(await readFile(join(dataDir, 'suites.json'), 'utf8'))
  const suiteId = suites.find((s) => s.name === 'Barn')!.id
  // listed newest first: the in-app tests, then the Chrome ones
  const tests = (['inapp', 'inapp', 'chrome', 'chrome'] as const).map((browser, i) => ({
    id: `barn-${i}`,
    name: `Barn order ${i + 1} (${browser})`,
    suiteId,
    startUrl: site.url,
    browser,
    capture: { network: false, database: null },
    createdAt: Date.now() - i * 1000,
    steps: [
      { type: 'navigate', url: site.url, at: 0 },
      { type: 'click', selector: 'button[type=submit]', at: 0 },
      { type: 'check', selector: '#done', expected: 'Thanks', match: 'equals', at: 0 }
    ]
  }))
  for (const t of tests) await writeFile(join(dataDir, 'tests', `${t.id}.json`), JSON.stringify(t))

  // picking how many run at once reloads the list
  await barn.getByLabel('Tests at once').click()
  await ui.getByRole('option', { name: '3', exact: true }).click()
  const row = (i: number) => barn.locator('li', { hasText: tests[i].name })
  await row(3).waitFor()
  const before = site.orders.length
  await barn.getByRole('button', { name: 'Run suite' }).click()
  // both Chrome tests and one in-app test; the other in-app test waits for it
  await barn.getByText('3 running · 0 of 4 done…').waitFor()
  expect(await barn.locator('li', { hasText: '(inapp)' }).getByRole('button', { name: 'Replaying…' }).count()).toBeLessThanOrEqual(1)
  if (shots) await ui.screenshot({ path: join(shots, '20-run-at-once.png') })
  await barn.getByText('4 of 4 passed', { exact: true }).waitFor({ timeout: 90_000 })
  expect(site.orders).toHaveLength(before + 4)
  for (const i of [0, 1, 2, 3]) await row(i).locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()
})

it('records a sign-in popup in its own window and replays it there', async () => {
  await tree('All tests').click()
  await newRecording('Sign in through a popup', site.url + 'popup')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#signin')
  const before = new Set(app.windows())
  await browserWin.click('#signin')
  let popup: Page | undefined
  for (const until = Date.now() + 15_000; !popup && Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    popup = app.windows().find((w) => !before.has(w) && w.url().endsWith('/signin'))
  }
  if (!popup) throw new Error('The popup did not open.')
  await popup.waitForSelector('#name')
  await popup.click('#name')
  await popup.keyboard.type('Grace')
  await popup.click('#done')
  await browserWin.waitForSelector('#who:has-text("Signed in as Grace")')
  // a link the user opens in a tab of their own isn't recorded, nor is what they do there
  const shopWindow = async (seen: Set<Page>): Promise<Page> => {
    for (const until = Date.now() + 15_000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
      const w = app.windows().find((w) => !seen.has(w) && w.url().endsWith('/shop'))
      if (w) return w
    }
    throw new Error('The tab did not open.')
  }
  let seen = new Set(app.windows())
  await browserWin.click('#terms', { modifiers: ['Control'] })
  const mine = await shopWindow(seen)
  await mine.waitForSelector('#buy')
  await mine.click('#price')
  await mine.close()
  // a link the page opens in a new tab is
  seen = new Set(app.windows())
  await browserWin.click('#terms')
  const terms = await shopWindow(seen)
  await terms.waitForSelector('#buy')
  await terms.click('#buy')
  await terms.waitForSelector('#total')
  await ui.waitForSelector('.steps li:nth-child(7)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Tab 1 · Go to ${site.url}popup`,
    'Tab 1 · Click “Sign in” (#signin)',
    'Tab 2 · Click (#name)',
    'Tab 2 · Type “Grace” into #name',
    'Tab 2 · Click “Continue” (#done)',
    'Tab 1 · Click “Terms” (#terms)',
    'Tab 3 · Click “Buy now” (#buy)'
  ])
  if (shots) await ui.screenshot({ path: join(shots, '21-popup-recording.png') })
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Sign in through a popup' })
  await row.waitFor()
  expect(site.signins).toEqual(['Grace'])

  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()
  expect(site.signins).toEqual(['Grace', 'Grace'])
})

it('keeps a typed password in the keychain, not the test file, replays with it, and moves one from an older file there', async () => {
  // Keychain accounts the app made, removed however the test ends.
  const accounts: string[] = []
  const slotOf = (text: string): string => JSON.parse(text).steps.find((s: { type: string }) => s.type === 'fill').keychain
  try {
    await tree('All tests').click()
    await newRecording('Order with a PIN', site.url)
    const { page: browserWin } = await startRecording()
    await browserWin.waitForSelector('#order')
    await browserWin.click('input[name=pin]')
    await browserWin.keyboard.type('4321')
    await browserWin.click('button[type=submit]')
    await browserWin.waitForSelector('#done')
    await ui.waitForSelector('.steps li:nth-child(4)')
    await judge()
    await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
    const row = (name: string) => ui.locator('.list li', { hasText: name })
    await row('Order with a PIN').waitFor()
    expect(site.orders.at(-1)).toBe('customer=&pin=4321&size=s')

    const testsDir = join(dataDir, 'tests')
    const files = await Promise.all((await readdir(testsDir)).map(async (f) => ({ f, text: await readFile(join(testsDir, f), 'utf8') })))
    const { f, text } = files.find((x) => x.text.includes('"Order with a PIN"'))!
    expect(text).not.toContain('4321')
    const id = f.slice(0, -'.json'.length)
    const saved = JSON.parse(text)
    expect(slotOf(text)).toMatch(/^fill-[0-9a-f]{12}$/)
    accounts.push(`${id}/${slotOf(text)}`)
    await expect(inKeychain(accounts[0])).resolves.toBe(true)

    await row('Order with a PIN').getByRole('button', { name: 'Replay', exact: true }).click()
    await row('Order with a PIN').locator('.ok:has-text("Passed")').waitFor()
    expect(site.orders.at(-1)).toBe('customer=&pin=4321&size=s')
    // keeping the replay's result left the password where it was
    expect(slotOf(await readFile(join(testsDir, f), 'utf8'))).toBe(slotOf(text))

    // A test saved before passwords moved to the keychain has its PIN in the file; opening the app moves it there.
    const oldId = randomUUID()
    const { replays: _replays, templates: _templates, ...rest } = saved
    const steps = saved.steps.map(({ keychain, ...s }: { keychain?: string }) => (keychain ? { ...s, value: '9876' } : s))
    await writeFile(join(testsDir, `${oldId}.json`), JSON.stringify({ ...rest, id: oldId, name: 'Order with an old PIN', steps }))
    await app.close()
    await launch()
    await tree('All tests').click()
    await row('Order with an old PIN').waitFor()
    const migrated = await readFile(join(testsDir, `${oldId}.json`), 'utf8')
    expect(migrated).not.toContain('9876')
    expect(JSON.parse(migrated).steps.find((s: { type: string }) => s.type === 'fill')).toMatchObject({ secret: true, keychain: expect.stringMatching(/^fill-/) })
    accounts.push(`${oldId}/${slotOf(migrated)}`)
    await expect(inKeychain(accounts[1])).resolves.toBe(true)
    await row('Order with an old PIN').getByRole('button', { name: 'Replay', exact: true }).click()
    await row('Order with an old PIN').locator('.ok:has-text("Passed")').waitFor()
    expect(site.orders.at(-1)).toBe('customer=&pin=9876&size=s')

    for (const [name, account] of [
      ['Order with a PIN', accounts[0]],
      ['Order with an old PIN', accounts[1]]
    ]) {
      await testMenu(name, 'Delete…')
      await ui.getByRole('button', { name: 'Delete test', exact: true }).click()
      await row(name).waitFor({ state: 'detached' })
      await expect(inKeychain(account)).resolves.toBe(false)
    }
  } finally {
    await Promise.all(accounts.map((a) => new AsyncEntry(KEYCHAIN, a).deletePassword().catch(() => undefined)))
  }
})

/**
 * Whether the app saved a secret for the account. On macOS, by the `security` tool, which finds it without
 * reading it (reading would ask for access); on Windows, by reading Credential Manager.
 */
function inKeychain(account: string): Promise<boolean> {
  if (process.platform === 'win32') return new AsyncEntry(KEYCHAIN, account).getPassword().then((v) => v !== null)
  return new Promise((resolve) => execFile('security', ['find-generic-password', '-s', KEYCHAIN, '-a', account], (err) => resolve(!err)))
}

it('saves a signed-in state while recording, and records and replays a test that starts from it', async () => {
  site.loginBroken = false
  await newRecording('Sign in', site.url + 'login')
  const signIn = await startRecording()
  await signIn.page.waitForSelector('#login')
  await signIn.page.fill('input[name=email]', 'ada@example.com')
  await signIn.page.fill('input[name=password]', 'hunter2')
  await signIn.page.click('button[type=submit]')
  await signIn.page.waitForSelector('#welcome')
  await ui.getByRole('textbox', { name: 'Save the state as' }).fill('Ada')
  await ui.getByRole('button', { name: 'Save', exact: true }).click()
  await ui.getByText(`Saved “Ada” for ${new URL(site.url).origin}.`).waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '24-save-state.png') })
  await ui.getByRole('button', { name: 'Discard' }).click()

  // each in-app browser starts empty: the sign-in stayed with the one it happened in
  await newRecording('Fresh browser', site.url + 'me')
  const fresh = await startRecording()
  await fresh.page.waitForSelector('#token:has-text("No token")')
  expect(await fresh.page.textContent('#who')).toBe('Signed out')
  await ui.getByRole('button', { name: 'Discard' }).click()

  await newRecording('My account', site.url + 'me')
  await ui.getByRole('dialog').getByLabel('Start from').click()
  await ui.getByRole('option', { name: /^Ada/ }).click()
  if (shots) await ui.screenshot({ path: join(shots, '25-start-from-state.png') })
  const { page, toolbar } = await startRecording()
  await page.waitForSelector('#token:has-text("t-123")')
  expect(await page.textContent('#who')).toBe('Signed in')
  // the page the state was loaded on isn't somewhere to go back to
  expect(await toolbar.getByRole('button', { name: 'Back', exact: true }).isDisabled()).toBe(true)
  await ui.getByText('Started from: Ada').waitFor()
  await ui.waitForSelector('.steps li:nth-child(1)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([`Go to ${site.url}me`])
  // signed in by the cookie, and by the token in local storage
  for (const [n, text] of [[2, 'Signed out'], [3, 'No token']] as const) {
    await ui.getByRole('button', { name: 'Check the whole page' }).click()
    await ui.getByLabel('Page must not show').fill(text)
    await ui.getByRole('button', { name: 'Add check' }).click()
    await ui.waitForSelector(`.steps li.met:nth-child(${n})`)
  }
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'My account' })
  await row.waitFor()

  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()
  expect(site.paths).not.toContain('/__retora_state__')

  await row.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect.poll(() => ui.getByLabel('Start from').textContent()).toMatch(/^Ada/)
  if (shots) await ui.screenshot({ path: join(shots, '26-edit-start-state.png') })
  await ui.getByRole('button', { name: 'Back to tests' }).click()
})

it('runs a suite on its schedule against its environment, and a failure’s notification opens its report and posts to Slack', async () => {
  const staging = await startFixture()
  const hook = await startSlackHook()
  try {
    await ui.getByRole('button', { name: 'New suite' }).click()
    await ui.getByLabel('Suite name').fill('Coop')
    await ui.getByRole('button', { name: 'Create suite' }).click()
    const coop = ui.getByRole('region', { name: 'Coop' })
    await coop.waitFor()
    await coop.getByRole('button', { name: 'Add environment' }).click()
    await ui.getByLabel('Environment name').fill('Staging')
    await ui.getByLabel('Address').fill(staging.url)
    await ui.getByRole('button', { name: 'Add environment' }).click()
    await coop.getByRole('list', { name: 'Environments of Coop' }).waitFor()
    const suites: { id: string; name: string }[] = JSON.parse(await readFile(join(dataDir, 'suites.json'), 'utf8'))
    const suiteId = suites.find((s) => s.name === 'Coop')!.id
    // One order is thanked as expected; the other expects other words, so it fails at its check.
    const tests = ['Thanks', 'Nope'].map((expected, i) => ({
      id: `coop-${i}`,
      name: expected === 'Thanks' ? 'Coop order' : 'Coop order, wrongly checked',
      suiteId,
      startUrl: site.url,
      browser: 'inapp',
      capture: { network: false, database: null },
      createdAt: Date.now() - i * 1000,
      steps: [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'click', selector: 'button[type=submit]', at: 0 },
        { type: 'check', selector: '#done', expected, match: 'equals', at: 0 }
      ]
    }))
    await mkdir(join(dataDir, 'tests'), { recursive: true })
    for (const t of tests) await writeFile(join(dataDir, 'tests', `${t.id}.json`), JSON.stringify(t))
    // A scheduled run posts to Slack as Run suite does.
    await coop.getByRole('button', { name: 'Slack alerts for Coop' }).click()
    await ui.getByRole('dialog').getByLabel('Webhook URL').fill(hook.url)
    await ui.getByRole('dialog').getByRole('button', { name: 'Save alerts' }).click()
    await coop.getByRole('button', { name: 'Slack alerts for Coop' }).filter({ hasText: 'Slack alerts on' }).waitFor()

    // Notifications and opened files are kept here instead of shown.
    await app.evaluate(({ Notification, shell }) => {
      const g = globalThis as unknown as { notices: Electron.Notification[]; opened: string[] }
      g.notices = []
      g.opened = []
      Notification.prototype.show = function (this: Electron.Notification) {
        g.notices.push(this)
      }
      shell.openPath = async (path: string) => {
        g.opened.push(path)
        return ''
      }
    })
    const notices = () =>
      app.evaluate(() => (globalThis as unknown as { notices: Electron.Notification[] }).notices.map((n) => ({ title: n.title, body: n.body })))

    // Due at the next whole minute at least 5 s away, today, against Staging.
    const due = new Date(Date.now() + 5_000)
    due.setSeconds(0, 0)
    due.setMinutes(due.getMinutes() + 1)
    const time = `${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}`
    const today = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][due.getDay()]
    await coop.getByRole('button', { name: 'Schedule', exact: true }).click()
    const dialog = ui.getByRole('dialog')
    await dialog.getByLabel('Time').fill(time)
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) await dialog.getByRole('button', { name: day, exact: true }).click() // off
    await dialog.getByRole('button', { name: today, exact: true }).click()
    await dialog.getByLabel('Run against').click()
    await ui.getByRole('option', { name: 'Staging' }).click()
    if (shots) await ui.screenshot({ path: join(shots, '27-schedule.png') })
    await dialog.getByRole('button', { name: 'Save schedule' }).click()
    const scheduleButton = coop.getByRole('button', { name: `Edit schedule: ${today} at ${time} on Staging` })
    await scheduleButton.waitFor()
    expect(JSON.parse(await readFile(join(dataDir, 'suites.json'), 'utf8')).find((s: { id: string }) => s.id === suiteId).schedule).toMatchObject({ time })

    // The environment it runs against can't be deleted from under it.
    await coop.getByRole('button', { name: 'Delete environment Staging' }).click()
    await ui.getByRole('button', { name: 'Delete environment' }).click()
    await coop.getByText('“Coop” runs on a schedule against “Staging”. Change or remove the schedule first.').waitFor()

    // It runs at that time, by itself, on Staging; replays wait meanwhile.
    expect(staging.orders).toEqual([])
    await coop.getByText(/^Scheduled run: /).waitFor({ timeout: 90_000 })
    expect(Date.now()).toBeGreaterThanOrEqual(due.getTime())
    await expect(coop.getByRole('button', { name: 'Replay', exact: true }).first().isDisabled()).resolves.toBe(true)
    if (shots) await ui.screenshot({ path: join(shots, '28-scheduled-run.png') })
    await expect.poll(notices, { timeout: 60_000 }).toHaveLength(1)
    await coop.getByText(/^Scheduled run: /).waitFor({ state: 'detached' })
    expect(staging.orders).toHaveLength(2)
    expect(await notices()).toEqual([
      { title: 'Coop on Staging: 1 of 2 tests failed', body: expect.stringMatching(/^“Coop order, wrongly checked” failed at step 3: /) }
    ])
    await expect.poll(() => hook.posts.length).toBe(1)
    expect(hook.posts[0].text).toMatch(/^:x: \*Coop\*: 1 of 2 tests failed on Staging\.\n• \*Coop order, wrongly checked\* failed at step 3: .+\n {4}Report: Coop order, wrongly checked, <!date\^\d+\^/)
    // Each test shows the result the scheduled run saved.
    await coop.locator('li', { hasText: 'Coop order, wrongly checked' }).getByText(/^Failed on Staging at step 3: /).waitFor()
    await coop.locator('li', { hasText: /^Coop order(?!,)/ }).locator('.ok:has-text("Passed on Staging")').waitFor()

    // Clicking the notification opens the failed test's report.
    await app.evaluate(() => (globalThis as unknown as { notices: Electron.Notification[] }).notices[0].emit('click'))
    const failed = JSON.parse(await readFile(join(dataDir, 'tests', 'coop-1.json'), 'utf8')).replays.at(-1)
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)).toEqual([join(dataDir, 'reports', failed.reportId, 'report.html')])
    expect(failed).toMatchObject({ ok: false, env: 'Staging', failedStepIndex: 2 })
    await readFile(join(dataDir, 'reports', failed.reportId, 'report.html'), 'utf8')

    // Without the schedule, it runs only when asked.
    await coop.getByRole('button', { name: 'Remove schedule' }).click()
    await coop.getByRole('button', { name: 'Schedule', exact: true }).waitFor()
    expect('schedule' in JSON.parse(await readFile(join(dataDir, 'suites.json'), 'utf8')).find((s: { id: string }) => s.id === suiteId)).toBe(false)
  } finally {
    await staging.close()
    await hook.close()
  }
}, 180_000)

it('posts a suite run’s failures to Slack, and a summary of a passing run when asked', async () => {
  const hook = await startSlackHook()
  try {
    await ui.getByRole('button', { name: 'New suite' }).click()
    await ui.getByLabel('Suite name').fill('Pond')
    await ui.getByRole('button', { name: 'Create suite' }).click()
    const pond = ui.getByRole('region', { name: 'Pond' })
    await pond.waitFor()
    await pond.getByRole('button', { name: 'New group in Pond' }).click()
    await ui.getByLabel('Group name').fill('Ducks')
    await ui.getByRole('button', { name: 'Create group' }).click()
    await pond.getByRole('region', { name: /^Ducks/ }).waitFor()
    const suite: { id: string; groups: { id: string }[] } = JSON.parse(await readFile(join(dataDir, 'suites.json'), 'utf8')).find((s: { name: string }) => s.name === 'Pond')
    // The ducks' order is thanked as expected; the pond's expects other words, so it fails at its check.
    const tests = [
      { id: 'pond-0', name: 'Duck order', groupId: suite.groups[0].id, expected: 'Thanks' },
      { id: 'pond-1', name: 'Pond order, wrongly checked', expected: 'Nope' }
    ].map(({ expected, ...t }, i) => ({
      ...t,
      suiteId: suite.id,
      startUrl: site.url,
      browser: 'inapp',
      capture: { network: false, database: null },
      createdAt: Date.now() - i * 1000,
      steps: [
        { type: 'navigate', url: site.url, at: 0 },
        { type: 'click', selector: 'button[type=submit]', at: 0 },
        { type: 'check', selector: '#done', expected, match: 'equals', at: 0 }
      ]
    }))
    for (const t of tests) await writeFile(join(dataDir, 'tests', `${t.id}.json`), JSON.stringify(t))

    // A webhook URL is checked; saving it reloads the list.
    const slackButton = pond.getByRole('button', { name: 'Slack alerts for Pond' })
    await slackButton.click()
    const dialog = ui.getByRole('dialog')
    await dialog.getByLabel('Webhook URL').fill('hooks.slack.com/services/T000')
    await dialog.getByRole('button', { name: 'Save alerts' }).click()
    await dialog.getByText(/^That isn’t a web address\./).waitFor()
    await dialog.getByLabel('Webhook URL').fill(hook.url)
    if (shots) await ui.screenshot({ path: join(shots, '29-slack-alerts.png') })
    await dialog.getByRole('button', { name: 'Save alerts' }).click()
    await slackButton.filter({ hasText: 'Slack alerts on' }).waitFor()
    await pond.locator('li', { hasText: 'Pond order, wrongly checked' }).waitFor()

    // Run two at once: the failure is posted with its step and report, against the recorded site.
    await pond.getByLabel('Tests at once').click()
    await ui.getByRole('option', { name: '2', exact: true }).click()
    await pond.getByRole('button', { name: 'Run suite' }).click()
    await pond.getByText('1 of 2 passed', { exact: true }).waitFor({ timeout: 90_000 })
    await expect.poll(() => hook.posts.length).toBe(1)
    expect(hook.posts[0].text).toMatch(
      /^:x: \*Pond\*: 1 of 2 tests failed on the recorded site\.\n• \*Pond order, wrongly checked\* failed at step 3: .+\n {4}Report: Pond order, wrongly checked, <!date\^\d+\^\{date_short_pretty\} \{time\}\|[^>]+>$/
    )
    // The webhook is in no report.
    const reports = join(dataDir, 'reports')
    for (const d of await readdir(reports)) {
      for (const f of await readdir(join(reports, d))) {
        if (f.endsWith('.json') || f.endsWith('.html')) expect(await readFile(join(reports, d, f), 'utf8')).not.toContain('s3cr3tT0ken')
      }
    }

    // A group's passing run posts nothing...
    await tree('Ducks').click()
    const ducks = ui.getByRole('region', { name: 'Ducks' })
    await ducks.getByRole('button', { name: 'Run group' }).click()
    await ducks.getByText('1 of 1 passed', { exact: true }).waitFor({ timeout: 60_000 })
    await new Promise((r) => setTimeout(r, 2000))
    expect(hook.posts).toHaveLength(1)

    // ...unless a summary is asked for.
    await tree('Pond').click()
    await slackButton.click()
    await expect(dialog.getByLabel('Webhook URL').inputValue()).resolves.toBe(hook.url)
    await dialog.getByLabel('Also post a short summary when every test passes').check()
    await dialog.getByRole('button', { name: 'Save alerts' }).click()
    await dialog.waitFor({ state: 'detached' })
    await tree('Ducks').click()
    await ducks.getByRole('button', { name: 'Run group' }).click()
    await expect.poll(() => hook.posts.length, { timeout: 60_000 }).toBe(2)
    expect(hook.posts[1].text).toBe(':white_check_mark: *Pond* › Ducks: 1 test passed on the recorded site.')

    // A webhook Slack refuses says why.
    hook.answer.status = 404
    hook.answer.body = 'no_service'
    await ducks.getByRole('button', { name: 'Run group' }).click()
    await ui.getByText('The Slack alert wasn’t sent. Slack refused the alert (HTTP 404: no_service).').waitFor({ timeout: 60_000 })

    // Turned off, the suite has no webhook.
    await tree('Pond').click()
    await slackButton.click()
    await dialog.getByRole('button', { name: 'Turn off Slack alerts' }).click()
    await slackButton.filter({ hasText: /^Slack alerts$/ }).waitFor()
    expect('slack' in JSON.parse(await readFile(join(dataDir, 'suites.json'), 'utf8')).find((s: { id: string }) => s.id === suite.id)).toBe(false)
  } finally {
    await hook.close()
  }
}, 240_000)
it('records and replays in the in-app browser at a phone’s screen size, then at one set in the editor', async () => {
  await tree('All tests').click()
  await newRecording('On a phone', site.url + 'screen')
  await ui.getByRole('dialog').getByLabel('Screen').click()
  await ui.getByRole('option', { name: 'iPhone 15 (393 × 659)' }).click()
  if (shots) await ui.screenshot({ path: join(shots, '13-screen.png') })
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#size:has-text("x")')
  expect(await browserWin.textContent('#size')).toBe('393x659 touch:true ua:iPhone')
  // the same device signals as Chrome and Edge give it
  expect(await browserWin.textContent('#device')).toBe('portrait-primary mobile:true')
  expect(await browserWin.textContent('#hints')).toBe('?1 "iOS"')
  if (shots) await browserWin.screenshot({ path: join(shots, '14-phone.png') })
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#size')
  expect(await ui.getByLabel('Must show', { exact: true }).inputValue()).toBe('393x659 touch:true ua:iPhone')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'On a phone' })
  await row.waitFor()
  await row.getByText('iPhone 15 (393 × 659)', { exact: false }).waitFor()

  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  const result = row.locator('.ok, .error').first()
  await result.waitFor({ timeout: 60_000 })
  expect(await result.textContent()).toContain('Passed · 1 of 1 checks met')

  // the editor shows the device; a custom size replaces it
  await row.getByRole('button', { name: 'Edit' }).click()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  expect(await editor.getByLabel('Screen').textContent()).toBe('iPhone 15 (393 × 659)')
  await editor.getByLabel('Screen').click()
  await ui.getByRole('option', { name: 'Custom size…' }).click()
  await editor.getByLabel('Width (px)').fill('800')
  await editor.getByLabel('Height (px)').fill('600')
  if (shots) await ui.screenshot({ path: join(shots, '15-edit-screen.png') })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByText('800 × 600', { exact: false }).waitFor()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 2")').waitFor()
  const reportsDir = join(dataDir, 'reports')
  const reports = await Promise.all(
    (await readdir(reportsDir)).map(async (d) => JSON.parse(await readFile(join(reportsDir, d, 'report.json'), 'utf8')))
  )
  const report = reports.find((r) => r.testName === 'On a phone')
  expect(report.screen).toEqual({ width: 800, height: 600 })
  expect(report.error).toContain('it showed “800x600 touch:false ua:desktop”')
})

it('runs a popup at the test’s device in the in-app browser, recording and on replay', async () => {
  await tree('All tests').click()
  await newRecording('Phone popup', site.url + 'screen-popup')
  await ui.getByRole('dialog').getByLabel('Screen').click()
  await ui.getByRole('option', { name: 'iPhone 15 (393 × 659)' }).click()
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#open')
  const before = new Set(app.windows())
  await browserWin.click('#open')
  let popup: Page | undefined
  for (const until = Date.now() + 15_000; !popup && Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    popup = app.windows().find((w) => !before.has(w) && w.url().endsWith('/screen'))
  }
  if (!popup) throw new Error('The popup did not open.')
  // the popup asked for 500 × 400, but runs at the phone's size, touch and user agent, as the first tab does
  await popup.waitForSelector('#size:has-text("393x659 touch:true ua:iPhone")')
  expect(await popup.textContent('#first')).toBe('393x659')
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await popup.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await popup.click('#size')
  expect(await ui.getByLabel('Must show', { exact: true }).inputValue()).toBe('393x659 touch:true ua:iPhone')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Phone popup' })
  await row.waitFor()

  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()
})

it('fits a screen bigger than the display into the in-app browser while recording, at its full size', async () => {
  await tree('All tests').click()
  await newRecording('Wide screen', site.url + 'screen')
  await ui.getByRole('dialog').getByLabel('Screen').click()
  await ui.getByRole('option', { name: 'Custom size…' }).click()
  await ui.getByRole('dialog').getByLabel('Width (px)').fill('3000')
  await ui.getByRole('dialog').getByLabel('Height (px)').fill('2000')
  const { page: browserWin } = await startRecording()
  // the page lays out at 3000 × 2000, drawn smaller so the whole of it shows in a window the display can take
  await browserWin.waitForSelector('#size:has-text("3000x2000 touch:false ua:desktop")')
  const fits = await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Retora – in-app browser')!
    const b = win.getBounds()
    const area = screen.getDisplayMatching(b).workArea
    return b.width <= area.width && b.height <= area.height
  })
  expect(fits).toBe(true)
  // picking in the smaller drawn page still finds the element under the pointer
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  // A click as the user makes it, in the window's pixels, where the page is drawn smaller. (Playwright's click
  // works in the page's own pixels, which the drawing scale doesn't apply to.)
  const at = await browserWin.evaluate(() => {
    const r = document.querySelector('#size')!.getBoundingClientRect()
    return { x: r.x + 20, y: r.y + r.height / 2 }
  })
  await app.evaluate(({ BrowserWindow, webContents }, { x, y }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Retora – in-app browser')!
    const fit = win.getContentBounds().width / 3000
    const page = webContents.getAllWebContents().find((w) => w.getURL().endsWith('/screen'))!
    for (const type of ['mouseDown', 'mouseUp'] as const) page.sendInputEvent({ type, x: Math.round(x * fit), y: Math.round(y * fit), button: 'left', clickCount: 1 })
  }, at)
  await expect.poll(() => ui.getByLabel('Must show', { exact: true }).inputValue().catch(() => '')).toBe('3000x2000 touch:false ua:desktop')
  if (shots) await ui.screenshot({ path: join(shots, '16-wide-recording.png') })
  await ui.getByRole('button', { name: 'Discard' }).click()
  await ui.getByRole('button', { name: 'New recording', exact: true }).waitFor()
})

it('gives a popup the page size it asks for at a desktop screen in the in-app browser, as Chrome does', async () => {
  await tree('All tests').click()
  await newRecording('Desktop popup', site.url + 'screen-popup')
  await ui.getByRole('dialog').getByLabel('Screen').click()
  await ui.getByRole('option', { name: '1280 × 800' }).click()
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#open')
  const before = new Set(app.windows())
  await browserWin.click('#open')
  let popup: Page | undefined
  for (const until = Date.now() + 15_000; !popup && Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    popup = app.windows().find((w) => !before.has(w) && w.url().endsWith('/screen'))
  }
  if (!popup) throw new Error('The popup did not open.')
  // window.open asked for width=500,height=400: the page's size, not the window's with its frame
  await popup.waitForSelector('#first:has-text("x")')
  expect(await popup.textContent('#first')).toBe('500x400')
  await ui.getByRole('button', { name: 'Discard' }).click()
  await ui.getByRole('button', { name: 'New recording', exact: true }).waitFor()
})

it('checks how an element and the page look against baseline screenshots, and accepts a new baseline from the report', async () => {
  Object.assign(site.look, { color: '#0891b2', width: 120 })
  await newRecording('Badge looks right', site.url + 'look')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#badge')
  const screenshotKind = async (): Promise<void> => {
    await ui.getByLabel('Check', { exact: true }).click()
    await ui.getByRole('option', { name: 'Screenshot', exact: true }).click()
    await ui.getByRole('listbox').waitFor({ state: 'detached' })
  }

  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#badge')
  await screenshotKind()
  await ui.getByRole('img', { name: 'Baseline picture of #badge' }).waitFor()
  expect(await ui.getByLabel('Pixels allowed to differ (%)').inputValue()).toBe('1')
  if (shots) await ui.screenshot({ path: join(shots, '20-screenshot-check.png') })
  await ui.getByRole('button', { name: 'Add screenshot check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(2)')
  await ui.getByRole('button', { name: 'Check the whole page' }).click()
  await screenshotKind()
  await ui.getByRole('img', { name: 'Baseline picture of the page' }).waitFor()
  await ui.getByRole('button', { name: 'Add screenshot check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(3)')
  expect(await ui.locator('.steps .desc').allTextContents()).toEqual([
    `Go to ${site.url}look`,
    'Check #badge looks like its baseline screenshot (up to 1% different)',
    'Check the page looks like its baseline screenshot (up to 1% different)'
  ])
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Badge looks right' })
  await row.waitFor()

  // the page, text and all, looks as recorded on replay, within 1%
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 2 of 2 checks met")').waitFor()

  // the editor lets the page's check allow any difference, so only the badge's check looks at the badge
  await row.getByRole('button', { name: 'Edit' }).click()
  const check = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') }).getByRole('group', { name: 'Step 3' })
  expect(await check.getByLabel('Pixels allowed to differ (%)').inputValue()).toBe('1')
  await check.getByLabel('Pixels allowed to differ (%)').fill('100')
  await ui.getByRole('button', { name: 'Save changes' }).click()

  // the badge turns red: all of it differs, more than 1% of the badge's pixels
  site.look.color = '#b91c1c'
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 2")').waitFor()
  expect(await row.locator('.error').textContent()).toContain('100% of pixels differ from the baseline, more than the 1% allowed')
  if (shots) await ui.screenshot({ path: join(shots, '21-screenshot-failed.png') })

  await nav('Reports').click()
  const report = ui.locator('.list li:visible', { hasText: 'Badge looks right' }).first()
  await report.getByRole('button', { name: 'Accept step 2 as new baseline' }).click()
  await report.getByText('The picture from step 2 is now the baseline.').waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '22-baseline-accepted.png') })

  await nav('Tests').click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 2 of 2 checks met")').waitFor()

  site.look.color = '#0891b2'
})

it('mocks responses from a cURL command and a HAR file on replay, and reports them', async () => {
  await newRecording('Stock check', site.url)
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#order')
  await browserWin.click('.ping')
  await browserWin.waitForSelector('#stock:has-text("In stock")')
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#stock')
  await ui.waitForSelector('text=Matches the page now')
  await ui.getByRole('button', { name: 'Add check' }).click()
  await ui.waitForSelector('.steps li.met')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Stock check' })
  await row.waitFor()
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  const stock = `${site.url}api/stock`

  // a cURL command mocks the stock request; the mocked answer says sold out, so the check fails
  await row.getByRole('button', { name: 'Edit' }).click()
  await editor.getByRole('button', { name: 'Paste cURL command…' }).click()
  const curl = ui.getByRole('dialog')
  await curl.getByLabel('cURL command').fill(`curl '${stock}' \\\n  -H 'accept: application/json'`)
  await curl.getByRole('button', { name: 'Add mocked response' }).click()
  await curl.waitFor({ state: 'detached' })
  const mock = editor.getByRole('group', { name: 'Mocked response 1' })
  // adding it is an edit the editor's undo takes back, and redo brings back
  await editor.getByRole('button', { name: 'Undo' }).click()
  await mock.waitFor({ state: 'detached' })
  await editor.getByRole('button', { name: 'Redo' }).click()
  expect(await mock.getByLabel('Method').inputValue()).toBe('GET')
  expect(await mock.getByLabel('URL').inputValue()).toBe(stock)
  await mock.getByLabel('Headers').fill('content-type: application/json')
  await mock.getByLabel('Body').fill('{"inStock":false}')
  if (shots) await ui.screenshot({ path: join(shots, '16-mock-curl.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 3")').waitFor()
  const reportsDir = join(dataDir, 'reports')
  const reports = await Promise.all((await readdir(reportsDir)).map(async (d) => JSON.parse(await readFile(join(reportsDir, d, 'report.json'), 'utf8'))))
  const report = reports.find((r) => r.testName === 'Stock check')
  expect(report.mocked).toEqual([{ method: 'GET', url: stock, at: expect.any(Number), status: 200 }])
  expect(report.steps[2].result).toMatchObject({ ok: false, actual: 'Sold out' })
  await nav('Reports').click()
  await ui.locator('li', { hasText: 'Stock check' }).getByText('Mocked (1)').waitFor()
  await nav('Tests').click()

  // a HAR file's recorded response replaces it, slowed down; the check passes again
  const harPath = join(dataDir, 'stock.har')
  await writeFile(
    harPath,
    JSON.stringify({
      log: {
        entries: [
          { _resourceType: 'document', request: { method: 'GET', url: site.url }, response: { status: 200, headers: [], content: { text: '<p>hi' } } },
          {
            _resourceType: 'fetch',
            request: { method: 'GET', url: stock },
            response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], content: { text: '{"inStock":true}' } }
          }
        ]
      }
    })
  )
  await row.getByRole('button', { name: 'Edit' }).click()
  await editor.getByRole('button', { name: 'Remove mocked response 1' }).click()
  await editor.locator('input[type=file]').setInputFiles(harPath)
  const picker = ui.getByRole('dialog')
  await picker.getByRole('heading', { name: 'Mock requests from stock.har' }).waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '17-mock-har.png') })
  await picker.getByRole('button', { name: 'Mock 1 request' }).click()
  await picker.waitFor({ state: 'detached' })
  expect(await mock.getByLabel('Body').inputValue()).toBe('{"inStock":true}')
  await mock.getByLabel('Delay (ms)').fill('1000')
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed")').waitFor()
  const tests = await Promise.all((await readdir(join(dataDir, 'tests'))).map(async (f) => JSON.parse(await readFile(join(dataDir, 'tests', f), 'utf8'))))
  expect(tests.find((t) => t.name === 'Stock check').mocks).toEqual([
    { method: 'GET', url: stock, status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: '{"inStock":true}', delayMs: 1000 }
  ])

  // in the in-app browser, a popup's own page is mocked from its first request
  const popupTest = {
    id: 'mocked-popup',
    name: 'Sign in through a mocked popup',
    startUrl: `${site.url}popup`,
    browser: 'inapp',
    capture: { network: false, database: null },
    createdAt: Date.now(),
    steps: [
      { type: 'navigate', url: `${site.url}popup`, at: 0 },
      { type: 'click', selector: '#signin', at: 0 },
      { type: 'check', selector: '#mocked', expected: 'Mocked sign-in', match: 'equals', tab: 1, at: 0 }
    ],
    mocks: [{ method: 'GET', url: `${site.url}signin`, status: 200, headers: [{ name: 'Content-Type', value: 'text/html' }], body: '<h1 id="mocked">Mocked sign-in</h1>' }]
  }
  await writeFile(join(dataDir, 'tests', `${popupTest.id}.json`), JSON.stringify(popupTest))
  // a replay reloads the list
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  const popupRow = ui.locator('.list li', { hasText: popupTest.name })
  await popupRow.waitFor()
  await row.locator('.ok:has-text("Passed")').waitFor()
  const signins = site.paths.filter((p) => p === '/signin').length
  await popupRow.getByRole('button', { name: 'Replay', exact: true }).click()
  await popupRow.locator('.ok:has-text("Passed")').waitFor()
  expect(site.paths.filter((p) => p === '/signin')).toHaveLength(signins)
})

it('ignores regions drawn on a screenshot check’s baseline, while recording and in the editor', async () => {
  Object.assign(site.look, { color: '#0891b2', width: 120 })
  await newRecording('Badge with a changing half', site.url + 'look')
  const { page: browserWin } = await startRecording()
  await browserWin.waitForSelector('#badge')
  await ui.getByRole('button', { name: 'Add a check' }).click()
  await browserWin.waitForSelector('[data-retora-pick]', { state: 'attached' })
  await browserWin.click('#badge')
  await ui.getByLabel('Check', { exact: true }).click()
  await ui.getByRole('option', { name: 'Screenshot', exact: true }).click()
  await ui.getByRole('listbox').waitFor({ state: 'detached' })
  /** Drags across a baseline picture, from and to fractions of its width and height (beyond 1 is past its edge). */
  const drag = async (img: Locator, from: [number, number], to: [number, number]): Promise<void> => {
    await img.scrollIntoViewIfNeeded()
    const box = (await img.boundingBox())!
    await ui.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1])
    await ui.mouse.down()
    await ui.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 5 })
    await ui.mouse.up()
  }
  const picture = ui.getByRole('img', { name: 'Baseline picture of #badge' })
  await picture.waitFor()
  const regions = ui.getByRole('list', { name: 'Ignored regions' })

  // the left half of the 120×40 badge, dragged from its top left corner to its bottom edge
  await drag(picture, [0.001, 0.001], [0.5, 0.999])
  await expect.poll(() => regions.getByRole('listitem').allTextContents()).toEqual(['1: 60×40 at 0, 0'])
  // a click draws nothing; a second region can be taken off again
  await picture.click({ position: { x: 5, y: 5 } })
  await drag(picture, [0.6, 0.2], [0.8, 0.6])
  await expect.poll(() => regions.getByRole('listitem').count()).toBe(2)
  if (shots) await ui.screenshot({ path: join(shots, '23-ignore-regions-recording.png') })
  await regions.getByRole('button', { name: 'Stop ignoring region 2' }).click()
  await expect.poll(() => regions.getByRole('listitem').allTextContents()).toEqual(['1: 60×40 at 0, 0'])
  await ui.getByRole('button', { name: 'Add screenshot check' }).click()
  await ui.waitForSelector('.steps li.met:nth-child(2)')
  expect(await ui.locator('.steps .desc').nth(1).textContent()).toBe('Check #badge looks like its baseline screenshot (up to 1% different, 1 region ignored)')
  await judge()
  await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
  const row = ui.locator('.list li', { hasText: 'Badge with a changing half' })
  await row.waitFor()

  // the editor shows the baseline with its region, and draws the other half too
  await row.getByRole('button', { name: 'Edit' }).click()
  const check = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') }).getByRole('group', { name: 'Step 2' })
  const edited = check.getByRole('list', { name: 'Ignored regions' })
  await expect.poll(() => edited.getByRole('listitem').allTextContents()).toEqual(['1: 60×40 at 0, 0'])
  await drag(check.getByRole('img', { name: 'Baseline picture of #badge' }), [0.5, 0.001], [0.999, 0.999])
  await expect.poll(() => edited.getByRole('listitem').allTextContents()).toEqual(['1: 60×40 at 0, 0', '2: 60×40 at 60, 0'])
  if (shots) await ui.screenshot({ path: join(shots, '24-ignore-regions-editor.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()

  // the whole badge is ignored: turning it red doesn't fail the check
  site.look.color = '#b91c1c'
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.ok:has-text("Passed · 1 of 1 checks met")').waitFor()

  // without the second region, the red right half fails it
  await row.getByRole('button', { name: 'Edit' }).click()
  await check.getByRole('button', { name: 'Stop ignoring region 2' }).click()
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await row.getByRole('button', { name: 'Replay', exact: true }).click()
  await row.locator('.error:has-text("Failed at step 2")').waitFor()
  expect(await row.locator('.error').textContent()).toContain('100% of the pixels compared differ from the baseline, more than the 1% allowed')
  site.look.color = '#0891b2'
})

it('saves steps as shared, runs them in another test, and a change to them changes every test that runs them', async () => {
  const row = (name: string) => ui.locator('.list li', { hasText: name })
  const editor = ui.locator('section', { has: ui.locator('h1:has-text("Edit test")') })
  /** Replays the test and waits for the order it places, and for it to pass. */
  const replayOrders = async (name: string, order: string): Promise<void> => {
    const before = site.orders.length
    await row(name).getByRole('button', { name: 'Replay', exact: true }).click()
    await expect.poll(() => site.orders.slice(before), { timeout: 30_000 }).toEqual([order])
    await row(name).locator('.ok:has-text("Passed")').waitFor()
  }
  for (const name of ['Shared order one', 'Shared order two']) {
    await recordInApp(name)
    await judge()
    await ui.getByRole('button', { name: 'Mark passed and save test' }).click()
    await row(name).waitFor()
  }
  await nav('Tests').click()
  await tree('All tests').click()

  // Save the first test's typing as shared steps: the test runs them in place of those steps.
  await row('Shared order one').getByRole('button', { name: 'Edit' }).click()
  await editor.getByRole('button', { name: 'Save steps as shared…' }).click()
  const dialog = ui.getByRole('dialog')
  await dialog.getByLabel('Name').fill('Fill in the name')
  await dialog.getByLabel('From step').click()
  await ui.getByRole('option', { name: '2', exact: true }).click()
  await dialog.getByLabel('To step').click()
  await ui.getByRole('option', { name: '3', exact: true }).click()
  await dialog.getByRole('button', { name: 'Save shared steps' }).click()
  const used = editor.getByRole('group', { name: 'Step 2' })
  await used.getByText('Runs the shared steps “Fill in the name”').waitFor()
  expect(await used.locator('ol li').allTextContents()).toEqual(['Click (input[name="customer"])', 'Type “Grace” into input[name="customer"]'])
  expect(await editor.locator('.steps > li').count()).toBe(5)
  if (shots) await ui.screenshot({ path: join(shots, '45-1-shared-in-test.png'), fullPage: true })
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await replayOrders('Shared order one', 'customer=Grace&pin=&size=s')

  // The second test runs them in place of its own typing.
  await row('Shared order two').getByRole('button', { name: 'Edit' }).click()
  await editor.getByRole('button', { name: 'Remove step 3' }).click()
  await editor.getByRole('button', { name: 'Remove step 2' }).click()
  await editor.getByLabel('Add shared steps').click()
  await ui.getByRole('option', { name: 'Fill in the name' }).click()
  for (const n of [5, 4, 3]) await editor.getByRole('button', { name: `Move step ${n} up` }).click()
  await editor.getByRole('group', { name: 'Step 2' }).getByText('Runs the shared steps “Fill in the name”').waitFor()
  await ui.getByRole('button', { name: 'Save changes' }).click()
  await replayOrders('Shared order two', 'customer=Grace&pin=&size=s')

  // A change to the shared steps changes both tests, and clears their results.
  await nav('Shared steps').click()
  const shared = ui.locator('.list li', { hasText: 'Fill in the name' })
  await shared.getByText('2 steps · Run by Shared order two, Shared order one').waitFor()
  if (shots) await ui.screenshot({ path: join(shots, '45-2-shared-steps.png') })
  await shared.getByRole('button', { name: 'Edit Fill in the name' }).click()
  const sharedEditor = ui.locator('section', { has: ui.locator('h1:has-text("Edit shared steps")') })
  await sharedEditor.getByText('Changes apply to all 2 tests that run them').waitFor()
  await sharedEditor.getByRole('group', { name: 'Step 2' }).getByLabel('Text').fill('Lovelace')
  if (shots) await ui.screenshot({ path: join(shots, '45-3-edit-shared.png'), fullPage: true })
  await sharedEditor.getByRole('button', { name: 'Save changes' }).click()
  await shared.getByRole('button', { name: 'Edit Fill in the name' }).waitFor()

  // Shared steps a test runs can't be deleted.
  await shared.getByRole('button', { name: 'Delete Fill in the name' }).click()
  await ui.getByRole('button', { name: 'Delete shared steps' }).click()
  await ui.getByText('2 tests use these shared steps').waitFor()

  await nav('Tests').click()
  await row('Shared order one').locator('[title="Not replayed yet"]').waitFor()
  await row('Shared order two').locator('[title="Not replayed yet"]').waitFor()
  await replayOrders('Shared order one', 'customer=Lovelace&pin=&size=s')
  await replayOrders('Shared order two', 'customer=Lovelace&pin=&size=s')
  if (shots) await ui.screenshot({ path: join(shots, '45-4-tests-after.png') })
}, 240_000)
