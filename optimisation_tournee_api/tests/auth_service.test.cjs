'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

// Self-contained: does not rely on .env being loaded (CI has none), and must not clobber
// a real JWT_SECRET if this file ever runs in the same process as server.js.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-unit-tests'

const {
  resolveAppRole,
  normalizeBcryptHashTag,
  verifyLaravelPassword,
  authenticateUser,
  signAppToken,
  verifyAppToken,
  resolveAuthorizedCommercialCodes,
  isAuthorizedForCommercial,
  extractBearerToken,
  isAuthTestBypassEnabled,
  verifyJwt,
  requireManager
} = require('../auth_service')

const bcrypt = require('bcryptjs')

test('resolveAppRole maps the real role_code/isadmin distribution seen in the DB', () => {
  assert.equal(resolveAppRole({ role_code: 'commercial', isadmin: 0 }), 'commercial')
  assert.equal(resolveAppRole({ role_code: 'admin', isadmin: 1 }), 'manager')
  assert.equal(resolveAppRole({ role_code: 'superviseur', isadmin: 0 }), 'manager')
  assert.equal(resolveAppRole({ role_code: 'controle', isadmin: 0 }), null)
  assert.equal(resolveAppRole({ role_code: 'controle_stock', isadmin: 0 }), null)
  assert.equal(resolveAppRole({ role_code: 'client', isadmin: 0 }), null)
  assert.equal(resolveAppRole({ role_code: 'DAWARGI', isadmin: 0 }), null)
  // isadmin=1 wins even on an otherwise-unrecognized role_code (e.g. the DAWARGI/isadmin=1 row seen in the DB).
  assert.equal(resolveAppRole({ role_code: 'DAWARGI', isadmin: 1 }), 'manager')
  assert.equal(resolveAppRole(null), null)
})

test('normalizeBcryptHashTag rewrites the Laravel $2y$ tag to $2a$ and leaves others untouched', () => {
  assert.equal(normalizeBcryptHashTag('$2y$10$abcdefghijklmnopqrstuv'), '$2a$10$abcdefghijklmnopqrstuv')
  assert.equal(normalizeBcryptHashTag('$2b$10$abcdefghijklmnopqrstuv'), '$2b$10$abcdefghijklmnopqrstuv')
  assert.equal(normalizeBcryptHashTag(''), '')
})

test('verifyLaravelPassword accepts a matching password through the $2y$ -> $2a$ rewrite', async () => {
  const laravelStyleHash = bcrypt.hashSync('correct-horse', 10).replace('$2a$', '$2y$')
  assert.equal(await verifyLaravelPassword('correct-horse', laravelStyleHash), true)
  assert.equal(await verifyLaravelPassword('wrong-password', laravelStyleHash), false)
  assert.equal(await verifyLaravelPassword('', laravelStyleHash), false)
  assert.equal(await verifyLaravelPassword('correct-horse', ''), false)
})

test('authenticateUser reads the existing users table read-only and rejects unknown roles', async () => {
  const hash = bcrypt.hashSync('secret123', 10).replace('$2a$', '$2y$')
  const queries = []
  const fakeQueryExecutor = async (sql, params) => {
    queries.push({ sql, params })
    if (params[0] === 'manager.login') {
      return [{ code: '7', password: hash, role_code: 'admin', isadmin: 1 }]
    }
    if (params[0] === 'commercial.login') {
      return [{ code: '36', password: hash, role_code: 'commercial', isadmin: 0 }]
    }
    if (params[0] === 'unauthorized.login') {
      return [{ code: '9', password: hash, role_code: 'controle', isadmin: 0 }]
    }
    return []
  }

  const manager = await authenticateUser(fakeQueryExecutor, 'manager.login', 'secret123')
  assert.deepEqual(manager, { code: '7', role: 'manager', commercial_code: '7' })

  const commercial = await authenticateUser(fakeQueryExecutor, 'commercial.login', 'secret123')
  assert.deepEqual(commercial, { code: '36', role: 'commercial', commercial_code: '36' })

  assert.equal(await authenticateUser(fakeQueryExecutor, 'unauthorized.login', 'secret123'), null)
  assert.equal(await authenticateUser(fakeQueryExecutor, 'manager.login', 'wrong-password'), null)
  assert.equal(await authenticateUser(fakeQueryExecutor, 'unknown.login', 'secret123'), null)
  assert.equal(await authenticateUser(fakeQueryExecutor, '', 'secret123'), null)
  assert.equal(await authenticateUser(fakeQueryExecutor, 'manager.login', ''), null)

  // Only ever SELECTs, never writes.
  assert.ok(queries.every(q => /^\s*SELECT/i.test(q.sql)))
})

test('signAppToken / verifyAppToken round-trip the user identity', () => {
  const token = signAppToken({ code: '36', role: 'commercial', commercial_code: '36' })
  const payload = verifyAppToken(token)
  assert.equal(payload.code, '36')
  assert.equal(payload.role, 'commercial')
  assert.equal(payload.commercial_code, '36')
  assert.equal(verifyAppToken('not-a-real-token'), null)
})

