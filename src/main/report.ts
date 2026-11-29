import type { NetworkEntry, Report } from '../shared/types'
import { describeStep } from '../shared/steps'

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
  <span class="u">${esc(e.url)}</span> <span class="t">${e.durationMs !== undefined ? esc(e.durationMs) + ' ms' : ''}</span></summary>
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

/** Renders a self-contained HTML failure report. */
export function renderReportHtml(r: Report): string {
  const when = new Date(r.createdAt).toLocaleString()
  const browser = { chrome: 'Google Chrome', msedge: 'Microsoft Edge', inapp: 'In-app browser' }[r.browser]
  const steps = r.steps
    .map(
      (s, i) =>
        `<li class="${i === r.failedStepIndex ? 'failed' : ''}">${esc(describeStep(s))}${
          i === r.failedStepIndex && r.error ? `<div class="err">${esc(r.error)}</div>` : ''
        }</li>`
    )
    .join('')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Retora report – ${esc(r.testName)}</title>
<style>
:root{--bg:#fff;--fg:#111827;--muted:#6b7280;--line:#e5e7eb;--bad:#b91c1c;--bad-bg:#fef2f2;--code:#f3f4f6}
@media (prefers-color-scheme:dark){:root{--bg:#0b0f14;--fg:#e5e7eb;--muted:#9ca3af;--line:#1f2937;--bad:#f87171;--bad-bg:#2a1215;--code:#111827}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 8px;border-bottom:1px solid var(--line);padding-bottom:6px}
h4{margin:12px 0 4px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.badge{display:inline-block;background:var(--bad-bg);color:var(--bad);border-radius:999px;padding:2px 10px;font-weight:600;font-size:12px}
.meta{color:var(--muted)}.muted{color:var(--muted)}
.note{white-space:pre-wrap;background:var(--bad-bg);border-left:3px solid var(--bad);padding:12px 16px;border-radius:6px}
ol li{margin:4px 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;overflow-wrap:anywhere}
ol li.failed{color:var(--bad);font-weight:600}.err{color:var(--bad);font-weight:400}
img{max-width:100%;border:1px solid var(--line);border-radius:6px}
details.req{border:1px solid var(--line);border-radius:6px;margin:4px 0}details.req.bad{border-color:var(--bad)}
summary{cursor:pointer;padding:6px 10px;display:flex;gap:8px;font-family:ui-monospace,Menlo,monospace;font-size:12px}
summary .u{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.req.bad .s{color:var(--bad)}
.body{padding:0 12px 12px}pre{background:var(--code);padding:8px;border-radius:6px;overflow:auto;max-height:320px;font-size:12px}
table{border-collapse:collapse;font-size:12px}.kv th{text-align:left;padding:2px 12px 2px 0;color:var(--muted);vertical-align:top;white-space:nowrap}
.kv td{overflow-wrap:anywhere}.scroll{overflow:auto}.grid th,.grid td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
</style></head><body><main>
<span class="badge">FAILED</span>
<h1>${esc(r.testName)}</h1>
<div class="meta">${esc(when)} · ${esc(browser)} · ${r.source === 'replay' ? 'Automated replay' : 'Manual recording'} · ${esc(r.startUrl)}</div>
<h2>QA note</h2><div class="note">${esc(r.qaNote) || '<span class="muted">No note.</span>'}</div>
<h2>Steps</h2>${r.steps.length ? `<ol>${steps}</ol>` : '<p class="muted">No steps recorded.</p>'}
${r.screenshot ? `<h2>Screenshot at failure</h2><img alt="Page at the time of failure" src="data:image/png;base64,${r.screenshot}">` : ''}
${
  r.network
    ? `<h2>Requests (${r.network.length})</h2>${r.network.length ? r.network.map(networkRow).join('') : '<p class="muted">No requests captured.</p>'}`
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
