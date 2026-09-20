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
const { upsertSalesVisitFeedback: realUpsertSalesVisitFeedback } = require('../sales_visit_feedback_service')

// Mock minimal de sales_v2_visit_feedback (une seule ligne "pending" pre-seedee) pour
// exercer la VRAIE upsertSalesVisitFeedback (pas un mock qui la contourne) et prouver que
// normalizeFeedbackUpsertInput ne rejette plus "commercial_code is required." / "planned_date
// is required." pour aucun des deux statuts terrain possibles.
function createSeededFeedbackHarness(seedRow) {
  const rows = [{ ...seedRow }]

  const queryAsync = async (sql, params = []) => {
    const normalizedSql = String(sql)
    if (/FROM tournees/.test(normalizedSql)) return [{ frequence: 'sales_v2' }]
    if (normalizedSql.includes('FROM sales_v2_visit_feedback') && normalizedSql.includes('WHERE tournee_code = ?')) {
      const tourneeCode = String(params[0] || '')
      const clientCode = params[1] == null ? null : String(params[1])
      return rows
        .filter(row => row.tournee_code === tourneeCode && (clientCode == null || row.client_code === clientCode))
        .map(row => ({ ...row }))
    }
    if (normalizedSql.includes('FROM sales_v2_visit_feedback') && normalizedSql.includes('WHERE planned_visit_id = ?')) {
      const plannedVisitId = String(params[0] || '')
      const row = rows.find(entry => entry.planned_visit_id === plannedVisitId)
      return row ? [{ ...row }] : []
    }
    if (normalizedSql.includes('UPDATE sales_v2_visit_feedback')) {
      const plannedVisitId = String(params[9] || '')
      const row = rows.find(entry => entry.planned_visit_id === plannedVisitId)
      if (!row) return { affectedRows: 0 }
      row.execution_status = params[0]
      row.purchase_made = params[1]
      row.actual_ca = params[2]
      row.actual_quantity = params[3]
      row.actual_products_json = params[4]
      row.visit_date_actual = params[5]
      row.note = params[6]
      row.non_visit_reason = params[7]
      row.no_purchase_reason = params[8]
      return { affectedRows: 1 }
    }
    throw new Error(`Unexpected SQL in test mock: ${normalizedSql}`)
  }

  return { rows, queryAsync }
}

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

test('recordUnifiedSalesVisitOutcome route un V2 via planned_visit_id et reporte l identite figee (commercial_code, planned_date)', async () => {
  const calls = []
  const deps = {
    queryAsync: async (sql, params) => {
      if (/FROM tournees/.test(sql)) return [{ frequence: 'sales_v2' }]
      if (/FROM sales_v2_visit_feedback/.test(sql)) {
        return [{ planned_visit_id: 'sv2_visit_x', commercial_code: 'C01', planned_date: '2026-09-20' }]
      }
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
  // Ces deux champs sont requis par normalizeFeedbackUpsertInput ; les omettre faisait
  // echouer chaque enregistrement de resultat terrain avec "commercial_code is required.".
  assert.equal(calls[0].body.commercial_code, 'C01')
  assert.equal(calls[0].body.planned_date, '2026-09-20')
  assert.ok(calls.includes('markInProgress'))
})

test('recordUnifiedSalesVisitOutcome sauvegarde reellement (vraie upsertSalesVisitFeedback, pas mockee) pour "visite effectuee" ET "non visite"', async () => {
  const seedRow = {
    planned_visit_id: 'sv2_visit_y',
    assigned_slot_id: '2026-09-20::C01',
    client_id: '77',
    client_code: '00875',
    commercial_code: 'C01',
    planned_date: '2026-09-20',
    tournee_code: 'sales-v2-20260920-1',
    execution_status: 'pending',
    purchase_made: null,
    actual_ca: null,
    actual_quantity: null,
    actual_products_json: null,
    visit_date_actual: null,
    note: null,
    non_visit_reason: null,
    no_purchase_reason: null,
    prediction_snapshot_json: null
  }

  // "Non visite" : ne doit pas lever "commercial_code is required." / "planned_date is required."
  const notVisitedHarness = createSeededFeedbackHarness(seedRow)
  const notVisitedResult = await recordUnifiedSalesVisitOutcome({
    queryAsync: notVisitedHarness.queryAsync,
    upsertSalesVisitFeedback: realUpsertSalesVisitFeedback,
    markValidatedTourInProgress: async () => {}
  }, {
    tourneeCode: 'sales-v2-20260920-1', clientCode: '00875', execution_status: 'not_visited', note: 'Absent'
  })
  assert.equal(notVisitedResult.outcome.execution_status, 'not_visited')
  assert.equal(notVisitedHarness.rows[0].execution_status, 'not_visited')

  // "Visite effectuee" (achat realise) : meme chemin de code, doit sauvegarder aussi.
  const visitedHarness = createSeededFeedbackHarness(seedRow)
  const visitedResult = await recordUnifiedSalesVisitOutcome({
    queryAsync: visitedHarness.queryAsync,
    upsertSalesVisitFeedback: realUpsertSalesVisitFeedback,
    markValidatedTourInProgress: async () => {}
  }, {
    tourneeCode: 'sales-v2-20260920-1', clientCode: '00875', execution_status: 'visited', purchase_made: true, actual_ca: 100, actual_quantity: 10
  })
  assert.equal(visitedResult.outcome.execution_status, 'visited')
  assert.equal(Number(visitedHarness.rows[0].actual_ca), 100)
})
