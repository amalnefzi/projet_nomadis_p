import { useEffect, useState } from 'react'
import { applyTheme, persistTheme, readStoredTheme } from './themeMode.js'

export default function ThemeToggle({ className = '' }) {
  const [theme, setTheme] = useState(readStoredTheme)
  useEffect(() => { applyTheme(theme) }, [theme])
  const dark = theme === 'dark'
  function toggle() {
    const next = dark ? 'light' : 'dark'
    persistTheme(next)
    setTheme(next)
  }
  const label = dark ? 'Passer au mode clair' : 'Passer au mode sombre'
  return <button type="button" className={'theme-toggle ' + className} onClick={toggle} aria-label={label} title={label} aria-pressed={dark}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dark
        ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>
        : <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />}
    </svg>
    <span>{dark ? 'Mode clair' : 'Mode sombre'}</span>
  </button>
}
