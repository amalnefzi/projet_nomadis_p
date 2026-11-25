import axios from 'axios'
import { API_URL } from './apiConfig.js'
import { AUTH_SESSION_EVENT, isSessionExpired } from './authSession.js'

const AUTH_STORAGE_KEY = 'nomadis_auth'

// Session "Se souvenir de moi" : localStorage (survit a la fermeture du navigateur), sinon
// sessionStorage (s'arrete avec l'onglet). La lecture regarde les deux. Un stockage absent ou
// bloque (navigation privee, tests) est simplement ignore.
function storage(name) {
  try {
    return globalThis[name] || null
  } catch {
    return null
  }
}

function readAuth(name) {
  try {
    const raw = storage(name)?.getItem(AUTH_STORAGE_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function loadStoredAuth() {
  const auth = readAuth('localStorage') || readAuth('sessionStorage')
  if (auth && isSessionExpired(auth)) {
    saveStoredAuth(null)
    return null
  }
  return auth
}

export function saveStoredAuth(auth, { remember = true } = {}) {
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      storage(name)?.removeItem(AUTH_STORAGE_KEY)
    } catch {
      // Stockage bloque : rien a effacer.
    }
  }
  if (auth) {
    try {
      storage(remember ? 'localStorage' : 'sessionStorage')?.setItem(AUTH_STORAGE_KEY, JSON.stringify(auth))
    } catch {
      // Stockage indisponible : l'auth ne survivra pas a un refresh mais l'appli reste
      // utilisable pour la session en cours.
    }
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
