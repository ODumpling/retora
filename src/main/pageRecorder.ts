import { locatorKit } from './locatorKit'
import { MAX_UPLOAD_BYTES } from '../shared/uploads'

/**
 * Runs inside the page under test. It is serialised with toString(), so it
 * must not reference anything outside its own body; the locator kit is passed in.
 * Steps are sent as JSON through the `__retoraRecord` CDP binding.
 */
export function pageRecorder(makeKit: typeof locatorKit, maxUploadBytes: number): void {
  const w = window as unknown as Record<string, unknown>
  // Only the top frame is recorded; replay resolves selectors in the top document.
  // Marked on the document: a popup's first page can reuse the window of the blank page it opened on.
  const doc = document as unknown as Record<string, unknown>
  if (doc.__retoraInstalled || window !== window.top) return
  doc.__retoraInstalled = true
  const kit = makeKit()

  const send = (step: Record<string, unknown>): void => {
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
  const flush = (): void => {
    pending.forEach((value, el) => {
      const secret = el instanceof HTMLInputElement && el.type === 'password'
      send({ type: 'fill', ...locate(el), value, ...(secret ? { secret: true } : {}), rect: rectOf(el), span: typing.get(el) })
    })
    pending.clear()
    typing.clear()
  }
  w.__retoraFlush = flush // called by Retora before it reads the steps
  // Called when recording resumes: typing done while paused isn't a step.
  w.__retoraDiscard = (): void => {
    pending.clear()
    typing.clear()
  }

  document.addEventListener(
    'input',
    (e) => {
      const el = e.target as Element
      if (!el || !isTextField(el)) return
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
        flush()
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
   * (it prevented the default, say to select a range), it's an action like any other: `step`, if it records one.
   */
  let ownClick: { e: Event; at: number; step?: Record<string, unknown> } | null = null
  const settleOwnClick = (e: Event): void => {
    if (!ownClick || ownClick.e !== e) return
    const { step, at } = ownClick
    ownClick = null
    if (!e.defaultPrevented) send({ userTab: true, at })
    else if (step) send(step)
  }
  const deferOwnClick = (e: Event, step?: Record<string, unknown>): void => {
    ownClick = { e, at: Date.now(), step }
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
      const el =
        raw.closest('a,button,input,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[onclick]') ??
        raw
      if (lastLabel && lastLabel.control === el) return
      // Choosing files is recorded as an upload step when they're chosen; clicking to open the chooser isn't a step.
      if (isFileInput(el) || (el instanceof HTMLLabelElement && isFileInput(el.control))) return
      if (enterForm && (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.form === enterForm) return
      if (el instanceof HTMLLabelElement) {
        lastLabel = el
        setTimeout(() => (lastLabel = null), 0)
      }
      flush()
      const text = (el.textContent ?? '').trim().slice(0, 60)
      const step = { type: 'click', ...locate(el), text: text || undefined, rect: rectOf(el) }
      if ((e.ctrlKey || e.metaKey || e.shiftKey) && inWebLink(raw)) deferOwnClick(e, step)
      else send(step)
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
  window.addEventListener('pagehide', flush, true)
  window.addEventListener('blur', flush)

  // Pick mode: the next click chooses an element to capture or check instead of acting on the page.
  const textOf = (el: Element): string => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value
    if (el instanceof HTMLSelectElement) return el.selectedOptions[0]?.textContent ?? el.value
    return (el instanceof HTMLElement ? el.innerText : el.textContent) ?? ''
  }
  let stopPick: (() => void) | null = null
  w.__retoraCancelPick = () => stopPick?.()
  w.__retoraPick = (hint: string) => {
    stopPick?.()
    flush() // typing so far comes before the picked step
    const box = document.createElement('div')
    box.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;display:none;border:2px solid #0891b2;border-radius:3px;background:rgba(8,145,178,.12);box-shadow:0 0 0 4px rgba(8,145,178,.25)'
    const tip = document.createElement('div')
    tip.textContent = `${hint} · Esc to cancel`
    tip.setAttribute('data-retora-pick', '')
    tip.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;left:50%;top:12px;transform:translateX(-50%);max-width:90vw;background:#111827;color:#fff;font:13px/1.4 system-ui,sans-serif;padding:6px 12px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.3)'
    document.documentElement.append(box, tip)
    let target: Element | null = null
    const place = (): void => {
      if (!target) return
      const r = target.getBoundingClientRect()
      Object.assign(box.style, { display: 'block', left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` })
    }
    const move = (e: Event): void => {
      if (e.target instanceof Element) (target = e.target), place()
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
