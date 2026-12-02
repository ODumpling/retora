import type { Locator } from '../shared/types'

/** The form control a fill, select, press or upload step acts on: a <select>, a text field, (Enter) a one-line one, or a file input. */
export type Control = 'select' | 'field' | 'line' | 'file'

export interface LocatorKit {
  /**
   * A CSS selector for `el`: a test id, id, name or aria-label that only it has, or else its path from the nearest unique id.
   * `skip`: siblings a path doesn't count, such as ones a page added only for the moment.
   */
  selectorFor(el: Element, skip?: (sibling: Element) => boolean): string
  /** Backup locators for `el` that match only it, leaving out one that `selector` already is. `content`: allow ones based on what the element shows. */
  describe(el: Element, selector: string, content: boolean): Locator[]
  /**
   * The element `selector` matches; failing that, the one a backup matches, with that backup's index.
   * `control`: a backup must find that kind of form control, as the step sets its value or types in it.
   * When a backup found it, `selector` is one for the element now, to replace the step's: only a test id, id, name or
   * aria-label that the element alone has, as a path could later match another element before the backups are tried.
   */
  find(selector: string, fallbacks: Locator[], control?: Control): { el: Element; via?: number; selector?: string } | null
}

/**
 * Finds elements by role and name, visible text or a test-id attribute. Runs inside the page, both
 * while recording and on replay, so both sides agree on roles and names. It is serialised with
 * toString(), so it must not reference anything outside its own body.
 */
