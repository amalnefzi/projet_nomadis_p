import { useEffect, useMemo, useState } from 'react'
import apiClient, { loadStoredAuth, saveStoredAuth } from './apiClient'
import { AuthContext } from './authContextCore'
import { AUTH_SESSION_EVENT, isSessionExpired, tokenExpiresAt } from './authSession.js'

export function AuthProvider({ children }) {
  const [auth, setAuth] = useState(() => loadStoredAuth())

  useEffect(() => {
    const onSessionChange = event => setAuth(event.detail)
    const onStorageChange = event => {
      if (event.key === 'nomadis_auth' || event.key === null) setAuth(loadStoredAuth())
    }
    window.addEventListener(AUTH_SESSION_EVENT, onSessionChange)
    window.addEventListener('storage', onStorageChange)
    return () => {
      window.removeEventListener(AUTH_SESSION_EVENT, onSessionChange)
      window.removeEventListener('storage', onStorageChange)
    }
  }, [])

  useEffect(() => {
    if (!auth?.token) return
    let timer
    const checkExpiry = () => {
      if (isSessionExpired(auth)) {
        saveStoredAuth(null)
      } else {
        timer = setTimeout(checkExpiry, Math.min(tokenExpiresAt(auth.token) - Date.now(), 2147483647))
      }
    }
    checkExpiry()
    return () => clearTimeout(timer)
  }, [auth])

  const value = useMemo(() => ({
    isAuthenticated: Boolean(auth?.token) && !isSessionExpired(auth),
    role: auth?.role ?? null,
    code: auth?.code ?? null,
    commercialCode: auth?.commercial_code ?? null,
    isManager: auth?.role === 'manager',
    async login(login, password, { remember = true } = {}) {
      const response = await apiClient.post('/api/auth/login', { login, password })
      const nextAuth = {
        token: response.data.token,
        role: response.data.role,
        code: response.data.code,
        commercial_code: response.data.commercial_code
      }
      saveStoredAuth(nextAuth, { remember })
      setAuth(nextAuth)
    },
    logout() {
      saveStoredAuth(null)
      setAuth(null)
    }
  }), [auth])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
