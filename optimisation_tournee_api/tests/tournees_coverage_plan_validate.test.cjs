const test = require('node:test')
const assert = require('node:assert/strict')

const {
  __testables: serverTestables
} = require('../server')

test.after(async () => {
  await serverTestables.closeOpenHandles()
})

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function createMockReq(body) {
  return {
    body,
    app: {
      locals: {}
    }
  }
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    }
  }
}

function createCoverageValidationHarness() {
  const tournees = []
  const recoveryLifecycle = new Map()
  const recoveryOutcomes = new Map()

  const queryAsync = async (sql, params = []) => {
    const normalizedSql = String(sql).replace(/\s+/g, ' ').trim()

    if (normalizedSql.startsWith('CREATE TABLE IF NOT EXISTS recovery_')) {
      return { ok: true }
    }
    if (normalizedSql.startsWith('SELECT tournee_code, commercial_code, planned_date, status')) {
      const row = recoveryLifecycle.get(params[0])
      return row ? [{ ...row }] : []
    }
    if (normalizedSql.startsWith('INSERT INTO recovery_tour_lifecycle')) {
      const [tournee_code, commercial_code, planned_date] = params
      recoveryLifecycle.set(tournee_code, {
        tournee_code, commercial_code, planned_date, status: 'PLANNED',
        started_at: null, completed_at: null, completed_with_missing_outcomes: 0
      })
      return { insertId: recoveryLifecycle.size }
    }
    if (normalizedSql.startsWith('UPDATE recovery_tour_lifecycle SET commercial_code = COALESCE')) {
      return { affectedRows: recoveryLifecycle.has(params[2]) ? 1 : 0 }
    }
    if (normalizedSql.startsWith('INSERT INTO recovery_visit_outcome')) {
      const [tournee_code, client_code] = params
      const key = `${tournee_code}::${client_code}`
      if (!recoveryOutcomes.has(key)) {
        recoveryOutcomes.set(key, { tournee_code, client_code, outcome: 'OUTCOME_NOT_RECORDED' })
      }
      return { insertId: recoveryOutcomes.size }
    }

    if (normalizedSql.includes('FROM clients c') && normalizedSql.includes('WHERE c.deleted_at IS NULL')) {
      const requestedCodes = new Set(params.map(value => String(value || '').trim()))
      const rows = []

      if (requestedCodes.has('00152')) {
        rows.push({ client_id: '101', client_code: '00152' })
      }
      if (requestedCodes.has('152')) {
        rows.push({ client_id: '102', client_code: '152' })
      }

      return rows
    }

    if (normalizedSql.startsWith('DELETE FROM tournees')) {
      const [frequence, commercialCode, dateDebut, dateFin] = params
      for (let index = tournees.length - 1; index >= 0; index -= 1) {
        const row = tournees[index]
        if (
          row.frequence === frequence &&
          row.code_layer === commercialCode &&
          row.date_debut === dateDebut &&
          row.date_fin === dateFin
        ) {
          tournees.splice(index, 1)
        }
      }
      return { affectedRows: 1 }
    }

    if (normalizedSql.startsWith('SELECT t.code AS tournee_code')) {
      const [frequence, ...filters] = params
      let filterIndex = 0
      const dateFilter = normalizedSql.includes('t.date_debut = ?') ? filters[filterIndex++] : null
      const commercialFilter = normalizedSql.includes('t.code_layer = ?') ? filters[filterIndex++] : null
      const codeFilter = normalizedSql.includes('t.code LIKE ?') ? filters[filterIndex++] : null

      const grouped = new Map()
      tournees
        .filter(row => row.frequence === frequence)
        .filter(row => !dateFilter || row.date_debut === dateFilter)
        .filter(row => !commercialFilter || row.code_layer === commercialFilter)
        .filter(row => !codeFilter || String(row.code).includes(String(codeFilter).replace(/%/g, '')))
        .forEach(row => {
          const entry = grouped.get(row.code) || {
            tournee_code: row.code,
            commercial_code: row.code_layer,
            route_code: row.routing_code,
            depot_code: row.depot_code,
            libelle: row.libelle,
            planned_date: row.date_debut,
            day_label: row.code_jour,
            clients_count: 0,
            last_row_id: 0
          }
          entry.clients_count += 1
          entry.last_row_id = Math.max(entry.last_row_id, row.id || 0)
          grouped.set(row.code, entry)
        })

      return [...grouped.values()]
    }

    if (normalizedSql.startsWith('SELECT client_code, client_id, client AS client_name')) {
      const [frequence, code] = params
      return tournees
        .filter(row => row.frequence === frequence && row.code === code)
        .slice()
        .sort((left, right) => (Number(left.rang) || 0) - (Number(right.rang) || 0))
        .map(row => ({
          client_code: row.client_code,
          client_id: row.client_id,
          client_name: row.client,
          adresse: row.adresse,
          latitude: row.latitude,
          longitude: row.longitude,
          rang: row.rang,
          tour_date: row.date_debut,
          commercial_code: row.code_layer,
          route_code: row.routing_code,
          depot_code: row.depot_code,
          libelle: row.libelle,
          day_label: row.code_jour,
          recovery_snapshot: row.recovery_snapshot ?? null
        }))
    }

    if (normalizedSql.startsWith('INSERT INTO tournees')) {
      const [
        code,
        libelle,
        coordinates,
        code_jour,
        client_id,
        client_code,
        routing_code,
        depot_code,
        frequence,
        dates,
        date_debut,
        date_fin,
        rang,
        categorie_code,
        code_layer,
        type_client,
        rs_client_code,
        latitude,
        longitude,
        adresse,
        client
      ] = params

      tournees.push({
        id: tournees.length + 1,
        code,
        libelle,
        coordinates,
        code_jour,
        client_id,
        client_code,
        routing_code,
        depot_code,
        frequence,
        dates,
        date_debut,
        date_fin,
        rang,
        categorie_code,
        code_layer,
        type_client,
        rs_client_code,
        latitude,
        longitude,
        adresse,
        client
      })

      return { insertId: tournees.length }
    }

    if (normalizedSql.startsWith('UPDATE tournees SET recovery_snapshot')) {
      const [snapshotJson, frequence, code] = params
      let updated = 0
      for (const row of tournees) {
        if (row.frequence === frequence && row.code === code) {
          row.recovery_snapshot = snapshotJson
          updated += 1
        }
      }
      return { affectedRows: updated }
    }

    throw new Error(`Unexpected SQL in coverage validation harness: ${normalizedSql}`)
  }

  const withTransaction = async handler => {
    const snapshot = clone(tournees)

    try {
      return await handler({ tx: true })
    } catch (error) {
      tournees.splice(0, tournees.length, ...snapshot)
      throw error
    }
  }

  return {
    tournees,
    recoveryLifecycle,
    recoveryOutcomes,
    dependencies: {
      queryAsync,
      withTransaction,
      ensureMovementSupportTables: async () => {},
      ensureValidatedTourneeIdentityColumns: async () => {}
    }
  }
}