export function locatorKit(): LocatorKit {
  const norm = (v: string): string => v.replace(/\s+/g, ' ').trim()
  const textOf = (el: Element): string => norm((el instanceof HTMLElement ? el.innerText : el.textContent) ?? '')
  const testIds = ['data-testid', 'data-test', 'data-qa'] as const
  // Roles whose accessible name comes from what the element shows.
  const nameFromContent = [
    'button',
    'link',
    'heading',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'treeitem',
    'checkbox',
    'radio',
    'switch',
    'cell',
    'columnheader',
    'rowheader'
  ]

  const roleOf = (el: Element): string => {
    const explicit = (el.getAttribute('role') ?? '').trim().toLowerCase().split(/\s+/)[0]
    if (explicit) return ['none', 'presentation', 'generic'].includes(explicit) ? '' : explicit
    const tag = el.tagName.toLowerCase()
    if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : ''
    if (tag === 'button') return 'button'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'option') return 'option'
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'img') return el.getAttribute('alt') ? 'img' : ''
    if (el instanceof HTMLSelectElement) return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
    if (el instanceof HTMLInputElement) {
      const t = el.type
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button'
      if (t === 'checkbox' || t === 'radio') return t
      if (t === 'range') return 'slider'
      if (t === 'number') return 'spinbutton'
      if (t === 'search') return 'searchbox'
      if (['text', 'email', 'tel', 'url', 'password'].includes(t)) return 'textbox'
    }
    return ''
  }

  // The label's text without its nested controls'; read in place, as cloning would run custom elements' constructors.
  const labelText = (label: HTMLLabelElement): string => {
    let text = ''
    const walk = (node: Node): void =>
      node.childNodes.forEach((c) => {
        if (c.nodeType === Node.TEXT_NODE) text += c.textContent ?? ''
        else if (c instanceof Element && !c.matches('input,select,textarea,button')) walk(c)
      })
    walk(label)
    return norm(text)
  }

  /** A simplified accessible name: the same on both sides matters more than matching the spec exactly. */
  const nameOf = (el: Element, role: string): { name: string; fromContent: boolean } => {
    const fixed = (name: string): { name: string; fromContent: boolean } => ({ name, fromContent: false })
    const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    const labelledBy = norm(ids.map((id) => document.getElementById(id)).map((l) => (l ? textOf(l) : '')).join(' '))
    if (labelledBy) return fixed(labelledBy)
    const aria = norm(el.getAttribute('aria-label') ?? '')
    if (aria) return fixed(aria)
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      const labels = norm(Array.from(el.labels ?? []).map(labelText).join(' '))
      if (labels) return fixed(labels)
      if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type) && norm(el.value)) return fixed(norm(el.value))
      if (el instanceof HTMLInputElement && el.type === 'image' && norm(el.alt)) return fixed(norm(el.alt))
      const placeholder = norm(el.getAttribute('placeholder') ?? '')
      if (placeholder) return fixed(placeholder)
    } else if (el instanceof HTMLImageElement) {
      if (norm(el.alt)) return fixed(norm(el.alt))
    } else if (nameFromContent.includes(role)) {
      // An icon-only button is named by its image's alt text.
      const alts = (): string =>
        norm(
          Array.from(el.querySelectorAll('img[alt]'))
            .filter(shown)
            .map((img) => (img as HTMLImageElement).alt)
            .join(' ')
        )
      const text = textOf(el) || alts()
      if (text) return { name: text, fromContent: true }
    }
    return fixed(norm(el.getAttribute('title') ?? ''))
  }

  const all = (selector: string): Element[] => {
    try {
      return Array.from(document.querySelectorAll(selector))
    } catch {
      return []
    }
  }

  // Hidden copies (say, a collapsed mobile menu or a template) don't count against a match, and can't win one.
  const shown = (el: Element): boolean =>
    typeof el.checkVisibility === 'function' ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0

  const matching = (loc: Locator): Element[] => {
    if (loc.kind === 'testid') return all(`[${loc.attr}]`).filter((el) => el.getAttribute(loc.attr) === loc.value && shown(el))
    if (loc.kind === 'text') return /^[a-z][a-z0-9-]*$/i.test(loc.tag) ? all(loc.tag).filter((el) => shown(el) && textOf(el) === loc.text) : []
    return all('*').filter((el) => roleOf(el) === loc.role && shown(el) && nameOf(el, loc.role).name === loc.name)
  }

  // The fields the recorder records typing in.
  const isControl = (el: Element, control: Control): boolean => {
    if (el.matches(':disabled') || el.closest('[inert]')) return false // it can't take focus, a value or Enter
    if (control === 'select') return el instanceof HTMLSelectElement
    if (control === 'file') return el instanceof HTMLInputElement && el.type === 'file'
    if (el instanceof HTMLTextAreaElement) return control === 'field'
    const notText = ['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color']
    return el instanceof HTMLInputElement && !notText.includes(el.type)
  }

  const quote = (v: string): string => '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
  /** Whether `sel` matches `el` and nothing else. */
  const onlyMatches = (sel: string, el: Element): boolean => {
    try {
      const found = document.querySelectorAll(sel)
      return found.length === 1 && found[0] === el
    } catch {
      return false
    }
  }

  /** A test id, id, name or aria-label only `el` has, as a selector. */
  const ownSelector = (el: Element): string | undefined => {
    const tag = el.tagName.toLowerCase()
    for (const attr of testIds) {
      const v = el.getAttribute(attr)
      if (v && onlyMatches(`[${attr}=${quote(v)}]`, el)) return `[${attr}=${quote(v)}]`
    }
    if (el.id && onlyMatches('#' + CSS.escape(el.id), el)) return '#' + CSS.escape(el.id)
    for (const attr of ['name', 'aria-label']) {
      const v = el.getAttribute(attr)
      if (v && onlyMatches(`${tag}[${attr}=${quote(v)}]`, el)) return `${tag}[${attr}=${quote(v)}]`
    }
    return undefined
  }

  const selectorFor = (el: Element, skip?: (sibling: Element) => boolean): string => {
    const own = ownSelector(el)
    if (own) return own
    const parts: string[] = []
    let cur: Element | null = el
    while (cur && cur !== document.documentElement) {
      if (cur !== el && cur.id && onlyMatches('#' + CSS.escape(cur.id), cur)) {
        parts.unshift('#' + CSS.escape(cur.id))
        break
      }
      let part = cur.tagName.toLowerCase()
      const parent: Element | null = cur.parentElement
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName && (c === cur || !skip?.(c)))
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`
      }
      parts.unshift(part)
      cur = parent
    }
    return parts.join(' > ')
  }

  return {
    selectorFor,
    describe(el, selector, content) {
      const out: Locator[] = []
      const add = (loc: Locator): void => {
        const found = matching(loc)
        if (found.length === 1 && found[0] === el) out.push(loc)
      }
      for (const attr of testIds) {
        const value = el.getAttribute(attr)
        if (value && !selector.startsWith(`[${attr}=`)) add({ kind: 'testid', attr, value })
      }
      const role = roleOf(el)
      if (role) {
        const { name, fromContent } = nameOf(el, role)
        if (name && name.length <= 100 && (content || !fromContent)) add({ kind: 'role', role, name })
      }
      const formField = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement
      if (content && !formField) {
        const text = textOf(el)
        if (text && text.length <= 80) add({ kind: 'text', tag: el.tagName.toLowerCase(), text })
      }
      return out
    },
    find(selector, fallbacks, control) {
      const el = document.querySelector(selector) // an invalid selector throws, as it did before backups
      if (el) return { el }
      for (let i = 0; i < fallbacks.length; i++) {
        // Unique first: an ambiguous backup mustn't become unique by dropping the wrong kind of control.
        const found = matching(fallbacks[i])
        if (found.length === 1 && (!control || isControl(found[0], control))) return { el: found[0], via: i, selector: ownSelector(found[0]) }
      }
      return null
    }
  }
}

/** An expression that evaluates to `{ el, via, selector }` for the step's element, or null. */
export function findExpression(selector: string, fallbacks: Locator[] = [], control?: Control): string {
  return `(${locatorKit.toString()})().find(${JSON.stringify(selector)}, ${JSON.stringify(fallbacks)}, ${JSON.stringify(control ?? null)})`
}
