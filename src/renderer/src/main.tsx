import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import { App } from './App'
import { followSystemTheme } from './lib/theme'
import './styles.css'

followSystemTheme()

createRoot(document.getElementById('root')!).render(<App />)
