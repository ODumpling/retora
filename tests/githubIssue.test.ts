import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Controller } from '../src/main/controller'
import { issueBody, MAX_ISSUE_URL, newIssueUrl, parseRepo, reportZipName } from '../src/main/githubIssue'
import { Store } from '../src/main/store'
import { zipOne } from '../src/main/zip'
import type { Report, TestCase } from '../src/shared/types'

const replayReport: Report = {
  id: 'r1',
  testId: 't1',
  testName: 'Order as Ada',
  source: 'replay',
  browser: 'chrome',
  startUrl: 'https://shop.example/',
  environment: { name: 'Staging', baseUrl: 'https://staging.shop.example' },
  qaNote: 'Automated replay against Staging failed at step 2: No element matches #buy',
  steps: [
    { type: 'navigate', url: 'https://staging.shop.example/', at: 1 },
    { type: 'click', selector: '#buy', text: 'Buy', at: 2 },
    { type: 'fill', selector: '#pin', value: '••••••', secret: true, at: 0 }
  ],
  failedStepIndex: 1,
  error: 'No element matches #buy',
  createdAt: Date.UTC(2026, 11, 1, 9, 30)
}

describe('parseRepo', () => {
  it('takes owner/name or a github.com address', () => {
    expect(parseRepo(' acme/shop ')).toBe('acme/shop')
    expect(parseRepo('https://github.com/acme/shop.git')).toBe('acme/shop')
    expect(parseRepo('github.com/acme/shop.js/')).toBe('acme/shop.js')
    expect(parseRepo('git@github.com:acme/shop.git')).toBe('acme/shop')
  })

  it('rejects anything else', () => {
    for (const bad of ['', 'acme', 'acme/shop/issues', 'https://gitlab.com/acme/shop', '../x', 'acme/..', 'a b/c']) {
      expect(() => parseRepo(bad), bad).toThrow('Enter a GitHub repository as owner/name')
    }
  })
})

it('names the zip after the test', () => {
  expect(reportZipName({ testName: 'Order as Ada, small!' })).toBe('retora-report-order-as-ada-small.zip')
  expect(reportZipName({ testName: '¿?' })).toBe('retora-report.zip')
})

describe('the issue', () => {
  it('has the QA note, failing step, environment and where to attach the report', () => {
    expect(issueBody(replayReport, 'retora-report-order-as-ada.zip')).toBe(
      [
        '### QA note',
        '',
        '> Automated replay against Staging failed at step 2: No element matches #buy',
        '',
        '### Failing step',
        '',
        'Step 2 of 3: Click “Buy” (#buy)',
        '',
        '```',
        'No element matches #buy',
        '```',
        '',
        '### Environment',
        '',
        '- Test: Order as Ada',
        '- Run: Replay, 2026-12-01T09:30:00.000Z',
        '- Browser: Google Chrome',
        '- Start URL: https://shop.example/',
        '- Environment: Staging (https://staging.shop.example)',
        '',
        '### Report',
        '',
        'Drag `retora-report-order-as-ada.zip` here to attach the Retora report: a step-by-step guide, a video of the run, and the network requests and database snapshot when they were recorded.',
        ''
      ].join('\n')
    )
  })

  it('names the unmet check of a recording QA marked failed', () => {
    const body = issueBody(
      {
        ...replayReport,
        source: 'recording',
        environment: undefined,
        failedStepIndex: undefined,
        error: undefined,
        qaNote: 'Total is wrong.\nShould include the mug.',
        steps: [
          { type: 'navigate', url: 'https://shop.example/', at: 1 },
          { type: 'check', selector: '#total', expected: 'Total: {{price}}', match: 'contains', at: 2, result: { ok: false, expected: 'Total: £5', actual: 'Total: £0' } }
        ]
      },
      'x.zip'
    )
    expect(body).toContain('> Total is wrong.\n> Should include the mug.')
    expect(body).toContain('Step 2 of 2: Check #total shows “Total: {{price}}”\nExpected “Total: £5”, the page showed “Total: £0”\n')
    expect(body).toContain('- Run: Recording,')
    expect(body).toContain('- Environment: the site it was recorded on')
  })

  it('says what an unmet “doesn’t show” check found', () => {
    const steps: Report['steps'] = [
      { type: 'check', selector: 'body', expected: 'Wrong password', match: 'excludes', at: 1, result: { ok: false, expected: 'Wrong password', actual: '… Wrong password …' } }
    ]
    expect(issueBody({ ...replayReport, failedStepIndex: undefined, error: undefined, steps }, 'x.zip')).toContain(
      'Step 1 of 1: Check the page doesn’t show “Wrong password”\nMust not show “Wrong password”, but the page showed “… Wrong password …”\n'
    )
  })

  it('keeps an error with backticks in its code block', () => {
    const body = issueBody({ ...replayReport, error: 'Bad ```js``` here' }, 'x.zip')
    expect(body).toContain('\n````\nBad ```js``` here\n````\n')
  })

  it('opens github.com’s new-issue page filled in, shortening a long note to fit', () => {
    const url = new URL(newIssueUrl('https://github.com/acme/shop', replayReport, 'x.zip'))
    expect(url.origin + url.pathname).toBe('https://github.com/acme/shop/issues/new')
    expect(url.searchParams.get('title')).toBe('Order as Ada failed: Automated replay against Staging failed at step 2: No element matches #buy')
    expect(url.searchParams.get('body')).toBe(issueBody(replayReport, 'x.zip'))

    const long = newIssueUrl('acme/shop', { ...replayReport, qaNote: 'The basket empties. '.repeat(1000) }, 'x.zip')
    expect(long.length).toBeLessThanOrEqual(MAX_ISSUE_URL)
    const body = new URL(long).searchParams.get('body')!
    expect(body).toContain('… (the full note is in the report)')
    expect(body).toContain('### Environment')

    // other fields are shortened too when the note alone isn't enough
    const huge = { ...replayReport, startUrl: `https://shop.example/?q=${'x'.repeat(9000)}`, error: '错'.repeat(1000) }
    const fitted = newIssueUrl('acme/shop', huge, 'x.zip')
    expect(fitted.length).toBeLessThanOrEqual(MAX_ISSUE_URL)
    expect(new URL(fitted).searchParams.get('body')).toContain('- Start URL: https://shop.example/?q=xxx')
  })
})

