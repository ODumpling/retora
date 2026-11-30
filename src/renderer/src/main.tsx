import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import { App } from './App'
import './styles.css'

// Follow the system's light or dark appearance.
const dark = window.matchMedia('(prefers-color-scheme: dark)')
const applyTheme = (): void => void document.documentElement.classList.toggle('dark', dark.matches)
applyTheme()
dark.addEventListener('change', applyTheme)

createRoot(document.getElementById('root')!).render(<App />)
