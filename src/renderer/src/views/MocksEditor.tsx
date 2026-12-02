import { useId, useRef, useState } from 'react'
import { headerLines, mockUrl, parseCurl, parseHar, parseHeaderLines, type HarRequest } from '../../../shared/mocks'
import type { MockResponse, TestCase } from '../../../shared/types'
import { errorText } from '@/lib/app'
import { ErrorText, Field } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Panel } from './Recording'

/** A mocked response as the editor holds it: numbers and headers as typed. */
export interface MockDraft {
  key: number
  method: string
  url: string
  status: string
  delayMs: string
  fail: boolean
  headers: string
  body: string
  base64: boolean
}

let nextKey = 0

/** A test's mocks as the editor holds them. A hand-written test file's entries that aren't mocks are left out. */
export function savedDrafts(test: TestCase): MockDraft[] {
  const mocks: unknown = test.mocks
  return Array.isArray(mocks) ? mocks.filter((m) => m && typeof m === 'object').map(toDraft) : []
}

/** A mock as the editor holds it. Fields a hand-written test file left out start empty. */
export function toDraft(m: MockResponse): MockDraft {
  return {
    key: nextKey++,
    method: String(m.method ?? ''),
    url: String(m.url ?? ''),
    status: m.status === undefined ? '200' : String(m.status),
    delayMs: m.delayMs ? String(m.delayMs) : '',
    fail: !!m.fail,
    headers: headerLines(Array.isArray(m.headers) ? m.headers.filter((h) => h && typeof h === 'object') : []),
    body: typeof m.body === 'string' ? m.body : '',
    base64: !!m.base64
  }
}

/**
 * The drafts as mocks to save. Throws on a header line that isn't Name: value; the main process checks the rest.
 * A network error has no response, so its hidden headers and body aren't kept (undo brings them back before saving).
 */
export function fromDrafts(drafts: MockDraft[]): MockResponse[] {
  return drafts.map((d, i) => {
    if (d.fail) {
      return { method: d.method, url: d.url, status: 200, headers: [], body: '', ...(d.delayMs.trim() ? { delayMs: Number(d.delayMs) } : {}), fail: true }
    }
    let headers
    try {
      headers = parseHeaderLines(d.headers)
    } catch (err) {
      throw new Error(`Mocked response ${i + 1}: ${(err as Error).message}`)
    }
    return {
      method: d.method,
      url: d.url,
      status: Number(d.status),
      headers,
      body: d.body,
      ...(d.base64 ? { base64: true } : {}),
      ...(d.delayMs.trim() ? { delayMs: Number(d.delayMs) } : {})
    }
  })
}

/** What the drafts would save, to tell whether they changed. */
export const draftsKey = (drafts: MockDraft[]): string => JSON.stringify(drafts.map(({ key: _key, ...d }) => d))

