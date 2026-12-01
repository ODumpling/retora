import { resultText } from '../shared/checks'
import { describeStep } from '../shared/steps'
import type { Report } from '../shared/types'

/**
 * Filing a failure report as a GitHub issue. Retora doesn't sign in to GitHub: it opens the new-issue page
 * in the user's browser with the issue filled in, and they attach the zipped report there.
 */

/** GitHub turns away new-issue addresses from about 7,000 characters. */
export const MAX_ISSUE_URL = 6000

/** `owner/name` from `owner/name`, or a github.com or git@github.com: address of the repository. Throws for anything else. */
export function parseRepo(input: string): string {
  const text = input
    .trim()
    .replace(/^((https?:\/\/)?(www\.)?github\.com\/|git@github\.com:)/i, '')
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

/** How long the issue's free text may be: the QA note, and each other field (the error gets three times as much). */
export interface Limits {
  note: number
  field: number
}

const FULL: Limits = { note: Infinity, field: 300 }

/** The issue's text: the QA note, the failing step, where it ran, and where to attach the report. */
export function issueBody(r: Report, zipName: string, limits: Limits = FULL): string {
  const field = (text: string): string => inline(truncate(text, limits.field))
  const note = r.qaNote.trim() ? truncate(r.qaNote.trim(), limits.note, '… (the full note is in the report)') : '_No note._'
  const i = failingStepIndex(r)
  const step = i === undefined ? undefined : r.steps[i]
  const error = r.error && truncate(r.error, limits.field * 3)
  const failing = step
    ? [
        `Step ${i! + 1} of ${r.steps.length}: ${field(describeStep(step))}`,
        ...(step.type === 'check' && step.result && !step.result.ok
          ? [inline(resultText(step.match, { ...step.result, expected: field(step.result.expected), actual: field(step.result.actual) }))]
          : []),
        ...(error && i === r.failedStepIndex ? ['', ...codeBlock(error)] : [])
      ]
    : [error ? `The run could not start: ${inline(error)}` : 'No step failed; QA marked the run failed.']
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
    `- Test: ${field(r.testName)}`,
    `- Run: ${r.source === 'replay' ? 'Replay' : 'Recording'}, ${new Date(r.createdAt).toISOString()}`,
    `- Browser: ${BROWSERS[r.browser]}`,
    `- Start URL: ${field(r.startUrl)}`,
    `- Environment: ${r.environment ? `${field(r.environment.name)} (${field(r.environment.baseUrl)})` : 'the site it was recorded on'}`,
    '',
    '### Report',
    '',
    `Drag \`${zipName}\` here to attach the Retora report: a step-by-step guide, a video of the run, and the network requests and database snapshot when they were recorded.`,
    ''
  ].join('\n')
}

/**
 * github.com's new-issue page for the repository, filled in with the report.
 * To fit, the QA note is shortened first, then every other field.
 */
export function newIssueUrl(repo: string, r: Report, zipName: string): string {
  const base = `https://github.com/${parseRepo(repo)}/issues/new?`
  const build = (limits: Limits): string => base + new URLSearchParams({ title: issueTitle(r), body: issueBody(r, zipName, limits) })
  const limits = { ...FULL }
  let url = build(limits)
  for (limits.note = r.qaNote.length; url.length > MAX_ISSUE_URL && limits.note > 0; url = build(limits)) limits.note = Math.floor(limits.note / 2)
  for (; url.length > MAX_ISSUE_URL && limits.field > 10; url = build(limits)) limits.field = Math.floor(limits.field / 2)
  return url
}

function truncate(text: string, max: number, more = '…'): string {
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)).trimEnd() + more
}

/** Text on one line, so it stays in its list item. */
function inline(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** A fenced code block, with a fence longer than any run of backticks in the text. */
function codeBlock(text: string): string[] {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return [fence, text, fence]
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
}
