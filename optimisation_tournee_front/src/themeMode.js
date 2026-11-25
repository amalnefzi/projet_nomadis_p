// Light / dark mode. The choice is stored on <html data-theme="..."> so one
// stylesheet (darkMode.css) restyles every screen, including inline styles.
const STORAGE_KEY = 'nomadis-theme'

export function readStoredTheme() {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (stored === 'dark' || stored === 'light') return stored
  } catch { /* storage can be blocked */ }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light'
}

export function persistTheme(theme) {
  try { window.localStorage.setItem(STORAGE_KEY, theme) } catch { /* ignore */ }
}
