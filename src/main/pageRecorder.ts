import { locatorKit } from './locatorKit'
import { MAX_UPLOAD_BYTES } from '../shared/uploads'

/**
 * Runs inside each frame of the page under test, iframes included. It is serialised with toString(), so it
 * must not reference anything outside its own body; the locator kit is passed in.
 * Steps are sent as JSON through the `__retoraRecord` CDP binding, which tells Retora the frame they came from.
 */
export function pageRecorder(makeKit: typeof locatorKit, maxUploadBytes: number): void {
  const w = window as unknown as Record<string, unknown>
  // Marked on the document: a popup's first page can reuse the window of the blank page it opened on.
  const doc = document as unknown as Record<string, unknown>
  if (doc.__retoraInstalled) return
  doc.__retoraInstalled = true
  const kit = makeKit()

  /** Elements the pointer entered since the last action, and when; see revealedBy. */
  type Hover = { el: Element; raw: Element; at: number; point?: { x: number; y: number }; first?: boolean }
  let hovers: Hover[] = []
  const send = (step: Record<string, unknown>): void => {
    // Only hovers since the last action (a step, or picking an element to capture or check) can reveal the next click.
    // Typing and scrolling don't end them: a fill is sent when its field loses focus, which may be the mousedown of that
    // very click, and a scroll when another panel scrolls, which may be the menu. Nor does a link opened in a tab of the
    // user's own.
    if ((typeof step.type === 'string' && step.type !== 'fill' && step.type !== 'scroll') || 'pick' in step) hovers = []
    const binding = w.__retoraRecord as ((payload: string) => void) | undefined
    if (binding) binding(JSON.stringify(step))
  }

  /** The element's selector, and backups for when it stops matching. `content`: backups may use what it shows (not for captures and checks, whose text changes). */
  const locate = (el: Element, content = true): { selector: string; fallbacks?: unknown[] } => {
    const selector = kit.selectorFor(el)
    const fallbacks = kit.describe(el, selector, content)
    return fallbacks.length ? { selector, fallbacks } : { selector }
  }

  const rectOf = (el: Element): Record<string, number> | undefined => {
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return undefined
    const round = Math.round
    return { x: round(r.left), y: round(r.top), width: round(r.width), height: round(r.height), vw: innerWidth, vh: innerHeight }
  }

  const isTextField = (el: Element): el is HTMLInputElement | HTMLTextAreaElement => {
    if (el instanceof HTMLTextAreaElement) return true
    if (!(el instanceof HTMLInputElement)) return false
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(el.type)
  }

  // Typing is recorded as one fill per field, flushed before any other step.
  const pending = new Map<Element, string>()
  const typing = new Map<Element, { from: number; to: number }>()
  const now = (): number => Math.round(performance.timeOrigin + performance.now())
  const flushTyping = (): void => {
    pending.forEach((value, el) => {
      const secret = el instanceof HTMLInputElement && el.type === 'password'
      send({ type: 'fill', ...locate(el), value, ...(secret ? { secret: true } : {}), rect: rectOf(el), span: typing.get(el) })
    })
    pending.clear()
    typing.clear()
  }

  // Scrolling inside an element is recorded as one step per container with where it ended,
  // flushed before any other step. Scrolling the page itself isn't a step.
  /** Tells scrolled elements apart, so the recorder merges a scroll step only into one of the same element. */
  const docKey = Math.random().toString(36).slice(2)
  const scrollerKeys = new WeakMap<Element, string>()
  const scrollerKey = (el: Element): string => {
    let key = scrollerKeys.get(el)
    if (!key) scrollerKeys.set(el, (key = `${docKey}:${Math.random().toString(36).slice(2)}`))
    return key
  }
  /** `open`: a scroll of it now may still be the user's fling or smooth scroll going on. */
  type Scrolled = { el: Element; at: { selector: string; fallbacks?: unknown[] }; x: number; y: number; from: number; to: number; open: boolean }
  let scrolled: Scrolled | null = null
  /** The pending scroll step, if any, taken to be sent. */
  const takeScroll = (): (Record<string, unknown> & { span: { from: number; to: number } }) | null => {
    if (!scrolled) return null
    const { el, at, x, y, from, to } = scrolled
    scrolled = null
    // Where it was found when first scrolled, in case scrolling it replaced it (say, a list re-rendering). Backups don't
    // use what it shows: a list's content changes as it scrolls.
    return { type: 'scroll', ...at, x, y, rect: el.isConnected ? rectOf(el) : undefined, span: { from, to }, scroller: scrollerKey(el) }
  }
  const flushScroll = (): void => {
    const step = takeScroll()
    if (step) send(step)
  }
  // Only scrolling the user does counts, not the page scrolling itself (say, a chat jumping to its newest message
  // after a click on Send): a scroll counts within a moment of the wheel, a touch, a scrolling key or a scrollbar drag,
  // and only for an element that input was aimed at (the element under the wheel holds it); keys on the page go anywhere.
  let scrollInputAt = -Infinity
  let scrollInputTarget: Element | null = null
  let scrollbarHeld = false
  const scrollInput = (target: EventTarget | null, anywhere = false): void => {
    scrollInputAt = now()
    scrollInputTarget = anywhere || !(target instanceof Element) ? null : target
  }
  /** Whether the pointer went down on an element's own scrollbar, or with the middle button (autoscroll). */
  const onScrollbar = (e: PointerEvent): boolean => {
    if (e.button === 1) return true
    const el = e.target
    if (e.button !== 0 || !(el instanceof Element)) return false
    const r = el.getBoundingClientRect()
    const x = e.clientX - r.left - el.clientLeft
    const y = e.clientY - r.top - el.clientTop
    // The pointer is on the scroller itself (not its content), at the edge its scrollbar is on. Overlay scrollbars
    // (macOS) take no room, so the edge is a scrollbar's width inside the content box; classic ones are past it.
    const BAR = 16
    const vertical = el.scrollHeight > el.clientHeight && (getComputedStyle(el).direction === 'rtl' ? x < BAR : x >= el.clientWidth - BAR)
    return vertical || (el.scrollWidth > el.clientWidth && y >= el.clientHeight - BAR)
  }
  const SCROLL_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' ']
  const aimed = (e: Event): void => scrollInput(e.target)
  window.addEventListener('wheel', aimed, { capture: true, passive: true })
  window.addEventListener('touchmove', aimed, { capture: true, passive: true })
  /** Ends what earlier input scrolls: a click or key that isn't scrolling comes next (say, Send, after which a chat jumps to its end). */
  const otherInput = (): void => {
    scrollInputAt = -Infinity
    scrollInputTarget = null
    if (scrolled) scrolled.open = false // its position stays, but a scroll after this (say, Escape resetting it) isn't the user's
  }
  window.addEventListener(
    'pointerdown',
    (e) => {
      scrollbarHeld = onScrollbar(e)
      if (scrollbarHeld) scrollInput(e.button === 1 ? null : e.target, e.button === 1)
      else otherInput()
    },
    true
  )
  const release = (): void => {
    if (scrollbarHeld) scrollInputAt = now() // a smooth scroll goes on a moment after the scrollbar is let go
    scrollbarHeld = false
  }
  window.addEventListener('pointerup', release, true)
  window.addEventListener('pointercancel', release, true)
  window.addEventListener('blur', (e) => e.target === window && release())
  window.addEventListener(
    'keydown',
    (e) => {
      const el = e.target as Element | null
      // A field or control uses some scrolling keys itself; the rest scroll what it's in. A field or a widget that
      // moves with the arrows (a slider, radio buttons, tabs, a menu or list) leaves only Page Up and Page Down;
      // a button or checkbox, all but Space, which presses it; a select or range input uses them all.
      const keys = !(el instanceof HTMLElement)
        ? SCROLL_KEYS
        : el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && el.type === 'range')
          ? []
          : isTextField(el) || el.isContentEditable || (el instanceof HTMLInputElement && el.type === 'radio') ||
              el.matches('[role=slider],[role=radio],[role=tab],[role=menuitem],[role=option],[role=listbox],[role=tree],[role=treeitem],[role=grid],[role=gridcell],[role=spinbutton],[role=textbox],[role=combobox]')
            ? ['PageUp', 'PageDown']
            : el instanceof HTMLButtonElement || el instanceof HTMLInputElement || el.matches('[role=button],[role=checkbox],[role=switch],summary')
              ? SCROLL_KEYS.filter((k) => k !== ' ')
              : SCROLL_KEYS
      if (!keys.includes(e.key)) {
        if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) otherInput()
        return
      }
      // With nothing focused, the browser scrolls the element last clicked in, which may be any.
      scrollInput(el, !el || el === document.body || el === document.documentElement)
    },
    true
  )
  document.addEventListener(
    'scroll',
    (e) => {
      const el = e.target
      // The page scrolling fires on the document; in quirks mode, on the body. A body that scrolls by itself (the
      // root element doesn't) is a panel like any other.
      if (!(el instanceof Element) || el === document.documentElement || el === document.scrollingElement) return
      if (isTextField(el)) return // a field's own scrolling follows its text, which its fill step sets
      const t = now()
      // A fling or smooth scroll the user started goes on after their input stops.
      const goingOn = scrolled?.el === el && scrolled.open && t - scrolled.to < 300
      const byUser = (scrollbarHeld || t - scrollInputAt <= 1000) && (!scrollInputTarget || el.contains(scrollInputTarget))
      if (!goingOn && !byUser) return
      if (scrolled?.el !== el) {
        flushScroll()
        flushTyping()
      }
      scrolled = {
        el,
        at: scrolled?.el === el ? scrolled.at : locate(el, false),
        x: Math.round(el.scrollLeft),
        y: Math.round(el.scrollTop),
        from: scrolled?.from ?? t,
        to: t,
        open: true
      }
    },
    true
  )

  const flush = (): void => {
    flushTyping()
    flushScroll()
  }
  w.__retoraFlush = flush // called by Retora before it reads the steps
  // Called when recording resumes: typing or scrolling done while paused isn't a step, nor is input then a reason to record one.
  w.__retoraDiscard = (): void => {
    pending.clear()
    typing.clear()
    scrolled = null
    scrollInputAt = -Infinity
    scrollInputTarget = null
    scrollbarHeld = false
    hovers = []
  }

  // Hover menus: a click on an element that appeared within a second of the pointer entering another element records
  // a hover over that one first, so a replay opens the menu before clicking in it. Hovering without such a click adds nothing.
  const CLICKABLE = 'a,button,input,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[onclick]'
  const HOVERABLE = CLICKABLE + ',li,[aria-haspopup]'
  /** Watched for when they show: what can be hovered or clicked, and what usually holds a menu's entries. */
  const SAMPLED =
    HOVERABLE +
    ',ul,ol,nav,dialog,[popover],[role=menu],[role=menubar],[role=listbox],[role=dialog],[role=tooltip],[class*=menu i],[class*=dropdown i],[class*=popover i],[class*=popup i]'
  /** A hover reveals what appears within this long of the pointer entering it (menus may open after a delay). */
  const REVEAL_MS = 1000
  const SAMPLE_MS = 100
  /** When each watched element last became visible, and the sample it was last seen visible in. */
  const shownSince = new WeakMap<Element, { since: number; seen: number }>()
  /** When the page last added or changed each node in a way that can show or hide it. */
  const changedAt = new WeakMap<Node, number>()
  /** When the page added each node: nothing in it showed before then. */
  const addedAt = new WeakMap<Node, number>()
  let sampleNo = 0
  let lastSampleAt = 0
  let sampleTimer: ReturnType<typeof setTimeout> | undefined
  /** Keep sampling until then, to catch a menu that opens a moment after the pointer arrives. */
  let followUntil = 0
  /** Computed styles read in this sample. */
  let styles = new Map<Element, CSSStyleDeclaration>()
  const styleOf = (el: Element): CSSStyleDeclaration => {
    let s = styles.get(el)
    if (!s) styles.set(el, (s = getComputedStyle(el)))
    return s
  }
  /** Where what's in an element can show: the box its clipping ancestors leave, and whether that's on screen at all. */
  type Clip = { left: number; top: number; right: number; bottom: number; ok: boolean; fixed: boolean }
  const OPEN: Clip = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity, ok: true, fixed: false }
  /** Clips found in this sample, by element and by how what they hold is placed. */
  let clipMemo = new Map<Element, { flow?: Clip; absolute?: Clip; fixed?: Clip }>()
  const clips = (o: string): boolean => o === 'hidden' || o === 'clip'
  /** Whether an inset clip-path leaves nothing of the box, as a menu clipped to nothing until hovered. */
  const clippedAway = (s: CSSStyleDeclaration, r: DOMRect): boolean => {
    const m = /^inset\(([^)]*)\)/.exec(s.clipPath)
    if (!m) return false
    const v = m[1].split(/\s+round\s+/)[0].trim().split(/\s+/)
    const [top, right = top, bottom = top, left = right] = v
    const px = (t: string, size: number): number => (t.endsWith('%') ? (parseFloat(t) / 100) * size : parseFloat(t))
    return px(top, r.height) + px(bottom, r.height) >= r.height || px(left, r.width) + px(right, r.width) >= r.width
  }
  /** Whether a box with this style holds fixed boxes, as a transformed one does. */
  const holdsFixed = (s: CSSStyleDeclaration): boolean =>
    s.transform !== 'none' || s.filter !== 'none' || s.perspective !== 'none' || /paint|layout|strict|content/.test(s.contain)
  /**
   * The clip for what `a` holds (`a` and its ancestors), placed as `position` says: an absolutely placed element
   * isn't cut by what's inside its containing block, and a fixed one only by what holds it (if anything does, the
   * window). A panel that scrolls doesn't cut what it holds, as content scrolled into view didn't appear because of a
   * hover; what it holds shows if it does.
   */
  const clipFor = (a: Element | null, position: string): Clip => {
    const key = position === 'absolute' || position === 'fixed' ? position : 'flow'
    if (!a || a === document.body || a === document.documentElement) return key === 'fixed' ? { ...OPEN, fixed: true } : OPEN
    const memo = clipMemo.get(a) ?? {}
    const known = memo[key]
    if (known) return known
    const s = styleOf(a)
    let clip: Clip
    const holds = key === 'flow' || holdsFixed(s) || (key === 'absolute' && s.position !== 'static')
    if (s.clipPath !== 'none' && clippedAway(s, a.getBoundingClientRect())) clip = { ...OPEN, ok: false }
    else if (!holds) clip = clipFor(a.parentElement, position)
    else {
      const above = clipFor(a.parentElement, s.position)
      if (['auto', 'scroll'].includes(s.overflowX) || ['auto', 'scroll'].includes(s.overflowY)) {
        clip = { ...OPEN, ok: above.ok && cut(a.getBoundingClientRect(), above), fixed: above.fixed }
      } else if (clips(s.overflowX) || clips(s.overflowY)) {
        const r = a.getBoundingClientRect()
        clip = { ...above }
        if (clips(s.overflowX)) {
          clip.left = Math.max(clip.left, r.left + a.clientLeft)
          clip.right = Math.min(clip.right, r.left + a.clientLeft + a.clientWidth)
        }
        if (clips(s.overflowY)) {
          clip.top = Math.max(clip.top, r.top + a.clientTop)
          clip.bottom = Math.min(clip.bottom, r.top + a.clientTop + a.clientHeight)
        }
      } else clip = above
    }
    memo[key] = clip
    clipMemo.set(a, memo)
    return clip
  }
  /** Whether some of the box is left once cut by the clip, and right of and below the page's top left corner (or, for a fixed box, in the window). */
  const cut = (r: DOMRect, c: Clip): boolean => {
    const left = Math.max(r.left, c.left, c.fixed ? 0 : -scrollX)
    const top = Math.max(r.top, c.top, c.fixed ? 0 : -scrollY)
    const right = Math.min(r.right, c.right, c.fixed ? innerWidth : Infinity)
    const bottom = Math.min(r.bottom, c.bottom, c.fixed ? innerHeight : Infinity)
    return c.ok && right - left >= 1 && bottom - top >= 1
  }
  /**
   * Whether the element shows: rendered, not see-through, and some of it left once cut by what clips it. A menu
   * collapsed to no height in an overflow-hidden box doesn't show, nor one parked left of or above the page.
   */
  const shown = (el: Element): boolean => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    const r = el.getBoundingClientRect()
    const s = styleOf(el)
    return !(s.clipPath !== 'none' && clippedAway(s, r)) && cut(r, clipFor(el.parentElement, s.position))
  }
  /**
   * The last time from `after` on the page added or changed the element or what holds it, if it did. A change in the
   * same millisecond counts: a sample at a pointerover runs just before the page's own handler for it opens a menu.
   */
  const changedSince = (el: Element, after: number): number | undefined => {
    let latest: number | undefined
    for (let e: Element | null = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const at = changedAt.get(e)
      if (at !== undefined && at >= after && (latest === undefined || at > latest)) latest = at
    }
    return latest
  }
  /**
   * How long the last sample took. On a page where it's slow (thousands of links), it isn't done at every pointerover,
   * and is done less often, to keep recording light; a CSS menu may then be dated a moment late.
   */
  let sampleCost = 0
  const sample = (): void => {
    const previous = lastSampleAt
    sampleNo++
    lastSampleAt = now()
    styles = new Map()
    clipMemo = new Map()
    document.querySelectorAll(SAMPLED).forEach((el) => {
      if (!shown(el)) return
      const info = shownSince.get(el)
      if (info && info.seen === sampleNo - 1) info.seen = sampleNo
      // Content the page added or changed since the last sample (loaded, or opened by a click) appeared then;
      // otherwise (a CSS :hover menu, say) it appeared by now.
      else shownSince.set(el, { since: changedSince(el, previous) ?? lastSampleAt, seen: sampleNo })
    })
    styles = new Map()
    clipMemo = new Map()
    sampleCost = now() - lastSampleAt
  }
  /**
   * Samples only what's near `el`: the largest box around it of a few hundred elements, and the next few after that
   * box (a menu beside its trigger). Done at a pointerover on a page where a full sample is slow: what showed there
   * since the last full sample showed now, and what was hidden there is seen as hidden, so showing again is new.
   */
  const sampleNear = (el: Element): void => {
    // A big box itself (a whole table, say) isn't sampled here.
    let scope: Element | null = null
    for (let a: Element | null = el; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      if (a.getElementsByTagName('*').length > 400) break
      scope = a
    }
    if (!scope) return
    const roots = [scope]
    for (let n = scope.nextElementSibling; n && roots.length < 4; n = n.nextElementSibling) if (n.getElementsByTagName('*').length <= 400) roots.push(n)
    const t = now()
    styles = new Map()
    clipMemo = new Map()
    for (const root of roots) {
      for (const e of [root, ...Array.from(root.querySelectorAll(SAMPLED))]) {
        if (!e.matches(SAMPLED)) continue
        const info = shownSince.get(e)
        if (!shown(e)) {
          if (info) info.seen = -1
        } else if (!info || info.seen !== sampleNo) shownSince.set(e, { since: changedSince(e, lastSampleAt) ?? t, seen: sampleNo })
      }
    }
    styles = new Map()
    clipMemo = new Map()
  }
  // At most one sample per SAMPLE_MS, after the page has handled the event that asked for it. With the pointer still,
  // only the page changes what shows, and its changes are dated as they happen: sampling then is less often.
  const IDLE_SAMPLE_MS = 500
  let sampleDue = 0
  const scheduleSample = (): void => {
    const due = lastSampleAt + Math.max(now() < followUntil ? SAMPLE_MS : IDLE_SAMPLE_MS, sampleCost * 10)
    if (sampleTimer !== undefined) {
      if (sampleDue <= due) return
      clearTimeout(sampleTimer) // the pointer moved: sample sooner
    }
    sampleDue = due
    sampleTimer = setTimeout(
      () => {
        sampleTimer = undefined
        if (document.hidden) return
        sample()
        if (now() < followUntil) scheduleSample()
      },
      Math.max(0, due - now())
    )
  }
  new MutationObserver((records) => {
    const at = now()
    // A node removed and added again in one go was moved (say, by moveBefore() or a list reordering), not shown.
    const removed = new Set<Node>()
    for (const r of records) r.removedNodes.forEach((n) => removed.add(n))
    for (const r of records) {
      if (r.type === 'childList') {
        r.addedNodes.forEach((n) => {
          if (removed.has(n)) return
          addedAt.set(n, at)
          changedAt.set(n, at)
        })
      } else changedAt.set(r.target, at)
    }
    scheduleSample()
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-hidden', 'aria-expanded', 'data-state', 'data-open']
  })
  document.addEventListener('visibilitychange', scheduleSample)
  /** Samples once the page has handled what may show something without changing the page (a popover, a :focus-within menu). */
  const sampleSoon = (): void => {
    setTimeout(() => (sampleCost <= 4 ? sample() : scheduleSample()), 0)
  }
  document.addEventListener('toggle', sampleSoon, true)
  document.addEventListener('focusin', sampleSoon, true)
  // What already shows when the recorder starts (say, in a page it joined late) showed before any hover.
  sample()
  // What the pointer was on in a panel the user scrolled has moved away from it. (A scroll counts as the user's as for
  // scroll steps; the page scrolling a panel itself, as a carousel does, leaves the pointer where it was.)
  window.addEventListener(
    'scroll',
    (e) => {
      if (!scrollbarHeld && now() - scrollInputAt > 1000) return
      const el = e.target
      if (el instanceof Element && el !== document.documentElement && el !== document.scrollingElement) hovers = hovers.filter((h) => !el.contains(h.el))
    },
    { capture: true, passive: true }
  )
  /**
   * Where the pointer last moved to, and when it first did on this page. Something moving under a still pointer (the
   * page scrolling, or loading under it) is entered without the pointer moving: Chrome sends pointerover then, but not
   * pointermove. That isn't a hover.
   */
  let pointerAt: { x: number; y: number } | null = null
  let firstMoveAt: number | undefined
  /** Whether the pointer left the window: coming back, even onto what it left from at the same point, is a new hover. */
  let outside = false
  window.addEventListener('pointerout', (e) => e.isTrusted && !e.relatedTarget && (outside = true), true)
  window.addEventListener(
    'pointermove',
    (e) => {
      if (!e.isTrusted) return
      pointerAt = { x: e.clientX, y: e.clientY }
      firstMoveAt ??= now()
    },
    { capture: true, passive: true }
  )
  // pointerover comes before mouseover, and this listener before the page's: the hover is dated before anything the
  // page does about it, even a menu opened on pointerenter. What CSS shows on :hover already shows by then, so a sample
  // now dates it to this hover, before the pointer moves on (say, into the menu's own panel).
  window.addEventListener(
    'pointerover',
    (e) => {
      if (!e.isTrusted || !(e.target instanceof Element) || e.pointerType === 'touch') return
      if (!outside && pointerAt && pointerAt.x === e.clientX && pointerAt.y === e.clientY) return
      const raw = e.target
      const last = hovers.at(-1)
      if (!outside && last?.raw === raw) return
      outside = false
      // The element entered, or the control it's in; not a wider box it's in (a list item, say), whose middle may be
      // elsewhere. In a control, a replay hovers the middle of what was entered: a caret in a wide button opens a menu.
      const el = raw.closest(CLICKABLE) ?? raw
      const r = raw.getBoundingClientRect()
      const point = raw === el ? undefined : pointIn(el, r.left + r.width / 2, r.top + r.height / 2)
      // Before the pointer first moves on a page, what it's over came under it as the page loaded, unless it moves now.
      hovers.push({ el, raw, at: now(), point, ...(pointerAt ? {} : { first: true }) })
      if (hovers.length > 100) hovers.shift()
      followUntil = now() + REVEAL_MS
      // On a page where a full sample is slow, it's left to the timer: only what's near where the pointer was and is
      // now is sampled here.
      if (sampleCost <= 4) sample()
      else {
        if (last?.raw.isConnected) sampleNear(last.raw)
        sampleNear(raw)
      }
      scheduleSample()
    },
    true
  )
  /**
   * When the element last became visible: when its nearest watched ancestor (or itself) did, or when the page added
   * what holds it, if that's later. Undefined if that ancestor isn't showing, or nothing tells.
   */
  const shownAt = (el: Element): number | undefined => {
    let added: number | undefined
    for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
      const info = shownSince.get(e)
      if (info) {
        if (info.seen !== sampleNo) return undefined
        return added === undefined ? info.since : Math.max(added, info.since)
      }
      const at = addedAt.get(e)
      if (at !== undefined && (added === undefined || at > added)) added = at
    }
    return added
  }
  /**
   * Whether hovering `h` can be what showed `revealed` (at `since`), and a replay can hover it: not a page-sized
   * wrapper, such as an app's root, which the pointer is over whatever it does; on top at its centre if that's in
   * view, or under what it showed (a menu opened over its trigger).
   */
  const canReveal = (h: Hover, since: number): boolean => {
    const el = h.el
    if (el === document.documentElement || el === document.body || !el.isConnected) return false
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return false
    const big = (b: DOMRect): boolean => b.width * b.height > (innerWidth * innerHeight) / 2
    if (!el.matches(HOVERABLE) && big(r)) return false
    const x = r.left + r.width * (h.point?.x ?? 0.5)
    const y = r.top + r.height * (h.point?.y ?? 0.5)
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return true // scrolled away; a replay scrolls to it
    const hit = document.elementFromPoint(x, y)
    if (!hit) return false
    if (hit === el || el.contains(hit)) return true
    // Covered by what showed: a menu opened over its trigger, which a replay hovers before it opens. Not by something
    // the size of the page (a dialog and its backdrop), which may be open before a replay gets to hover.
    const showedAfter = (e: Element | null): e is Element => !!e && e !== document.body && (shownAt(e) ?? -Infinity) >= since
    if (!showedAfter(hit)) return false
    let cover = hit
    while (showedAfter(cover.parentElement)) cover = cover.parentElement
    return !big(cover.getBoundingClientRect())
  }
  /**
   * The hovers that revealed `el`, outermost first: say, the menu and then its submenu. Each is the element the pointer
   * last entered before the one after it appeared, other than one that appeared with it (another entry of the same
   * menu). None when `el` was already showing before the pointer moved.
   */
  const revealedBy = (el: Element): Hover[] => {
    sample()
    const out: Hover[] = []
    let target = el
    let before = Infinity
    for (let depth = 0; depth < 8; depth++) {
      const since = shownAt(target)
      if (since === undefined) break
      const hover = hovers.findLast((h) => {
        if (h.at > since || h.at >= before || target.contains(h.el)) return false
        if (h.first && (firstMoveAt === undefined || firstMoveAt - h.at > 50)) return false
        const shownFrom = shownAt(h.el)
        // A plain box holding it that nothing dates may be its menu's own panel, entered once it showed.
        if (shownFrom === undefined) return !h.el.contains(target) || h.el.matches(HOVERABLE)
        return shownFrom < since
      })
      if (!hover || since - hover.at > REVEAL_MS + SAMPLE_MS || !canReveal(hover, since)) break
      out.unshift(hover)
      target = hover.el
      before = hover.at
    }
    return out
  }
  /** A hovered element's first line of text: a menu's own name, not its submenu's entries. */
  const label = (el: Element): string | undefined =>
    ((el instanceof HTMLElement ? el.innerText : el.textContent) ?? '').trim().split('\n')[0].trim().slice(0, 60) || undefined

  document.addEventListener(
    'input',
    (e) => {
      const el = e.target as Element
      if (!el || !isTextField(el)) return
      flushScroll()
      pending.set(el, el.value)
      typing.set(el, { from: typing.get(el)?.from ?? now(), to: now() })
    },
    true
  )
  document.addEventListener(
    'change',
    (e) => {
      const el = e.target as Element
      if (el instanceof HTMLSelectElement) {
        flush()
        send({ type: 'select', ...locate(el), value: el.value, rect: rectOf(el) })
      } else if (el instanceof HTMLInputElement && el.type === 'file') {
        flush()
        recordUpload(el)
      } else if (el && isTextField(el)) {
        // Scrolling since the typing stays pending: it may be in a menu the next click's hovers open.
        flushTyping()
      }
    },
    true
  )
  // The step is sent at once, so it comes before the next action; each file's content follows as it's read.
  const recordUpload = (el: HTMLInputElement): void => {
    const files = Array.from(el.files ?? [])
    if (!files.length) return
    const upload = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    send({
      type: 'upload',
      ...locate(el),
      files: files.map((f) => ({ name: f.name, type: f.type, size: f.size })),
      multiple: el.multiple,
      upload,
      rect: rectOf(el)
    })
    files.forEach((file, index) => {
      if (file.size > maxUploadBytes) return send({ uploadData: { upload, index, error: 'too large' } })
      const reader = new FileReader()
      reader.onload = () => {
        // An empty file reads as "data:" with no comma.
        const url = String(reader.result)
        const comma = url.indexOf(',')
        send({ uploadData: { upload, index, data: comma === -1 ? '' : url.slice(comma + 1) } })
      }
      reader.onerror = () => send({ uploadData: { upload, index, error: 'unreadable' } })
      reader.readAsDataURL(file)
    })
  }
  const isFileInput = (el: Element | null): boolean => el instanceof HTMLInputElement && el.type === 'file'

  document.addEventListener(
    'keydown',
    (e) => {
      const el = e.target as Element
      if (e.key === 'Enter' && el && isTextField(el) && !(el instanceof HTMLTextAreaElement)) {
        // Enter submits the form by clicking its submit button; that click is part of this step.
        enterForm = el.form
        setTimeout(() => (enterForm = null), 0)
        flush()
        send({ type: 'press', ...locate(el), key: 'Enter', rect: rectOf(el) })
      }
    },
    true
  )
  let lastLabel: HTMLLabelElement | null = null
  let enterForm: HTMLFormElement | null = null
  /**
   * A Ctrl/⌘-, Shift- or middle-click on a link, decided once the page has handled it. Left to the browser, it opens
   * the link in a tab of the user's own, not a step: a replay's plain click wouldn't. Taken over by the page
   * (it prevented the default, say to select a range), it's an action like any other: `steps`, if it records any.
   */
  let ownClick: { e: Event; at: number; steps?: Record<string, unknown>[] } | null = null
  const settleOwnClick = (e: Event): void => {
    if (!ownClick || ownClick.e !== e) return
    const { steps, at } = ownClick
    ownClick = null
    if (!e.defaultPrevented) send({ userTab: true, at })
    else steps?.forEach(send)
  }
  const deferOwnClick = (e: Event, steps?: Record<string, unknown>[]): void => {
    ownClick = { e, at: Date.now(), steps }
    // Decided as the click bubbles to the window, before the browser opens a tab; or after it, if the page stopped it on the way.
    setTimeout(() => settleOwnClick(e), 0)
  }
  window.addEventListener('click', settleOwnClick)
  window.addEventListener('auxclick', settleOwnClick)
  /** Whether the element is in a link a browser opens in a new tab: a web address (not mailto: or javascript:), not a download. */
  const inWebLink = (el: Element): boolean => {
    const link = el.closest('a[href],area[href]') as HTMLAnchorElement | HTMLAreaElement | null
    return !!link && /^https?:$/.test(link.protocol) && !link.hasAttribute('download')
  }
  document.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted) return
      const raw = e.target as Element | null
      if (!raw || !(raw instanceof Element)) return
      if (raw instanceof HTMLSelectElement || raw instanceof HTMLOptionElement) return
      // Clicking a <label> also fires a synthetic click on its control; record only the label.
      const el = raw.closest(CLICKABLE) ?? raw
      if (lastLabel && lastLabel.control === el) return
      // Choosing files is recorded as an upload step when they're chosen; clicking to open the chooser isn't a step.
      if (isFileInput(el) || (el instanceof HTMLLabelElement && isFileInput(el.control))) return
      // The click that ends a drag isn't a step. One that may (the page hasn't reacted to the press yet) waits to see.
      if (dragEnded || (pendingDrag && pageChanged())) return void settlePendingDrag()
      if (enterForm && (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.form === enterForm) return
      if (el instanceof HTMLLabelElement) {
        lastLabel = el
        setTimeout(() => (lastLabel = null), 0)
      }
      // Found before the steps sent below end the hovers.
      const revealing = hovers.length ? revealedBy(el) : []
      flushTyping()
      const hoverSteps = revealing.map((h) => ({
        type: 'hover',
        ...locate(h.el),
        text: label(h.el),
        point: h.point,
        rect: rectOf(h.el),
        span: { from: h.at, to: h.at } // when it was hovered, not when it was sent with its click
      }))
      // A panel scrolled after the pointer opened the menu (say, the menu itself) is scrolled once the replay opens it.
      // A scroll in the menu (of what holds the clicked element, or in what was hovered) goes between the hovers by when
      // it began: after the one that opened the menu, before one over something it brought into view. Another goes first.
      const scroller = scrolled?.el
      const scroll = takeScroll()
      const ofMenu = !!scroller && (scroller.contains(el) || revealing.some((h) => h.el.contains(scroller)))
      const before = scroll && ofMenu ? revealing.filter((h) => h.at <= scroll.span.from).length : 0
      const inMenu = before > 0
      const text = (el.textContent ?? '').trim().slice(0, 60)
      const click = { type: 'click', ...locate(el), text: text || undefined, rect: rectOf(el) }
      const steps = [...hoverSteps.slice(0, before), ...(scroll ? [scroll] : []), ...hoverSteps.slice(before), click]
      // The hovers go with their click: none if it turns out to end a drag or open a tab of the user's own.
      // A scroll before the hovers is sent now; one in the menu goes with them.
      const later = inMenu ? steps : steps.filter((s) => s !== scroll)
      if ((e.ctrlKey || e.metaKey || e.shiftKey) && inWebLink(raw)) {
        if (scroll && !inMenu) send(scroll)
        deferOwnClick(e, later)
      } else if (pendingDrag) {
        if (scroll && !inMenu) send(scroll)
        pendingDrag.click = later
      } else steps.forEach(send)
      // What the click shows without changing the page (a popover, a checkbox-driven menu) showed now, not at the next hover.
      sampleSoon()
    },
    true
  )
  // Middle-clicking a link opens it in a tab of the user's own too; a middle-click the page takes over isn't recorded.
  document.addEventListener(
    'auxclick',
    (e) => {
      if (!e.isTrusted || e.button !== 1 || !(e.target instanceof Element) || !inWebLink(e.target)) return
      flush()
      deferOwnClick(e)
    },
    true
  )
  // Dragging one element onto another is one step. HTML5 drag and drop ends in a drop event; libraries built on
  // pointer events (sortable lists, kanban boards) end in a pointerup over the target after moving something.
  const shortText = (el: Element): string | undefined => (el.textContent ?? '').trim().slice(0, 60) || undefined
  /** Where (x, y) is in the element's box, as fractions of its width and height; short of its far edges, which are outside it. */
  const pointIn = (el: Element, x: number, y: number): { x: number; y: number } | undefined => {
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return undefined
    const f = (v: number): number => Math.round(Math.min(0.999, Math.max(0, v)) * 1000) / 1000
    return { x: f((x - r.left) / r.width), y: f((y - r.top) / r.height) }
  }
  /**
   * What's being dragged and where it was pressed, as it was when the press began: a sortable list may move it before
   * it's dropped. Backups are found when the drag ends, as they don't depend on where the element is.
   */
  type DragSource = {
    el: Element
    selector: string
    at?: { x: number; y: number }
    rect?: Record<string, number>
    /** What holds it, and where each was on the page. */
    holders: Array<[Element, number, number]>
  }
  const onPage = (el: Element): [number, number] => {
    const r = el.getBoundingClientRect()
    return [r.left + scrollX, r.top + scrollY]
  }
  const dragSource = (el: Element, x: number, y: number): DragSource => {
    const holders: DragSource['holders'] = []
    for (let h = el.parentElement; h && h !== document.body; h = h.parentElement) holders.push([h, ...onPage(h)])
    return { el, selector: kit.selectorFor(el), at: pointIn(el, x, y), rect: rectOf(el), holders }
  }
  /** Whether the element holds the source and moved with it, as a card does when it's dragged by its handle. */
  const lifted = (source: DragSource, el: Element): boolean =>
    source.holders.some(([h, x, y]) => {
      if (h !== el) return false
      const [nx, ny] = onPage(h)
      return Math.abs(nx - x) > 1 || Math.abs(ny - y) > 1
    })
  /**
   * Where a drag ends: the element, its selector and what it shows before the page reacts to the drop, and where in it
   * (its centre for a slot in a sortable list). What holds the dragged element shows its text too, so isn't given.
   */
  type DropOn = { el: Element; selector: string; text?: string; at?: { x: number; y: number } }
  const dropOn = (el: Element, source: Element, selector: string, at?: { x: number; y: number }): DropOn => ({
    el,
    selector,
    text: el.contains(source) ? undefined : shortText(el),
    at
  })

  /** Watches the page from a press until its drag ends: whether it changed, and which elements it added. */
  let watch: { observer: MutationObserver; changed: boolean; added: Set<Node>; moved: WeakSet<Node> } | null = null
  const stopWatching = (): void => {
    watch?.observer.disconnect()
    watch = null
  }
  const startWatching = (): void => {
    stopWatching()
    const w: NonNullable<typeof watch> = {
      changed: false,
      added: new Set(),
      // A node that was removed and added again was moved, as a sortable list moves its items; it isn't new.
      moved: new WeakSet(),
      observer: new MutationObserver((records) => {
        w.changed = true
        for (const r of records) {
          // One the page added during the drag and then moved, like a drop indicator, is still new.
          r.removedNodes.forEach((n) => !w.added.has(n) && w.moved.add(n))
          r.addedNodes.forEach((n) => w.added.add(n))
        }
      })
    }
    w.observer.observe(document.documentElement, { attributes: true, characterData: true, childList: true, subtree: true })
    watch = w
  }
  /** Whether the page added the element during the drag, like a drop overlay or a copy following the pointer: a replay can't find it before the drag. */
  const isNew = (el: Element): boolean => {
    if (!watch) return false
    for (const n of watch.added) if (!watch.moved.has(n) && n.contains(el)) return true
    return false
  }
  /** What's at (x, y) that was there before the drag. */
  const existingAt = (x: number, y: number): Element[] => document.elementsFromPoint(x, y).filter((el) => !isNew(el))

  /**
   * The last element the drag passed over, other than the dragged element and what holds it, named as it was then,
   * before the page could move it in response.
   */
  let passedOver: DropOn | null = null
  const notePassedOver = (source: Element, x: number, y: number): void => {
    const el = existingAt(x, y).find((el) => !source.contains(el) && !el.contains(source))
    if (el) passedOver = dropOn(el, source, kit.selectorFor(el, isNew))
  }
  /**
   * What the drag was dropped onto, and where: what's under the pointer, other than the dragged element moving with it.
   * A sortable list moves the dragged item itself into the slot under the pointer; then it's dropped onto the middle of
   * the item it last passed over, which on replay is in that slot before the drag begins. (An item that only follows
   * the pointer, as on a board, is dropped where it's let go.)
   */
  const dropTarget = (dragged: DragSource, x: number, y: number): DropOn | undefined => {
    const source = dragged.el
    const hits = existingAt(x, y).filter((el) => !lifted(dragged, el))
    const over = hits.find((el) => !source.contains(el))
    if (!over) return undefined
    const slotted = !!watch?.moved.has(source) && over.contains(source) && source.contains(hits[0])
    if (slotted && passedOver?.el.isConnected) return passedOver
    // Only the page's root can be under the pointer below a short page's content.
    return dropOn(over, source, over === document.documentElement ? 'html' : kit.selectorFor(over, isNew), pointIn(over, x, y))
  }
  /** The drag step, made as it's dropped, before the page reacts: its backups are for the page as the drag left it. */
  const dragStep = (source: DragSource, target: DropOn): Record<string, unknown> => {
    const fallbacks = kit.describe(source.el, source.selector, true)
    const targetFallbacks = kit.describe(target.el, target.selector, true)
    return {
      type: 'drag',
      selector: source.selector,
      ...(fallbacks.length ? { fallbacks } : {}),
      target: target.selector,
      ...(targetFallbacks.length ? { targetFallbacks } : {}),
      text: shortText(source.el),
      targetText: target.text,
      sourceAt: source.at,
      targetAt: target.at,
      rect: source.rect
    }
  }
  const sendDrag = (step: Record<string, unknown>): void => {
    flush()
    send(step)
    // The pointer went down on one element and up on another; the click that may follow isn't a step.
    dragEnded = true
    setTimeout(() => (dragEnded = false), 0)
  }
  let dragEnded = false
  let html5Source: DragSource | null = null
  document.addEventListener(
    'dragstart',
    (e) => {
      // The source as it was pressed, before the page could react to the drag. The press goes on: once the drag
      // starts the browser cancels it, and if the page cancels the drag, it may handle the pointer itself.
      const pressed = pointerDrag
      passedOver = null
      if (!e.isTrusted || !(e.target instanceof Element)) return void (html5Source = null)
      if (pressed?.source.el === e.target) html5Source = pressed.source
      else html5Source = dragSource(e.target, pressed?.x ?? e.clientX, pressed?.y ?? e.clientY)
    },
    true
  )
  document.addEventListener('dragover', (e) => html5Source && notePassedOver(html5Source.el, e.clientX, e.clientY), true)
  document.addEventListener(
    'drop',
    (e) => {
      const source = html5Source
      html5Source = null
      const target = e.isTrusted && source ? dropTarget(source, e.clientX, e.clientY) : undefined
      stopWatching()
      if (source && target) sendDrag(dragStep(source, target))
    },
    true
  )
  document.addEventListener(
    'dragend',
    () => {
      html5Source = null
      stopWatching()
    },
    true
  )

  /** What's selected, as where it starts and ends, so selecting the same text again counts as a new selection. */
  const selectionNow = (): unknown[] => {
    const s = getSelection()
    return s && String(s) ? [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset] : []
  }
  /** A press that may become a drag: where it started, whether it has moved, and what was selected when it began. */
  let pointerDrag: { source: DragSource; x: number; y: number; rect: DOMRect; moved: boolean; selected: unknown[] } | null = null
  const endPointerDrag = (): void => {
    pointerDrag = null
  }
  // A drag library marks what can be dragged with one of these; otherwise the pressed element is the source.
  const DRAGGABLE = '[draggable=true],[aria-roledescription],[data-rbd-drag-handle-draggable-id],[role=button],[role=listitem],[role=option],li'
  document.addEventListener(
    'pointerdown',
    (e) => {
      settlePendingDrag()
      endPointerDrag()
      stopWatching()
      if (!e.isTrusted || !e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) return
      const source = e.target.closest(DRAGGABLE) ?? e.target
      pointerDrag = { source: dragSource(source, e.clientX, e.clientY), x: e.clientX, y: e.clientY, rect: source.getBoundingClientRect(), moved: false, selected: selectionNow() }
      passedOver = null
      startWatching()
    },
    true
  )
  document.addEventListener(
    'pointermove',
    (e) => {
      if (!pointerDrag) return
      if (Math.hypot(e.clientX - pointerDrag.x, e.clientY - pointerDrag.y) >= 5) pointerDrag.moved = true
      if (pointerDrag.moved) notePassedOver(pointerDrag.source.el, e.clientX, e.clientY)
    },
    true
  )
  // Chrome cancels the pointer when an HTML5 drag starts; the watch goes on until it's dropped.
  document.addEventListener('pointercancel', endPointerDrag, true)
  /**
   * A press that moved and was released away from where it began, before the page changed: a drag if the page reacts
   * to the release within PENDING_MS (some libraries only move things then, or a frame later). Meanwhile the click that
   * follows it waits too, to be recorded if it wasn't a drag.
   */
  let pendingDrag: { step: Record<string, unknown>; click?: Record<string, unknown>[]; timer: ReturnType<typeof setTimeout> } | null = null
  const PENDING_MS = 100
  const pageChanged = (): boolean => !!watch && (watch.changed || watch.observer.takeRecords().length > 0)
  /** Decides a pending drag now: records it if the page changed, or else the click it held. */
  const settlePendingDrag = (): void => {
    const p = pendingDrag
    pendingDrag = null
    if (!p) return
    clearTimeout(p.timer)
    const changed = pageChanged()
    stopWatching()
    if (changed) sendDrag(p.step)
    else p.click?.forEach(send)
  }
  document.addEventListener(
    'pointerup',
    (e) => {
      const d = pointerDrag
      endPointerDrag()
      html5Source = null // an HTML5 drag the page cancelled
      settlePendingDrag()
      const target = (() => {
        if (!e.isTrusted || !d || !d.moved || !d.source.el.isConnected) return undefined
        // Released over where it was pressed: a click. Selecting text by dragging isn't a drag either (text that was
        // already selected may stay so, as drag libraries stop a press from changing the selection).
        const r = d.rect
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return undefined
        const selected = selectionNow()
        if (selected.length && selected.some((v, i) => v !== d.selected[i])) return undefined
        // Named now, before the page reacts to the release.
        return dropTarget(d.source, e.clientX, e.clientY)
      })()
      if (!d || !target) return stopWatching()
      if (watch?.changed) {
        stopWatching()
        sendDrag(dragStep(d.source, target))
        return
      }
      pendingDrag = { step: dragStep(d.source, target), timer: setTimeout(settlePendingDrag, PENDING_MS) }
    },
    true
  )
  window.addEventListener(
    'pagehide',
    () => {
      settlePendingDrag()
      flush()
    },
    true
  )
  // Leaving the page (say, for another tab) records what was done so far, so it comes before what's done there.
  window.addEventListener('blur', flush)

  // Pick mode: the next click chooses an element to capture or check instead of acting on the page.
  const textOf = (el: Element): string => {
    // A password field shows nothing to capture or check, so a typed password stays out of the test.
    if (el instanceof HTMLInputElement && el.type === 'password') return ''
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value
    if (el instanceof HTMLSelectElement) return el.selectedOptions[0]?.textContent ?? el.value
    return (el instanceof HTMLElement ? el.innerText : el.textContent) ?? ''
  }
  let stopPick: (() => void) | null = null
  w.__retoraCancelPick = () => stopPick?.()
  // Every frame picks, so an element in an iframe can be picked too; the hint shows in the top page only.
  w.__retoraPick = (hint: string, showHint = true) => {
    stopPick?.()
    flush() // typing so far comes before the picked step
    const box = document.createElement('div')
    box.setAttribute('data-retora-pick', '')
    box.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;display:none;border:2px solid #0891b2;border-radius:3px;background:rgba(8,145,178,.12);box-shadow:0 0 0 4px rgba(8,145,178,.25)'
    const tip = document.createElement('div')
    tip.textContent = `${hint} · Esc to cancel`
    tip.setAttribute('data-retora-pick', '')
    tip.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;left:50%;top:12px;transform:translateX(-50%);max-width:90vw;background:#111827;color:#fff;font:13px/1.4 system-ui,sans-serif;padding:6px 12px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.3)'
    document.documentElement.append(box)
    if (showHint) document.documentElement.append(tip)
    let target: Element | null = null
    const place = (): void => {
      if (!target) return
      const r = target.getBoundingClientRect()
      Object.assign(box.style, { display: 'block', left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` })
    }
    const move = (e: Event): void => {
      if (!(e.target instanceof Element)) return
      // Over an iframe, the iframe's own picker outlines what's under the pointer.
      if (e.target instanceof HTMLIFrameElement) {
        target = null
        box.style.display = 'none'
        return
      }
      target = e.target
      place()
    }
    // Swallow the pick's pointer events before the page or the click recorder sees them.
    const block = (e: Event): void => {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    const click = (e: Event): void => {
      block(e)
      const el = e.target instanceof Element ? e.target : target
      stop()
      flush() // scrolling done while picking comes before the picked step
      if (el) {
        // Its attributes, to offer one for a check on an attribute.
        const attributes: Record<string, string> = {}
        for (const a of Array.from(el.attributes)) attributes[a.name] = a.value
        send({ pick: { ...locate(el, false), text: textOf(el), rect: rectOf(el), attributes } })
      }
      else send({ pick: null })
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      block(e)
      stop()
      send({ pick: null })
    }
    const blocked = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchend']
    const stop = (): void => {
      stopPick = null
      box.remove()
      tip.remove()
      window.removeEventListener('mouseover', move, true)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('click', click, true)
      window.removeEventListener('keydown', key, true)
      blocked.forEach((t) => window.removeEventListener(t, block, true))
    }
    stopPick = stop
    window.addEventListener('mouseover', move, true)
    window.addEventListener('scroll', place, true)
    window.addEventListener('click', click, true)
    window.addEventListener('keydown', key, true)
    blocked.forEach((t) => window.addEventListener(t, block, true))
  }
}

export const pageRecorderSource = `(${pageRecorder.toString()})(${locatorKit.toString()}, ${MAX_UPLOAD_BYTES})`