test('coverage validation handler saves a valid block without queryAsyncImpl ReferenceError', async () => {
  const harness = createCoverageValidationHarness()
  const req = createMockReq({
    date: '2026-08-31',
    day_label: 'Lundi',
    commercial_code: 'C01',
    commercial_label: 'Commercial 1',
    route_code: 'R01',
    depot_code: 'D01',
    depot_name: 'Depot Central',
    stops: [
      {
        client_id: 'frontend-will-be-overridden',
        client_code: '00152',
        client_name: 'Client 00152',
        adresse: 'Adresse 1',
        latitude: 36.8,
        longitude: 10.1,
        rang: 1
      },
      {
        client_id: 'frontend-will-also-be-overridden',
        client_code: '152',
        client_name: 'Client 152',
        adresse: 'Adresse 2',
        latitude: 36.81,
        longitude: 10.11,
        rang: 2
      }
    ]
  })
  const res = createMockRes()

  await serverTestables.handleCoveragePlanValidationRoute(req, res, harness.dependencies)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.status, 'success')
  assert.equal(res.body.saved_rows, 2)
  assert.equal(harness.tournees.length, 2)
  assert.deepEqual(
    harness.tournees.map(row => ({
      client_id: row.client_id,
      client_code: row.client_code,
      frequence: row.frequence,
      code_layer: row.code_layer
    })),
    [
      {
        client_id: '101',
        client_code: '00152',
        frequence: 'couverture_ia',
        code_layer: 'C01'
      },
      {
        client_id: '102',
        client_code: '152',
        frequence: 'couverture_ia',
        code_layer: 'C01'
      }
    ]
  )
  assert.match(res.body.message, /tournee finale du 2026-08-31/)
})

