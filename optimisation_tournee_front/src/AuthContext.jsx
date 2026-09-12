import { useMemo, useState } from 'react'
import apiClient, { loadStoredAuth, saveStoredAuth } from './apiClient'
import { AuthContext } from './authContextCore'

export function AuthProvider({ children }) {
  const [auth, setAuth] = useState(() => loadStoredAuth())

  const value = useMemo(() => ({
    isAuthenticated: Boolean(auth?.token),
    role: auth?.role ?? null,
    code: auth?.code ?? null,
    commercialCode: auth?.commercial_code ?? null,
    isManager: auth?.role === 'manager',
    async login(login, password) {
      const response = await apiClient.post('/api/auth/login', { login, password })
      const nextAuth = {
        token: response.data.token,
        role: response.data.role,
        code: response.data.code,
        commercial_code: response.data.commercial_code
      }
      saveStoredAuth(nextAuth)
      setAuth(nextAuth)
    },
    logout() {
      saveStoredAuth(null)
      setAuth(null)
    }
  }), [auth])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
