import { describeStep } from '../shared/steps'
import type { Report } from '../shared/types'

/**
 * Filing a failure report as a GitHub issue. Retora doesn't sign in to GitHub: it opens the new-issue page
 * in the user's browser with the issue filled in, and they attach the zipped report there.
 */

/** GitHub turns away longer new-issue addresses. */
export const MAX_ISSUE_URL = 8000

/** `owner/name` from `owner/name` or a github.com address of the repository. Throws for anything else. */
export function parseRepo(input: string): string {
  const text = input
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/(\.git)?\/*$/i, '')
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(text)
  if (!m || m[2] === '.' || m[2] === '..') throw new Error('Enter a GitHub repository as owner/name, such as acme/shop.')
  return `${m[1]}/${m[2]}`
}

/** The zipped report's file name, from the test's name: “Order fails” → retora-report-order-fails.zip. */
export function reportZipName(r: Pick<Report, 'testName'>): string {
  const slug = r.testName
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return `retora-report${slug ? `-${slug}` : ''}.zip`
}

/** The step the run failed at: where a replay stopped, or else the first check that wasn't met. */
export function failingStepIndex(r: Pick<Report, 'steps' | 'failedStepIndex'>): number | undefined {
  if (r.failedStepIndex !== undefined) return r.failedStepIndex
  const i = r.steps.findIndex((s) => s.type === 'check' && s.result?.ok === false)
  return i === -1 ? undefined : i
}

export function issueTitle(r: Pick<Report, 'testName' | 'qaNote'>): string {
  const note = r.qaNote.split('\n')[0].trim()
  return truncate(note ? `${r.testName} failed: ${note}` : `${r.testName} failed`, 120)
}

const BROWSERS: Record<Report['browser'], string> = { chrome: 'Google Chrome', msedge: 'Microsoft Edge', inapp: 'In-app browser' }

/** The issue's text: the QA note, the failing step, where it ran, and where to attach the report. */
export function issueBody(r: Report, zipName: string, noteLimit = Infinity): string {
  const note = r.qaNote.trim() ? truncate(r.qaNote.trim(), noteLimit, '… (the full note is in the report)') : '_No note._'
  const i = failingStepIndex(r)
  const step = i === undefined ? undefined : r.steps[i]
  const failing = step
    ? [
        `Step ${i! + 1} of ${r.steps.length}: ${inline(truncate(describeStep(step), 300))}`,
        ...(step.type === 'check' && step.result && !step.result.ok
          ? [`Expected: ${inline(truncate(step.result.expected, 300))}`, `Page showed: ${inline(truncate(step.result.actual, 300))}`]
          : []),
        ...(r.error && i === r.failedStepIndex ? ['', '```', truncate(r.error, 1000), '```'] : [])
      ]
    : [r.error ? `The run could not start: ${inline(truncate(r.error, 1000))}` : 'No step failed; QA marked the run failed.']
  return [
    '### QA note',
    '',
    quote(note),
    '',
    '### Failing step',
    '',
    ...failing,
    '',
    '### Environment',
    '',
    `- Test: ${inline(r.testName)}`,
    `- Run: ${r.source === 'replay' ? 'Replay' : 'Recording'}, ${new Date(r.createdAt).toISOString()}`,
    `- Browser: ${BROWSERS[r.browser]}`,
    `- Start URL: ${r.startUrl}`,
    `- Environment: ${r.environment ? `${inline(r.environment.name)} (${r.environment.baseUrl})` : 'the site it was recorded on'}`,
    '',
    '### Report',
    '',
    `Drag \`${zipName}\` here to attach the Retora report: a step-by-step guide, a video of the run, and the network requests and database snapshot when they were recorded.`,
    ''
  ].join('\n')
}

/** github.com's new-issue page for the repository, filled in with the report. The QA note is shortened to fit if need be. */
export function newIssueUrl(repo: string, r: Report, zipName: string): string {
  const build = (noteLimit: number): string => {
    const q = new URLSearchParams({ title: issueTitle(r), body: issueBody(r, zipName, noteLimit) })
    return `https://github.com/${parseRepo(repo)}/issues/new?${q}`
  }
  let url = build(Infinity)
  for (let limit = r.qaNote.length; url.length > MAX_ISSUE_URL && limit > 0; ) {
    limit = Math.floor(limit / 2)
    url = build(limit)
  }
  return url
}

function truncate(text: string, max: number, more = '…'): string {
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)).trimEnd() + more
}

/** Text on one line, so it stays in its list item. */
function inline(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
}
