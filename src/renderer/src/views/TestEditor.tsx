import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, Redo2, Undo2 } from 'lucide-react'
import { isStateMatch, PAGE, PAGE_URL, unknownRandomText } from '../../../shared/checks'
import { GENERATED_NAMES, generatedKind, isUnknownRandom } from '../../../shared/generated'
import { namesUsed } from '../../../shared/queries'
import { describeStep, frameName, runsInTab, stepWaitMs, usesTabs } from '../../../shared/steps'
import { typedSteps } from '../../../shared/sharedSteps'
import type { BrowserKind, CheckMatch, ScreenSize, SharedSteps, ShotRegion, Step, TestCase, TestData, TestEdit, TestStep, TestSuite, TextMatch, UploadFile } from '../../../shared/types'
import { regionCount, shotTarget, type ShotStep } from '../../../shared/screenshots'
import { RegionEditor, RegionList } from '@/components/RegionEditor'
import { validateScreen } from '../../../shared/screens'
import { formatBytes } from '../../../shared/uploads'
import { api, errorText } from '@/lib/app'
import { endGroup, historyKey, record, redo, startHistory, undo } from '@/lib/history'
import { ErrorText, Field, FormDialog, StatePicker, StepTag, useSavedStates } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { draftsKey, fromDrafts, MocksEditor, savedDrafts, type MockDraft } from './MocksEditor'
import { BrowserPicker, ScreenPicker } from './NewRecording'
import { Panel } from './Recording'

const mac = navigator.userAgent.includes('Mac')

/** The test's screen with its fields in the order the editor writes them, so picking it again leaves the test unchanged. */
function savedScreen(test: TestCase): ScreenSize | null {
  try {
    return validateScreen(test.screen) ?? null
  } catch {
    return test.screen ?? null // saving says what's wrong with it
  }
}

interface Draft {
  name: string
  startUrl: string
  browser: BrowserKind
  /** The screen size or device the test runs at; null for the browser window's own size. */
  screen: ScreenSize | null
  noConsoleErrors: boolean
  /** Name of the saved state the test starts from; empty for none. */
  startState: string
  /** Rows of a CSV file the test replays once per row of; null for none. */
  data: TestData | null
  /** Rows keep their key when moved, so inputs keep focus. */
  rows: { key: number; step: TestStep }[]
  /** Responses a replay serves in place of the site's, as typed. */
  mocks: MockDraft[]
}