function recoveryStops() {
  return [
    { client_id: 'x', client_code: '00152', client_name: 'Client 00152', adresse: 'Adresse 1', latitude: 36.8, longitude: 10.1, rang: 2 },
    { client_id: 'y', client_code: '152', client_name: 'Client 152', adresse: 'Adresse 2', latitude: 36.81, longitude: 10.11, rang: 1 }
  ]
}

test('recovery_coverage validation seeds a PLANNED lifecycle row and OUTCOME_NOT_RECORDED per client, no payment implied', async () => {
  const harness = createCoverageValidationHarness()
  const res = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      stops: recoveryStops()
    }),
    res,
    harness.dependencies
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.recovery_lifecycle_initialized, true)
  assert.equal(res.body.recovery_tour_status, 'PLANNED')
  assert.equal(res.body.payment_recorded, false)

  const lifecycle = harness.recoveryLifecycle.get(res.body.tournee_code)
  assert.equal(lifecycle.status, 'PLANNED')
  assert.equal(harness.recoveryOutcomes.size, 2)
  assert.ok([...harness.recoveryOutcomes.values()].every(row => row.outcome === 'OUTCOME_NOT_RECORDED'))
})

test('recovery_coverage validation ranges the tour under the recovery frequence', async () => {
  const harness = createCoverageValidationHarness()
  const req = createMockReq({
    date: '2026-09-07',
    day_label: 'Lundi',
    commercial_code: 'C09',
    commercial_label: 'Commercial 9',
    planning_mode: 'recovery_coverage',
    stops: recoveryStops()
  })
  const res = createMockRes()

  await serverTestables.handleCoveragePlanValidationRoute(req, res, harness.dependencies)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.planning_mode, 'recovery_coverage')
  assert.ok(harness.tournees.every(row => row.frequence === serverTestables.RECOVERY_VALIDATED_TOUR_FREQUENCE))
  assert.ok(harness.tournees.every(row => row.categorie_code === 'recovery_ia'))
})

test('validated recovery tours can be listed and consulted with itinerary order preserved', async () => {
  const harness = createCoverageValidationHarness()

  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      day_label: 'Lundi',
      commercial_code: 'C09',
      commercial_label: 'Commercial 9',
      route_code: 'R09',
      planning_mode: 'recovery_coverage',
      stops: recoveryStops()
    }),
    createMockRes(),
    harness.dependencies
  )

  const tours = await serverTestables.fetchValidatedRecoveryTours({}, harness.dependencies.queryAsync)
  assert.equal(tours.length, 1)
  assert.equal(tours[0].commercial_code, 'C09')
  assert.equal(tours[0].date, '2026-09-07')
  assert.equal(tours[0].clients_count, 2)

  const filteredOut = await serverTestables.fetchValidatedRecoveryTours({ commercialCode: 'OTHER' }, harness.dependencies.queryAsync)
  assert.equal(filteredOut.length, 0)

  const detail = await serverTestables.fetchValidatedRecoveryTourDetail(tours[0].tournee_code, harness.dependencies.queryAsync)
  assert.deepEqual(detail.stops.map(stop => [stop.rang, stop.client_code]), [
    [1, '152'],
    [2, '00152']
  ])
  assert.equal(detail.commercial_code, 'C09')
})

test('fetchValidatedRecoveryTourDetail rejects an unknown tour code', async () => {
  const harness = createCoverageValidationHarness()
  await assert.rejects(
    () => serverTestables.fetchValidatedRecoveryTourDetail('nope', harness.dependencies.queryAsync),
    /Aucune tournee de recouvrement validee/
  )
})

