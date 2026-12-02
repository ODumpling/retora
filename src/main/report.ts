import type { Frame, MockedRequest, NetworkEntry, Report, ShotImages, ShotRegion, Step, StepRect } from '../shared/types'
import { screenLabel } from '../shared/screens'
import { describeStep, usesTabs } from '../shared/steps'
import { describeLocator } from '../shared/locators'
import { checkSummary, resultText } from '../shared/checks'
import { namesUsed, queryResultText, queryVerb } from '../shared/queries'
import { describeRequest, isCriterion, isUnmet, requestResultText, type Criterion } from '../shared/requests'
import { clipRegion, regionCount, shotResultText, shotSummary } from '../shared/screenshots'

/** Header values hidden in reports, since reports are meant to be shared. */
const REDACTED_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key'])

const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function redactHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) out[k] = REDACTED_HEADERS.has(k.toLowerCase()) ? '[redacted]' : v
  return out
}

const headerTable = (h: Record<string, string> | undefined): string =>
  `<table class="kv">${Object.entries(redactHeaders(h))
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
    .join('')}</table>`

function networkRow(e: NetworkEntry): string {
  const bad = e.failed || (e.status ?? 0) >= 400
  return `<details class="req${bad ? ' bad' : ''}">
  <summary><span class="m">${esc(e.method)}</span> <span class="s">${esc(e.failed ? 'failed' : (e.status ?? '…'))}</span>
  <span class="u">${esc(e.url)}</span>${e.mocked ? ' <span class="mocktag">mocked</span>' : ''} <span class="t">${e.durationMs !== undefined ? esc(e.durationMs) + ' ms' : ''}</span></summary>
  <div class="body">
    ${e.failed ? `<p class="err">${esc(e.failed)}</p>` : ''}
    <h4>Request headers</h4>${headerTable(e.requestHeaders)}
    ${e.postData ? `<h4>Request body</h4><pre>${esc(e.postData)}</pre>` : ''}
    ${e.responseHeaders ? `<h4>Response headers</h4>${headerTable(e.responseHeaders)}` : ''}
    ${e.responseBody ? `<h4>Response body</h4><pre>${esc(e.responseBody)}</pre>` : ''}
  </div>
</details>`
}

