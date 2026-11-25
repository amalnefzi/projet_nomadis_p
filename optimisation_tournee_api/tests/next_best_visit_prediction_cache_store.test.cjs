'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { upsertPredictionCacheRows } = require('../next_best_visit_prediction_cache_store')

function cacheRow(clientId, targetDate) {
  return { client_id: clientId, client_code: `C${clientId}`, target_date: targetDate, purchase_probability: 1 }
}

test('les ecritures paralleles du cache passent une par une', async () => {
  let running = 0
  let maxRunning = 0
  const queryAsync = async sql => {
    if (!sql.includes('INSERT INTO next_best_visit_prediction_cache')) return []
    running += 1
    maxRunning = Math.max(maxRunning, running)
    await new Promise(resolve => setTimeout(resolve, 20))
    running -= 1
    return []
  }

  await Promise.all([
    upsertPredictionCacheRows(queryAsync, [cacheRow('1', '2026-11-10')]),
    upsertPredictionCacheRows(queryAsync, [cacheRow('2', '2026-11-11')]),
    upsertPredictionCacheRows(queryAsync, [cacheRow('3', '2026-11-12')])
  ])

  assert.equal(maxRunning, 1)
})

test('un deadlock MySQL est retente puis l ecriture aboutit', async () => {
  let attempts = 0
  const queryAsync = async sql => {
    if (!sql.includes('INSERT INTO next_best_visit_prediction_cache')) return []
    attempts += 1
    if (attempts === 1) {
      const error = new Error('Deadlock found when trying to get lock; try restarting transaction')
      error.code = 'ER_LOCK_DEADLOCK'
      error.errno = 1213
      throw error
    }
    return []
  }

  await upsertPredictionCacheRows(queryAsync, [cacheRow('1', '2026-11-10')])
  assert.equal(attempts, 2)
})

test('une autre erreur que le deadlock n est pas retentee', async () => {
  let attempts = 0
  const queryAsync = async sql => {
    if (!sql.includes('INSERT INTO next_best_visit_prediction_cache')) return []
    attempts += 1
    throw new Error('table absente')
  }

  await assert.rejects(upsertPredictionCacheRows(queryAsync, [cacheRow('1', '2026-11-10')]), /table absente/)
  assert.equal(attempts, 1)
})