test('recovery validation is refused when the tour exceeds the hard max_clients', async () => {
  const harness = createCoverageValidationHarness()
  const res = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      max_clients: 1,
      stops: recoveryStops()
    }),
    res,
    harness.dependencies
  )

  assert.equal(res.statusCode, 400)
  assert.equal(res.body.reason, 'maximum_input_limit')
  assert.equal(harness.tournees.length, 0)
})

test('recovery validation accepts a plan with a relaxed minimum without any acknowledgement', async () => {
  const harness = createCoverageValidationHarness()
  const accepted = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      plan_relaxed: true,
      min_relaxed_reason: 'not_enough_eligible_clients_for_min',
      min_clients: 10,
      stops: recoveryStops()
    }),
    accepted,
    harness.dependencies
  )
  assert.equal(accepted.statusCode, 200)
  assert.equal(accepted.body.recovery_snapshot_stored, true)
  assert.equal(harness.tournees.length, 2)
})

test('recovery validation is refused when a selected client has no valid positive credit', async () => {
  const harness = createCoverageValidationHarness()
  const res = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      stops: [
        { client_id: 'x', client_code: '00152', rang: 1, recovery_total_balance: 300, recovery_due_amount: 120 },
        { client_id: 'y', client_code: '152', rang: 2, recovery_total_balance: 0, recovery_due_amount: 0 }
      ]
    }),
    res,
    harness.dependencies
  )
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.reason, 'no_positive_credit')
  assert.equal(harness.tournees.length, 0)
})

test('recovery validation is refused when the announced collection total is inconsistent', async () => {
  const harness = createCoverageValidationHarness()
  const res = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      expected_collection_total: 5000,
      stops: [
        { client_id: 'x', client_code: '00152', rang: 1, expected_collection_amount: 100 },
        { client_id: 'y', client_code: '152', rang: 2, expected_collection_amount: 50 }
      ]
    }),
    res,
    harness.dependencies
  )
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.reason, 'inconsistent_total')
  assert.equal(harness.tournees.length, 0)
})

test('recovery validation is refused for an INFEASIBLE plan', async () => {
  const harness = createCoverageValidationHarness()
  const res = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      result_status: 'INFEASIBLE',
      stops: recoveryStops()
    }),
    res,
    harness.dependencies
  )
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.reason, 'plan_infeasible')
})

test('validated recovery consultation returns the exact frozen financial snapshot and visit order', async () => {
  const harness = createCoverageValidationHarness()
  const stops = [
    { client_id: 'y', client_code: '152', client_name: 'Client 152', latitude: 36.81, longitude: 10.11, rang: 1, recovery_expected_collection_amount: 90.5, recovery_priority_score: 71.2, recovery_due_amount: 300 },
    { client_id: 'x', client_code: '00152', client_name: 'Client 00152', latitude: 36.8, longitude: 10.1, rang: 2, recovery_expected_collection_amount: 120.05, recovery_priority_score: 88.4, recovery_due_amount: 500 }
  ]
  const res = createMockRes()
  await serverTestables.handleCoveragePlanValidationRoute(
    createMockReq({
      date: '2026-09-07',
      commercial_code: 'C09',
      planning_mode: 'recovery_coverage',
      min_clients: 2,
      max_clients: 10,
      result_status: 'OK',
      stops
    }),
    res,
    harness.dependencies
  )
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.recovery_snapshot_stored, true)

  const detail = await serverTestables.fetchValidatedRecoveryTourDetail(res.body.tournee_code, harness.dependencies.queryAsync)
  assert.equal(detail.frozen_snapshot_available, true)
  assert.equal(detail.expected_collection_total, 210.55)
  assert.deepEqual(
    detail.stops.map(stop => [stop.rang, stop.client_code, stop.expected_collection_amount, stop.recovery_priority_score]),
    [
      [1, '152', 90.5, 71.2],
      [2, '00152', 120.05, 88.4]
    ]
  )
})