/** Edits a test's mocked responses, and adds them from a HAR file or a cURL command. */
export function MocksEditor(props: {
  drafts: MockDraft[]
  disabled?: boolean
  /** Applies an edit; edits in a row with the same `group` (typing into one field) undo together. */
  onChange: (next: (prev: MockDraft[]) => MockDraft[], group?: string) => void
}) {
  const { drafts, disabled, onChange } = props
  const fileInput = useRef<HTMLInputElement>(null)
  const [har, setHar] = useState<{ name: string; requests: HarRequest[] } | null>(null)
  const [curlOpen, setCurlOpen] = useState(false)
  const [error, setError] = useState('')
  // As saving will read them, so a HAR request one already answers shows as taken.
  const urlKey = (url: string): string => {
    try {
      return mockUrl(url)
    } catch {
      return url.trim()
    }
  }
  const taken = new Set(drafts.map((d) => `${d.method.trim().toUpperCase()} ${urlKey(d.url)}`))
  const add = (mocks: MockResponse[]): void => onChange((prev) => [...prev, ...mocks.map(toDraft)])
  // Typing into a field is one edit until something else changes; picking a network error or a text body is one edit.
  const update = (key: number, patch: Partial<MockDraft>): void =>
    onChange(
      (prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)),
      'fail' in patch || 'base64' in patch ? undefined : `mock:${key}:${Object.keys(patch).join()}`
    )

  const openHar = async (file: File): Promise<void> => {
    setError('')
    try {
      const requests = parseHar(await file.text())
      if (!requests.length) throw new Error(`${file.name} has no http or https requests.`)
      setHar({ name: file.name, requests })
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <Panel
      title={
        <>
          Mocked responses <span className="font-medium text-muted-foreground">({drafts.length})</span>
        </>
      }
      aside="On replay these answer requests with the same method and URL, instead of the site"
    >
      <ol>
        {drafts.length === 0 && (
          <li className="px-4 py-3 text-muted-foreground">None. Add a request from a HAR file or a cURL command, then choose its response, say a slow one or an error.</li>
        )}
        {drafts.map((d, i) => (
          <MockFields key={d.key} index={i} draft={d} onChange={(p) => update(d.key, p)} onRemove={() => onChange((prev) => prev.filter((x) => x.key !== d.key))} />
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3">
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => fileInput.current?.click()}>
          Import from HAR file…
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept=".har,application/json"
          aria-label="HAR file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = '' // picking the same file again still opens it
            if (file) void openHar(file)
          }}
        />
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => (setError(''), setCurlOpen(true))}>
          Paste cURL command…
        </Button>
        <ErrorText>{error}</ErrorText>
      </div>
      {har && <HarPicker name={har.name} requests={har.requests} taken={taken} onClose={() => setHar(null)} onAdd={(m) => (add(m), setHar(null))} />}
      <CurlDialog open={curlOpen} onClose={() => setCurlOpen(false)} onAdd={(m) => (add([m]), setCurlOpen(false))} />
    </Panel>
  )
}

function MockFields(props: { index: number; draft: MockDraft; onChange: (p: Partial<MockDraft>) => void; onRemove: () => void }) {
  const { index, draft: d, onChange } = props
  const answerId = useId()
  const n = index + 1
  return (
    <li role="group" aria-label={`Mocked response ${n}`} className="flex items-start gap-3 border-t px-4 py-3 first:border-t-0">
      <span className="w-5 shrink-0 pt-7 text-right text-xs text-muted-foreground tabular-nums">{n}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Method" className="w-24 flex-none">
            <Input className="font-mono text-[12.5px]" value={d.method} onChange={(e) => onChange({ method: e.target.value })} />
          </Field>
          <Field label="URL" className="min-w-64 flex-1">
            <Input className="font-mono text-[12.5px]" value={d.url} onChange={(e) => onChange({ url: e.target.value })} />
          </Field>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Answer with" htmlFor={answerId} className="flex-none">
            <Select value={d.fail ? 'fail' : 'respond'} onValueChange={(v) => onChange({ fail: v === 'fail' })}>
              <SelectTrigger id={answerId} className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="respond">A response</SelectItem>
                <SelectItem value="fail">A network error</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {!d.fail && (
            <Field label="Status" className="w-24 flex-none">
              <Input type="number" min={200} max={599} className="tabular-nums" value={d.status} onChange={(e) => onChange({ status: e.target.value })} />
            </Field>
          )}
          <Field label="Delay (ms)" className="w-28 flex-none">
            <Input type="number" min={0} step={1} className="tabular-nums" placeholder="0" value={d.delayMs} onChange={(e) => onChange({ delayMs: e.target.value })} />
          </Field>
        </div>
        {!d.fail && (
          <div className="flex flex-wrap items-start gap-3 [&>*]:min-w-56">
            <Field label="Headers" hint="One per line, as Name: value" className="flex-1">
              <Textarea
                className="min-h-9 py-1.5 font-mono text-[12.5px]"
                rows={Math.min(6, Math.max(2, d.headers.split('\n').length))}
                value={d.headers}
                onChange={(e) => onChange({ headers: e.target.value })}
              />
            </Field>
            {d.base64 ? (
              <div className="flex flex-1 flex-col gap-1.5">
                <span className="text-[13px] font-semibold">Body</span>
                <p className="text-muted-foreground">
                  Binary, from the HAR file.{' '}
                  <Button type="button" variant="link" size="xs" className="h-auto p-0" onClick={() => onChange({ base64: false, body: '' })}>
                    Replace with text
                  </Button>
                </p>
              </div>
            ) : (
              <Field label="Body" className="flex-1">
                <Textarea
                  className="min-h-9 py-1.5 font-mono text-[12.5px]"
                  rows={Math.min(8, Math.max(2, d.body.split('\n').length))}
                  value={d.body}
                  onChange={(e) => onChange({ body: e.target.value })}
                />
              </Field>
            )}
          </div>
        )}
      </div>
      <div className="pt-6">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-destructive hover:bg-danger-soft hover:text-destructive"
          aria-label={`Remove mocked response ${n}`}
          onClick={props.onRemove}
        >
          Remove
        </Button>
      </div>
    </li>
  )
}

