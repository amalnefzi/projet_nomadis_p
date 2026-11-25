import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './theme.css'
import './index.css'
import { applyTheme, readStoredTheme } from './themeMode.js'
import App from './App.jsx'
import { AuthProvider } from './AuthContext.jsx'
import './polish.css'
import './saasTheme.css'
import './darkMode.css'
import './designSystem.css'
import './components.css'
import './excelTheme.css'

applyTheme(readStoredTheme())

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
)
