import { useCallback, useRef, useState, type ReactNode } from 'react'
import type { Step, TestSuite } from '../../../shared/types'
import { allPlaces, errorText, NO_SUITE, placePath, placeValueOf } from '@/lib/app'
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
  const labelClass = 'flex flex-col items-stretch gap-1.5 text-[13px] font-semibold'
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

/** Text with each `{{name}}` shown as a captured value. */
export function Tokens({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\{\{[^}]*\}\})/).map((part, i) =>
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
export function StepTag({ step }: { step: Step }) {
  const variant =
    step.type === 'capture'
      ? 'capture'
      : step.type === 'check'
        ? step.result
          ? step.result.ok
            ? 'success'
            : 'danger'
          : 'brand'
        : 'muted'
  return (
    <Badge variant={variant} className="tag w-[76px] justify-center rounded-md font-mono text-[10.5px] font-semibold tracking-wide uppercase">
      {step.type}
    </Badge>
  )
}

interface ConfirmOptions {
  title: string
  description?: string
  action: string
}

/** Asks before something destructive. Render `dialog` once; `confirm` resolves true if the user goes ahead. */
export function useConfirm(): [ReactNode, (o: ConfirmOptions) => Promise<boolean>] {
  const [open, setOpen] = useState<ConfirmOptions | null>(null)
  const resolve = useRef<(ok: boolean) => void>(() => {})
  const confirm = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((r) => {
        resolve.current = r
        setOpen(o)
      }),
    []
  )
  const close = (ok: boolean): void => {
    resolve.current(ok)
    setOpen(null)
  }
  const dialog = (
    <AlertDialog open={open !== null} onOpenChange={(o) => !o && close(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{open?.title}</AlertDialogTitle>
          {open?.description && <AlertDialogDescription>{open.description}</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={() => close(true)}>
            {open?.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
  return [dialog, confirm]
}

/** A small form in a dialog. `onSubmit` throws to show an error and keep the dialog open. */
export function FormDialog(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  submit: string
  canSubmit: boolean
  onSubmit: () => Promise<void>
  children: ReactNode
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <Dialog
      open={props.open}
      onOpenChange={(o) => {
        if (!o) setError('')
        props.onOpenChange(o)
      }}
    >
      <DialogContent className="sm:max-w-md">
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
            <Button type="button" variant="outline" onClick={() => props.onOpenChange(false)}>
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
