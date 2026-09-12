'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  normalizeLifecycleStatus,
  resolveSalesTourEngine,
  listUnifiedSalesValidatedTours,
  getUnifiedSalesValidatedTourDetail,
  recordUnifiedSalesVisitOutcome
} = require('../sales_tour_lifecycle_service')

test('normalizeLifecycleStatus mappe les deux vocabulaires vers un seul', () => {
  assert.equal(normalizeLifecycleStatus('validated'), 'PLANNED')
  assert.equal(normalizeLifecycleStatus('PLANNED'), 'PLANNED')
  assert.equal(normalizeLifecycleStatus('in_progress'), 'IN_PROGRESS')
  assert.equal(normalizeLifecycleStatus('completed'), 'COMPLETED')
  assert.equal(normalizeLifecycleStatus('replaced'), 'REPLACED')
})

test('resolveSalesTourEngine lit tournees.frequence', async () => {
  const queryAsync = async (sql, params) => {
    assert.match(sql, /FROM tournees/)
    if (params[0] === 'V2CODE') return [{ frequence: 'sales_v2' }]
    if (params[0] === 'DASHCODE') return [{ frequence: 'plan_route_vente' }]
    return []
  }
  assert.equal(await resolveSalesTourEngine(queryAsync, 'V2CODE'), 'plan_v2')
  assert.equal(await resolveSalesTourEngine(queryAsync, 'DASHCODE'), 'dashboard')
  assert.equal(await resolveSalesTourEngine(queryAsync, 'NOPE'), null)
})

test('listUnifiedSalesValidatedTours fusionne les deux piles avec source_engine', async () => {
  const deps = {
    fetchDashboardSalesValidatedTours: async () => [
      { tournee_code: 'D-1', date: '2026-09-10', commercial_code: '1', clients_count: 3, status: 'PLANNED' }
    ],
    fetchValidatedSalesTours: async () => [
      { tournee_code: 'V-1', date: '2026-09-12', commercial_code: '2', clients_count: 5, status: 'in_progress' }
    ]
  }
  const tours = await listUnifiedSalesValidatedTours(deps, {})
  assert.equal(tours.length, 2)
  assert.equal(tours[0].tournee_code, 'V-1') // trie par date desc
  assert.equal(tours[0].source_engine, 'plan_v2')
  assert.equal(tours[0].status, 'IN_PROGRESS')
  assert.equal(tours[1].source_engine, 'dashboard')
})

test('listUnifiedSalesValidatedTours filtre par source_engine', async () => {
  const deps = {
    fetchDashboardSalesValidatedTours: async () => [{ tournee_code: 'D-1', date: '2026-09-10' }],
    fetchValidatedSalesTours: async () => { throw new Error('ne doit pas etre appele') }
  }
  const tours = await listUnifiedSalesValidatedTours(deps, { sourceEngine: 'dashboard' })
  assert.equal(tours.length, 1)
  assert.equal(tours[0].source_engine, 'dashboard')
})

test('getUnifiedSalesValidatedTourDetail normalise les deux formes de stop', async () => {
  const deps = {
    queryAsync: async () => [{ frequence: 'sales_v2' }],
    fetchValidatedSalesTourDetail: async () => ({
      tournee_code: 'V-1', date: '2026-09-12', commercial_code: '2', status: 'validated',
      stops: [{
        rang: 1, client_code: '00123', client_name: 'ACME',
        purchase_probability: 42, recommended_quantity: 8,
        prediction_snapshot: { predicted_ca: 120, predicted_ca_if_buy: 300, score: 55 },
        execution_status: 'pending', planned_visit_id: 'sv2_visit_abc'
      }]
    }),
    fetchDashboardSalesValidatedTourDetail: async () => { throw new Error('mauvais moteur') }
  }
  const detail = await getUnifiedSalesValidatedTourDetail(deps, 'V-1')
  assert.equal(detail.source_engine, 'plan_v2')
  assert.equal(detail.lifecycle_status, 'PLANNED')
  const stop = detail.stops[0]
  assert.equal(stop.predicted_ca, 120)
  assert.equal(stop.prob_achat, 42)
  assert.equal(stop.predicted_qte, 8)
  assert.equal(stop.score_ia, 55)
  assert.equal(stop.planned_visit_id, 'sv2_visit_abc')
})

test('recordUnifiedSalesVisitOutcome route un V2 via planned_visit_id', async () => {
  const calls = []
  const deps = {
    queryAsync: async (sql, params) => {
      if (/FROM tournees/.test(sql)) return [{ frequence: 'sales_v2' }]
      if (/planned_visit_id FROM sales_v2_visit_feedback/.test(sql)) return [{ planned_visit_id: 'sv2_visit_x' }]
      return []
    },
    upsertSalesVisitFeedback: async (q, body, plannedVisitId, opts) => {
      calls.push({ plannedVisitId, opts, body })
      return { tournee_code: 'V-1', execution_status: 'visited' }
    },
    markValidatedTourInProgress: async () => { calls.push('markInProgress') }
  }
  const result = await recordUnifiedSalesVisitOutcome(deps, {
    tourneeCode: 'V-1', clientCode: '00123', execution_status: 'visited', purchase_made: true, actual_ca: 250
  })
  assert.equal(result.source_engine, 'plan_v2')
  assert.equal(calls[0].plannedVisitId, 'sv2_visit_x')
  assert.equal(calls[0].opts.updateOnly, true)
  assert.ok(calls.includes('markInProgress'))
})
