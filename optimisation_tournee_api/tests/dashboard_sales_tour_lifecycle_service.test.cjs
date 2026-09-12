const test = require('node:test')
const assert = require('node:assert/strict')

const {
  ensureDashboardSalesLifecycleTables,
  loadDashboardSalesTourLifecycle,
  ensureDashboardSalesTourLifecycleRow,
  seedDashboardSalesVisitOutcomes,
  loadDashboardSalesVisitOutcomes,
  loadDashboardSalesVisitOutcomeRow,
  startDashboardSalesTour,
  completeDashboardSalesTour,
  recordDashboardSalesVisitOutcome,
  buildDashboardSalesTourComparison
} = require('../dashboard_sales_tour_lifecycle_service')

// ---------------------------------------------------------------------------
// In-memory queryExecutor : suffisant pour couvrir la logique du service sans DB,
// sur le meme principe que tests/recovery_tour_lifecycle_service.test.cjs.
// ---------------------------------------------------------------------------
function createStore() {
  const lifecycle = new Map()
  const outcomes = new Map() // key `${tour}::${client}`

  const key = (tour, client) => `${tour}::${client}`

  async function queryExecutor(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim()

    if (s.startsWith('CREATE TABLE')) return { ok: true }

    if (s.startsWith('SELECT tournee_code, commercial_code, planned_date, status')) {
      const row = lifecycle.get(params[0])
      return row ? [{ ...row }] : []
    }
    if (s.startsWith('INSERT INTO dashboard_sales_tour_lifecycle')) {
      const [tournee_code, commercial_code, planned_date] = params
      lifecycle.set(tournee_code, {
        tournee_code, commercial_code, planned_date, status: 'PLANNED',
        started_at: null, completed_at: null, completed_with_missing_outcomes: 0
      })
      return { insertId: lifecycle.size }
    }
    if (s.startsWith('UPDATE dashboard_sales_tour_lifecycle SET commercial_code = COALESCE')) {
      const [commercial_code, planned_date, tournee_code] = params
      const row = lifecycle.get(tournee_code)
      if (row) {
        if (commercial_code != null) row.commercial_code = commercial_code
        if (planned_date != null) row.planned_date = planned_date
      }
      return { affectedRows: row ? 1 : 0 }
    }
    if (s.startsWith("UPDATE dashboard_sales_tour_lifecycle SET status = 'IN_PROGRESS'")) {
      const row = lifecycle.get(params[0])
      if (row && row.status === 'PLANNED') {
        row.status = 'IN_PROGRESS'
        row.started_at = row.started_at || '2026-09-09 08:00:00'
      }
      return { affectedRows: 1 }
    }
    if (s.startsWith("UPDATE dashboard_sales_tour_lifecycle SET status = 'COMPLETED'")) {
      const [missing, tournee_code] = params
      const row = lifecycle.get(tournee_code)
      if (row && (row.status === 'PLANNED' || row.status === 'IN_PROGRESS')) {
        row.status = 'COMPLETED'
        row.completed_at = '2026-09-09 18:00:00'
        row.completed_with_missing_outcomes = missing
      }
      return { affectedRows: 1 }
    }

    if (s.startsWith('SELECT') && s.includes('FROM dashboard_sales_visit_outcome WHERE tournee_code = ? AND client_code = ?')) {
      const row = outcomes.get(key(params[0], params[1]))
      return row ? [{ ...row }] : []
    }
    if (s.startsWith('SELECT') && s.includes('FROM dashboard_sales_visit_outcome WHERE tournee_code = ? ORDER BY rang')) {
      return [...outcomes.values()].filter(row => row.tournee_code === params[0]).map(row => ({ ...row }))
    }
    if (s.startsWith('INSERT INTO dashboard_sales_visit_outcome')) {
      const [
        tournee_code, client_code, client_id, commercial_code, planned_date,
        rang, predicted_ca, predicted_qte, prob_achat, score_ia, predicted_products_json
      ] = params
      const k = key(tournee_code, client_code)
      if (!outcomes.has(k)) {
        outcomes.set(k, {
          id: outcomes.size + 1,
          tournee_code, client_code, client_id, commercial_code, planned_date, rang,
          predicted_ca, predicted_qte, prob_achat, score_ia, predicted_products_json,
          execution_status: 'pending', purchase_made: null, actual_ca: null, actual_quantity: null,
          actual_products_json: null,
          no_purchase_reason: null, non_visit_reason: null, note: null,
          visit_date_actual: null, recorded_by_commercial: null, reconciled_at: null
        })
      } else {
        const row = outcomes.get(k)
        row.rang = rang
        row.predicted_ca = predicted_ca
        row.predicted_qte = predicted_qte
        row.prob_achat = prob_achat
        row.score_ia = score_ia
        row.predicted_products_json = predicted_products_json
      }
      return { insertId: outcomes.size }
    }
    if (s.startsWith('UPDATE dashboard_sales_visit_outcome SET execution_status = ?')) {
      const [
        execution_status, purchase_made, actual_ca, actual_quantity, actual_products_json,
        no_purchase_reason, non_visit_reason, note, visit_date_actual,
        recorded_by_commercial, tournee_code, client_code
      ] = params
      const row = outcomes.get(key(tournee_code, client_code))
      if (row) {
        Object.assign(row, {
          execution_status, purchase_made, actual_ca, actual_quantity, actual_products_json,
          no_purchase_reason, non_visit_reason, note, visit_date_actual, recorded_by_commercial,
          reconciled_at: null
        })
      }
      return { affectedRows: row ? 1 : 0 }
    }

    throw new Error(`Requete non geree par le mock: ${s}`)
  }

  return { queryExecutor, lifecycle, outcomes }
}

