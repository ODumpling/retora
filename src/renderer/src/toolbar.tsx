import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import { ArrowLeft, ArrowRight, RotateCw, X } from 'lucide-react'
import type { InAppNavAction, InAppNavState } from '../../shared/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { api, errorText } from '@/lib/app'
import { followSystemTheme } from '@/lib/theme'
import './styles.css'

followSystemTheme()

const mac = navigator.userAgent.includes('Mac')
const key = (k: string): string => (mac ? `⌘${k}` : `Ctrl+${k}`)

/** Back, forward, reload and an address bar above the in-app browser's page. */
function Toolbar() {
  const [state, setState] = useState<InAppNavState>({ url: '', canGoBack: false, canGoForward: false, loading: false })
  /** What the user is typing in the address bar; null shows the page's address. */
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const address = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const offState = api.on('inapp:state', (s: InAppNavState) => setState(s))
    const offFocus = api.on('inapp:focus-address', () => address.current?.select())
    void api.invoke<InAppNavState>('inapp:state').then(setState)
    return () => {
      offState()
      offFocus()
    }
  }, [])

  const nav = async (action: InAppNavAction): Promise<boolean> => {
    setError('')
    try {
      await api.invoke('inapp:navigate', action)
      return true
    } catch (err) {
      setError(errorText(err))
      return false
    }
  }

  const go = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (draft === null || !draft.trim()) return setDraft(null)
    if (!(await nav({ type: 'go', url: draft }))) return // keep the typing to fix it
    setDraft(null)
    address.current?.blur()
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return
    setDraft(null)
    setError('')
    address.current?.select()
  }

  const shown = draft ?? (state.url === 'about:blank' ? '' : state.url)
  return (
    <form onSubmit={(e) => void go(e)} className="flex h-11 items-center gap-1 border-b bg-card px-2" aria-label="Browser controls">
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Back" title={`Back (${key('[')})`} disabled={!state.canGoBack} onClick={() => void nav({ type: 'back' })}>
        <ArrowLeft />
      </Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Forward" title={`Forward (${key(']')})`} disabled={!state.canGoForward} onClick={() => void nav({ type: 'forward' })}>
        <ArrowRight />
      </Button>
      {state.loading ? (
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Stop" title="Stop loading (Esc)" onClick={() => void nav({ type: 'stop' })}>
          <X />
        </Button>
      ) : (
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Reload" title={`Reload (${key('R')})`} onClick={() => void nav({ type: 'reload' })}>
          <RotateCw />
        </Button>
      )}
      <Input
        ref={address}
        aria-label="Address"
        title={error || `Address (${key('L')})`}
        aria-invalid={!!error || undefined}
        className="ml-1 h-8 rounded-full bg-background px-3.5 text-[13px]"
        placeholder="Type an address"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={shown}
        onChange={(e) => {
          setDraft(e.target.value)
          setError('')
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => !error && setDraft(null)}
        onKeyDown={onKeyDown}
      />
    </form>
  )
}

createRoot(document.getElementById('root')!).render(<Toolbar />)