function rowsTable(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '<p class="muted">No rows.</p>'
  const cols = Object.keys(rows[0])
  const cell = (v: unknown): string => esc(v !== null && typeof v === 'object' ? JSON.stringify(v) : v)
  return `<div class="scroll"><table class="grid"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td>${cell(r[c])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}

/** A request starting this long after an action is still caused by it. */
const ACTION_WINDOW_MS = 2000
/** A request starting this soon after another one from the same action finished is part of it (e.g. a fetch after a redirect). */
const CHAIN_GAP_MS = 1000

/** Groups requests under the step that caused them. Requests no action explains (polling, analytics) are counted, not kept. */
export function requestsByStep(r: Report): { groups: { index: number; requests: NetworkEntry[] }[]; unrelated: number } {
  const groups = new Map<number, { ends: number[]; requests: NetworkEntry[] }>()
  // Steps that ran, by when their action began (typing starts before its fill step is recorded).
  const steps = r.steps
    .map((s, index) => ({ index, from: s.span?.from ?? s.at, to: s.span?.to ?? s.at }))
    .filter((s) => r.steps[s.index].at && r.steps[s.index].type !== 'capture' && !isCriterion(r.steps[s.index])) // those only read the page
    .sort((a, b) => a.from - b.from || a.index - b.index)
  let unrelated = 0
  for (const e of [...(r.network ?? [])].sort((a, b) => a.startedAt - b.startedAt)) {
    const step = steps.findLast((s) => s.from <= e.startedAt)
    const g = step && groups.get(step.index)
    const chained = !!g?.ends.some((end) => end <= e.startedAt && e.startedAt - end <= CHAIN_GAP_MS)
    if (!step || (e.startedAt > step.to + ACTION_WINDOW_MS && !chained)) {
      unrelated++
      continue
    }
    const group = g ?? { ends: [], requests: [] }
    group.requests.push(e)
    if (e.durationMs !== undefined) group.ends.push(e.startedAt + e.durationMs)
    groups.set(step.index, group)
  }
  return {
    groups: [...groups].sort(([a], [b]) => a - b).map(([index, g]) => ({ index, requests: g.requests })),
    unrelated
  }
}

function requestsHtml(r: Report): string {
  const { groups, unrelated } = requestsByStep(r)
  const shown = groups.reduce((n, g) => n + g.requests.length, 0)
  const body = groups
    .map((g) => `<h3 class="rq"><span class="n">${g.index + 1}</span> ${esc(describeStep(r.steps[g.index], usesTabs(r.steps)))}</h3>${g.requests.map(networkRow).join('')}`)
    .join('')
  const left = unrelated ? `<p class="muted">${unrelated} request${unrelated === 1 ? '' : 's'} not caused by an action ${unrelated === 1 ? 'is' : 'are'} not shown.</p>` : ''
  return `<h2>Requests by step (${shown})</h2>${body || '<p class="muted">No requests caused by an action.</p>'}${left}`
}

/** How a mock answered a request: its status or a network error, and any delay. */
export function mockOutcome(m: MockedRequest): string {
  if (m.pending) return `no answer yet (delayed ${m.delayMs} ms)`
  const what = m.failed ? 'network error' : String(m.status)
  return m.delayMs ? `${what} after ${m.delayMs} ms` : what
}

function mockedHtml(mocked: MockedRequest[]): string {
  const rows = mocked
    .map((m) => `<li class="mock"><span class="m">${esc(m.method)}</span> <span class="s">${esc(mockOutcome(m))}</span> <span class="u">${esc(m.url)}</span></li>`)
    .join('')
  return `<h2>Mocked responses (${mocked.length})</h2>${
    rows ? `<p class="muted">These requests got the test’s mocked responses, not the site’s.</p><ul class="mocks">${rows}</ul>` : '<p class="muted">No request matched the test’s mocked responses.</p>'
  }`
}

/** Idle stretches longer than this are shortened in the video. */
const MAX_GAP_MS = 2000

/** Index of the last frame received at or before `t`, or -1. */
function frameBefore(frames: Frame[], t: number): number {
  let k = -1
  for (let lo = 0, hi = frames.length - 1; lo <= hi; ) {
    const m = (lo + hi) >> 1
    if (frames[m].at <= t) (k = m), (lo = m + 1)
    else hi = m - 1
  }
  return k
}

/**
 * The frame the guide shows for a step: the page just before the action, or for a
 * navigation, the loaded page just before the next step. Unreached steps have none.
 */
function guideFrame(frames: Frame[], steps: Step[], i: number): Frame | undefined {
  const s = steps[i]
  if (!s.at) return undefined
  const next = steps[i + 1]?.at
  const until = s.type === 'navigate' ? (next && next > s.at ? next : Infinity) : s.at
  // Before the first frame arrived, the first frame is the closest view of the page.
  return frames[Math.max(frameBefore(frames, until), 0)]
}

/** The step's target as percentages of the frame, or undefined if the rect is unusable. */
function rectPercent(rect: StepRect | undefined): { l: number; t: number; w: number; h: number } | undefined {
  if (!rect) return undefined
  const [x, y, w, h, vw, vh] = [rect.x, rect.y, rect.width, rect.height, rect.vw, rect.vh].map(Number)
  if (![x, y, w, h, vw, vh].every(Number.isFinite) || vw <= 0 || vh <= 0) return undefined
  const pct = (v: number, of: number): number => Math.round((v / of) * 10000) / 100
  return { l: pct(x, vw), t: pct(y, vh), w: pct(w, vw), h: pct(h, vh) }
}

/** One line on how a check, network check or database check went; a network check names the request it matched, a database check the value. */
function criterionResult(s: Step): string | undefined {
  if (s.type === 'check' && s.result) return resultText(s.match, s.result, s)
  if (s.type === 'request' && s.result) return requestResultText(s, s.result)
  if (s.type === 'query' && s.result) return queryResultText(s.match, s.result)
  if (s.type === 'screenshot' && s.result) return shotResultText(s.result, s)
  return undefined
}

/**
 * Each check and network check with its outcome, and the captured, generated and data values it refers to: `index`
 * is the step that captured one and `row` the data row one is from; neither, for a value the replay generated.
 */
export function acceptanceCriteria(r: Report): {
  index: number
  step: Criterion
  status: 'met' | 'unmet' | 'unchecked'
  uses: { name: string; value: string; index?: number; row?: number }[]
}[] {
  const captures = new Map<string, { value: string; index?: number; row?: number }>([
    ...Object.entries(r.row?.values ?? {}).map(([name, value]): [string, { value: string; row: number }] => [name, { value, row: r.row!.row }]),
    ...(r.generated ?? []).map((g): [string, { value: string }] => [g.name, { value: g.value }])
  ])
  const out: ReturnType<typeof acceptanceCriteria> = []
  r.steps.forEach((step, index) => {
    if (step.type === 'capture') captures.set(step.name, { value: step.value, index })
    if (!isCriterion(step)) return
    const status = !step.result ? 'unchecked' : step.result.ok ? 'met' : 'unmet'
    const uses = namesUsed(step, r.databaseKind).flatMap((name) => {
      const c = captures.get(name)
      return c ? [{ name, ...c }] : []
    })
    out.push({ index, step, status, uses })
  })
  return out
}

function criteriaHtml(r: Report): string {
  const list = acceptanceCriteria(r)
  if (!list.length) return ''
  const met = list.filter((c) => c.status === 'met').length
  const items = list.map(({ index, step, status, uses }) => {
    const mark = { met: '✓', unmet: '✗', unchecked: '–' }[status]
    const label = { met: 'Met', unmet: 'Not met', unchecked: 'Not checked' }[status]
    const detail = esc(criterionResult(step) ?? 'The run stopped before this check.')
    const what =
      step.type === 'check'
        ? esc(checkSummary(step))
        : step.type === 'query'
          ? `The query <code class="sql">${esc(step.query)}</code> ${esc(queryVerb(step.match))} “${esc(step.expected)}”`
          : step.type === 'screenshot'
            ? esc(shotSummary(step))
            : esc(describeRequest(step))
    const linked = uses.length
      ? `<div class="muted">${uses.map((u) => `<code>{{${esc(u.name)}}}</code> = “${esc(u.value)}”, ${u.index !== undefined ? `captured at step ${u.index + 1}` : u.row !== undefined ? `from row ${u.row} of the data` : 'generated for this run'}`).join('<br>')}</div>`
      : ''
    return `<li class="ac ${status}"><span class="mk" aria-hidden="true">${mark}</span><div>
  <div><span class="sr">${label}: </span>${what} <span class="muted">(step ${index + 1})</span></div>
  <div class="${status === 'unmet' ? 'err' : 'muted'}">${detail}</div>${linked}${shotsHtml(r, index)}
</div></li>`
  })
  return `<h2>Acceptance criteria (${met} of ${list.length} met)</h2><ul class="criteria">${items.join('')}</ul>`
}

/**
 * A screenshot check's baseline, actual and difference pictures side by side. A replay's failed check says how to
 * make its picture the new baseline, which the report's entry in Retora offers.
 */
function shotsHtml(r: Report, index: number): string {
  const shots: ShotImages | undefined = r.shots?.[index]
  if (!shots) return ''
  const pics = (
    [
      ['Baseline', shots.baseline],
      ['Actual', shots.actual],
      ['Difference', shots.diff]
    ] as const
  ).filter(([, data]) => data)
  const step = r.steps[index]
  const accept =
    r.source === 'replay' && r.testId && step?.type === 'screenshot' && step.result?.ok === false && shots.actual
      ? `<p class="muted">If the change is expected, use “Accept step ${index + 1} as new baseline” on this report in Retora’s Reports tab.</p>`
      : ''
  const ignore = step?.type === 'screenshot' ? (step.ignore ?? []) : []
  // Outlined where the run left them out: where both pictures have them, if the size changed.
  const sizes = [shots.baseline, shots.actual].flatMap((p) => (p ? (pictureSize(p) ?? []) : []))
  const compared = sizes.length ? { width: Math.min(...sizes.map((s) => s.width)), height: Math.min(...sizes.map((s) => s.height)) } : undefined
  // Without a size to go by, the regions are taken as applied, as the replay applied them.
  const left = compared ? ignore.filter((r) => clipRegion(r, compared)).length : ignore.length
  const off = ignore.length - left
  // Regions wholly off a smaller new picture didn't apply in this run.
  const offText = !off
    ? ''
    : `${left ? ` ${off} other region${off === 1 ? ' is' : 's are'}` : `The check’s ${off === 1 ? 'region is' : `${off} regions are`}`} off the new picture, so ${off === 1 ? 'it' : 'they'} didn’t apply.`
  const ignored = ignore.length
    ? `<p class="muted">${left ? `<span class="ign-key" aria-hidden="true"></span> ${regionCount(left)} ignored: what shows there doesn’t count.` : ''}${offText}</p>`
    : ''
  return `<div class="shots">${pics
    .map(([label, data]) => {
      const outlined = compared ? regionsHtml(ignore, data!, compared) : []
      const alt = `${label} picture, step ${index + 1}${outlined.length ? `, ${regionCount(outlined.length)} outlined as ignored` : ''}`
      return `<figure><figcaption>${label}</figcaption><div class="pic"><img loading="lazy" alt="${alt}" src="data:image/png;base64,${esc(data)}">${outlined.join('')}</div></figure>`
    })
    .join('')}</div>${ignored}${accept}`
}

/**
 * Ignored regions outlined over a picture (base64 PNG), as far as they're in `compared`, placed in percent of the
 * picture's size so they scale with it.
 */
function regionsHtml(ignore: ShotRegion[], png: string, compared: { width: number; height: number }): string[] {
  const size = pictureSize(png)
  if (!size) return []
  const pct = (v: number, of: number): string => `${Math.round((v / of) * 1e6) / 1e4}%`
  const within = { width: Math.min(size.width, compared.width), height: Math.min(size.height, compared.height) }
  return ignore.flatMap((region) => {
    const r = clipRegion(region, within)
    return r
      ? [`<span class="ign" style="left:${pct(r.x, size.width)};top:${pct(r.y, size.height)};width:${pct(r.width, size.width)};height:${pct(r.height, size.height)}" title="Ignored: ${r.width}×${r.height} at ${r.x}, ${r.y}"></span>`]
      : []
  })
}

/** Width and height of a base64 PNG, from its header. */
function pictureSize(png: string): { width: number; height: number } | undefined {
  const head = Buffer.from(png.slice(0, 32), 'base64')
  if (head.length < 24) return undefined
  const [width, height] = [head.readUInt32BE(16), head.readUInt32BE(20)]
  return width && height ? { width, height } : undefined
}

/** The row of the test's data the replay ran with, so a failed row can be told from the others and tried again. */
function rowHtml(r: Report): string {
  if (!r.row) return ''
  const rows = Object.entries(r.row.values)
    .map(([name, value]) => `<tr><th><code>{{${esc(name)}}}</code></th><td>${esc(value)}</td></tr>`)
    .join('')
  return `<h2>Data row</h2><p class="muted">Row ${r.row.row} of ${r.row.of} in ${esc(r.row.file)}. Each row replays on its own, with these values.</p><table class="kv">${rows}</table>`
}

/** The values the replay generated, such as `{{random.email}}`, so the run can be followed up (say, the account it made). */
function generatedHtml(r: Report): string {
  if (!r.generated?.length) return ''
  const rows = r.generated.map((g) => `<tr><th><code>{{${esc(g.name)}}}</code></th><td>${esc(g.value)}</td></tr>`).join('')
  return `<h2>Generated values</h2><p class="muted">Made for this run, and used wherever a step uses the name (a capture called now replaces {{now}} from then on).</p><table class="kv">${rows}</table>`
}

/** The errors the page logged, each with the step it was logged during. */
export function consoleErrorsByStep(r: Report): { error: NonNullable<Report['consoleErrors']>[number]; step?: number }[] {
  const ran = r.steps.map((s, index) => ({ at: s.at, index })).filter((s) => s.at)
  // Errors that stay come first in the list; the report shows them in the order they came.
  return (r.consoleErrors ?? [])
    .filter((e) => !e.notListed)
    .sort((a, b) => a.at - b.at)
    .map((error) => {
      const step = ran.findLast((s) => s.at <= error.at)
      return { error, ...(step ? { step: step.index } : {}) }
    })
}

function consoleHtml(r: Report): string {
  if (!r.consoleErrors) return ''
  const list = consoleErrorsByStep(r)
  const notListed = r.consoleErrors.reduce((n, e) => n + (e.notListed ?? 0), 0)
  if (!list.length && !notListed) return '<h2>Console errors</h2><p class="muted">The page logged no errors.</p>'
  const items = list.map(({ error: e, step }) => {
    const kind = e.kind === 'exception' ? 'Uncaught exception' : e.kind === 'crash' ? 'Crash' : 'Console error'
    const where = [step !== undefined ? `step ${step + 1}` : '', e.source ? esc(e.source) : ''].filter(Boolean).join(' · ')
    return `<li class="ce"><div><strong>${kind}</strong>${where ? ` <span class="muted">(${where})</span>` : ''}</div><pre>${esc(e.text)}</pre></li>`
  })
  const s = notListed === 1 ? '' : 's'
  const more = !notListed ? '' : `<p class="muted">${items.length ? `And ${notListed} more error${s}` : `${notListed} error${s}`}, not listed.</p>`
  return `<h2>Console errors (${list.length + notListed})</h2>${items.length ? `<ul class="console">${items.join('')}</ul>` : ''}${more}`
}

function guideHtml(r: Report): string {
  const frames = r.frames ?? []
  const tabs = usesTabs(r.steps)
  const items = r.steps.map((s, i) => {
    const failed = i === r.failedStepIndex || isUnmet(s)
    const result = criterionResult(s)
    const unreached = r.failedStepIndex !== undefined && i > r.failedStepIndex
    const frame = unreached ? undefined : guideFrame(frames, r.steps, i)
    const box = rectPercent(s.rect)
    const hl = box ? `<span class="hl" style="left:${box.l}%;top:${box.t}%;width:${box.w}%;height:${box.h}%"></span>` : ''
    return `<li class="g${failed ? ' failed' : ''}${unreached ? ' skipped' : ''}${s.retried !== undefined ? ' retried' : ''}">
  <div class="gh"><span class="n">${i + 1}</span><span class="gt">${esc(describeStep(s, tabs))}</span></div>
  ${s.foundBy ? `<div class="muted">Selector matched nothing; found by ${esc(describeLocator(s.foundBy))}.</div>` : ''}
  ${failed && r.error && i === r.failedStepIndex ? `<div class="err">${esc(r.error)}</div>` : result !== undefined ? `<div class="${isUnmet(s) ? 'err' : 'okc'}">${esc(result)}</div>` : ''}
  ${s.retried !== undefined ? `<div class="retry">${i === r.failedStepIndex ? 'Failed again on a retry.' : 'Passed on a retry.'} First try: ${esc(s.retried)}</div>` : ''}
  ${unreached ? '<p class="muted">Not reached.</p>' : ''}
  ${frame ? `<figure class="shot"><img loading="lazy" alt="Page at step ${i + 1}" src="data:image/jpeg;base64,${esc(frame.data)}">${hl}</figure>` : ''}
</li>`
  })
  return `${r.steps.length ? `<ol class="guide">${items.join('')}</ol>` : '<p class="muted">No steps recorded.</p>'}
${r.screenshot ? `<h3>${r.passed ? 'Screenshot at the end' : 'Screenshot at failure'}</h3><img class="end" alt="${r.passed ? 'Page at the end of the run' : 'Page at the time of failure'}" src="data:image/png;base64,${esc(r.screenshot)}">` : ''}`
}

/** Frames and steps on one timeline (ms from the first frame), with idle gaps shortened. */
export function videoTimeline(r: Report): {
  frames: { t: number; d: string }[]
  steps: { t: number; n: number; label: string; failed: boolean; r?: ReturnType<typeof rectPercent> }[]
  total: number
} {
  const frames = r.frames ?? []
  const tabs = usesTabs(r.steps)
  // One clock for frames and steps, so steps before the first frame keep their spacing.
  const clock = new Map<number, number>()
  const reached = r.steps.map((s, i) => ({ s, i })).filter(({ s }) => s.at)
  let t = 0
  let prev: number | undefined
  for (const at of [...frames.map((f) => f.at), ...reached.map(({ s }) => s.at)].sort((a, b) => a - b)) {
    if (prev !== undefined) t += Math.min(at - prev, MAX_GAP_MS)
    clock.set(at, t)
    prev = at
  }
  const times = frames.map((f) => clock.get(f.at)!)
  const steps = reached.map(({ s, i }) => ({
    t: clock.get(s.at)!,
    n: i + 1,
    label: describeStep(s, tabs),
    failed: i === r.failedStepIndex || isUnmet(s),
    r: rectPercent(s.rect)
  }))
  const end = Math.max(times.at(-1) ?? 0, ...steps.map((s) => s.t))
  return { frames: frames.map((f, i) => ({ t: times[i], d: f.data })), steps, total: end + 1000 }
}

/** Plays the frames in the page. Reads the timeline from #vdata. */
const PLAYER_JS = `(() => {
  const $ = (id) => document.getElementById(id);
  const data = JSON.parse($('vdata').textContent);
  const img = $('vframe'), seek = $('vseek'), play = $('vplay'), time = $('vtime'), speed = $('vspeed'), cap = $('vcap'), hl = $('vhl');
  const chapters = [...document.querySelectorAll('.chapters button')];
  let t = 0, playing = false, last = 0, shown = -1;
  const fmt = (ms) => { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const before = (list, t) => { let k = -1; for (let lo = 0, hi = list.length - 1; lo <= hi; ) { const m = (lo + hi) >> 1; if (list[m].t <= t) { k = m; lo = m + 1; } else hi = m - 1; } return k; };
  seek.max = data.total;
  function draw() {
    const k = Math.max(before(data.frames, t), 0);
    if (k !== shown) { shown = k; img.src = 'data:image/jpeg;base64,' + data.frames[k].d; }
    const si = before(data.steps, t), s = data.steps[si];
    cap.textContent = s ? s.n + '. ' + s.label : '';
    cap.classList.toggle('bad', !!(s && s.failed));
    const flash = !!(s && s.r && t - s.t < 900);
    hl.hidden = !flash;
    if (flash) Object.assign(hl.style, { left: s.r.l + '%', top: s.r.t + '%', width: s.r.w + '%', height: s.r.h + '%' });
    chapters.forEach((c, i) => c.classList.toggle('on', i === si));
    seek.value = t;
    time.textContent = fmt(t) + ' / ' + fmt(data.total);
  }
  function tick(now) {
    if (!playing) return;
    t = Math.min(t + (now - last) * Number(speed.value), data.total);
    last = now;
    if (t >= data.total) setPlaying(false);
    draw();
    if (playing) requestAnimationFrame(tick);
  }
  function setPlaying(on) {
    if (on && t >= data.total) t = 0;
    playing = on;
    play.textContent = on ? 'Pause' : 'Play';
    if (on) { last = performance.now(); requestAnimationFrame(tick); }
  }
  play.addEventListener('click', () => setPlaying(!playing));
  seek.addEventListener('input', () => { t = Number(seek.value); draw(); });
  chapters.forEach((c, i) => c.addEventListener('click', () => { t = data.steps[i].t; draw(); }));
  window.__retoraPause = () => setPlaying(false);
  draw();
})();`

/** Switches between the guide and the video. */
const TABS_JS = `(() => {
  const tabs = [...document.querySelectorAll('[role=tab]')];
  function select(tab) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    });
    if (tab.id !== 'tab-video' && window.__retoraPause) window.__retoraPause();
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      select(next);
      next.focus();
    });
  });
  if (location.hash === '#video') select(document.getElementById('tab-video'));
})();`

function videoHtml(r: Report): string {
  const v = videoTimeline(r)
  if (v.frames.length === 0) return '<p class="muted">No video was captured.</p>'
  // Escape "<" so page text in labels cannot close the script element.
  const json = JSON.stringify(v).replace(/</g, '\\u003c')
  return `<div class="screen"><img id="vframe" alt="Recording of the run"><span id="vhl" class="hl" hidden></span><div id="vcap" class="cap" aria-live="polite"></div></div>
