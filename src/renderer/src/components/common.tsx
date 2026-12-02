import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { isCriterion } from '../../../shared/requests'
import type { SavedStateSummary, TestStep, TestSuite } from '../../../shared/types'
import { allPlaces, api, errorText, NO_SUITE, placePath, placeValueOf } from '@/lib/app'
import { cn } from '@/lib/utils'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/**
 * A label and its control, with an optional hint below. The label wraps the control unless `htmlFor` names it;
 * a control with text of its own, like a select, needs `htmlFor` so its text stays out of the label.
 */
export function Field(props: { label: ReactNode; htmlFor?: string; hint?: ReactNode; className?: string; children: ReactNode }) {
  // Controls inside the label keep a normal weight.
  const labelClass = 'flex flex-col items-stretch gap-1.5 text-[13px] font-semibold [&_input,&_textarea,&_button]:font-normal'
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', props.className)}>
      {props.htmlFor ? (
        <>
          <Label htmlFor={props.htmlFor} className={labelClass}>
            {props.label}
          </Label>
          {props.children}
        </>
      ) : (
        <Label className={labelClass}>
          {props.label}
          {props.children}
        </Label>
      )}
      {props.hint && <p className="text-xs text-muted-foreground">{props.hint}</p>}
    </div>
  )
}

export function ErrorText({ children }: { children: ReactNode }) {
  return children ? (
    <p className="error text-sm text-destructive" role="alert">
      {children}
    </p>
  ) : null
}

