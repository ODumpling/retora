import { useEffect, useId, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp } from 'lucide-react'
import { PAGE, referencedNames } from '../../../shared/checks'
import type { BrowserKind, CheckMatch, Step, TestCase, TestEdit } from '../../../shared/types'
import { api, errorText } from '@/lib/app'
import { ErrorText, Field, StepTag } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { BrowserPicker } from './NewRecording'
import { Panel } from './Recording'

/** Edits a saved test: its name, start URL, browser and steps. */
export function TestEditor(props: {
  test: TestCase
  onClose: () => void
  onSaved: (t: TestCase) => Promise<void>
  /** Reports unsaved changes, and a save under way, so navigation can ask or wait. */
  onState: (s: { dirty: boolean; saving: boolean }) => void
}) {
  const { test, onClose, onSaved, onState } = props
  const [name, setName] = useState(test.name)
  const [startUrl, setStartUrl] = useState(test.startUrl)
  const [browser, setBrowser] = useState<BrowserKind>(test.browser)
  // Rows keep their key when moved, so inputs keep focus.
  const [rows, setRows] = useState(() => test.steps.map((step, key) => ({ key, step })))
  const steps = rows.map((r) => r.step)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const edit: TestEdit = { name, startUrl, browser, steps }
  const dirty = JSON.stringify(edit) !== JSON.stringify({ name: test.name, startUrl: test.startUrl, browser: test.browser, steps: test.steps })
  useEffect(() => {
    onState({ dirty, saving })
  }, [dirty, saving, onState])

  /** For each check, the names it uses that no earlier step captures. */
  const captured = new Set<string>()
  const uncaptured = steps.map((s) => {
    if (s.type === 'capture') captured.add(s.name)
    return s.type === 'check' ? referencedNames(s.expected).filter((n) => !captured.has(n)) : []
  })

  const update = (i: number, patch: Partial<Step>): void =>
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, step: { ...r.step, ...patch } as Step } : r)))
  const move = (i: number, by: -1 | 1): void =>
    setRows((prev) => {
      const next = [...prev]
      ;[next[i], next[i + by]] = [next[i + by], next[i]]
      return next
    })

  const save = async (): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      await onSaved(await api.invoke<TestCase>('tests:update', test.id, edit))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section aria-labelledby="edit-title" className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      <form className="flex flex-col gap-5" onSubmit={(e) => (e.preventDefault(), void save())}>
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <Button type="button" variant="ghost" size="xs" className="-ml-2 mb-1 text-muted-foreground" disabled={saving} onClick={onClose}>
              <ArrowLeft />
              Back to tests
            </Button>
            <h1 id="edit-title" className="text-xl font-bold tracking-tight">
              Edit test
            </h1>
            <p className="mt-1 text-muted-foreground">Change what the test does on replay. To add actions, record a new run.</p>
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        </header>
        <ErrorText>{error}</ErrorText>
        <div className="grid gap-4 rounded-xl border bg-card p-4 shadow-xs @3xl:grid-cols-[1fr_1.4fr_auto]">
          <Field label="Test name">
            <Input required value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Start URL">
            <Input required className="font-mono text-[13px]" value={startUrl} onChange={(e) => setStartUrl(e.target.value)} />
          </Field>
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold">Browser</span>
            <BrowserPicker value={browser} onChange={setBrowser} />
          </div>
        </div>
        <Panel
          title={
            <>
              Steps <span className="font-medium text-muted-foreground">({rows.length})</span>
            </>
          }
          aside="Checks must come after the captures they use"
        >
          <ol className="steps">
            {rows.map(({ key, step: s }, i) => (
              <li key={key} role="group" aria-label={`Step ${i + 1}`} className="flex items-start gap-3 border-t px-4 py-3 first:border-t-0">
                <span className="w-5 shrink-0 pt-1.5 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                <span className="pt-1">
                  <StepTag step={s} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  {i === 0 ? <span className="pt-1 text-muted-foreground">Opens the start URL.</span> : <StepFields step={s} onChange={(p) => update(i, p)} />}
                  {uncaptured[i].length > 0 && (
                    <p className="text-[12.5px] text-destructive" role="status">
                      No earlier step captures {uncaptured[i].map((n) => `{{${n}}}`).join(', ')}. Move this check after the capture.
                    </p>
                  )}
                </div>
                {i > 0 && (
                  <div className="flex items-center gap-1 pt-5">
                    <Button type="button" variant="outline" size="icon-sm" aria-label={`Move step ${i + 1} up`} disabled={i === 1} onClick={() => move(i, -1)}>
                      <ArrowUp />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label={`Move step ${i + 1} down`}
                      disabled={i === steps.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:bg-danger-soft hover:text-destructive"
                      aria-label={`Remove step ${i + 1}`}
                      onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </Panel>
      </form>
    </section>
  )
}

/** The editable fields of one step. */
function StepFields({ step, onChange }: { step: Step; onChange: (patch: Partial<Step>) => void }) {
  const matchId = useId()
  const field = (label: string, value: string, key: string, opts: { type?: string; mono?: boolean } = {}) => (
    <Field label={label} className="flex-1">
      <Input
        type={opts.type ?? 'text'}
        className={opts.mono === false ? undefined : 'font-mono text-[12.5px]'}
        value={value}
        onChange={(e) => onChange({ [key]: e.target.value } as Partial<Step>)}
      />
    </Field>
  )
  const row = (children: ReactNode) => <div className="flex flex-wrap items-end gap-3 [&>*]:min-w-48">{children}</div>
  const selector =
    'selector' in step
      ? field(step.type === 'check' && step.selector === PAGE ? 'Selector (body is the whole page)' : step.type === 'click' && step.text ? `Selector (“${step.text}”)` : 'Selector', step.selector, 'selector')
      : null
  switch (step.type) {
    case 'navigate':
      return field('URL', step.url, 'url')
    case 'click':
      return selector
    case 'fill':
      return row(
        <>
          {selector}
          {step.secret ? (
            field('Text (password)', step.value, 'value', { type: 'password', mono: false })
          ) : (
            // A textarea keeps line breaks typed into a recorded <textarea>.
            <Field label="Text" className="flex-1">
              <Textarea
                className="min-h-9 py-1.5"
                rows={Math.min(6, step.value.split('\n').length)}
                value={step.value}
                onChange={(e) => onChange({ value: e.target.value })}
              />
            </Field>
          )}
        </>
      )
    case 'select':
      return row(
        <>
          {selector}
          {field('Value', step.value, 'value')}
        </>
      )
    case 'press':
      return row(
        <>
          {selector}
          <span className="pb-2 text-muted-foreground">Press {step.key}</span>
        </>
      )
    case 'capture':
      return row(
        <>
          {field('Captured name', step.name, 'name')}
          {selector}
        </>
      )
    case 'check':
      return row(
        <>
          {selector}
          <Field label="Match" htmlFor={matchId} className="flex-none">
            <Select value={step.match} onValueChange={(v) => onChange({ match: v as CheckMatch })}>
              <SelectTrigger id={matchId} className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="contains">Contains</SelectItem>
                <SelectItem value="equals">Is exactly</SelectItem>
                <SelectItem value="excludes">Doesn’t contain</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {field('Expected text', step.expected, 'expected')}
        </>
      )
  }
}
