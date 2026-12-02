import { useId, useRef, useState } from 'react'
import { DEVICES, MAX_SIDE, MIN_SIDE, screenLabel, WINDOW_SIZES } from '../../../shared/screens'
import type { BrowserKind, DbConfig, RecordStartRequest, ScreenSize, TestSuite } from '../../../shared/types'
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

const WINDOW = 'window'
const CUSTOM = 'custom'
const SAVED = 'saved'
const keyOf = (s: ScreenSize): string => (s.device ? `device:${s.device}` : `size:${s.width}x${s.height}`)
const PRESETS = [...DEVICES, ...WINDOW_SIZES]
/** The same fields with the same values, in whatever order. */
const sameScreen = (a: ScreenSize, b: ScreenSize): boolean => {
  const keys = Object.keys(a) as (keyof ScreenSize)[]
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
}
/** A preset the screen is exactly, so picking it again changes nothing. */
const presetOf = (s: ScreenSize): ScreenSize | undefined => PRESETS.find((p) => sameScreen(p, s))

/** Picks the screen size or device a test runs at; used when recording and when editing a test. */
export function ScreenPicker({
  value,
  onChange
}: {
  value: ScreenSize | undefined
  /** `typing`: the side typed into, for a custom size. */
  onChange: (s: ScreenSize | undefined, typing?: 'width' | 'height') => void
}) {
  const id = useId()
  /** Picked "Custom size…", so the size stays editable even while it matches a preset. */
  const [picked, setPicked] = useState(() => !!value && !value.device && !presetOf(value))
  // A value from outside (an undo in the editor) shows as what it is: a preset, or custom if no preset has it.
  // Worked out while rendering, so it never shows the old choice first.
  const emitted = useRef(value)
  const [seen, setSeen] = useState(value)
  if (value !== seen) {
    setSeen(value)
    if (value !== emitted.current) setPicked(!!value && !value.device && !presetOf(value))
  }
  const emit = (s: ScreenSize | undefined, typing?: 'width' | 'height'): void => {
    emitted.current = s
    onChange(s, typing)
  }
  // A size no preset has is custom however it came (saved, or an undo in the editor); a device never is.
  const custom = !!value && !value.device && (picked || !presetOf(value))
  const selected = !value ? WINDOW : custom ? CUSTOM : presetOf(value) ? keyOf(value) : SAVED
  const pick = (key: string): void => {
    setPicked(key === CUSTOM)
    if (key === WINDOW) emit(undefined)
    else if (key === CUSTOM) emit({ width: value?.width ?? 1280, height: value?.height ?? 800 })
    else if (key !== SAVED) emit(PRESETS.find((p) => keyOf(p) === key))
  }
  const side = (key: 'width' | 'height', label: string) => (
    <Field label={label} className="w-28 flex-none">
      <Input
        type="number"
        inputMode="numeric"
        min={MIN_SIDE}
        max={MAX_SIDE}
        className="bg-card tabular-nums"
        value={value?.[key] || ''}
        onChange={(e) => value && emit({ ...value, [key]: e.target.valueAsNumber || 0 }, key)}
      />
    </Field>
  )
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label="Screen" htmlFor={id} className="min-w-56 flex-1">
        <Select value={selected} onValueChange={pick}>
          <SelectTrigger id={id} className="w-full bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={WINDOW}>Browser window size</SelectItem>
            {DEVICES.map((d) => (
              <SelectItem key={keyOf(d)} value={keyOf(d)}>
                {screenLabel(d)}
              </SelectItem>
            ))}
            {WINDOW_SIZES.map((w) => (
              <SelectItem key={keyOf(w)} value={keyOf(w)}>
                {screenLabel(w)}
              </SelectItem>
            ))}
            {selected === SAVED && value && <SelectItem value={SAVED}>{screenLabel(value)}</SelectItem>}
            <SelectItem value={CUSTOM}>Custom size…</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {custom && (
        <>
          {side('width', 'Width (px)')}
          {side('height', 'Height (px)')}
        </>
      )}
    </div>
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
  const [screen, setScreen] = useState<ScreenSize | undefined>()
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
      await props.onStart({ name, ...(place ? { place } : {}), startUrl, browser, ...(screen ? { screen } : {}), capture: { network, database: useDb ? db : null }, ...(startState ? { startState } : {}) })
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
          <ScreenPicker value={screen} onChange={setScreen} />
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
