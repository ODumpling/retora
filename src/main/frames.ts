import { evaluate, type CdpSession } from './cdp'
import { locatorKit } from './locatorKit'

/** A frame's default JavaScript context and the session that reaches it. No `contextId`: the top page's. */
export interface FrameContext {
  session: CdpSession
  contextId?: number
}

/**
 * Where a frame's viewport sits in the top page's (CSS px): a point (x, y) in the frame is at
 * (offset.x + scale.x * x, offset.y + scale.y * y) in the top page. The scale is 1 unless an iframe is
 * scaled with a CSS transform.
 */
export interface FramePlace {
  offset: { x: number; y: number }
  scale: { x: number; y: number }
  /**
   * No iframe on the way is mirrored, rotated or skewed, which an offset and scale can't follow: a point in the
   * frame can't be placed on the page then.
   */
  plain: boolean
  /** Every iframe on the way is shown (not hidden with visibility: hidden, display: none or the like). */
  shown: boolean
}

/** A frame found by its iframe path, and where it is. */
export interface FoundFrame extends FrameContext, FramePlace {}

/** Where one iframe's frame is in the viewport its iframe element is in, as a FramePlace's numbers. */
interface Level {
  x: number
  y: number
  sx: number
  sy: number
  plain?: boolean
  shown?: boolean
}

/** Where a frame is in the top page, given where its parent is (`place`) and where it is in its parent (`level`). */
const within = (place: FramePlace, level: Level): FramePlace => ({
  offset: { x: place.offset.x + place.scale.x * level.x, y: place.offset.y + place.scale.y * level.y },
  scale: { x: place.scale.x * level.sx, y: place.scale.y * level.sy },
  plain: place.plain && level.plain !== false,
  shown: place.shown && level.shown !== false
})

const TOP: FramePlace = { offset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, plain: true, shown: true }

/** An iframe on a step's path is there, but its document hasn't loaded yet: look again in a moment. */
export class FrameNotReady extends Error {}

/**
 * Where a frame's viewport starts inside its iframe element, relative to the viewport the element is in, and how
 * much the element is scaled (its drawn size over its laid-out size), as a Level.
 */
const CONTENT_ORIGIN = `function () {
  const r = this.getBoundingClientRect();
  const cs = getComputedStyle(this);
  const sx = this.offsetWidth ? r.width / this.offsetWidth : 1, sy = this.offsetHeight ? r.height / this.offsetHeight : 1;
  // A rotation by a whole number of turns (rotate: 0deg, say) leaves it as it was.
  const turned = (v) => {
    if (!v || v === 'none') return false;
    const last = v.trim().split(' ').pop();
    const units = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };
    const unit = Object.keys(units).find((u) => last.endsWith(u));
    if (!unit) return true;
    const deg = Math.abs((parseFloat(last) * units[unit]) % 360);
    return deg > 1e-6 && Math.abs(deg - 360) > 1e-6;
  };
  let plain = true;
  for (let e = this; e && plain; e = e.parentElement) {
    const s = getComputedStyle(e);
    if (turned(s.rotate) || (s.scale && s.scale.includes('-'))) plain = false;
    else if (s.transform && s.transform !== 'none') {
      const m = new DOMMatrixReadOnly(s.transform);
      // A 3D transform that only moves it along z (translateZ(0), a common layering trick) is as flat as a 2D one.
      const flat = [m.m13, m.m14, m.m23, m.m24, m.m31, m.m32, m.m34].every((v) => v === 0) && m.m33 === 1 && m.m44 === 1;
      plain = flat && m.a > 0 && m.d > 0 && m.b === 0 && m.c === 0;
    }
  }
  const shown = typeof this.checkVisibility === 'function' ? this.checkVisibility({ visibilityProperty: true }) : this.getClientRects().length > 0;
  return { x: r.left + (this.clientLeft + parseFloat(cs.paddingLeft)) * sx, y: r.top + (this.clientTop + parseFloat(cs.paddingTop)) * sy, sx, sy, plain, shown };
}`

