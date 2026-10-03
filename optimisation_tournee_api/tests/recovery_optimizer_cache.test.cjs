const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { RecoveryOptimizerCache, loadRecoverySourceRevision } = require('../recovery_optimizer_cache')

const success = () => ({ status: 'success', blocks: [{ clients: [{ balance: 10.001 }] }] })

test('cache isolates callers and invalidates for financial revisions, constraints and expiry', async () => {
  let now = 0, builds = 0
  const cache = new RecoveryOptimizerCache({ ttlMs: 100, now: () => now })
  const request = { payload: { capacity: 10 }, sourceRevision: 'one', build: async () => { builds++; return success() } }
  const first = await cache.getOrCreate(request)
  first.value.blocks[0].clients[0].balance = 0
  const hit = await cache.getOrCreate(request)
  assert.equal(hit.status, 'hit')
  assert.equal(hit.value.blocks[0].clients[0].balance, 10.001)
  await cache.getOrCreate({ ...request, sourceRevision: 'two' })
  await cache.getOrCreate({ ...request, payload: { capacity: 9 } })
  now = 101
  assert.equal((await cache.getOrCreate(request)).status, 'miss')
  assert.equal(builds, 4)
})

test('concurrent requests share calculation; errors and infeasible plans are retried', async () => {
  const cache = new RecoveryOptimizerCache()
  let release, builds = 0
  const request = { payload: {}, sourceRevision: 'one', build: () => { builds++; return new Promise(resolve => { release = resolve }) } }
  const first = cache.getOrCreate(request)
  const second = cache.getOrCreate(request)
  await Promise.resolve()
  release(success())
  const results = await Promise.all([first, second])
  assert.equal(builds, 1)
  assert.equal(results[1].status, 'shared')
  results[0].value.blocks.length = 0
  assert.equal(results[1].value.blocks.length, 1)
  const fail = { ...request, sourceRevision: 'fail', build: async () => { throw Error('offline') } }
  await assert.rejects(cache.getOrCreate(fail), /offline/)
  assert.equal((await cache.getOrCreate({ ...fail, build: async () => ({ status: 'infeasible', blocks: [] }) })).status, 'miss')
  assert.equal((await cache.getOrCreate({ ...fail, build: async () => success() })).status, 'miss')
})

test('unavailable revision and explicit refresh bypass cached results', async () => {
  const cache = new RecoveryOptimizerCache()
  let calls = 0
  const request = { payload: {}, sourceRevision: 'one', build: async () => { calls++; return success() } }
  await cache.getOrCreate(request)
  assert.equal((await cache.getOrCreate({ ...request, enabled: false })).status, 'bypass')
  assert.equal((await cache.getOrCreate({ ...request, sourceRevision: null })).status, 'bypass')
  assert.equal(calls, 3)
})

test('source revision detects old edits, one millime changes and deletes independent of row order', async () => {
  const rows = [{ id: 1, date: '2020-01-01', montant: '10.001' }, { id: 2, montant: '20.000' }]
  const query = async sql => {
    assert.match(sql, /SELECT COUNT\(\*\) AS row_count/)
    assert.match(sql, /SHA2\(JSON_ARRAY\(/)
    assert.match(sql, /DECIMAL\(65,0\)/)
    const source = sql.includes('FROM paiements') ? rows : []
    let a = 0n, b = 0n
    for (const row of source) {
      const digest = createHash('sha256').update(JSON.stringify(row)).digest('hex')
      a += BigInt(`0x${digest.slice(0, 16)}`)
      b += BigInt(`0x${digest.slice(16, 32)}`)
    }
    return [{ row_count: source.length, digest_a: String(a), digest_b: String(b) }]
  }
  const initial = await loadRecoverySourceRevision(query)
  rows.reverse()
  assert.deepEqual(await loadRecoverySourceRevision(query), initial)
  rows.find(row => row.id === 1).montant = '10.002'
  assert.notDeepEqual(await loadRecoverySourceRevision(query), initial)
  assert.equal((await loadRecoverySourceRevision(query)).history, initial.history)
  rows.find(row => row.id === 1).montant = '10.001'
  rows.pop()
  assert.notDeepEqual(await loadRecoverySourceRevision(query), initial)
  await assert.rejects(loadRecoverySourceRevision(async () => { throw Error('offline') }), /offline/)
  await assert.rejects(loadRecoverySourceRevision(async () => []), /fingerprint unavailable/)
})