/**
 * XHR and fetch requests are usually the backend calls worth mocking, so they start ticked; unless the HAR file has
 * no answer for them: a 304 (the browser answered from its cache) or one that never got a response.
 */
const API_TYPES = new Set(['xhr', 'fetch'])
const startsTicked = (r: HarRequest): boolean => API_TYPES.has(r.resourceType ?? '') && !r.mock.fail && r.mock.status !== 304

function HarPicker(props: { name: string; requests: HarRequest[]; taken: Set<string>; onClose: () => void; onAdd: (mocks: MockResponse[]) => void }) {
  const isTaken = (r: HarRequest): boolean => props.taken.has(`${r.mock.method} ${r.mock.url}`)
  const [picked, setPicked] = useState(() => new Set(props.requests.flatMap((r, i) => (!isTaken(r) && startsTicked(r) ? [i] : []))))
  const toggle = (i: number, on: boolean): void =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (on) next.add(i)
      else next.delete(i)
      return next
    })
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-h-[calc(100%-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] bg-card sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Mock requests from {props.name}</DialogTitle>
          <DialogDescription>Each request you pick gets the response the HAR file recorded. You can change it after.</DialogDescription>
        </DialogHeader>
        <ul className="-mx-2 overflow-auto" aria-label="Requests">
          {props.requests.map((r, i) => (
            <li key={i}>
              <Label className="flex items-baseline gap-2 rounded-md px-2 py-1.5 font-mono text-[12px] font-normal hover:bg-muted">
                <Checkbox className="translate-y-0.5" checked={picked.has(i)} disabled={isTaken(r)} onCheckedChange={(c) => toggle(i, c === true)} />
                <span className="w-14 flex-none font-semibold">{r.mock.method}</span>
                <span className="w-10 flex-none tabular-nums">{r.mock.fail ? 'failed' : r.mock.status}</span>
                <span className="min-w-0 flex-1 break-all">{r.mock.url}</span>
                {isTaken(r) && <span className="flex-none font-sans text-muted-foreground">already mocked</span>}
              </Label>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={picked.size === 0} onClick={() => props.onAdd([...picked].sort((a, b) => a - b).map((i) => props.requests[i].mock))}>
            {picked.size === 1 ? 'Mock 1 request' : `Mock ${picked.size} requests`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CurlDialog(props: { open: boolean; onClose: () => void; onAdd: (mock: MockResponse) => void }) {
  const [command, setCommand] = useState('')
  const [error, setError] = useState('')
  const close = (): void => {
    setCommand('')
    setError('')
    props.onClose()
  }
  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="bg-card sm:max-w-xl">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            e.stopPropagation() // not the editor's form
            try {
              const { method, url } = parseCurl(command)
              props.onAdd({ method, url, status: 200, headers: [], body: '' })
              setCommand('')
              setError('')
            } catch (err) {
              setError(errorText(err))
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>Mock a request from a cURL command</DialogTitle>
            <DialogDescription>Paste a command, such as one from Copy as cURL in the browser’s developer tools. Then choose the response to give it.</DialogDescription>
          </DialogHeader>
          <Field label="cURL command">
            <Textarea required rows={6} className="font-mono text-[12.5px]" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="curl 'https://api.example.com/stock' -H 'accept: application/json'" />
          </Field>
          <ErrorText>{error}</ErrorText>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit">Add mocked response</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