const STOPS = [
  { client_code: 'C1', client_id: '1', rang: 1, predicted_ca: 100, predicted_qte: 10, prob_achat: 0.8, score_ia: 90 },
  { client_code: 'C2', client_id: '2', rang: 2, predicted_ca: 50, predicted_qte: 5, prob_achat: 0.3, score_ia: 40 }
]

test('seed cree la tournee PLANNED avec les predictions figees par client', async () => {
  const { queryExecutor } = createStore()
  await ensureDashboardSalesLifecycleTables(queryExecutor)
  await ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode: 'T1', commercialCode: 'CO1', plannedDate: '2026-09-09' })
  await seedDashboardSalesVisitOutcomes(queryExecutor, { tourneeCode: 'T1', commercialCode: 'CO1', plannedDate: '2026-09-09', stops: STOPS })

  const lifecycle = await loadDashboardSalesTourLifecycle(queryExecutor, 'T1')
  assert.equal(lifecycle.status, 'PLANNED')

  const outcomes = await loadDashboardSalesVisitOutcomes(queryExecutor, 'T1')
  assert.equal(outcomes.length, 2)
  assert.equal(outcomes[0].execution_status, 'pending')
  assert.equal(outcomes[0].predicted_ca, 100)
})

test('cycle complet : start -> resultat reel -> complete bloque tant que pending, puis autorise', async () => {
  const { queryExecutor } = createStore()
  await ensureDashboardSalesLifecycleTables(queryExecutor)
  await ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode: 'T2', commercialCode: 'CO1', plannedDate: '2026-09-09' })
  await seedDashboardSalesVisitOutcomes(queryExecutor, { tourneeCode: 'T2', commercialCode: 'CO1', plannedDate: '2026-09-09', stops: STOPS })

  await startDashboardSalesTour(queryExecutor, 'T2', 'CO1')
  let lifecycle = await loadDashboardSalesTourLifecycle(queryExecutor, 'T2')
  assert.equal(lifecycle.status, 'IN_PROGRESS')

  await assert.rejects(
    () => completeDashboardSalesTour(queryExecutor, 'T2', { force: false }),
    /sans resultat/
  )

  await recordDashboardSalesVisitOutcome(queryExecutor, {
    tourneeCode: 'T2', clientCode: 'C1', commercialCode: 'CO1',
    execution_status: 'visited', purchase_made: true, actual_ca: 120, actual_quantity: 12
  })
  const c1 = await loadDashboardSalesVisitOutcomeRow(queryExecutor, 'T2', 'C1')
  assert.equal(c1.execution_status, 'visited')
  assert.equal(c1.purchase_made, true)
  assert.equal(c1.actual_ca, 120)

  await recordDashboardSalesVisitOutcome(queryExecutor, {
    tourneeCode: 'T2', clientCode: 'C2', commercialCode: 'CO1',
    execution_status: 'not_visited', non_visit_reason: 'ferme'
  })

  const { lifecycle: finalLifecycle, pendingClients } = await completeDashboardSalesTour(queryExecutor, 'T2', { force: false })
  assert.equal(finalLifecycle.status, 'COMPLETED')
  assert.equal(pendingClients.length, 0)
})

test('complete avec force cloture malgre des clients pending', async () => {
  const { queryExecutor } = createStore()
  await ensureDashboardSalesLifecycleTables(queryExecutor)
  await ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode: 'T3', commercialCode: 'CO1', plannedDate: '2026-09-09' })
  await seedDashboardSalesVisitOutcomes(queryExecutor, { tourneeCode: 'T3', commercialCode: 'CO1', plannedDate: '2026-09-09', stops: STOPS })

  const { lifecycle, pendingClients } = await completeDashboardSalesTour(queryExecutor, 'T3', { force: true })
  assert.equal(lifecycle.status, 'COMPLETED')
  assert.equal(lifecycle.completedWithMissingOutcomes, true)
  assert.deepEqual(pendingClients.sort(), ['C1', 'C2'])
})

