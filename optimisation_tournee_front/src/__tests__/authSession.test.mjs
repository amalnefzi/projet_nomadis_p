import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import apiClient, { loadStoredAuth, saveStoredAuth } from '../apiClient.js'
import { AUTH_SESSION_EVENT, isSessionExpired } from '../authSession.js'

const originalWindow = globalThis.window
const originalStorage = globalThis.localStorage
const values = new Map()
globalThis.window = new EventTarget()
globalThis.localStorage = {
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: key => values.delete(key)
}
after(() => {
  globalThis.window = originalWindow
  globalThis.localStorage = originalStorage
})
beforeEach(() => values.clear())
const session = (exp, id = 'one') => ({ token: `header.${btoa(JSON.stringify({ exp, id }))}.signature`, role: 'commercial' })
const unauthorized = async config => {
  const error = new Error('Unauthorized')
  Object.assign(error, { config, response: { status: 401 } })
  throw error
}

test('expired or malformed stored tokens cannot restore an authenticated session', () => {
  const expired = session(Math.floor(Date.now() / 1000) - 1)
  saveStoredAuth(expired)
  assert.equal(loadStoredAuth(), null)
  assert.equal(localStorage.getItem('nomadis_auth'), null)
  assert.equal(isSessionExpired({ token: 'invalid' }), true)
  assert.equal(isSessionExpired(session(100), 100000), true)
})

test('401 clears the active session and notifies the auth provider', async () => {
  const current = session(Math.floor(Date.now() / 1000) + 3600)
  saveStoredAuth(current)
  let notification = 'none'
  window.addEventListener(AUTH_SESSION_EVENT, event => { notification = event.detail }, { once: true })
  await assert.rejects(apiClient.get('/api/protected', { adapter: unauthorized }), /Unauthorized/)
  assert.equal(notification, null)
  assert.equal(loadStoredAuth(), null)
})

test('a delayed 401 from an old token preserves a newer session', async () => {
  saveStoredAuth(session(Math.floor(Date.now() / 1000) + 3600, 'old'))
  const next = session(Math.floor(Date.now() / 1000) + 3600, 'new')
  await assert.rejects(apiClient.get('/api/protected', { adapter: async config => {
    saveStoredAuth(next)
    return unauthorized(config)
  } }), /Unauthorized/)
  assert.equal(loadStoredAuth().token, next.token)
})

test('failed login and a forbidden operation do not discard a valid session', async () => {
  const current = session(Math.floor(Date.now() / 1000) + 3600)
  saveStoredAuth(current)
  await assert.rejects(apiClient.post('/api/auth/login', {}, { adapter: unauthorized }), /Unauthorized/)
  await assert.rejects(apiClient.get('/api/protected', { adapter: async config => {
    const error = new Error('Forbidden')
    Object.assign(error, { config, response: { status: 403 } })
    throw error
  } }), /Forbidden/)
  assert.equal(loadStoredAuth().token, current.token)
})
