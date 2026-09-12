import axios from 'axios'
import { API_URL } from './apiConfig'

const AUTH_STORAGE_KEY = 'nomadis_auth'

export function loadStoredAuth() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY)
    return raw ? JSON.parse(raw) : null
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

export default apiClient