/** Edits a saved test: its name, start URL, browser, screen, the state it starts from, its steps and its mocked responses. */
export function TestEditor(props: {
  test: TestCase
  /** Names of the variables of the test's suite, which typed text and checks can use as `{{name}}`. */
  variables: string[]
  /** For naming the environments a saved state is kept for. */
  suites: TestSuite[]
  /** Every set of shared steps, to show the ones the test uses and add others. */
  shared: SharedSteps[]
  /** Reloads the shared steps, after some are saved from this test's steps. */
  onSharedChange: () => Promise<unknown>
  onClose: () => void
  onSaved: (t: TestCase) => Promise<void>
  /** Reports unsaved changes, and a save under way, so navigation can ask or wait. */
  onState: (s: { dirty: boolean; saving: boolean }) => void
}) {
  const { test, variables, shared, onClose, onSaved, onState } = props
  // Every edit goes on an undo history, which lasts until the editor closes (on save, too).
  const [history, setHistory] = useState(() =>
    startHistory<Draft>({
      name: test.name,
      startUrl: test.startUrl,
      browser: test.browser,
      screen: savedScreen(test),
      noConsoleErrors: !!test.noConsoleErrors,
      startState: test.startState ?? '',
      data: test.data ?? null,
      rows: test.steps.map((step, key) => ({ key, step })),
      mocks: savedDrafts(test)
    })
  )
  const { name, startUrl, browser, screen, noConsoleErrors, startState, data, rows, mocks } = history.present
  /** The saved mocks as the editor shows them, to tell whether they changed. */
  const [savedMocks] = useState(() => draftsKey(savedDrafts(test)))
  // Kept between renders: bodies can be large, and the editor renders on each keystroke.
  const mocksKey = useMemo(() => draftsKey(mocks), [mocks])
  /** Applies an edit. Edits in a row with the same `group` (typing into one field) undo together. */
  const change = (fn: (d: Draft) => Draft, group?: string): void => setHistory((h) => record(h, fn(h.present), group))
  const section = useRef<HTMLElement>(null)
  const states = useSavedStates()
  const steps = rows.map((r) => r.step)
  const tabs = usesTabs(typedSteps(steps, shared))
  /** Steps being saved as shared steps, by row index, and the name for them. */
  const [sharing, setSharing] = useState<{ name: string; from: number; to: number } | null>(null)
  const [saving, setSaving] = useState(false)
  /** Files being copied for upload steps; saving waits for them, or the edit would save without them and drop the copies. */
  const [copying, setCopying] = useState(0)
  const [error, setError] = useState('')
  const edit: TestEdit = { name, startUrl, browser, screen, steps, noConsoleErrors, startState, ...(data ? { data } : {}) }
  const dirty =
    JSON.stringify(edit) !==
    JSON.stringify({
      name: test.name,
      startUrl: test.startUrl,
      browser: test.browser,
      screen: savedScreen(test),
      steps: test.steps,
      noConsoleErrors: !!test.noConsoleErrors,
      startState: test.startState ?? '',
      ...(test.data ? { data: test.data } : {})
    }) || mocksKey !== savedMocks
  useEffect(() => {
    onState({ dirty, saving: saving || copying > 0 })
  }, [dirty, saving, copying, onState])

  /**
   * For each typed text, check and database check, the names it uses that are neither suite variables, columns of
   * the data, captured by an earlier step, nor generated; `random` lists `{{random.…}}` names Retora doesn't generate.
   */
  const captured = new Set<string>([...variables, ...(data?.columns ?? [])])
  const unknownIn = (s: Step): string[] => {
    if (s.type === 'capture') captured.add(s.name)
    return namesUsed(s, test.capture.database?.kind).filter((n) => !captured.has(n) && !generatedKind(n))
  }
  const unknown = steps.map((s) => {
    // Shared steps run in place: their names are checked here as this test gives them, and their captures count for later steps.
    const names = s.type === 'shared' ? [...new Set((shared.find((x) => x.id === s.sharedId)?.steps ?? []).flatMap(unknownIn))] : unknownIn(s)
    return { random: names.filter(isUnknownRandom), uncaptured: names.filter((n) => !isUnknownRandom(n)) }
  })
  const uncaptured = unknown.map((u) => u.uncaptured)

  // Backup locators describe the element the recorded selector found; a new selector may mean another element.
  // By key, so a change that arrives late (files being copied) still goes to its step if the steps moved, and none if it went.
  const update = (key: number, patch: Partial<Step>): void =>
    change(
      (d) =>
        d.rows.some((r) => r.key === key)
          ? { ...d, rows: d.rows.map((r) => (r.key === key ? { ...r, step: { ...r.step, ...patch, ...('selector' in patch ? { fallbacks: undefined } : {}), ...('target' in patch ? { targetFallbacks: undefined } : {}) } as TestStep } : r)) }
          : d,
      // Picking a match, files or a dialog's answer, or drawing or removing an ignored region, is one edit; typing into a
      // field is one edit until something else changes.
      'match' in patch || 'files' in patch || 'accept' in patch || 'ignore' in patch ? undefined : `${key}:${Object.keys(patch).join()}`
    )
  const move = (i: number, by: -1 | 1): void =>
    change((d) => {
      const next = [...d.rows]
      ;[next[i], next[i + by]] = [next[i + by], next[i]]
      return { ...d, rows: next }
    })
  const remove = (i: number): void => change((d) => ({ ...d, rows: d.rows.filter((_, j) => j !== i) }))
  /** A key no row has, for a row added. */
  const newKey = (d: Draft): number => Math.max(-1, ...d.rows.map((r) => r.key)) + 1
  const addShared = (sharedId: string): void =>
    change((d) => ({ ...d, rows: [...d.rows, { key: newKey(d), step: { type: 'shared', sharedId, at: 0 } }] }))
  /** Saves the picked steps as shared steps, and uses them in their place. The test itself is saved with Save changes. */
  const saveShared = async (): Promise<void> => {
    const { name: sharedName, from, to } = sharing!
    const picked = steps.slice(from, to + 1)
    if (picked.some((s) => s.type === 'shared')) throw new Error('Pick steps that don’t already run shared steps.')
    const created = await api.invoke<SharedSteps>('shared:save', { name: sharedName, steps: picked })
    await props.onSharedChange()
    change((d) => ({
      ...d,
      rows: [...d.rows.slice(0, from), { key: newKey(d), step: { type: 'shared', sharedId: created.id, at: picked[0].at } }, ...d.rows.slice(to + 1)]
    }))
    setSharing(null)
  }
  const stepNumbers = (from: number): number[] => rows.slice(from).map((_, i) => from + i)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const action = historyKey(e, mac)
      const el = section.current
      // Only while the editor is on screen, and not from a dialog or menu over it.
      if (!action || e.defaultPrevented || e.isComposing || !el?.checkVisibility()) return
      if (e.target !== document.body && !el.contains(e.target as Node)) return
      e.preventDefault() // the history covers text fields too, so skip their own undo
      if (!saving) setHistory(action === 'undo' ? undo : redo)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [saving])

  const save = async (): Promise<void> => {
    if (copying > 0) return
    setSaving(true)
    setError('')
    try {
      await onSaved(await api.invoke<TestCase>('tests:update', test.id, { ...edit, mocks: fromDrafts(mocks) }))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section ref={section} aria-labelledby="edit-title" className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      <form className="flex flex-col gap-5" onBlur={() => setHistory(endGroup)} onSubmit={(e) => (e.preventDefault(), void save())}>
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <Button type="button" variant="ghost" size="xs" className="-ml-2 mb-1 text-muted-foreground" disabled={saving || copying > 0} onClick={onClose}>
              <ArrowLeft />
              Back to tests
            </Button>
            <h1 id="edit-title" className="text-xl font-bold tracking-tight">
              Edit test
            </h1>
            <p className="mt-1 text-muted-foreground">Change what the test does on replay. To add actions, record a new run.</p>
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Undo"
              aria-keyshortcuts={mac ? 'Meta+Z' : 'Control+Z'}
              title={`Undo (${mac ? '⌘Z' : 'Ctrl+Z'})`}
              disabled={saving || history.past.length === 0}
              onClick={() => setHistory(undo)}
            >
              <Undo2 />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Redo"
              aria-keyshortcuts={mac ? 'Meta+Shift+Z' : 'Control+Y Control+Shift+Z'}
              title={`Redo (${mac ? '⇧⌘Z' : 'Ctrl+Y'})`}
              disabled={saving || history.future.length === 0}
              onClick={() => setHistory(redo)}
            >
              <Redo2 />
            </Button>
            <Button type="button" variant="outline" disabled={saving || copying > 0} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || copying > 0}>
              {saving ? 'Saving…' : copying > 0 ? 'Copying files…' : 'Save changes'}
            </Button>
          </div>
        </header>
        <ErrorText>{error}</ErrorText>
        <div className="grid gap-4 rounded-xl border bg-card p-4 shadow-xs @3xl:grid-cols-[1fr_1.4fr_auto]">
          <Field label="Test name">
            <Input required value={name} onChange={(e) => change((d) => ({ ...d, name: e.target.value }), 'name')} />
          </Field>
          <Field label="Start URL">
            <Input required className="font-mono text-[13px]" value={startUrl} onChange={(e) => change((d) => ({ ...d, startUrl: e.target.value }), 'startUrl')} />
          </Field>
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold">Browser</span>
            <BrowserPicker value={browser} onChange={(b) => change((d) => ({ ...d, browser: b }))} />
          </div>
          <div className="@3xl:col-span-3">
            {/* Typing a custom width or height undoes as one edit, as typing into a text field does. */}
            <ScreenPicker value={screen ?? undefined} onChange={(s, typing) => change((d) => ({ ...d, screen: s ?? null }), typing && `screen-${typing}`)} />
          </div>
          <Field
            label="Start from"
            htmlFor="edit-state"
            className="max-w-md @3xl:col-span-3"
            hint="Replay loads the state saved for the site it runs on, before the first step."
          >
            <StatePicker id="edit-state" states={states} suites={props.suites} value={startState} disabled={saving} onChange={(v) => change((d) => ({ ...d, startState: v }))} />
          </Field>
          <DataPicker data={data} disabled={saving} onChange={(d) => change((x) => ({ ...x, data: d }))} />
          <Label className="font-normal @3xl:col-span-3">
            <Checkbox checked={noConsoleErrors} onCheckedChange={(c) => change((d) => ({ ...d, noConsoleErrors: c === true }))} />
            Fail if the page logs a console error or throws an uncaught exception
          </Label>
        </div>
        <Panel
          title={
            <>
              Steps <span className="font-medium text-muted-foreground">({rows.length})</span>
            </>
          }
          aside={`Typed text and checks can use ${variables.length ? 'suite variables, ' : ''}${data ? 'the data’s columns, ' : ''}earlier captures and generated values (${GENERATED_NAMES.map((n) => `{{${n}}}`).join(', ')}) as {{name}}. Checks come after the captures they use.`}
        >
          <ol className="steps">
            {rows.map(({ key, step: s }, i) => (
              <li key={key} role="group" aria-label={`Step ${i + 1}`} className="flex items-start gap-3 border-t px-4 py-3 first:border-t-0">
                <span className="w-5 shrink-0 pt-1.5 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                <span className="flex flex-col items-center gap-1 pt-1">
                  <StepTag step={s} />
                  {tabs && s.type !== 'shared' && runsInTab(s) && <span className="text-[11px] text-muted-foreground">Tab {(s.tab ?? 0) + 1}</span>}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  {s.type === 'shared' ? (
                    <SharedSummary shared={shared.find((x) => x.id === s.sharedId)} tabs={tabs} />
                  ) : (
                    <StepFields first={i === 0} testId={test.id} step={s} onChange={(p) => update(key, p)} onCopying={(by) => setCopying((n) => n + by)} />
                  )}
                  {uncaptured[i].length > 0 && (
                    <p className="text-[12.5px] text-destructive" role="status">
                      {uncaptured[i].map((n) => `{{${n}}}`).join(', ')}{' '}
                      {uncaptured[i].length === 1
                        ? `isn’t a suite variable${data ? ' or a column of the data' : ''}, and no earlier step captures it`
                        : `aren’t suite variables${data ? ' or columns of the data' : ''}, and no earlier step captures them`}
                      .
                      {s.type === 'fill' && ` To type it as it is, write \\{{${uncaptured[i][0]}}}.`}
                      {s.type === 'shared' && ' The shared steps use it; move this step after a step that captures it.'}
                    </p>
                  )}
                  {unknown[i].random.length > 0 && (
                    <p className="text-[12.5px] text-destructive" role="status">
                      {unknownRandomText(unknown[i].random)}
                      {s.type === 'fill' && ` To type it as it is, write \\{{${unknown[i].random[0]}}}.`}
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
                      onClick={() => remove(i)}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-center gap-2 border-t bg-muted px-4 py-3">
            {shared.length > 0 && (
              <Select value="" onValueChange={addShared}>
                <SelectTrigger size="sm" className="w-60 bg-card" aria-label="Add shared steps">
                  <SelectValue placeholder="Add shared steps…" />
                </SelectTrigger>
                <SelectContent>
                  {shared.map((x) => (
                    <SelectItem key={x.id} value={x.id}>
                      {x.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || rows.length < 2}
              onClick={() => setSharing({ name: '', from: 1, to: rows.length - 1 })}
            >
              Save steps as shared…
            </Button>
          </div>
        </Panel>
        <MocksEditor drafts={mocks} disabled={saving} onChange={(fn, group) => change((d) => ({ ...d, mocks: fn(d.mocks) }), group)} />
      </form>
      <FormDialog
        open={sharing !== null}
        onOpenChange={(o) => !o && setSharing(null)}
        title="Save steps as shared"
        description="Other tests can then run them too. Tests run the shared steps as they are when they run, so a change to them applies to every test that uses them. They’re saved now; this test runs them in place of the steps you pick once you save it."
        submit="Save shared steps"
        canSubmit={!!sharing?.name.trim()}
        onSubmit={saveShared}
      >
        <Field label="Name">
          <Input autoFocus required value={sharing?.name ?? ''} onChange={(e) => setSharing({ ...sharing!, name: e.target.value })} placeholder="Log in" />
        </Field>
        <div className="flex gap-3">
          <StepNumberSelect
            label="From step"
            value={sharing?.from ?? 1}
            options={stepNumbers(1)}
            onChange={(from) => setSharing({ ...sharing!, from, to: Math.max(from, sharing!.to) })}
          />
          <StepNumberSelect label="To step" value={sharing?.to ?? 1} options={stepNumbers(sharing?.from ?? 1)} onChange={(to) => setSharing({ ...sharing!, to })} />
        </div>
        <p className="text-xs text-muted-foreground">They can’t include steps that upload files, screenshot checks, or steps that already run shared steps.</p>
      </FormDialog>
    </section>
  )
}

function StepNumberSelect(props: { label: string; value: number; options: number[]; onChange: (index: number) => void }) {
  const id = useId()
  return (
    <Field label={props.label} htmlFor={id} className="flex-1">
      <Select value={String(props.value)} onValueChange={(v) => props.onChange(Number(v))}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {props.options.map((i) => (
            <SelectItem key={i} value={String(i)}>
              {i + 1}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

/** Shared steps a test runs: their name and what they do. They're changed on the Shared steps tab. */
function SharedSummary({ shared, tabs }: { shared: SharedSteps | undefined; tabs: boolean }) {
  if (!shared) return <span className="pt-1 text-destructive">These shared steps can’t be found: they were deleted, or their file can’t be read. If they were deleted, remove this step.</span>
  return (
    <div className="flex flex-col gap-1 pt-1">
      <span className="font-semibold">Runs the shared steps “{shared.name}”</span>
      <ol className="list-decimal pl-5 text-[12.5px] text-muted-foreground">
        {shared.steps.map((x, j) => (
          <li key={j} className="break-all">
            {describeStep(x, tabs)}
          </li>
        ))}
      </ol>
      <span className="text-xs text-muted-foreground">Change them on the Shared steps tab; a change applies to every test that runs them.</span>
    </div>
  )
}

/** Seconds, such as 30 or 2.5. */
const WAIT_PATTERN = '[0-9]*\\.?[0-9]+'

/** A wait typed in seconds, in ms; undefined when empty, null when it isn't a number of seconds. */
function parseWait(text: string): number | undefined | null {
  if (text === '') return undefined
  return new RegExp(`^(?:${WAIT_PATTERN})$`).test(text) ? Math.round(Number(text) * 1000) : null
}

const waitText = (ms: number | undefined): string => (ms === undefined ? '' : String(ms / 1000))

/** How long the step waits on replay, in seconds; empty for the default, which shows as the placeholder. */
function WaitField({ step, onChange }: { step: Step; onChange: (waitMs: number | undefined) => void }) {
  // The text is kept as typed ("2." on the way to "2.5"); the step gets it once it's a number of seconds.
  const [text, setText] = useState(() => waitText(step.waitMs))
  const [shown, setShown] = useState(step.waitMs)
  // Undo or redo changed the wait: show it, unless the text already says it.
  if (shown !== step.waitMs) {
    setShown(step.waitMs)
    if (parseWait(text) !== step.waitMs) setText(waitText(step.waitMs))
  }
  const fallback = stepWaitMs({ ...step, waitMs: undefined }) / 1000
  return (
    <Field label="Wait (seconds)" className="w-28 min-w-28! flex-none">
      <Input
        inputMode="decimal"
        pattern={WAIT_PATTERN}
        title={`Seconds, such as 30. Leave empty to wait the default ${fallback} seconds.`}
        placeholder={String(fallback)}
        className="tabular-nums"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const ms = parseWait(e.target.value)
          if (ms !== null) onChange(ms)
        }}
      />
    </Field>
  )
}

const DIALOG_LABEL = { alert: 'Alert', confirm: 'Confirm', prompt: 'Prompt' } as const

/** The editable fields of one step. The first step opens the start URL, so only its wait can change. */
export function StepFields({
  first,
  testId,
  step,
  onChange,
  onCopying
}: {
  first: boolean
  testId: string
  step: Step
  onChange: (patch: Partial<Step>) => void
  /** Told +1 when files start being copied for an upload step, -1 when that's done. */
  onCopying: (by: 1 | -1) => void
}) {
  const matchId = useId()
  const answerId = useId()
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
  const wait = <WaitField step={step} onChange={(waitMs) => onChange({ waitMs })} />
  const row = (children: ReactNode) => (
    <div className="flex flex-wrap items-end gap-3 [&>*]:min-w-48">
      {children}
      {wait}
    </div>
  )
  const selectorLabel =
    'selector' in step
      ? (step.type === 'check' || step.type === 'screenshot') && step.selector === PAGE
        ? 'Selector (body is the whole page)'
        : step.type === 'check' && step.selector === PAGE_URL
          ? 'Selector (@url is the page’s URL)'
          : (step.type === 'click' || step.type === 'hover') && step.text
            ? `Selector (“${step.text}”)`
            : 'Selector'
      : ''
  // The iframe stays as recorded; the selector is looked for inside it.
  const selector =
    'selector' in step ? field(step.frame?.length ? `${selectorLabel} in iframe ${frameName(step.frame)}` : selectorLabel, step.selector, 'selector') : null
  if (first) {
    return row(<span className="flex-1 pb-2 text-muted-foreground">Opens the start URL.</span>)
  }
  switch (step.type) {
    case 'navigate':
      return row(field('URL', step.url, 'url'))
    case 'click':
    case 'hover':
      return row(selector)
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
    case 'upload':
      return row(
        <>
          {selector}
          <UploadFiles testId={testId} files={step.files} multiple={step.multiple ?? step.files.length > 1} onChange={(files) => onChange({ files })} onCopying={onCopying} />
        </>
      )
    case 'drag':
      return row(
        <>
          {field(step.text ? `Drag (“${step.text}”)` : 'Drag', step.selector, 'selector')}
          {field(step.targetText ? `Onto (“${step.targetText}”)` : 'Onto', step.target, 'target')}
        </>
      )
    case 'scroll':
      return row(
        <>
          {selector}
          {field('Across (px)', String(step.x), 'x', { type: 'number' })}
          {field('Down (px)', String(step.y), 'y', { type: 'number' })}
        </>
      )
    case 'capture':
      return row(
        <>
          {field('Captured name', step.name, 'name')}
          {selector}
        </>
      )
    case 'check': {
      const state = isStateMatch(step.match)
      const setMatch = (v: CheckMatch): void => {
        if (!isStateMatch(v)) return onChange({ match: v, ...(state ? { expected: '' } : {}), attribute: undefined })
        const expected = v === 'count' ? (/^\d+$/.test(step.expected) ? step.expected : '1') : v === 'attribute' ? (step.match === 'attribute' ? step.expected : '') : ''
        onChange({ match: v, expected, attribute: v === 'attribute' ? (step.attribute ?? '') : undefined })
      }
      return row(
        <>
          {selector}
          <Field label="Check" htmlFor={matchId} className="flex-none">
            <Select value={step.match} onValueChange={(v) => setMatch(v as CheckMatch)}>
              <SelectTrigger id={matchId} className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="contains">Contains</SelectItem>
                <SelectItem value="equals">Is exactly</SelectItem>
                <SelectItem value="excludes">Doesn’t contain</SelectItem>
                {/* The URL has no state; its selector isn't an element's. */}
                {step.selector !== PAGE_URL && (
                  <>
                    <SelectItem value="visible">Is visible</SelectItem>
                    <SelectItem value="hidden">Is hidden or gone</SelectItem>
                    <SelectItem value="enabled">Is enabled</SelectItem>
                    <SelectItem value="disabled">Is disabled</SelectItem>
                    <SelectItem value="attribute">Attribute equals</SelectItem>
                    <SelectItem value="count">Number of elements</SelectItem>
                  </>
                )}
              </SelectContent>
            </Select>
          </Field>
          {!state && field(step.selector === PAGE_URL ? 'Expected URL' : 'Expected text', step.expected, 'expected')}
          {step.match === 'attribute' && (
            <>
              {field('Attribute', step.attribute ?? '', 'attribute')}
              {field('Value', step.expected, 'expected')}
            </>
          )}
          {step.match === 'count' && field('How many', step.expected, 'expected', { type: 'number' })}
        </>
      )
    }
    case 'screenshot':
      return (
        <div className="flex flex-col gap-3">
          {row(
            <>
              {selector}
              <ThresholdField threshold={step.threshold} onChange={(threshold) => onChange({ threshold })} />
            </>
          )}
          <IgnoredRegions testId={testId} step={step} onChange={(ignore) => onChange({ ignore: ignore.length ? ignore : undefined })} />
        </div>
      )
    case 'query':
      return (
        <div className="flex flex-col gap-3">
          <Field label="Query (read-only; its first value is checked)">
            <Textarea
              spellCheck={false}
              className="min-h-9 py-1.5 font-mono text-[12.5px]"
              rows={Math.min(6, step.query.split('\n').length)}
              value={step.query}
              onChange={(e) => onChange({ query: e.target.value })}
            />
          </Field>
          {row(
            <>
              <Field label="Match" htmlFor={matchId} className="flex-none">
                <Select value={step.match} onValueChange={(v) => onChange({ match: v as TextMatch })}>
                  <SelectTrigger id={matchId} className="w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="equals">Is exactly</SelectItem>
                    <SelectItem value="contains">Contains</SelectItem>
                    <SelectItem value="excludes">Doesn’t contain</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {field('Expected value', step.expected, 'expected')}
            </>
          )}
        </div>
      )
    case 'request':
      return (
        <div className="grid grid-cols-[110px_1fr_90px_auto] items-end gap-3">
          {field('Method', step.method, 'method')}
          {field('URL (* matches anything)', step.url, 'url')}
          <Field label="Status">
            <Input
              inputMode="numeric"
              className="font-mono text-[12.5px]"
              value={String(step.status)}
              // A number, as saved, so typing it back leaves no unsaved change; other text is kept for the save to reject.
              onChange={(e) => onChange({ status: (/^\d+$/.test(e.target.value) ? Number(e.target.value) : e.target.value) as number })}
            />
          </Field>
          {wait}
        </div>
      )
    case 'dialog':
      return row(
        <>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span className="text-[13px] font-semibold">{DIALOG_LABEL[step.dialog]}</span>
            <p className="py-1.5 break-words whitespace-pre-wrap">{step.message || 'No message'}</p>
          </div>
          {step.dialog !== 'alert' && (
            <Field label="Answer" htmlFor={answerId} className="flex-none">
              <Select
                value={step.accept ? 'accept' : 'dismiss'}
                onValueChange={(v) =>
                  // Cancel keeps a prompt's typed text for switching back to OK; saving drops it.
                  onChange(v === 'accept' ? { accept: true, ...(step.dialog === 'prompt' ? { text: step.text ?? '' } : {}) } : { accept: false })
                }
              >
                <SelectTrigger id={answerId} className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="accept">OK</SelectItem>
                  <SelectItem value="dismiss">Cancel</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          {step.dialog === 'prompt' && step.accept && field('Text typed into the prompt', step.text ?? '', 'text', { mono: false })}
        </>
      )
  }
}

/**
 * A screenshot check's threshold, saved as a share of pixels but shown and typed as a percentage. The field keeps what's
 * typed, say "0.0" on the way to "0.05"; text that isn't a percentage from 0 to 100 is kept for the save to reject.
 */
function ThresholdField({ threshold, onChange }: { threshold: number; onChange: (threshold: number) => void }) {
  const shown = (t: number | string): string => (typeof t === 'number' ? String(Math.round(t * 1e6) / 1e4) : String(t))
  const parse = (v: string): number | string => (/^(\d+\.?\d*|\.\d+)$/.test(v.trim()) && Number(v) <= 100 ? Number(v) / 100 : v)
  const [text, setText] = useState(() => shown(threshold))
  // Undo or redo sets another threshold: show it, unless it's what the typed text says.
  useEffect(() => {
    setText((typed) => (parse(typed) === threshold ? typed : shown(threshold)))
  }, [threshold])
  return (
    <Field label="Pixels allowed to differ (%)" className="flex-none">
      <Input
        inputMode="decimal"
        className="w-28 font-mono text-[12.5px]"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          onChange(parse(e.target.value) as number)
        }}
      />
    </Field>
  )
}

/** A screenshot check's baseline picture, with the regions it ignores drawn on it to change. */
function IgnoredRegions({ testId, step, onChange }: { testId: string; step: ShotStep; onChange: (ignore: ShotRegion[]) => void }) {
  type Picture = { image: string; width: number; height: number }
  /** The baseline as read, for the picture it's of; null when the test has none (yet); undefined while it's read. */
  const [picture, setPicture] = useState<{ of: string; picture: Picture | null } | undefined>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    api
      .invoke<Picture | null>('tests:baseline', { testId, baseline: step.baseline })
      .then((p) => live && setPicture({ of: step.baseline, picture: p }))
      .catch((err) => live && setError(errorText(err)))
    return () => {
      live = false
    }
  }, [testId, step.baseline])
  const label = <span className="text-[13px] font-semibold">Ignored regions</span>
  const shown = picture?.of === step.baseline ? picture.picture : undefined
  if (error || shown === null) {
    return (
      <div className="flex flex-col gap-1.5">
        {label}
        <p className="text-xs text-muted-foreground">
          {error || 'The baseline picture is missing, so no regions can be drawn on it.'}
          {step.ignore?.length ? ` The check ignores ${regionCount(step.ignore.length)}.` : ''}
        </p>
        <RegionList regions={step.ignore ?? []} onChange={onChange} />
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5">
      {label}
      {shown ? (
        <RegionEditor
          image={shown.image}
          width={shown.width}
          height={shown.height}
          alt={`Baseline picture of ${shotTarget(step.selector)}`}
          regions={step.ignore ?? []}
          onChange={onChange}
        />
      ) : (
        <>
          <p className="text-xs text-muted-foreground" role="status">
            Reading the baseline picture…
          </p>
          <RegionList regions={step.ignore ?? []} onChange={onChange} />
        </>
      )}
    </div>
  )
}

/** The files an upload step chooses, and a button to choose others. */
function UploadFiles({
  testId,
  files,
  multiple,
  onChange,
  onCopying
}: {
  testId: string
  files: UploadFile[]
  /** Whether the input takes several files. */
  multiple: boolean
  onChange: (files: UploadFile[]) => void
  onCopying: (by: 1 | -1) => void
}) {
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState('')
  const listId = useId()
  const choose = async (): Promise<void> => {
    setChoosing(true)
    setError('')
    onCopying(1)
    try {
      const chosen = await api.invoke<UploadFile[] | null>('tests:choose-upload', { testId, multiple })
      if (chosen) onChange(chosen)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setChoosing(false)
      onCopying(-1)
    }
  }
  return (
    <div className="flex flex-col gap-1.5">
      <span id={listId} className="text-[13px] font-semibold">
        {files.length === 1 ? 'File' : 'Files'}
      </span>
      <div className="flex flex-wrap items-center gap-3">
        <ul aria-labelledby={listId} className="flex min-w-0 flex-col gap-0.5">
          {files.map((f, i) => (
            <li key={i} className="font-mono text-[12.5px] [overflow-wrap:anywhere]">
              {f.name} <span className="font-sans text-muted-foreground">({formatBytes(f.size)})</span>
              {!f.sha256 && <span className="font-sans text-destructive"> · not kept with the test, choose it again</span>}
            </li>
          ))}
        </ul>
        <Button type="button" variant="outline" size="sm" disabled={choosing} onClick={() => void choose()}>
          {choosing ? 'Choosing…' : multiple ? 'Replace files…' : 'Replace file…'}
        </Button>
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  )
}

/** How many of the data's rows the editor shows. */
const PREVIEW_ROWS = 5

/**
 * The CSV file the test replays once per row of: attach, replace or remove it, with its first rows shown.
 * The rows are read now and kept with the test when it's saved; the file isn't read again.
 */
function DataPicker(props: { data: TestData | null; disabled: boolean; onChange: (d: TestData | null) => void }) {
  const { data, disabled, onChange } = props
  const labelId = useId()
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState('')
  const choose = async (): Promise<void> => {
    setChoosing(true)
    setError('')
    try {
      const chosen = await api.invoke<TestData | null>('tests:choose-data')
      if (chosen) onChange(chosen)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setChoosing(false)
    }
  }
  return (
    <div role="group" aria-labelledby={labelId} className="flex min-w-0 flex-col gap-1.5 @3xl:col-span-3">
      <span id={labelId} className="text-[13px] font-semibold">
        Data
      </span>
      {data ? (
        <>
          <p className="text-[13px]">
            <span className="font-mono [overflow-wrap:anywhere]">{data.file}</span> · {data.rows.length === 1 ? '1 row' : `${data.rows.length} rows`}. Replay runs once
            per row, with {data.columns.map((c) => `{{${c}}}`).join(', ')}.
          </p>
          <div className="max-w-full overflow-x-auto rounded-md border">
            <table aria-label={`Rows of ${data.file}`} className="w-full text-[12.5px]">
              <thead>
                <tr className="bg-muted/50 text-left">
                  <th className="px-2 py-1 font-medium text-muted-foreground">Row</th>
                  {data.columns.map((c) => (
                    <th key={c} className="px-2 py-1 font-mono font-medium">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.rows.slice(0, PREVIEW_ROWS).map((r, i) => (
                  <tr key={i} className="border-t">
                    <td className="px-2 py-1 text-muted-foreground tabular-nums">{i + 1}</td>
                    {r.map((v, j) => (
                      <td key={j} className="max-w-[24ch] truncate px-2 py-1 font-mono" title={v}>
                        {v}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.rows.length > PREVIEW_ROWS && <p className="text-xs text-muted-foreground">and {data.rows.length - PREVIEW_ROWS} more</p>}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          Attach a CSV file to replay the test once per row. Its first row names the columns; typed text and checks use each as {'{{column}}'}.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={disabled || choosing} onClick={() => void choose()}>
          {choosing ? 'Choosing…' : data ? 'Replace CSV…' : 'Attach CSV…'}
        </Button>
        {data && (
          <Button type="button" variant="ghost" size="sm" disabled={disabled || choosing} onClick={() => onChange(null)}>
            Remove data
          </Button>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  )
}
