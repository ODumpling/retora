/**
 * Posts a suite run's failures to a Slack incoming webhook.
 * The webhook URL is a secret: no message or error here includes it.
 */

/** A finished suite run, with names looked up, ready to describe. */
export interface SuiteRunAlert {
  suite: string
  /** The group run, when only one group's tests ran. */
  group?: string
  /** The environment the tests ran against; missing for the site each was recorded on. */
  environment?: string
  /** How many tests the run would have replayed had it not been stopped. */
  total: number
  /** How many it replayed. */
  ran: number
  failures: {
    test: string
    failedStepIndex?: number
    error?: string
    /** The failure report, named as the Reports tab lists it: the test's name and when it was made. */
    report?: { testName: string; createdAt: number }
  }[]
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect: 'manual'; signal: AbortSignal }
) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
}>

/** Longer alerts go out as several messages, so each stays well under Slack's limit; a message may pass this by one failure's line. */
const MAX_TEXT = 3500
const MAX_ERROR = 300
const MAX_NAME = 200
/**
 * Test and report names are kept whole, so two tests with a long name in common can be told apart; this only keeps a
 * name the size of a document under Slack's 40,000-character cap on a message.
 */
const MAX_TEST_NAME = 2000
/** Codes Slack answers a refused webhook post with. Anything else may echo the request, so isn't shown. */
const SLACK_ERRORS = new Set([
  'invalid_payload',
  'user_not_found',
  'channel_not_found',
  'channel_is_archived',
  'action_prohibited',
  'posting_to_general_channel_denied',
  'too_many_attachments',
  'no_service',
  'no_service_id',
  'no_team',
  'team_disabled',
  'invalid_token',
  'no_text',
  'missing_text_or_fallback_or_attachments',
  'rollup_error'
])

/**
 * Checks a pasted webhook URL. It must be https (http only to this computer, for a local relay).
 * Any host is taken, for Slack-compatible relays. Errors don't repeat the URL, as it's a secret.
 */
export function normalizeSlackWebhook(input: string): string {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('Paste the webhook URL from Slack.')
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error('That isn’t a web address. Paste the webhook URL from Slack, starting with https://hooks.slack.com/.')
  }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !local) throw new Error('The webhook URL must start with https://.')
  if (url.username || url.password) throw new Error('The webhook URL can’t include a user name or password.')
  return url.href
}

/**
 * The messages for a run: one, or several for a long list of failures. None when there's nothing to post:
 * no failures and no summary asked for, or no test ran.
 */
export function slackMessages(run: SuiteRunAlert, notifyOnPass: boolean): { text: string }[] {
  if (run.ran === 0) return []
  const failed = run.failures.length
  if (failed === 0 && !notifyOnPass) return []
  const where = `*${esc(clip(run.suite, MAX_NAME))}*${run.group ? ` › ${esc(clip(run.group, MAX_NAME))}` : ''}`
  const against = run.environment ? `on ${esc(clip(run.environment, MAX_NAME))}` : 'on the recorded site'
  const stopped = run.ran < run.total ? ` Stopped after ${run.ran} of ${run.total}.` : ''
  if (failed === 0) {
    const all = run.ran === run.total && run.ran > 1 ? `All ${run.ran} tests passed` : `${plural(run.ran, 'test')} passed`
    return [{ text: `:white_check_mark: ${where}: ${all} ${against}.${stopped}` }]
  }
  const lines: string[] = []
  for (const f of run.failures) {
    const step = f.failedStepIndex !== undefined ? ` at step ${f.failedStepIndex + 1}` : ''
    const err = f.error ? oneLine(f.error) : ''
    const error = err ? `: ${esc(clip(err, MAX_ERROR))}` : ''
    const report = f.report ? `Report: ${esc(clip(f.report.testName, MAX_TEST_NAME))}, ${slackDate(f.report.createdAt)}` : 'No report'
    lines.push(`• *${esc(clip(f.test, MAX_TEST_NAME))}* failed${step}${error}\n    ${report}`)
  }
  const messages = [`:x: ${where}: ${failed} of ${plural(run.ran, 'test')} failed ${against}.${stopped}`]
  for (const [i, line] of lines.entries()) {
    const last = messages.length - 1
    // The first failure goes with the heading, however long, so no message is a heading alone.
    if (i === 0 || messages[last].length + 1 + line.length <= MAX_TEXT) messages[last] += `\n${line}`
    else messages.push(`:x: ${where}, continued:\n${line}`)
  }
  return messages.map((text) => ({ text }))
}

/** Posts the message. Throws a message without the URL if Slack doesn't take it. */
export async function postToSlack(webhookUrl: string, message: { text: string }, fetchImpl: Fetch = fetch): Promise<void> {
  let res: Awaited<ReturnType<Fetch>>
  try {
    res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
      // A redirect isn't Slack taking the alert; following it would turn the post into a GET.
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000)
    })
  } catch (err) {
    // Network errors can name the address; keep only a code such as ENOTFOUND, or net::ERR_NAME_NOT_RESOLVED from net.fetch.
    const e = err as { name?: string; message?: unknown; cause?: { code?: unknown } }
    const netCode = typeof e.message === 'string' ? /^net::(ERR_[A-Z0-9_]+)$/.exec(e.message)?.[1] : undefined
    const causeCode = typeof e.cause?.code === 'string' && /^[A-Z0-9_]+$/.test(e.cause.code) ? e.cause.code : undefined
    const code = causeCode ?? netCode ? ` (${causeCode ?? netCode})` : ''
    // Electron's net.fetch refuses to follow a redirect this way; a redirect isn't Slack taking the alert.
    if (e.message === 'Redirect was cancelled') throw new Error('Slack answered with a redirect, so the alert wasn’t posted. Check the webhook URL.')
    // A timeout rejects with TimeoutError; AbortError covers other aborts.
    throw new Error(e.name === 'TimeoutError' || e.name === 'AbortError' ? 'Slack didn’t answer in time.' : `Couldn’t reach Slack${code}.`)
  }
  // Read the answer either way, so the connection is freed.
  const body = (await res.text().catch(() => '')).trim()
  if (!res.ok) {
    // Slack answers with a short code, such as no_service or invalid_token.
    const code = SLACK_ERRORS.has(body) ? `: ${body}` : ''
    throw new Error(`Slack refused the alert (HTTP ${res.status}${code}).`)
  }
}

/** Escapes text for Slack, so names can't format the message or mention @channel. */
function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** A date Slack shows in each reader's time zone; the fallback is UTC. */
function slackDate(at: number): string {
  const fallback = new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
  return `<!date^${Math.floor(at / 1000)}^{date_short_pretty} {time}|${fallback}>`
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
