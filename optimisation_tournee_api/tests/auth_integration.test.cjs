'use strict'

// End-to-end HTTP check of the auth wiring (Express middleware chain, not just the pure
// auth_service.js functions). Needs a reachable DB for the login route (it does a real
// SELECT against `users`) -- expected to fail gracefully in CI without one (see
// .github/workflows/ci.yml `continue-on-error` on the api-node job), passes locally.

const test = require('node:test')
const assert = require('node:assert/strict')

const { app, __testables } = require('../server')
const { signAppToken } = require('../auth_service')

let server
let baseUrl

test.before(async () => {
  // The test:node npm script sets these globally so the rest of the suite can call
  // protected routes without a token -- this file specifically exercises the real
  // (non-bypassed) auth behavior, so it must be off for the whole file.
  process.env.DISABLE_AUTH_FOR_TESTS = ''

  await new Promise(resolve => {
    server = app.listen(0, resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

test.after(async () => {
  await new Promise(resolve => server.close(resolve))
  await __testables.closeOpenHandles()
})

test('GET /health stays open without a token', async () => {
  const res = await fetch(`${baseUrl}/health`)
  assert.equal(res.status, 200)
})

test('a protected /api route rejects a request with no token', async () => {
  const res = await fetch(`${baseUrl}/api/tournees/options`)
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.status, 'error')
})

test('POST /api/auth/login rejects an unknown login', async () => {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: 'this-login-does-not-exist@example.com', password: 'whatever' })
  })
  assert.equal(res.status, 401)
})

test('a manager-only route rejects a commercial token with 403 and accepts a manager token', async () => {
  // Uses a start-tour route with a tournee code that does not exist, on purpose: it fails
  // fast with an ordinary business error once past the auth gate, instead of triggering a
  // real side effect (unlike e.g. /api/train-ia, which actually spawns a full Python
  // retrain subprocess -- do not reuse that route for this kind of smoke test).
  const bogusTourneeCode = 'DOES-NOT-EXIST-AUTH-TEST'
  const url = `${baseUrl}/api/tournees/recovery-coverage/validated-tours/${bogusTourneeCode}/start`
  const commercialToken = signAppToken({ code: '36', role: 'commercial', commercial_code: '36' })
  const managerToken = signAppToken({ code: '7', role: 'manager', commercial_code: '7' })

  const asCommercial = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${commercialToken}` }
  })
  assert.equal(asCommercial.status, 403)

  const asManager = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerToken}` }
  })
  // Not asserting 200: the tournee code is bogus on purpose. Anything other than 401/403
  // proves requireManager let the manager through to the real business logic.
  assert.ok(![401, 403].includes(asManager.status))
})

test('a valid token with a garbage signature is rejected', async () => {
  const res = await fetch(`${baseUrl}/api/tournees/options`, {
    headers: { Authorization: 'Bearer not-a-real-jwt' }
  })
  assert.equal(res.status, 401)
})
