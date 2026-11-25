const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const express = require('express')
const { performanceSnapshot, registerModelPerformanceRoutes } = require('../model_performance_routes')
const { verifyJwt, signAppToken } = require('../auth_service')

test('partial metrics preserve zero and unknown values without inventing a successful strategy', () => {
  const data = performanceSnapshot({ purchase: { metrics: { auc: 0, accuracy: '98', brier: null } },
    targets: { qte_if_buy: { selected: 'unexpected', constant_value: 0 } }, secret: 'private' }, 'test')
  assert.equal(data.purchase.metrics.auc, 0)
  assert.equal(data.purchase.metrics.accuracy, null)
  assert.equal(data.purchase.metrics.brier, null)
  assert.equal(data.targets.qte_if_buy.constant_value, 0)
  assert.equal(data.targets.qte_if_buy.selected, null)
  assert.equal(data.final_model.consistency_passed, null)
  assert.equal(data.secret, undefined)
  for (const value of [null, [], {}, 'invalid']) assert.throws(() => performanceSnapshot(value, 'test'))
})

test('recorded report keeps pre-refit calibration separate from final-model reference and constants', async () => {
  const source = JSON.parse(await fs.readFile(path.join(__dirname, '../model_strategy.json'), 'utf8'))
  const data = performanceSnapshot(source, 'test')
  assert.equal(data.purchase.expected_to_actual_buyers_ratio, source.purchase.calibration.expected_to_actual_buyers_ratio)
  assert.equal(data.reference.purchase_probability_pct, source.reference.purchase_probability_pct)
  assert.equal(data.reference.computed_on, source.reference.computed_on)
  for (const key of ['ca_if_buy', 'qte_if_buy', 'price_if_buy']) {
    assert.equal(data.targets[key].selected, source.targets[key].selected)
    assert.equal(data.targets[key].constant_value, source.targets[key].constant_value ?? null)
  }
})

test('HTTP: authenticated manager only, live file refresh, missing/corrupt report and no writes', async t => {
  const previousSecret = process.env.JWT_SECRET
  const previousBypass = process.env.DISABLE_AUTH_FOR_TESTS
  process.env.JWT_SECRET = 'performance-tests-only-local-secret'
  process.env.DISABLE_AUTH_FOR_TESTS = '0'
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'nomadis-performance-test-'))
  const strategyPath = path.join(folder, 'strategy.json')
  const raw = JSON.stringify({ purchase: { metrics: { auc: 0.89 } }, private_field: 'hidden' })
  await fs.writeFile(strategyPath, raw)
  const app = express()
  app.use('/api', verifyJwt)
  registerModelPerformanceRoutes(app, { strategyPath })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(folder, { recursive: true, force: true })
    if (previousSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = previousSecret
    if (previousBypass === undefined) delete process.env.DISABLE_AUTH_FOR_TESTS
    else process.env.DISABLE_AUTH_FOR_TESTS = previousBypass
  })
  const url = `http://127.0.0.1:${server.address().port}/api/ia/performance`
  const headers = role => ({ Authorization: `Bearer ${signAppToken({ code: 'test', role })}` })
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await fetch(url, { headers: headers('commercial') })).status, 403)
  const first = await fetch(url, { headers: headers('manager') })
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('cache-control'), 'no-store')
  const payload = await first.json()
  assert.equal(payload.purchase.metrics.auc, 0.89)
  assert.equal(payload.private_field, undefined)
  assert.equal(await fs.readFile(strategyPath, 'utf8'), raw)
  await fs.writeFile(strategyPath, JSON.stringify({ purchase: { metrics: { auc: 0.75 } } }))
  const updated = await (await fetch(url, { headers: headers('manager') })).json()
  assert.equal(updated.purchase.metrics.auc, 0.75)
  assert.notEqual(updated.revision, payload.revision)
  await fs.writeFile(strategyPath, '{')
  const broken = await fetch(url, { headers: headers('manager') })
  assert.equal(broken.status, 503)
  assert.equal(JSON.stringify(await broken.json()).includes(folder), false)
  await fs.unlink(strategyPath)
  assert.equal((await fetch(url, { headers: headers('manager') })).status, 503)
})