it('zips a file so unzip tools can read it back', () => {
  const data = Buffer.from('<!doctype html><title>Report</title>'.repeat(500))
  const zip = zipOne('report.html', data, new Date(2026, 11, 1, 9, 30, 10))
  // local header, then the deflated data
  expect(zip.readUInt32LE(0)).toBe(0x04034b50)
  const nameLength = zip.readUInt16LE(26)
  expect(zip.subarray(30, 30 + nameLength).toString()).toBe('report.html')
  const packedSize = zip.readUInt32LE(18)
  const unpacked = inflateRawSync(zip.subarray(30 + nameLength, 30 + nameLength + packedSize))
  expect(unpacked.equals(data)).toBe(true)
  expect(zip.readUInt32LE(14)).toBe(crc32(data))
  // the end record points at the central directory
  const end = zip.subarray(zip.length - 22)
  expect(end.readUInt32LE(0)).toBe(0x06054b50)
  expect(zip.readUInt32LE(end.readUInt32LE(16))).toBe(0x02014b50)
})

describe('filing a report', () => {
  let dir: string
  let store: Store
  let controller: Controller
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retora-issue-'))
    store = new Store(dir)
    controller = new Controller(store, () => Promise.reject(new Error('no browser')), () => undefined)
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('remembers the repository for the report’s suite and zips the report', async () => {
    const suite = await store.createSuite('Shop')
    await store.saveReport({ ...replayReport, testId: undefined, suiteId: suite.id })
    expect(await controller.issueTarget('r1')).toEqual({ suite: 'Shop' })

    const filed = await controller.fileIssue('r1', 'https://github.com/acme/shop')
    expect(filed.repo).toBe('acme/shop')
    expect(filed.url).toMatch(/^https:\/\/github\.com\/acme\/shop\/issues\/new\?title=/)
    expect(filed.zipPath).toBe(join(dir, 'reports', 'r1', 'retora-report-order-as-ada.zip'))
    expect((await readFile(filed.zipPath)).length).toBe(filed.zipBytes)
    expect((await store.listSuites())[0].githubRepo).toBe('acme/shop')
    expect(await controller.issueTarget('r1')).toEqual({ suite: 'Shop', repo: 'acme/shop' })
  })

  it('finds an older report’s suite through its test, and remembers nothing for a test in no suite', async () => {
    const suite = await store.createSuite('Shop')
    const test: TestCase = { id: 't1', name: 'Order as Ada', suiteId: suite.id, startUrl: 'https://shop.example/', browser: 'chrome', steps: [], capture: { network: false, database: null }, createdAt: 1 }
    await store.saveTest(test)
    await store.saveReport(replayReport)
    await controller.fileIssue('r1', 'acme/shop')
    expect(await controller.issueTarget('r1')).toEqual({ suite: 'Shop', repo: 'acme/shop' })

    await store.saveReport({ ...replayReport, id: 'r2', testId: undefined })
    expect(await controller.issueTarget('r2')).toEqual({})
    await controller.fileIssue('r2', 'acme/other')
    expect((await store.listSuites())[0].githubRepo).toBe('acme/shop')
  })

  it('rejects a repository that isn’t one, without zipping', async () => {
    await store.saveReport(replayReport)
    await expect(controller.fileIssue('r1', 'not a repo')).rejects.toThrow('Enter a GitHub repository')
  })
})
