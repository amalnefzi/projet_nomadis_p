const test = require('node:test')
const assert = require('node:assert/strict')
const { app, __testables } = require('../server')
const { signAppToken } = require('../auth_service')
let server, baseUrl
test.before(async () => {
  process.env.DISABLE_AUTH_FOR_TESTS = ''
  server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})
test.after(async () => {
  await new Promise(resolve => server.close(resolve))
  await __testables.closeOpenHandles()
})

test('HTTP editing and validation reject unauthenticated users and commercial roles', async () => {
  const token = signAppToken({ code: 'test-commercial', role: 'commercial', commercial_code: 'A' })
  for (const path of ['/api/tournees/drafts/nonexistent/reassign', '/api/tournees/next-best-visits/validate']) {
    const unsigned = await fetch(baseUrl + path, { method: 'POST' })
    assert.equal(unsigned.status, 401)
    const commercial = await fetch(baseUrl + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
    assert.equal(commercial.status, 403)
  }
})

test('HTTP manager reaches the new handlers; malformed requests fail before any database mutation', async () => {
  const token = signAppToken({ code: 'test-manager', role: 'manager' })
  for (const [path, pattern] of [
    ['/api/tournees/drafts/nonexistent/reassign', /motif/],
    ['/api/tournees/next-best-visits/validate', /brouillon sauvegarde/]
  ]) {
    const response = await fetch(baseUrl + path, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(response.status, 400)
    assert.match((await response.json()).message, pattern)
  }
})
