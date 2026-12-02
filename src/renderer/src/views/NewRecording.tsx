import { useState } from 'react'
import type { BrowserKind, DbConfig, RecordStartRequest, TestSuite } from '../../../shared/types'
import { api, BROWSERS, errorText, NO_SUITE, placeFromValue } from '@/lib/app'
import { ErrorText, Field, PlaceSelect, StatePicker, useSavedStates } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { Scope } from './Tests'

/** Picks a browser; used when recording and when editing a test. */
export function BrowserPicker({ value, onChange }: { value: BrowserKind; onChange: (b: BrowserKind) => void }) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      aria-label="Browser"
      value={value}
      onValueChange={(v) => v && onChange(v as BrowserKind)}
      className="flex-wrap bg-card"
    >
      {BROWSERS.map((b) => (
        <ToggleGroupItem key={b.value} value={b.value} className="data-[state=on]:bg-brand-soft data-[state=on]:font-semibold data-[state=on]:text-primary">
          {b.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

export function NewRecordingDialog(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  suites: TestSuite[]
  /** The part of the Tests tab in view; new tests go there by default. */
  scope: Scope
  onStart: (req: RecordStartRequest) => Promise<void>
}) {
  const { suites } = props
  const [name, setName] = useState('')
  /** Encoded as in PlaceSelect; null until the user picks, to follow the Tests tab. */
  const [placeValue, setPlaceValue] = useState<string | null>(null)
  const [startUrl, setStartUrl] = useState('')
  const [browser, setBrowser] = useState<BrowserKind>('chrome')
  const [startState, setStartState] = useState('')
  const states = useSavedStates(props.open)
  const [network, setNetwork] = useState(true)
  const [useDb, setUseDb] = useState(false)
  const [db, setDb] = useState<DbConfig>({ kind: 'postgres', connectionString: '', queries: [] })
  const [dbStatus, setDbStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const fromScope =
    props.scope.kind === 'suite' ? props.scope.suiteId : props.scope.kind === 'group' ? `${props.scope.suiteId}/${props.scope.groupId}` : NO_SUITE
  const place = placeFromValue(suites, placeValue ?? fromScope)

  const start = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await props.onStart({ name, ...(place ? { place } : {}), startUrl, browser, capture: { network, database: useDb ? db : null }, ...(startState ? { startState } : {}) })
      setName('')
      setPlaceValue(null)
      setStartState('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  /** Closing forgets the picked suite, so the next recording follows the Tests tab again. */
  const close = (): void => {
    if (busy) return
    setPlaceValue(null)
    setError('')
    setDbStatus('')
    props.onOpenChange(false)
  }

  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="max-h-[calc(100%-2rem)] overflow-auto bg-card sm:max-w-lg">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void start()
          }}
        >
          <DialogHeader>
            <DialogTitle>New recording</DialogTitle>
            <DialogDescription>Record your actions, then mark the run passed or failed.</DialogDescription>
          </DialogHeader>
          <Field label="Test name">
            <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Add an egg to the basket" />
          </Field>
          <Field label="Suite" htmlFor="record-place" hint={suites.length === 0 ? 'To organise tests, create a suite in the sidebar.' : undefined}>
            <PlaceSelect id="record-place" suites={suites} value={place ? (place.groupId ? `${place.suiteId}/${place.groupId}` : place.suiteId) : NO_SUITE} disabled={busy} onChange={setPlaceValue} />
          </Field>
          <Field label="Start URL">
            <Input required className="font-mono text-[13px]" value={startUrl} onChange={(e) => setStartUrl(e.target.value)} placeholder="https://staging.example.com" />
          </Field>
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold">Browser</span>
            <BrowserPicker value={browser} onChange={setBrowser} />
          </div>
          <Field
            label="Start from"
            htmlFor="record-state"
            hint={states.length === 0 ? 'To start signed in, save the browser’s state while recording a sign-in.' : 'A saved state for the start URL’s site, such as signed in. The test starts from it on every replay.'}
          >
            <StatePicker id="record-state" states={states} suites={suites} value={startState} disabled={busy} onChange={setStartState} />
          </Field>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-[13px] font-semibold">Include in failure reports</legend>
            <Label className="font-normal">
              <Checkbox checked={network} onCheckedChange={(c) => setNetwork(c === true)} />
              Network requests (headers and bodies)
            </Label>
            <Label className="font-normal">
              <Checkbox checked={useDb} onCheckedChange={(c) => setUseDb(c === true)} />
              Database snapshot, and checks on what queries return
            </Label>
            {useDb && (
              <div className="mt-1 flex flex-col gap-3 rounded-lg border bg-muted p-3">
                <Field label="Database" htmlFor="record-db-kind">
                  <Select value={db.kind} onValueChange={(v) => setDb({ ...db, kind: v as DbConfig['kind'] })}>
                    <SelectTrigger id="record-db-kind" className="w-full bg-card">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="postgres">PostgreSQL</SelectItem>
                      <SelectItem value="mysql">MySQL</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Connection string">
                  <Input
                    className="bg-card font-mono text-[13px]"
                    value={db.connectionString}
                    onChange={(e) => setDb({ ...db, connectionString: e.target.value })}
                    placeholder={db.kind === 'postgres' ? 'postgres://user:pass@localhost:5432/app' : 'mysql://user:pass@localhost:3306/app'}
                  />
                </Field>
                <Field label="Queries, one per line (run read-only; use a read-only database user)">
                  <Textarea
                    rows={3}
                    className="bg-card font-mono text-[13px]"
                    value={db.queries.join('\n')}
                    onChange={(e) => setDb({ ...db, queries: e.target.value.split('\n') })}
                    placeholder="SELECT * FROM orders ORDER BY created_at DESC LIMIT 20"
                  />
                </Field>
                <div className="flex items-center gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      setDbStatus('Testing…')
                      try {
                        const r = await api.invoke<{ ok: boolean; error?: string }>('db:test', db)
                        setDbStatus(r.ok ? 'Connected.' : `Failed: ${r.error}`)
                      } catch (err) {
                        setDbStatus(`Failed: ${errorText(err)}`)
                      }
                    }}
                  >
                    Test connection
                  </Button>
                  <span className="text-muted-foreground" aria-live="polite">
                    {dbStatus}
                  </span>
                </div>
              </div>
            )}
          </fieldset>
          <ErrorText>{error}</ErrorText>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Opening browser…' : 'Start recording'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