/** Picks a suite, or a group in one. */
export function PlaceSelect(props: { id?: string; label?: string; suites: TestSuite[]; value: string; disabled?: boolean; onChange: (value: string) => void }) {
  return (
    <Select value={props.value} disabled={props.disabled} onValueChange={props.onChange}>
      <SelectTrigger id={props.id} aria-label={props.label} className="w-full bg-card">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NO_SUITE}>No suite</SelectItem>
        {allPlaces(props.suites).map((p) => (
          <SelectItem key={placeValueOf(p)} value={placeValueOf(p)}>
            {placePath(p)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** The saved browser states, loaded each time `active` turns true. Empty until they arrive, or if they can't be read. */
export function useSavedStates(active = true): SavedStateSummary[] {
  const [states, setStates] = useState<SavedStateSummary[]>([])
  useEffect(() => {
    if (!active) return
    let live = true
    api.invoke<SavedStateSummary[]>('states:list').then((s) => live && setStates(s), () => undefined)
    return () => void (live = false)
  }, [active])
  return states
}

/**
 * Picks a saved state to start from, by name. Each name lists the sites it's saved for,
 * by environment name where a suite has one there.
 */
export function StatePicker(props: { id?: string; states: SavedStateSummary[]; suites: TestSuite[]; value: string; disabled?: boolean; onChange: (name: string) => void }) {
  const byName = new Map<string, { name: string; origins: string[] }>()
  for (const st of props.states) {
    const key = st.name.toLowerCase()
    const entry = byName.get(key) ?? { name: st.name, origins: [] }
    entry.origins.push(st.origin)
    byName.set(key, entry)
  }
  // A test can name a state that isn't saved (yet); keep it pickable.
  if (props.value && !byName.has(props.value.toLowerCase())) byName.set(props.value.toLowerCase(), { name: props.value, origins: [] })
  const originOf = (url: string): string | undefined => URL.parse(url)?.origin
  const siteName = (origin: string): string =>
    props.suites.flatMap((s) => s.environments ?? []).find((e) => originOf(e.baseUrl) === origin)?.name ?? origin.replace(/^https?:\/\//, '')
  const current = props.value ? byName.get(props.value.toLowerCase())?.name : undefined
  return (
    // Values are `state:` and a name, or `none` to start from an empty browser.
    <Select value={current ? `state:${current}` : 'none'} disabled={props.disabled} onValueChange={(v) => props.onChange(v.startsWith('state:') ? v.slice(6) : '')}>
      <SelectTrigger id={props.id} className="w-full bg-card">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="none">An empty browser</SelectItem>
        {[...byName.values()].map((e) => (
          <SelectItem key={e.name.toLowerCase()} value={`state:${e.name}`}>
            {e.name}
            <span className="text-muted-foreground">{e.origins.length ? `· ${[...new Set(e.origins.map(siteName))].join(', ')}` : '· not saved'}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** Text with each `{{name}}` shown as a variable or captured value; an escaped `\{{name}}` is plain text. */
export function Tokens({ text }: { text: string }) {
  return (
    <>
      {text.split(/((?<=(?:^|[^\\])(?:\\\\)*)\{\{[^}]*\}\})/).map((part, i) =>
        /^\{\{[^}]*\}\}$/.test(part) ? (
          <span key={i} className="rounded border border-capture-border bg-capture-soft px-1 font-semibold text-capture">
            {part}
          </span>
        ) : (
          part
        )
      )}
    </>
  )
}

/** The step's type, coloured by what it does and, for a check, how it went. */
export function StepTag({ step }: { step: TestStep }) {
  const variant =
    step.type === 'shared'
      ? 'outline'
      : step.type === 'capture'
      ? 'capture'
      : isCriterion(step)
        ? step.result
          ? step.result.ok
            ? 'success'
            : 'danger'
          : 'brand'
        : 'muted'
  return (
    <Badge variant={variant} className="tag w-[76px] justify-center rounded-md font-mono text-[10.5px] font-semibold tracking-wide uppercase">
      {step.type === 'screenshot' ? 'shot' : step.type}
    </Badge>
  )
}

interface ConfirmOptions {
  title: string
  description?: string
  action: string
  /** Where focus goes when the dialog closes, for one opened from a menu that has since closed. */
  returnFocus?: HTMLElement | null
}

/** Moves focus to `el` when a dialog closes, if it is still on the page; otherwise Radix's default applies. */
const focusBack = (el: HTMLElement | null | undefined) => (e: Event) => {
  if (!el?.isConnected) return
  e.preventDefault()
  el.focus()
}

/** Asks before something destructive. Render `dialog` once; `confirm` resolves true if the user goes ahead. */
export function useConfirm(): [ReactNode, (o: ConfirmOptions) => Promise<boolean>] {
  const [open, setOpen] = useState<ConfirmOptions | null>(null)
  const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(null)
  const resolve = useRef<(ok: boolean) => void>(() => {})
  const confirm = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((r) => {
        resolve.current(false) // a question still open is answered no
        resolve.current = r
        setReturnFocus(o.returnFocus ?? null)
        setOpen(o)
      }),
    []
  )
  const close = (ok: boolean): void => {
    resolve.current(ok)
    resolve.current = () => {}
    setOpen(null)
  }
  const dialog = (
    <AlertDialog open={open !== null} onOpenChange={(o) => !o && close(false)}>
      <AlertDialogContent onCloseAutoFocus={focusBack(returnFocus)}>
        <AlertDialogHeader>
          <AlertDialogTitle>{open?.title}</AlertDialogTitle>
          {open?.description && <AlertDialogDescription>{open.description}</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => close(true)}>
            {open?.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
  return [dialog, confirm]
}

/**
 * A small form in a dialog. `onSubmit` throws to show an error and keep the dialog open.
 * The dialog can't be dismissed while it's saving, so a late result never lands in a form opened after it.
 */
export function FormDialog(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  submit: string
  canSubmit: boolean
  onSubmit: () => Promise<void>
  /** Where focus goes when the dialog closes, for one opened from a menu that has since closed. */
  returnFocus?: HTMLElement | null
  children: ReactNode
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // A dialog closed by its owner, not by Cancel, opens again without the last error.
  useEffect(() => {
    if (!props.open) setError('')
  }, [props.open])
  const close = (): void => {
    if (busy) return
    setError('')
    props.onOpenChange(false)
  }
  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="bg-card sm:max-w-md" onCloseAutoFocus={focusBack(props.returnFocus)}>
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            try {
              await props.onSubmit()
            } catch (err) {
              setError(errorText(err))
            } finally {
              setBusy(false)
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.title}</DialogTitle>
            {props.description && <DialogDescription>{props.description}</DialogDescription>}
          </DialogHeader>
          {props.children}
          <ErrorText>{error}</ErrorText>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !props.canSubmit}>
              {props.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** A page's title row: heading and subtitle on the left, actions on the right. */
export function PageHead({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="mb-5 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-xl font-bold tracking-tight">{title}</h1>
        {sub && <p className="sub mt-1 text-muted-foreground">{sub}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  )
}
