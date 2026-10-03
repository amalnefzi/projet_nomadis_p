import axios from 'axios'
import { API_URL } from './apiConfig.js'
import { AUTH_SESSION_EVENT, isSessionExpired } from './authSession.js'

const AUTH_STORAGE_KEY = 'nomadis_auth'

export function loadStoredAuth() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY)
    const auth = raw ? JSON.parse(raw) : null
    if (auth && isSessionExpired(auth)) {
      saveStoredAuth(null)
      return null
    }
    return auth
  } catch {
    return null
  }
}

export function saveStoredAuth(auth) {
  try {
    if (auth) {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(auth))
    } else {
      localStorage.removeItem(AUTH_STORAGE_KEY)
    }
  } catch {
    // localStorage indisponible (navigation privee, etc.) : l'auth ne survivra pas a un
    // refresh mais l'appli reste utilisable pour la session en cours.
  }
  window.dispatchEvent(new CustomEvent(AUTH_SESSION_EVENT, { detail: auth }))
}

const apiClient = axios.create({ baseURL: API_URL })

apiClient.interceptors.request.use(config => {
  const auth = loadStoredAuth()
  if (auth?.token) {
    config.headers = config.headers || {}
    config.headers.Authorization = `Bearer ${auth.token}`
  }
  return config
})

apiClient.interceptors.response.use(response => response, error => {
  if (error.response?.status === 401 && error.config?.url !== '/api/auth/login') {
    const auth = loadStoredAuth()
    // A delayed response from an old session must not log out a newer login.
    if (auth?.token && error.config?.headers?.Authorization === `Bearer ${auth.token}`) {
      saveStoredAuth(null)
    }
  }
  return Promise.reject(error)
})

export default apiClient
