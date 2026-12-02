import { useRef, useState, type PointerEvent } from 'react'
import { X } from 'lucide-react'
import { clipRegion, MAX_REGIONS, regionCount } from '../../../shared/screenshots'
import type { ShotRegion } from '../../../shared/types'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

/** How far (CSS px) a drag must go before it draws a region, so a click on the picture doesn't. */
const MIN_DRAG = 3
/** Small pictures are shown at twice their size, to draw on precisely; a tall one scrolls rather than shrinks. */
const SMALL = 160

/**
 * A screenshot check's baseline picture, to draw the regions the check ignores on: dragging across the picture adds
 * one. Regions are in the picture's pixels, kept inside it, and listed below it, each with a button to remove it.
 */
export function RegionEditor({
  image,
  width,
  height,
  alt,
  regions,
  onChange,
  disabled = false,
  className
}: {
  /** Base64 PNG. */
  image: string
  width: number
  height: number
  alt: string
  regions: ShotRegion[]
  onChange: (regions: ShotRegion[]) => void
  disabled?: boolean
  className?: string
}) {
  const picture = useRef<HTMLImageElement>(null)
  /** The region being drawn: where the drag started and where the pointer is, in the picture's pixels and on screen. */
  const [draft, setDraft] = useState<{ from: Point; to: Point; start: { x: number; y: number }; moved: boolean } | null>(null)
  const zoom = width < SMALL && height < SMALL ? 2 : 1
  const full = regions.length >= MAX_REGIONS

  /** The picture pixel under the pointer, kept inside the picture. */
  const at = (e: PointerEvent): Point => {
    const r = picture.current!.getBoundingClientRect()
    const clamp = (v: number, max: number): number => Math.min(max, Math.max(0, Math.round(v)))
    return { x: clamp(((e.clientX - r.left) / r.width) * width, width), y: clamp(((e.clientY - r.top) / r.height) * height, height) }
  }
  const rectOf = (a: Point, b: Point): ShotRegion => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) })
  const drawn = draft?.moved ? rectOf(draft.from, draft.to) : undefined
  const pct = (v: number, of: number): string => `${(v / of) * 100}%`
  const place = (r: ShotRegion) => ({ left: pct(r.x, width), top: pct(r.y, height), width: pct(r.width, width), height: pct(r.height, height) })

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <div className="max-h-96 max-w-full self-start overflow-auto rounded border bg-card">
        <div
          className={cn('relative w-fit max-w-full overflow-hidden select-none', !disabled && !full && 'cursor-crosshair touch-none')}
          onPointerDown={(e) => {
            if (disabled || full || e.button !== 0) return
            e.preventDefault()
            e.currentTarget.setPointerCapture(e.pointerId)
            const p = at(e)
            setDraft({ from: p, to: p, start: { x: e.clientX, y: e.clientY }, moved: false })
          }}
          onPointerMove={(e) => {
            if (!draft) return
            const moved = draft.moved || Math.hypot(e.clientX - draft.start.x, e.clientY - draft.start.y) >= MIN_DRAG
            setDraft({ ...draft, to: at(e), moved })
          }}
          onPointerUp={(e) => {
            if (!draft) return
            setDraft(null)
            // Where the pointer let go, which a last move may not have reported.
            if (!draft.moved && Math.hypot(e.clientX - draft.start.x, e.clientY - draft.start.y) < MIN_DRAG) return
            const r = clipRegion(rectOf(draft.from, at(e)), { width, height })
            if (r) onChange([...regions, r])
          }}
          onPointerCancel={() => setDraft(null)}
          onLostPointerCapture={() => setDraft(null)}
        >
          <img
            ref={picture}
            src={`data:image/png;base64,${image}`}
            alt={alt}
            draggable={false}
            className="block h-auto max-w-full"
            // Sized before it loads, so it can be drawn on straight away.
            style={{ width: width * zoom, aspectRatio: `${width} / ${height}` }}
          />
          {regions.map((region, i) => {
            // As far as it's on the picture: one drawn on a larger baseline may reach past this one.
            const r = clipRegion(region, { width, height })
            return (
              r && (
                <span key={i} className="shot-region pointer-events-none absolute" style={place(r)} aria-hidden="true">
                  <span className="absolute top-0 left-0 bg-[#2563eb] px-1 font-mono text-[10px] leading-4 text-white">{i + 1}</span>
                </span>
              )
            )
          })}
          {drawn && <span className="shot-region pointer-events-none absolute" style={place(drawn)} aria-hidden="true" />}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {full
          ? `${regionCount(MAX_REGIONS)} is the most a check can ignore.`
          : disabled
            ? 'Regions drawn on the picture are left out of the comparison.'
            : 'Drag across the picture to ignore a part of it, such as a date or an ad that changes on every run.'}
      </p>
      <RegionList regions={regions} onChange={onChange} disabled={disabled} />
    </div>
  )
}

/** The regions a screenshot check ignores, as text, each with a button to stop ignoring it. */
export function RegionList({ regions, onChange, disabled = false }: { regions: ShotRegion[]; onChange: (regions: ShotRegion[]) => void; disabled?: boolean }) {
  if (!regions.length) return null
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Ignored regions">
      {regions.map((r, i) => (
        <li key={i} className="flex items-center gap-1 rounded-md border border-[#2563eb]/40 bg-card py-0.5 pr-0.5 pl-2 font-mono text-xs">
          <span>
            {i + 1}: {r.width}×{r.height} at {r.x}, {r.y}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
            aria-label={`Stop ignoring region ${i + 1}`}
            title="Stop ignoring this region"
            onClick={() => onChange(regions.filter((_, k) => k !== i))}
          >
            <X />
          </Button>
        </li>
      ))}
    </ul>
  )
}

interface Point {
  x: number
  y: number
}