test('resolveAuthorizedCommercialCodes gives a manager full access and pins a commercial to their own code', () => {
  const manager = { role: 'manager', commercial_code: null }
  const commercial = { role: 'commercial', commercial_code: '36' }

  assert.deepEqual(resolveAuthorizedCommercialCodes(manager, ['1', '2', '3']), ['1', '2', '3'])
  assert.deepEqual(resolveAuthorizedCommercialCodes(manager, '5'), ['5'])
  assert.deepEqual(resolveAuthorizedCommercialCodes(manager, null), [])

  // A commercial is ALWAYS pinned to their own code, even if they request someone else's.
  assert.deepEqual(resolveAuthorizedCommercialCodes(commercial, ['1', '2', '3']), ['36'])
  assert.deepEqual(resolveAuthorizedCommercialCodes(commercial, null), ['36'])

  assert.deepEqual(resolveAuthorizedCommercialCodes(null, ['1']), [])
})

test('isAuthorizedForCommercial: manager always yes, commercial only on their own tour', () => {
  const manager = { role: 'manager', commercial_code: null }
  const commercial = { role: 'commercial', commercial_code: '36' }

  assert.equal(isAuthorizedForCommercial(manager, '1'), true)
  assert.equal(isAuthorizedForCommercial(manager, '999'), true)
  assert.equal(isAuthorizedForCommercial(commercial, '36'), true)
  assert.equal(isAuthorizedForCommercial(commercial, '1'), false)
  assert.equal(isAuthorizedForCommercial(commercial, null), false)
  assert.equal(isAuthorizedForCommercial(null, '36'), false)
})

test('extractBearerToken parses the Authorization header case-insensitively', () => {
  assert.equal(extractBearerToken({ headers: { authorization: 'Bearer abc.def.ghi' } }), 'abc.def.ghi')
  assert.equal(extractBearerToken({ headers: { authorization: 'bearer abc.def.ghi' } }), 'abc.def.ghi')
  assert.equal(extractBearerToken({ headers: {} }), null)
  assert.equal(extractBearerToken({ headers: { authorization: 'Basic xyz' } }), null)
})

test('isAuthTestBypassEnabled requires BOTH NODE_ENV=test AND the explicit flag', () => {
  const originalNodeEnv = process.env.NODE_ENV
  const originalFlag = process.env.DISABLE_AUTH_FOR_TESTS
  try {
    process.env.NODE_ENV = 'test'
    process.env.DISABLE_AUTH_FOR_TESTS = '1'
    assert.equal(isAuthTestBypassEnabled(), true)

    process.env.DISABLE_AUTH_FOR_TESTS = ''
    assert.equal(isAuthTestBypassEnabled(), false)

    process.env.NODE_ENV = 'production'
    process.env.DISABLE_AUTH_FOR_TESTS = '1'
    assert.equal(isAuthTestBypassEnabled(), false, 'must never bypass in production even if the flag leaks')
  } finally {
    process.env.NODE_ENV = originalNodeEnv
    process.env.DISABLE_AUTH_FOR_TESTS = originalFlag
  }
})

function buildFakeResponse() {
  const res = { statusCode: null, body: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = payload => { res.body = payload; return res }
  return res
}

test('verifyJwt rejects a missing/invalid token with 401 and accepts a valid one', () => {
  // Force the test bypass off for this test: it exercises the real check, and npm's
  // test:node script sets NODE_ENV=test + DISABLE_AUTH_FOR_TESTS=1 globally so the whole
  // suite can call protected routes without a token.
  const originalFlag = process.env.DISABLE_AUTH_FOR_TESTS
  process.env.DISABLE_AUTH_FOR_TESTS = ''
  try {
    const noTokenReq = { headers: {} }
    const noTokenRes = buildFakeResponse()
    let nextCalled = false
    verifyJwt(noTokenReq, noTokenRes, () => { nextCalled = true })
    assert.equal(nextCalled, false)
    assert.equal(noTokenRes.statusCode, 401)

    const token = signAppToken({ code: '36', role: 'commercial', commercial_code: '36' })
    const validReq = { headers: { authorization: `Bearer ${token}` } }
    const validRes = buildFakeResponse()
    verifyJwt(validReq, validRes, () => { nextCalled = true })
    assert.equal(nextCalled, true)
    assert.deepEqual(validReq.user, { code: '36', role: 'commercial', commercial_code: '36' })
  } finally {
    process.env.DISABLE_AUTH_FOR_TESTS = originalFlag
  }
})

test('requireManager rejects a commercial with 403 and lets a manager through', () => {
  const commercialReq = { user: { role: 'commercial' } }
  const commercialRes = buildFakeResponse()
  let nextCalled = false
  requireManager(commercialReq, commercialRes, () => { nextCalled = true })
  assert.equal(nextCalled, false)
  assert.equal(commercialRes.statusCode, 403)

  const managerReq = { user: { role: 'manager' } }
  const managerRes = buildFakeResponse()
  requireManager(managerReq, managerRes, () => { nextCalled = true })
  assert.equal(nextCalled, true)
})