<div class="controls">
  <button id="vplay" type="button">Play</button>
  <input id="vseek" type="range" min="0" step="1" value="0" aria-label="Position">
  <span id="vtime" class="time"></span>
  <label class="muted">Speed <select id="vspeed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
</div>
${v.steps.length ? `<ol class="chapters">${v.steps.map((s) => `<li><button type="button"${s.failed ? ' class="bad"' : ''}><span class="n">${s.n}</span>${esc(s.label)}</button></li>`).join('')}</ol>` : ''}
<script type="application/json" id="vdata">${json}</script>
<script>${PLAYER_JS}</script>`
}

/** The screen a run used, for the report's header: "iPhone 15 (393 × 659)" or "1440 × 900 screen". */
export function reportScreen(s: NonNullable<Report['screen']>): string {
  return s.device ? screenLabel(s) : `${screenLabel(s)} screen`
}

/** Renders a self-contained HTML report of a failed run, or of a replay that passed only after a retry, with a step-by-step guide and a video of the run. */
export function renderReportHtml(r: Report): string {
  const when = new Date(r.createdAt).toLocaleString()
  const browser = { chrome: 'Google Chrome', msedge: 'Microsoft Edge', inapp: 'In-app browser' }[r.browser]
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Retora report – ${esc(r.testName)}</title>
<style>
:root{--bg:#fff;--fg:#111827;--muted:#6b7280;--line:#e5e7eb;--bad:#b91c1c;--bad-bg:#fef2f2;--code:#f3f4f6;--accent:#0891b2;--ok:#15803d;--warn:#b45309;--warn-bg:#fffbeb}
@media (prefers-color-scheme:dark){:root{--bg:#0b0f14;--fg:#e5e7eb;--muted:#9ca3af;--line:#1f2937;--bad:#f87171;--bad-bg:#2a1215;--code:#111827;--accent:#22b8cf;--ok:#57ab5a;--warn:#fbbf24;--warn-bg:#2a2210}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 8px;border-bottom:1px solid var(--line);padding-bottom:6px}
h3{font-size:14px;margin:24px 0 8px}
h3.rq{display:flex;gap:8px;align-items:baseline;font:600 13px/1.4 ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
h4{margin:12px 0 4px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.badge{display:inline-block;background:var(--bad-bg);color:var(--bad);border-radius:999px;padding:2px 10px;font-weight:600;font-size:12px}
.meta{color:var(--muted)}.muted{color:var(--muted)}
.note{white-space:pre-wrap;background:var(--bad-bg);border-left:3px solid var(--bad);padding:12px 16px;border-radius:6px}
.badge.warn{background:var(--warn-bg);color:var(--warn)}.note.warn{background:var(--warn-bg);border-left-color:var(--warn)}
.retry{color:var(--warn);margin-top:4px;overflow-wrap:anywhere}.g.retried:not(.failed){border-color:var(--warn)}
.err{color:var(--bad);font-weight:400;margin-top:4px;overflow-wrap:anywhere}
.okc{color:var(--ok);margin-top:4px;overflow-wrap:anywhere}
.criteria{list-style:none;padding:0;margin:0;display:grid;gap:6px}
.ac{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow-wrap:anywhere}
.ac.unmet{border-color:var(--bad)}.ac.unchecked{opacity:.7}
.mk{flex:none;display:inline-grid;place-items:center;width:22px;height:22px;border-radius:999px;font-weight:700;background:var(--code)}
.ac.met .mk{background:var(--ok);color:#fff}.ac.unmet .mk{background:var(--bad);color:#fff}
.ac .err{margin-top:2px}
.shots{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;margin-top:8px}
.shots figure{margin:0}.shots figcaption{font-size:12px;color:var(--muted);margin-bottom:2px}
.shots .pic{position:relative;display:inline-block;max-width:100%;vertical-align:top;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.shots img{display:block;border:0;border-radius:0;background:repeating-conic-gradient(var(--code) 0 25%,transparent 0 50%) 0 0/16px 16px}
.ign,.ign-key{position:absolute;box-sizing:border-box;border:2px dashed #2563eb;background:repeating-linear-gradient(45deg,rgba(37,99,235,.28) 0 4px,rgba(37,99,235,.08) 4px 8px)}
.ign-key{position:relative;display:inline-block;width:14px;height:10px;vertical-align:-1px}
code{font:12px ui-monospace,Menlo,monospace;background:var(--code);padding:1px 4px;border-radius:4px}code.sql{white-space:pre-wrap;overflow-wrap:anywhere}
.console{list-style:none;padding:0;margin:0;display:grid;gap:6px}.ce{border:1px solid var(--bad);border-radius:8px;padding:10px 12px;overflow-wrap:anywhere}.ce pre{margin:6px 0 0;white-space:pre-wrap}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
img{max-width:100%;border:1px solid var(--line);border-radius:6px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.tabs{display:flex;gap:4px;margin-top:32px;border-bottom:1px solid var(--line)}
.tabs button{appearance:none;background:none;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;padding:8px 12px;color:var(--muted);font:inherit;font-weight:600;cursor:pointer}
.tabs button[aria-selected=true]{color:var(--fg);border-bottom-color:var(--accent)}
.n{flex:none;display:inline-grid;place-items:center;min-width:22px;height:22px;border-radius:999px;background:var(--code);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.guide{list-style:none;padding:0;margin:16px 0 0}
.g{border:1px solid var(--line);border-radius:8px;padding:12px;margin:0 0 12px}
.g.failed{border-color:var(--bad)}.g.failed .n{background:var(--bad);color:#fff}.g.skipped{opacity:.6}
.gh{display:flex;gap:10px;align-items:baseline}
.gt{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;overflow-wrap:anywhere}
.g.failed .gt{color:var(--bad);font-weight:600}
.shot{position:relative;margin:10px 0 0;overflow:hidden;border:1px solid var(--line);border-radius:6px;line-height:0}
.shot img,.screen img{display:block;width:100%;border:0;border-radius:0}
.hl{position:absolute;border:2px solid var(--accent);border-radius:4px;box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 30%,transparent);pointer-events:none}
.g.failed .hl{border-color:var(--bad)}
.screen{position:relative;margin-top:16px;background:#000;border-radius:8px;overflow:hidden;line-height:0;min-height:120px}
.cap{position:absolute;left:12px;bottom:12px;max-width:calc(100% - 24px);width:fit-content;line-height:1.4;background:rgba(0,0,0,.75);color:#fff;padding:6px 10px;border-radius:6px;font:12px/1.4 ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
.cap:empty{display:none}.cap.bad{background:rgba(185,28,28,.92)}
.controls{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;margin-top:8px}
.controls input[type=range]{flex:1;min-width:160px;accent-color:var(--accent)}
.controls button{min-width:72px;padding:6px 12px;border-radius:6px;border:0;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.time{font-variant-numeric:tabular-nums;color:var(--muted);font-size:12px}
.chapters{list-style:none;padding:0;margin:12px 0 0;display:grid;gap:2px}
.chapters button{display:flex;gap:10px;align-items:baseline;width:100%;text-align:left;background:none;border:0;border-radius:6px;padding:6px 8px;color:inherit;font:13px/1.4 ui-monospace,Menlo,monospace;cursor:pointer;overflow-wrap:anywhere}
.chapters button:hover{background:var(--code)}.chapters button.on{background:var(--code);font-weight:600}.chapters button.bad{color:var(--bad)}
details.req{border:1px solid var(--line);border-radius:6px;margin:4px 0}details.req.bad{border-color:var(--bad)}
summary{cursor:pointer;padding:6px 10px;display:flex;gap:8px;font-family:ui-monospace,Menlo,monospace;font-size:12px}
summary .u{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.req.bad .s{color:var(--bad)}
.mocktag{flex:none;border-radius:999px;padding:0 8px;background:var(--code);color:var(--muted);font-weight:600}
.mocks{list-style:none;padding:0;margin:0}.mock{display:flex;gap:8px;padding:4px 0;border-bottom:1px solid var(--line);font:12px/1.5 ui-monospace,Menlo,monospace}
.mock .s{flex:none;font-weight:600}.mock .u{overflow-wrap:anywhere}
.body{padding:0 12px 12px}pre{background:var(--code);padding:8px;border-radius:6px;overflow:auto;max-height:320px;font-size:12px}
table{border-collapse:collapse;font-size:12px}.kv th{text-align:left;padding:2px 12px 2px 0;color:var(--muted);vertical-align:top;white-space:nowrap}
.kv td{overflow-wrap:anywhere}.scroll{overflow:auto}.grid th,.grid td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
@media print{.tabs,#video{display:none}#guide{display:block!important}}
</style></head><body><main>
${r.passed ? '<span class="badge warn">PASSED AFTER A RETRY</span>' : '<span class="badge">FAILED</span>'}
<h1>${esc(r.testName)}</h1>
<div class="meta">${esc(when)} · ${esc(browser)} · ${r.source === 'replay' ? 'Automated replay' : 'Manual recording'}${r.environment ? ` · ${esc(r.environment.name)} environment` : ''}${r.row ? ` · Row ${r.row.row} of ${r.row.of}` : ''}${r.screen ? ` · ${esc(reportScreen(r.screen))}` : ''} · ${esc(r.startUrl)}</div>
<h2>QA note</h2><div class="note${r.passed ? ' warn' : ''}">${esc(r.qaNote) || '<span class="muted">No note.</span>'}</div>
${rowHtml(r)}
${generatedHtml(r)}
${criteriaHtml(r)}
${consoleHtml(r)}
<div class="tabs" role="tablist" aria-label="Report view">
  <button type="button" role="tab" id="tab-guide" aria-controls="guide" aria-selected="true">Step-by-step guide</button>
  <button type="button" role="tab" id="tab-video" aria-controls="video" aria-selected="false" tabindex="-1">Video</button>
</div>
<section id="guide" role="tabpanel" aria-labelledby="tab-guide">${guideHtml(r)}</section>
<section id="video" role="tabpanel" aria-labelledby="tab-video" hidden>${videoHtml(r)}</section>
<script>${TABS_JS}</script>
${r.mocked ? mockedHtml(r.mocked) : ''}
${
  r.network
    ? r.network.length
      ? requestsHtml(r)
      : '<h2>Requests</h2><p class="muted">No requests captured.</p>'
    : ''
}
${
  r.database
    ? `<h2>Database</h2>${
        r.database.length
          ? r.database
              .map(
                (d) =>
                  `<h4>Query</h4><pre>${esc(d.query)}</pre>${d.error ? `<p class="err">${esc(d.error)}</p>` : rowsTable(d.rows ?? [])}`
              )
              .join('')
          : '<p class="muted">No queries configured.</p>'
      }`
    : ''
}
</main></body></html>`
}
