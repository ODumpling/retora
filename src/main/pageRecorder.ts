/**
 * Runs inside the page under test. It is serialised with toString(), so it
 * must not reference anything outside its own body.
 * Steps are sent as JSON through the `__retoraRecord` CDP binding.
 */
export function pageRecorder(): void {
  const w = window as unknown as Record<string, unknown>
  // Only the top frame is recorded; replay resolves selectors in the top document.
  if (w.__retoraInstalled || window !== window.top) return
  w.__retoraInstalled = true

  const send = (step: Record<string, unknown>): void => {
    const binding = w.__retoraRecord as ((payload: string) => void) | undefined
    if (binding) binding(JSON.stringify(step))
  }

  const quote = (v: string): string => '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
  const unique = (sel: string): boolean => {
    try {
      return document.querySelectorAll(sel).length === 1
    } catch {
      return false
    }
  }

  const selectorFor = (el: Element): string => {
    const tag = el.tagName.toLowerCase()
    for (const attr of ['data-testid', 'data-test', 'data-qa']) {
      const v = el.getAttribute(attr)
      if (v && unique(`[${attr}=${quote(v)}]`)) return `[${attr}=${quote(v)}]`
    }
    if (el.id && unique('#' + CSS.escape(el.id))) return '#' + CSS.escape(el.id)
    for (const attr of ['name', 'aria-label']) {
      const v = el.getAttribute(attr)
      if (v && unique(`${tag}[${attr}=${quote(v)}]`)) return `${tag}[${attr}=${quote(v)}]`
    }
    const parts: string[] = []
    let cur: Element | null = el
    while (cur && cur !== document.documentElement) {
      if (cur !== el && cur.id && unique('#' + CSS.escape(cur.id))) {
        parts.unshift('#' + CSS.escape(cur.id))
        break
      }
      let part = cur.tagName.toLowerCase()
      const parent: Element | null = cur.parentElement
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName)
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`
      }
      parts.unshift(part)
      cur = parent
    }
    return parts.join(' > ')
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
      send({ type: 'fill', selector: selectorFor(el), value, ...(secret ? { secret: true } : {}), rect: rectOf(el), span: typing.get(el) })
    })
    pending.clear()
    typing.clear()
  }
  w.__retoraFlush = flush // called by Retora before it reads the steps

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
        send({ type: 'select', selector: selectorFor(el), value: el.value, rect: rectOf(el) })
      } else if (el && isTextField(el)) {
        flush()
      }
    },
    true
  )
  document.addEventListener(
    'keydown',
    (e) => {
      const el = e.target as Element
      if (e.key === 'Enter' && el && isTextField(el) && !(el instanceof HTMLTextAreaElement)) {
        // Enter submits the form by clicking its submit button; that click is part of this step.
        enterForm = el.form
        setTimeout(() => (enterForm = null), 0)
        flush()
        send({ type: 'press', selector: selectorFor(el), key: 'Enter', rect: rectOf(el) })
      }
    },
    true
  )
  let lastLabel: HTMLLabelElement | null = null
  let enterForm: HTMLFormElement | null = null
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
      if (enterForm && (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.form === enterForm) return
      if (el instanceof HTMLLabelElement) {
        lastLabel = el
        setTimeout(() => (lastLabel = null), 0)
      }
      flush()
      const text = (el.textContent ?? '').trim().slice(0, 60)
      send({ type: 'click', selector: selectorFor(el), text: text || undefined, rect: rectOf(el) })
    },
    true
  )
  window.addEventListener('pagehide', flush, true)
  window.addEventListener('blur', flush)
}

export const pageRecorderSource = `(${pageRecorder.toString()})()`
