export const AUTH_SESSION_EVENT = 'nomadis-auth-session'

export function tokenExpiresAt(token) {
  try {
    const payload = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const { exp } = JSON.parse(atob(payload))
    return Number.isFinite(exp) ? exp * 1000 : 0
  } catch {
    return 0
  }
}

export function isSessionExpired(auth, now = Date.now()) {
  return !auth?.token || tokenExpiresAt(auth.token) <= now
}