/**
 * Where a frame's viewport starts, as CONTENT_ORIGIN, and whether the point (x, y) in the viewport the iframe
 * element is in lands on it rather than on something covering it or outside the viewport. x null: nothing to hit.
 */
const ORIGIN_AND_HIT = `function (x, y) {
  const at = (${CONTENT_ORIGIN}).call(this);
  // Asked of its shadow root, if it's in one: the document would answer with the shadow root's host.
  const root = this.getRootNode();
  return { ...at, hit: x === null || (root.elementFromPoint ? root : this.ownerDocument).elementFromPoint(x, y) === this };
}`

/** Separates the selectors of a shadow host and what's in its shadow root, in an iframe path's selector. */
export const SHADOW = ' >>> '

/**
 * A selector for an iframe element in its own document. Payment providers and the like give their iframes ids and
 * names made afresh on each load (__privateStripeFrame5821), so one that looks generated is passed over for the
 * iframe's title or address. An iframe in a shadow root is found through its host: `#checkout >>> iframe[title="Card"]`.
 * Runs inside the page, so it must not reference anything outside its own body; the locator kit is passed in.
 */
export function iframeSelector(el: Element, makeKit: typeof locatorKit): string {
  const quote = (v: string): string => '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
  const generated = (v: string): boolean => /\d{3,}|[0-9a-f]{8,}/i.test(v)
  /** A selector that finds `e` alone in `root`, its document or shadow root. */
  const within = (e: Element, root: Document | ShadowRoot): string => {
    const only = (sel: string): boolean => {
      try {
        const found = root.querySelectorAll(sel)
        return found.length === 1 && found[0] === e
      } catch {
        return false
      }
    }
    const tag = e.tagName.toLowerCase()
    for (const attr of ['data-testid', 'data-test', 'data-qa']) {
      const v = e.getAttribute(attr)
      if (v && only(`[${attr}=${quote(v)}]`)) return `[${attr}=${quote(v)}]`
    }
    if (e.id && !generated(e.id) && only('#' + CSS.escape(e.id))) return '#' + CSS.escape(e.id)
    for (const attr of ['name', 'title', 'aria-label']) {
      const v = e.getAttribute(attr)
      if (v && !generated(v) && only(`${tag}[${attr}=${quote(v)}]`)) return `${tag}[${attr}=${quote(v)}]`
    }
    // Its address up to the query, as the attribute gives it: a selector matches the attribute's own text, so a
    // relative address (/embed/pay) is matched as written, and a whole one by its origin and path.
    const raw = e.getAttribute('src') ?? ''
    if (raw) {
      try {
        const src = new URL(raw, e.ownerDocument.baseURI)
        const written = raw.split(/[?#]/)[0]
        const prefix = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? src.origin + src.pathname : written
        const sel = `${tag}[src^=${quote(prefix)}]`
        if (/^https?:$/.test(src.protocol) && prefix && only(sel)) return sel
      } catch {
        // no address to go by
      }
    }
    if (root === e.ownerDocument) {
      const kept = makeKit().selectorFor(e)
      if (!generated(kept)) return kept
    }
    // Its path from the nearest element with a lasting id, passing over ids that look generated.
    const parts: string[] = []
    for (let cur: Element | null = e; cur && cur !== e.ownerDocument.documentElement; cur = cur.parentElement) {
      if (cur !== e && cur.id && !generated(cur.id) && root.querySelectorAll('#' + CSS.escape(cur.id)).length === 1) {
        parts.unshift('#' + CSS.escape(cur.id))
        break
      }
      const here: Element = cur
      const siblings = here.parentElement ? Array.from(here.parentElement.children) : Array.from(root.children)
      const same = siblings.filter((c) => c.tagName === here.tagName)
      parts.unshift(same.length > 1 ? `${here.tagName.toLowerCase()}:nth-of-type(${same.indexOf(here) + 1})` : here.tagName.toLowerCase())
    }
    return parts.join(' > ')
  }
  const path: string[] = []
  for (let e: Element = el; ; ) {
    const root = e.getRootNode() as Document | ShadowRoot
    path.unshift(within(e, root))
    if (!(root instanceof ShadowRoot)) break
    e = root.host
  }
  return path.join(' >>> ')
}

/** A selector for the iframe element `this`, found in its own document, and where its frame's viewport starts. */
const OWNER = `function () {
  const at = (${CONTENT_ORIGIN}).call(this);
  return { ...at, selector: (${iframeSelector.toString()})(this, ${locatorKit.toString()}) };
}`

/**
 * The iframe an iframe path's selector finds, through shadow roots (see SHADOW), or null. Throws if a selector matches
 * more than one element: the recorded iframe can't be told from another one now.
 */
export const FIND_IFRAME = `(selector) => {
  const parts = selector.split(${JSON.stringify(SHADOW)});
  let root = document, el = null;
  for (let i = 0; i < parts.length; i++) {
    const all = root.querySelectorAll(parts[i]);
    if (all.length > 1) throw new Error('The iframe ' + selector + ' matches ' + all.length + ' elements, so the recorded one can’t be told apart.');
    el = all[0] || null;
    if (!el) return null;
    if (i < parts.length - 1) {
      root = el.shadowRoot;
      if (!root) return null;
    }
  }
  return el;
}`

/** Scrolls the element `this` into view, if it isn't. */
const REVEAL = `function () { this.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }`

/** Remote objects a lookup makes are released as a group; one per lookup, so lookups at once don't release each other's. */
let groups = 0
const newGroup = (): string => `retora-frames-${++groups}`

/** The most iframes a path can go through, so a cycle in what the browser reports can't loop forever. */
const MAX_DEPTH = 20

/**
 * Follows the frames of a page, including cross-site iframes, which have sessions of their own:
 * which frame each JavaScript context belongs to, and each frame's parent.
 */
export class FrameTracker {
  private contexts = new Map<string, Required<FrameContext>>()
  private frameOfContext = new Map<CdpSession, Map<number, string>>()
  private parents = new Map<string, string>()
  private mainFrame?: string
  private frameListeners: ((frameId: string) => void)[] = []
  /** Cross-site iframes' sessions are being followed. */
  private following = false

  /** `setup` runs for each session once its contexts are known, before what happens in it is used. */
  constructor(
    private top: CdpSession,
    private setup?: (session: CdpSession, isTop: boolean) => Promise<void>
  ) {}

  /** Calls `listener` with each frame whose document starts from now on, the top page's included. */
  onFrame(listener: (frameId: string) => void): void {
    this.frameListeners.push(listener)
  }

  /** The top page's session. */
  get session(): CdpSession {
    return this.top
  }

  /**
   * `iframes`: also follow cross-site iframes, which need sessions of their own, and where each frame is in the
   * page, to say which iframe a step came from. Without it, only iframes in the page's own process are found
   * (enough for a page without iframes), and the page is asked nothing it wasn't asked before iframes were followed.
   */
  async start({ iframes = true }: { iframes?: boolean } = {}): Promise<void> {
    await this.attach(this.top, true, iframes)
    if (!iframes || this.following) return
    this.following = true
    this.top.onFrameSession?.((s) => void this.attach(s, false, true).catch(() => undefined))
  }

  /** Follows a session's frames. Attached again (a start that failed is tried again), it keeps what it learned. */
  private async attach(s: CdpSession, isTop: boolean, tree: boolean): Promise<void> {
    // Runtime, already enabled, won't announce its contexts again.
    if (!this.frameOfContext.has(s)) this.listen(s, isTop)
    await s.send('Page.enable')
    // Frames already there, which no event will announce.
    const walk = (node: { frame: { id: string; parentId?: string }; childFrames?: unknown[] }): void => {
      if (node.frame.parentId) this.parents.set(node.frame.id, node.frame.parentId)
      else if (isTop) this.mainFrame = node.frame.id
      for (const child of node.childFrames ?? []) walk(child as typeof node)
    }
    // Without it, frames are learned as they navigate.
    const frameTree = tree ? (await s.send('Page.getFrameTree').catch(() => undefined))?.frameTree : undefined
    if (frameTree) walk(frameTree) // missing from a stand-in for a page
    await s.send('Runtime.enable')
    await this.setup?.(s, isTop)
  }

  private listen(s: CdpSession, isTop: boolean): void {
    const frames = new Map<number, string>()
    this.frameOfContext.set(s, frames)
    s.on('Runtime.executionContextCreated', ({ context }) => {
      const frameId: string | undefined = context.auxData?.frameId
      if (!frameId || !context.auxData?.isDefault) return
      frames.set(context.id, frameId)
      this.contexts.set(frameId, { session: s, contextId: context.id })
      this.frameListeners.forEach((l) => l(frameId))
    })
    s.on('Runtime.executionContextDestroyed', ({ executionContextId }) => this.forget(s, executionContextId))
    s.on('Runtime.executionContextsCleared', () => [...frames.keys()].forEach((id) => this.forget(s, id)))
    s.on('Page.frameAttached', ({ frameId, parentFrameId }) => this.parents.set(frameId, parentFrameId))
    s.on('Page.frameNavigated', ({ frame }) => {
      if (frame.parentId) this.parents.set(frame.id, frame.parentId)
      else if (isTop) this.mainFrame = frame.id
    })
    // An iframe taken out of the page (not one moving to another process) takes its context with it.
    s.on('Page.frameDetached', ({ frameId, reason }) => {
      if (reason === 'swap') return
      const ctx = this.contexts.get(frameId)
      if (ctx) this.forget(ctx.session, ctx.contextId)
    })
  }

  private forget(s: CdpSession, contextId: number): void {
    const frames = this.frameOfContext.get(s)
    const frameId = frames?.get(contextId)
    frames?.delete(contextId)
    const ctx = frameId && this.contexts.get(frameId)
    if (ctx && ctx.session === s && ctx.contextId === contextId) this.contexts.delete(frameId)
  }

  /** The frame a context of `session` belongs to. */
  frameOf(session: CdpSession, contextId: number): string | undefined {
    return this.frameOfContext.get(session)?.get(contextId)
  }

  isTop(frameId: string): boolean {
    return frameId === this.mainFrame
  }

  /** Every frame known now, the top page's included, with the session that reaches it. */
  frames(): { frameId: string; session: CdpSession }[] {
    const out = [...this.contexts.entries()].map(([frameId, c]) => ({ frameId, session: c.session }))
    if (this.mainFrame && !this.contexts.has(this.mainFrame)) out.unshift({ frameId: this.mainFrame, session: this.top })
    return out
  }

  /** The default context of every frame known now, the top page's included. */
  all(): Required<FrameContext>[] {
    return [...this.contexts.values()]
  }

  /** The default contexts of iframes, not the top page's. */
  iframes(): Required<FrameContext>[] {
    return this.all().filter((c) => !this.isTop(this.frameOf(c.session, c.contextId) ?? ''))
  }

  /** The default context of a frame, if it's known. */
  contextOf(frameId: string): Required<FrameContext> | undefined {
    return this.contexts.get(frameId)
  }

  /** Default contexts reached through `session`. */
  contextsOf(session: CdpSession): number[] {
    return [...(this.frameOfContext.get(session)?.keys() ?? [])].filter((id) => this.contexts.get(this.frameOf(session, id)!)?.contextId === id)
  }

  /**
   * The iframe path of a frame (see Step.frame) and where its viewport sits in the top page's.
   * Undefined if the frame or one of its iframes has gone.
   */
  async locate(frameId: string): Promise<({ path: string[] } & FramePlace) | undefined> {
    const path: string[] = []
    // Where the frame is in the frame reached so far on the way up; in the top page once there.
    let place = TOP
    for (let id = frameId; !this.isTop(id); ) {
      const parent = this.parents.get(id)
      const ctx = parent && this.contexts.get(parent)
      if (!ctx || path.length >= MAX_DEPTH) return undefined
      const objectGroup = newGroup()
      try {
        const { backendNodeId } = await ctx.session.send('DOM.getFrameOwner', { frameId: id })
        const { object } = await ctx.session.send('DOM.resolveNode', { backendNodeId, executionContextId: ctx.contextId, objectGroup })
        const { result } = await ctx.session.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: OWNER, returnByValue: true })
        path.unshift(result.value.selector)
        const level: Level = result.value
        place = within(
          { offset: { x: level.x, y: level.y }, scale: { x: level.sx, y: level.sy }, plain: level.plain !== false, shown: level.shown !== false },
          { x: place.offset.x, y: place.offset.y, sx: place.scale.x, sy: place.scale.y, plain: place.plain, shown: place.shown }
        )
      } catch {
        return undefined
      } finally {
        void ctx.session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined)
      }
      id = parent
    }
    return { path, ...place }
  }

  /**
   * Finds the frame an iframe path leads to, following it from the top page. Null if an iframe on the path
   * isn't there. Throws FrameNotReady if one is there but its document hasn't loaded yet (scrolling it into view,
   * in case it loads only when seen), and the evaluation's error if a document can't be read (say, mid-navigation)
   * or a selector isn't valid CSS.
   *
   * With \`at\`, a point in the top page's viewport, \`covered\` says whether the point misses an iframe on the path:
   * it's outside the viewport, or something in a parent page covers the iframe there.
   */
  async find(path: string[] = [], at?: { x: number; y: number }): Promise<(FoundFrame & { covered: boolean }) | null> {
    let ctx: FrameContext = { session: this.top }
    let place = TOP
    let covered = false
    for (const selector of path.slice(0, MAX_DEPTH)) {
      const { session, contextId } = ctx
      const objectGroup = newGroup()
      try {
        const res = await session.send('Runtime.evaluate', {
          expression: `(${FIND_IFRAME})(${JSON.stringify(selector)})`,
          objectGroup,
          ...(contextId === undefined ? {} : { contextId })
        })
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Evaluation failed')
        const objectId: string | undefined = res.result?.objectId
        if (!objectId) return null
        const { node } = await session.send('DOM.describeNode', { objectId })
        // Not a frame: the selector found something else, so the iframe isn't there.
        if (!node.frameId) return null
        const next = this.contexts.get(node.frameId)
        if (!next) {
          await session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: REVEAL }).catch(() => undefined)
          throw new FrameNotReady(`The iframe ${selector} hasn’t loaded yet.`)
        }
        // The point in this frame's viewport.
        // An iframe drawn at no size (scale 0) can't be hit; null would mean nothing to hit.
        const local: { x: number; y: number } | undefined = at && { x: (at.x - place.offset.x) / place.scale.x, y: (at.y - place.offset.y) / place.scale.y }
        if (local && !(Number.isFinite(local.x) && Number.isFinite(local.y))) covered = true
        const point: { value: number | null }[] = local && !covered ? [{ value: local.x }, { value: local.y }] : [{ value: null }, { value: null }]
        const { result }: { result: { value: Level & { hit: boolean } } } = await session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: ORIGIN_AND_HIT,
          arguments: point,
          returnByValue: true
        })
        place = within(place, result.value)
        covered ||= !result.value.hit
        ctx = next
      } finally {
        void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined)
      }
    }
    return { ...ctx, ...place, covered }
  }

  /** Runs `expression` in every frame, ignoring frames it fails in. */
  async everywhere(expression: string): Promise<void> {
    // The page's own context is reached whether or not it has been seen yet, as it was before iframes were followed.
    await Promise.all([
      evaluate(this.top, expression).catch(() => undefined),
      ...this.iframes().map((c) => evaluate(c.session, expression, c.contextId).catch(() => undefined))
    ])
  }
}
