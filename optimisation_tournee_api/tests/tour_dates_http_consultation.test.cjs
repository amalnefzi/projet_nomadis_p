const test = require('node:test')
const assert = require('node:assert/strict')
const { app, __testables } = require('../server')
const { listValidatedTourHeaders } = require('../sales_v2_tour_lifecycle_service')
const { listUnifiedSalesValidatedTours } = require('../sales_tour_lifecycle_service')
const { normalizeConsultationDates } = require('../tourConsultationDates')
let server
let baseUrl

test.before(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  await __testables.closeOpenHandles()
})

test('API: refuse la generation passee dans les deux modes avant tout calcul', async () => {
  for (const mode of ['vente', 'recouvrement']) {
    for (const dates of ['date_precise=2000-01-01', 'date_debut=2000-01-01&date_fin=2099-01-01', 'date_debut=2099-01-02&date_fin=2099-01-01', 'date_precise=2026-02-31']) {
      const response = await fetch(`${baseUrl}/api/tournees/plan?mode_tournee=${mode}&${dates}`)
      assert.equal(response.status, 400)
      assert.equal((await response.json()).status, 'error')
    }
  }
  const response = await fetch(`${baseUrl}/api/tournees/coverage-plan`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start_date: '2000-01-01' })
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).status, 'invalid_parameters')
})

test('consultation: validation des periodes sans restriction sur le passe', async () => {
  assert.deepEqual(normalizeConsultationDates({ dateFrom: '2000-01-01', dateTo: '2000-01-03' }), {
    date: null, dateFrom: '2000-01-01', dateTo: '2000-01-03'
  })
  for (const filters of [{ dateFrom: '2000-01-01' }, { dateFrom: '2000-01-03', dateTo: '2000-01-01' }, { date: '2026-02-31' }]) {
    assert.throws(() => normalizeConsultationDates(filters), error => error.statusCode === 400)
    await assert.rejects(listUnifiedSalesValidatedTours({}, filters), error => error.statusCode === 400)
  }
})

test('consultation SQL: bornes inclusives appliquees aux tournees recouvrement, dashboard vente et vente V2', async () => {
  for (const [fetchTours, column] of [[__testables.fetchValidatedRecoveryTours, 't.date_debut'], [__testables.fetchDashboardSalesValidatedTours, 't.date_debut'], [__testables.fetchValidatedSalesTours, 'planned_date']]) {
    const calls = []
    const query = async (sql, params) => { calls.push({ sql, params }); return [] }
    await fetchTours({ dateFrom: '2000-01-01', dateTo: '2000-01-03', commercialCode: 'C01' }, query)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].sql.includes(`${column} >= ? AND ${column} <= ?`))
    assert.deepEqual(calls[0].params.slice(1, -2), ['2000-01-01', '2000-01-03', 'C01'])
  }
  let calls = 0
  await assert.rejects(listValidatedTourHeaders(async () => { calls++; return [] }, { dateFrom: '2000-01-03', dateTo: '2000-01-01' }), error => error.statusCode === 400)
  assert.equal(calls, 0)
})

test('API consultation: la periode invalide produit HTTP 400 dans les deux modes', async () => {
  for (const endpoint of ['sales/validated-tours', 'dashboard-sales/validated-tours', 'recovery-coverage/validated-tours', 'next-best-visits/validated-tours']) {
    const response = await fetch(`${baseUrl}/api/tournees/${endpoint}?date_from=2000-01-03&date_to=2000-01-01`)
    assert.equal(response.status, 400)
  }
})
