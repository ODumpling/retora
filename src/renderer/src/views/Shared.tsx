import { useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp } from 'lucide-react'
import { usesShared } from '../../../shared/sharedSteps'
import type { SharedSteps, Step, TestCase } from '../../../shared/types'
import { api, errorText, plural } from '@/lib/app'
import { ErrorText, Field, PageHead, StepTag, useConfirm } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Panel } from './Recording'
import { StepFields } from './TestEditor'

/** Lists shared steps, such as logging in, with the tests that run them; edits and deletes them. */
export function SharedView(props: {
  shared: SharedSteps[]
  /** Files of shared steps that can't be read, by path. */
  damaged: string[]
  tests: TestCase[]
  onChange: () => Promise<unknown>
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [confirmDialog, confirm] = useConfirm()
  const usersOf = (s: SharedSteps): TestCase[] => props.tests.filter((t) => usesShared(t.steps, s.id))
  const open = props.shared.find((s) => s.id === editing)

  if (open) {
    return (
      <SharedEditor
        key={open.id}
        shared={open}
        users={usersOf(open)}
        onClose={() => setEditing(null)}
        onSaved={async () => {
          setEditing(null)
          await props.onChange()
        }}
      />
    )
  }

  return (
    <section aria-labelledby="shared-title" className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      <PageHead
        title={<span id="shared-title">Shared steps</span>}
        sub="Steps saved once, such as logging in, for many tests to run. Tests refer to them, so a change here applies to every test that runs them. To make some, edit a test and pick Save steps as shared."
      />
      <ErrorText>{error}</ErrorText>
      {props.damaged.length > 0 && (
        <ErrorText>
          {props.damaged.length === 1 ? 'This file of shared steps is damaged' : 'These files of shared steps are damaged'} and can’t be read:{' '}
          {props.damaged.join(', ')}. Tests that run them can’t replay until {props.damaged.length === 1 ? 'it’s' : 'they’re'} fixed or restored from a backup.
        </ErrorText>
      )}
      {props.shared.length === 0 ? (
        <p className="text-muted-foreground">No shared steps yet.</p>
      ) : (
        <ul aria-label="Shared steps" className="list mt-1 overflow-hidden rounded-xl border bg-card shadow-xs">
          {props.shared.map((s) => {
            const users = usersOf(s)
            return (
              <li key={s.id} className="flex items-center gap-3 border-t px-4 py-3 first:border-t-0">
                <div className="min-w-0 flex-1">
                  <div className="title truncate font-semibold">{s.name}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {plural(s.steps.length, 'step')} · {users.length ? `Run by ${users.map((t) => t.name).join(', ')}` : 'No test runs them'}
                  </div>
                </div>
                <Button variant="ghost" size="sm" aria-label={`Edit ${s.name}`} onClick={() => setEditing(s.id)}>
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:bg-danger-soft hover:text-destructive"
                  aria-label={`Delete ${s.name}`}
                  onClick={async () => {
                    if (!(await confirm({ title: `Delete the shared steps “${s.name}”?`, action: 'Delete shared steps' }))) return
                    setError('')
                    try {
                      await api.invoke('shared:delete', s.id)
                    } catch (err) {
                      setError(errorText(err))
                    }
                    await props.onChange()
                  }}
                >
                  Delete…
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {confirmDialog}
    </section>
  )
}

/** Edits shared steps: their name and steps. Saving changes every test that runs them. */
function SharedEditor(props: { shared: SharedSteps; users: TestCase[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const { shared, users } = props
  const [name, setName] = useState(shared.name)
  /** Rows keep their key when moved, so inputs keep focus. */
  const [rows, setRows] = useState(() => shared.steps.map((step, key) => ({ key, step })))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [confirmDialog, confirm] = useConfirm()
  const steps = rows.map((r) => r.step)
  const dirty = name !== shared.name || JSON.stringify(steps) !== JSON.stringify(shared.steps)

  const update = (key: number, patch: Partial<Step>): void =>
    setRows((prev) =>
      prev.map((r) =>
        r.key === key
          ? { ...r, step: { ...r.step, ...patch, ...('selector' in patch ? { fallbacks: undefined } : {}), ...('target' in patch ? { targetFallbacks: undefined } : {}) } as Step }
          : r
      )
    )
  const move = (i: number, by: -1 | 1): void =>
    setRows((prev) => {
      const next = [...prev]
      ;[next[i], next[i + by]] = [next[i + by], next[i]]
      return next
    })
  const close = async (): Promise<void> => {
    if (dirty && !(await confirm({ title: 'Discard your changes to these shared steps?', action: 'Discard changes' }))) return
    props.onClose()
  }
  const save = async (): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      await api.invoke('shared:save', { id: shared.id, name, steps })
      await props.onSaved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section aria-labelledby="edit-shared-title" className="mx-auto max-w-[1040px] px-7 pt-7 pb-12">
      <form className="flex flex-col gap-5" onSubmit={(e) => (e.preventDefault(), void save())}>
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <Button type="button" variant="ghost" size="xs" className="-ml-2 mb-1 text-muted-foreground" disabled={saving} onClick={close}>
              <ArrowLeft />
              Back to shared steps
            </Button>
            <h1 id="edit-shared-title" className="text-xl font-bold tracking-tight">
              Edit shared steps
            </h1>
            <p className="mt-1 text-muted-foreground">
              {users.length
                ? `Changes apply to ${users.length === 1 ? 'the test' : `all ${users.length} tests`} that run${users.length === 1 ? 's' : ''} them: ${users.map((t) => t.name).join(', ')}. A change to the steps clears those tests’ past replays, as they ran the old steps.`
                : 'No test runs them yet.'}
            </p>
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={saving} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        </header>
        <ErrorText>{error}</ErrorText>
        <div className="rounded-xl border bg-card p-4 shadow-xs">
          <Field label="Name">
            <Input required value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
        <Panel
          title={
            <>
              Steps <span className="font-medium text-muted-foreground">({rows.length})</span>
            </>
          }
          aside="Typed text and checks can use {{name}}s each test that runs them gives: its suite’s variables, its data’s columns, and values captured before them."
        >
          <ol className="steps">
            {rows.map(({ key, step: s }, i) => (
              <li key={key} role="group" aria-label={`Step ${i + 1}`} className="flex items-start gap-3 border-t px-4 py-3 first:border-t-0">
                <span className="w-5 shrink-0 pt-1.5 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                <span className="pt-1">
                  <StepTag step={s} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <StepFields first={false} testId="" step={s} onChange={(p) => update(key, p)} onCopying={() => undefined} />
                </div>
                <div className="flex items-center gap-1 pt-5">
                  <Button type="button" variant="outline" size="icon-sm" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                    <ArrowUp />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label={`Move step ${i + 1} down`}
                    disabled={i === rows.length - 1}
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
                    disabled={rows.length === 1}
                    onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            ))}
          </ol>
        </Panel>
      </form>
      {confirmDialog}
    </section>
  )
}
