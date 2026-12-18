import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { App } from './App'

// Apply cached or QA-override skin & theme before first paint to avoid a colour flash.
try {
  const root = document.documentElement
  const params = new URLSearchParams(window.location.search)
  const qSkin = params.get('skin')
  const qTheme = params.get('theme')
  if (params.get('screenshot') === '1') {
    root.classList.add('tboat-screenshot')
  }
  root.dataset.skin = qSkin || localStorage.getItem('tboat:skin') || 'shuimo'
  const theme = qTheme || localStorage.getItem('tboat:theme')
  const dark =
    theme === 'dark' || (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  root.classList.toggle('dark', Boolean(dark))
} catch {
  // ignore
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