test('visited + purchase_made=false exige un actual_ca=0 sans imposer de saisie', async () => {
  const { queryExecutor } = createStore()
  await ensureDashboardSalesLifecycleTables(queryExecutor)
  await ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode: 'T4', commercialCode: 'CO1', plannedDate: '2026-09-09' })
  await seedDashboardSalesVisitOutcomes(queryExecutor, { tourneeCode: 'T4', commercialCode: 'CO1', plannedDate: '2026-09-09', stops: STOPS })

  await recordDashboardSalesVisitOutcome(queryExecutor, {
    tourneeCode: 'T4', clientCode: 'C1', commercialCode: 'CO1',
    execution_status: 'visited', purchase_made: false, no_purchase_reason: 'pas de besoin'
  })
  const row = await loadDashboardSalesVisitOutcomeRow(queryExecutor, 'T4', 'C1')
  assert.equal(row.actual_ca, 0)
  assert.equal(row.actual_quantity, 0)
  assert.equal(row.no_purchase_reason, 'pas de besoin')
})

test('recordDashboardSalesVisitOutcome rejette un achat sans CA reel', async () => {
  const { queryExecutor } = createStore()
  await ensureDashboardSalesLifecycleTables(queryExecutor)
  await ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode: 'T5', commercialCode: 'CO1', plannedDate: '2026-09-09' })
  await seedDashboardSalesVisitOutcomes(queryExecutor, { tourneeCode: 'T5', commercialCode: 'CO1', plannedDate: '2026-09-09', stops: STOPS })

  await assert.rejects(
    () => recordDashboardSalesVisitOutcome(queryExecutor, {
      tourneeCode: 'T5', clientCode: 'C1', commercialCode: 'CO1',
      execution_status: 'visited', purchase_made: true
    }),
    /actual_ca doit etre un montant positif/
  )
})

test('buildDashboardSalesTourComparison calcule MAE / biais / conversion attendus', () => {
  const outcomes = [
    { execution_status: 'visited', purchase_made: true, predicted_ca: 100, actual_ca: 120, predicted_qte: 10, actual_quantity: 8 },
    { execution_status: 'visited', purchase_made: false, predicted_ca: 50, actual_ca: 0 },
    { execution_status: 'not_visited' },
    { execution_status: 'pending' }
  ]

  const comparison = buildDashboardSalesTourComparison(outcomes)

  assert.deepEqual(comparison.outcome_counts, {
    pending: 1,
    not_visited: 1,
    visited_and_bought: 1,
    visited_no_purchase: 1
  })
  // Ecarts CA : (120-100)=20 et (0-50)=-50 -> MAE=(20+50)/2=35, biais=(20-50)/2=-15
  assert.equal(comparison.summary.ca.mae, 35)
  assert.equal(comparison.summary.ca.bias, -15)
  // Quantite : seule la paire avec achat compte -> ecart (8-10)=-2
  assert.equal(comparison.summary.quantity.mae, 2)
  assert.equal(comparison.summary.quantity.bias, -2)
  // Conversion : 1 achat / 2 visites
  assert.equal(comparison.summary.conversion_rate, 0.5)
})

test('capture du panier reel par produit : detecte un produit substitue par rapport au panier predit', async () => {
  const { queryExecutor } = createStore()
  await ensureDashboardSalesLifecycleTables(queryExecutor)
  await ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode: 'T6', commercialCode: 'CO1', plannedDate: '2026-09-09' })
  await seedDashboardSalesVisitOutcomes(queryExecutor, {
    tourneeCode: 'T6',
    commercialCode: 'CO1',
    plannedDate: '2026-09-09',
    stops: [
      {
        client_code: 'C1', client_id: '1', rang: 1, predicted_ca: 100, predicted_qte: 5,
        predicted_products: [{ nom: 'Bonbon', quantite: 5 }]
      }
    ]
  })

  const seeded = await loadDashboardSalesVisitOutcomeRow(queryExecutor, 'T6', 'C1')
  assert.deepEqual(seeded.predicted_products, [
    { product_id: null, product_code: null, product_label: 'Bonbon', quantity: 5 }
  ])

  await recordDashboardSalesVisitOutcome(queryExecutor, {
    tourneeCode: 'T6', clientCode: 'C1', commercialCode: 'CO1',
    execution_status: 'visited', purchase_made: true, actual_ca: 90, actual_quantity: 3,
    actual_products: [{ nom: 'Biscuit', quantite: 3 }]
  })

  const outcomes = await loadDashboardSalesVisitOutcomes(queryExecutor, 'T6')
  const comparison = buildDashboardSalesTourComparison(outcomes)

  assert.equal(comparison.basket_comparison.comparable_visits, 1)
  assert.equal(comparison.basket_comparison.basket_match_rate, 0)
  assert.equal(comparison.basket_comparison.top_missed_products[0].product_label, 'Bonbon')
  assert.equal(comparison.basket_comparison.top_unexpected_products[0].product_label, 'Biscuit')
})
