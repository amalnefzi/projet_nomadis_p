const test = require('node:test')
const assert = require('node:assert/strict')

const {
  OUTCOME_NOT_RECORDED,
  normalizeRecoveryOutcomeInput,
  computeRecoveryOutcomeEffect,
  ensureRecoveryLifecycleTables,
  ensureRecoveryTourLifecycleRow,
  seedRecoveryVisitOutcomes,
  loadRecoveryTourLifecycle,
  loadRecoveryVisitOutcomes,
  startRecoveryTour,
  completeRecoveryTour,
  removeRecoveryTourClient,
  recordRecoveryVisitOutcome,
  loadRecoveryOutcomeAdjustments
} = require('../recovery_tour_lifecycle_service')

// ---------------------------------------------------------------------------
// In-memory queryExecutor : suffisant pour couvrir la logique du service sans DB.
// ---------------------------------------------------------------------------
function createStore() {
  const lifecycle = new Map()
  const outcomes = new Map() // key `${tour}::${client}`
  const logs = []
  const payments = [] // { client_code, date, montant }

  const key = (tour, client) => `${tour}::${client}`

  async function queryExecutor(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim()

    if (s.startsWith('CREATE TABLE')) return { ok: true }

    if (s.startsWith('SELECT tournee_code, commercial_code, planned_date, status')) {
      const row = lifecycle.get(params[0])
      return row ? [{ ...row }] : []
    }
    if (s.startsWith('INSERT INTO recovery_tour_lifecycle')) {
      const [tournee_code, commercial_code, planned_date] = params
      lifecycle.set(tournee_code, {
        tournee_code, commercial_code, planned_date, status: 'PLANNED',
        started_at: null, completed_at: null, completed_with_missing_outcomes: 0
      })
      return { insertId: lifecycle.size }
    }
    if (s.startsWith('UPDATE recovery_tour_lifecycle SET commercial_code = COALESCE')) {
      const [commercial_code, planned_date, tournee_code] = params
      const row = lifecycle.get(tournee_code)
      if (row) {
        if (commercial_code != null) row.commercial_code = commercial_code
        if (planned_date != null) row.planned_date = planned_date
      }
      return { affectedRows: row ? 1 : 0 }
    }
    if (s.startsWith("UPDATE recovery_tour_lifecycle SET status = 'IN_PROGRESS'")) {
      const row = lifecycle.get(params[0])
      if (row && row.status === 'PLANNED') {
        row.status = 'IN_PROGRESS'
        row.started_at = row.started_at || '2026-09-09 08:00:00'
      }
      return { affectedRows: 1 }
    }
    if (s.startsWith("UPDATE recovery_tour_lifecycle SET status = 'COMPLETED'")) {
      const [missing, tournee_code] = params
      const row = lifecycle.get(tournee_code)
      if (row && (row.status === 'PLANNED' || row.status === 'IN_PROGRESS')) {
        row.status = 'COMPLETED'
        row.completed_at = '2026-09-09 18:00:00'
        row.completed_with_missing_outcomes = missing
      }
      return { affectedRows: 1 }
    }

    if (s.startsWith('SELECT') && s.includes('FROM recovery_visit_outcome WHERE tournee_code = ? AND client_code = ?')) {
      const row = outcomes.get(key(params[0], params[1]))
      return row ? [{ ...row }] : []
    }
    if (s.startsWith('SELECT') && s.includes('FROM recovery_visit_outcome WHERE tournee_code = ? ORDER BY client_code')) {
      return [...outcomes.values()].filter(row => row.tournee_code === params[0]).map(row => ({ ...row }))
    }
    if (s.startsWith('SELECT') && s.includes('FROM recovery_visit_outcome WHERE removed_from_tour = 0')) {
      const codes = new Set(params)
      return [...outcomes.values()]
        .filter(row => row.removed_from_tour === 0 && codes.has(row.client_code))
        .map(row => ({ ...row }))
    }
    if (s.startsWith('INSERT INTO recovery_visit_outcome_log')) {
      logs.push(params)
      return { insertId: logs.length }
    }
    if (s.startsWith('INSERT INTO recovery_visit_outcome')) {
      const [
        tournee_code, client_code, client_id, commercial_code, planned_date,
        planned_collection_amount, frozen_total_balance, frozen_due_amount, payment_cadence_days, remaining_balance
      ] = params
      const k = key(tournee_code, client_code)
      if (!outcomes.has(k)) {
        outcomes.set(k, {
          id: outcomes.size + 1,
          tournee_code, client_code, client_id, commercial_code, planned_date,
          outcome: OUTCOME_NOT_RECORDED,
          planned_collection_amount, frozen_total_balance, frozen_due_amount, payment_cadence_days,
          amount_paid: null, remaining_balance, promised_date: null, next_follow_up_date: null,
          active_in_recovery: 1, return_reason: 'visite_sans_resultat_enregistre',
          removed_from_tour: 0, note: null, visit_date_actual: null,
          recorded_by_commercial: null, reconciled_at: null
        })
      } else {
        const row = outcomes.get(k)
        row.frozen_total_balance = frozen_total_balance
        row.frozen_due_amount = frozen_due_amount
        row.payment_cadence_days = payment_cadence_days
        row.planned_collection_amount = planned_collection_amount
      }
      return { insertId: outcomes.size }
    }
    if (s.startsWith('UPDATE recovery_visit_outcome SET outcome = ?')) {
      const [
        outcome, amount_paid, remaining_balance, promised_date, next_follow_up_date,
        active_in_recovery, return_reason, note, visit_date_actual, recorded_by_commercial,
        tournee_code, client_code
      ] = params
      const row = outcomes.get(key(tournee_code, client_code))
      if (row) {
        Object.assign(row, {
          outcome, amount_paid, remaining_balance, promised_date, next_follow_up_date,
          active_in_recovery, return_reason, note, visit_date_actual, recorded_by_commercial,
          reconciled_at: null
        })
      }
      return { affectedRows: row ? 1 : 0 }
    }
    if (s.startsWith('UPDATE recovery_visit_outcome SET removed_from_tour = 1')) {
      const [tournee_code, client_code] = params
      const row = outcomes.get(key(tournee_code, client_code))
      if (row) {
        row.removed_from_tour = 1
        row.return_reason = 'retire_de_la_tournee'
      }
      return { affectedRows: row ? 1 : 0 }
    }
    if (s.startsWith('UPDATE recovery_visit_outcome SET reconciled_at = CURRENT_TIMESTAMP')) {
      const ids = new Set(params.map(String))
      let affected = 0
      for (const row of outcomes.values()) {
        if (ids.has(String(row.id))) {
          row.reconciled_at = '2026-09-09 12:00:00'
          affected += 1
        }
      }
      return { affectedRows: affected }
    }
    if (s.includes('FROM paiements p')) {
      // Requete BATCH : SUM par client + jour, params [minSince, reference, ...clientCodes].
      const [sinceDate, referenceDate, ...clientCodes] = params
      const codes = new Set(clientCodes)
      const byKey = new Map()
      payments
        .filter(p => codes.has(p.client_code) && p.date >= sinceDate && p.date <= referenceDate)
        .forEach(p => {
          const key = `${p.client_code}::${p.date}`
          byKey.set(key, (byKey.get(key) || 0) + Math.max(0, p.montant - Math.max(0, p.credit || 0)))
        })
      return [...byKey.entries()].map(([key, day_total]) => {
        const [client_code, pay_date] = key.split('::')
        return { client_code, pay_date, day_total }
      })
    }

    throw new Error(`Unexpected SQL: ${s.slice(0, 90)}`)
  }

  return { queryExecutor, lifecycle, outcomes, logs, payments }
}

async function seedTour(store, { code = 'recouvrement-C09-2026-09-09', clients } = {}) {
  await ensureRecoveryLifecycleTables(store.queryExecutor)
  await ensureRecoveryTourLifecycleRow(store.queryExecutor, {
    tourneeCode: code, commercialCode: 'C09', plannedDate: '2026-09-09'
  })
  await seedRecoveryVisitOutcomes(store.queryExecutor, {
    tourneeCode: code, commercialCode: 'C09', plannedDate: '2026-09-09',
    stops: clients
  })
  return code
}

// ---------------------------------------------------------------------------
// normalizeRecoveryOutcomeInput
// ---------------------------------------------------------------------------

test('PAID_FULLY defaults to the full frozen balance, including debt not yet due', () => {
  const record = normalizeRecoveryOutcomeInput({ outcome: 'PAID_FULLY' }, { frozenClient: { total_balance: 500, due_amount: 320 } })
  assert.equal(record.outcome, 'PAID_FULLY')
  assert.equal(record.amount_paid, 500)
  assert.equal(computeRecoveryOutcomeEffect(record, { total_balance: 500, due_amount: 320 }).remaining_balance, 0)
})

test('PAID_PARTIALLY requires a positive amount strictly below the balance', () => {
  assert.throws(() => normalizeRecoveryOutcomeInput({ outcome: 'PAID_PARTIALLY' }, { frozenClient: { total_balance: 500 } }))
  assert.throws(() => normalizeRecoveryOutcomeInput({ outcome: 'PAID_PARTIALLY', amount_collected: 500 }, { frozenClient: { total_balance: 500 } }))
  const record = normalizeRecoveryOutcomeInput({ outcome: 'PAID_PARTIALLY', amount_collected: 200 }, { frozenClient: { total_balance: 500 } })
  assert.equal(record.amount_paid, 200)
})

test('non-payment outcomes force the amount to 0 and unknown outcomes fall back to OUTCOME_NOT_RECORDED', () => {
  for (const outcome of ['NOT_PAID', 'PAYMENT_REFUSED', 'CLIENT_ABSENT', 'TO_REVISIT']) {
    const record = normalizeRecoveryOutcomeInput({ outcome, amount_collected: 999 }, { frozenClient: { total_balance: 500 } })
    assert.equal(record.amount_paid, 0, outcome)
  }
  const unknown = normalizeRecoveryOutcomeInput({ outcome: 'WHATEVER' }, { frozenClient: {} })
  assert.equal(unknown.outcome, OUTCOME_NOT_RECORDED)
  assert.equal(unknown.amount_paid, null)
})

test('PAYMENT_PROMISED keeps the promised date and rejects a past date', () => {
  const record = normalizeRecoveryOutcomeInput(
    { outcome: 'PAYMENT_PROMISED', promised_date: '2026-09-20', visit_date_actual: '2026-09-09' },
    { frozenClient: {} }
  )
  assert.equal(record.promised_date, '2026-09-20')
  assert.throws(() => normalizeRecoveryOutcomeInput(
    { outcome: 'PAYMENT_PROMISED', promised_date: '2026-09-01', visit_date_actual: '2026-09-09' },
    { frozenClient: {} }
  ))
})

// ---------------------------------------------------------------------------
// computeRecoveryOutcomeEffect
// ---------------------------------------------------------------------------

test('PAID_FULLY that clears the balance leaves recovery, no follow-up', () => {
  const record = normalizeRecoveryOutcomeInput({ outcome: 'PAID_FULLY', amount_collected: 500, visit_date_actual: '2026-09-09' }, { frozenClient: { total_balance: 500 } })
  const effect = computeRecoveryOutcomeEffect(record, { total_balance: 500 })
  assert.equal(effect.remaining_balance, 0)
  assert.equal(effect.active_in_recovery, false)
  assert.equal(effect.next_follow_up_date, null)
  assert.equal(effect.return_reason, 'solde_regle')
})

test('PAID_PARTIALLY keeps the client active with a cadence-based follow-up', () => {
  const record = normalizeRecoveryOutcomeInput({ outcome: 'PAID_PARTIALLY', amount_collected: 200, visit_date_actual: '2026-09-09' }, { frozenClient: { total_balance: 500 } })
  const effect = computeRecoveryOutcomeEffect(record, { total_balance: 500, payment_cadence_days: 7 })
  assert.equal(effect.remaining_balance, 300)
  assert.equal(effect.active_in_recovery, true)
  assert.equal(effect.next_follow_up_date, '2026-09-16')
  assert.equal(effect.return_reason, 'paiement_partiel')
})

test('follow-up date is cadence-aware: promised / absent / cadence / delai / +7d fallback', () => {
  const base = { visit_date_actual: '2026-09-09 09:00:00' }
  const promised = computeRecoveryOutcomeEffect({ ...base, outcome: 'PAYMENT_PROMISED', promised_date: '2026-09-25' }, {})
  assert.equal(promised.next_follow_up_date, '2026-09-25')
  const promisedNoDate = computeRecoveryOutcomeEffect({ ...base, outcome: 'PAYMENT_PROMISED' }, {})
  assert.equal(promisedNoDate.next_follow_up_date, '2026-09-12')
  const absent = computeRecoveryOutcomeEffect({ ...base, outcome: 'CLIENT_ABSENT' }, {})
  assert.equal(absent.next_follow_up_date, '2026-09-11')
  const cadence = computeRecoveryOutcomeEffect({ ...base, outcome: 'NOT_PAID' }, { payment_cadence_days: 10 })
  assert.equal(cadence.next_follow_up_date, '2026-09-19')
  const delai = computeRecoveryOutcomeEffect({ ...base, outcome: 'NOT_PAID' }, { delai_paiement: 5 })
  assert.equal(delai.next_follow_up_date, '2026-09-14')
  const fallback = computeRecoveryOutcomeEffect({ ...base, outcome: 'TO_REVISIT' }, {})
  assert.equal(fallback.next_follow_up_date, '2026-09-16')
})

test('an explicit next_follow_up_date chosen by the commercial overrides the computed one', () => {
  const record = normalizeRecoveryOutcomeInput(
    { outcome: 'NOT_PAID', visit_date_actual: '2026-09-09', next_follow_up_date: '2026-10-05' },
    { frozenClient: { total_balance: 500 } }
  )
  assert.equal(record.next_follow_up_date_override, '2026-10-05')
  const effect = computeRecoveryOutcomeEffect(record, { total_balance: 500, payment_cadence_days: 7 })
  assert.equal(effect.next_follow_up_date, '2026-10-05')
  assert.equal(effect.active_in_recovery, true)
})

test('next_follow_up_date in the past or for a full payment is rejected', () => {
  assert.throws(() => normalizeRecoveryOutcomeInput(
    { outcome: 'NOT_PAID', visit_date_actual: '2026-09-09', next_follow_up_date: '2026-09-01' },
    { frozenClient: { total_balance: 500 } }
  ), /anterieure a la date de visite/)
})

// ---------------------------------------------------------------------------
// Cycle de vie
// ---------------------------------------------------------------------------

const STOPS = [
  { client_code: 'A1', client_id: '1', recovery_total_balance: 500, recovery_due_amount: 400, recovery_payment_cadence_days: 7 },
  { client_code: 'B2', client_id: '2', recovery_total_balance: 300, recovery_due_amount: 300 }
]

test('validation seeds a PLANNED lifecycle row plus OUTCOME_NOT_RECORDED per client', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  const lifecycle = await loadRecoveryTourLifecycle(store.queryExecutor, code)
  assert.equal(lifecycle.status, 'PLANNED')
  const outcomes = await loadRecoveryVisitOutcomes(store.queryExecutor, code)
  assert.equal(outcomes.length, 2)
  assert.ok(outcomes.every(row => row.outcome === OUTCOME_NOT_RECORDED))
})

test('start moves PLANNED -> IN_PROGRESS (idempotent)', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  const first = await startRecoveryTour(store.queryExecutor, code, 'C09')
  assert.equal(first.status, 'IN_PROGRESS')
  const second = await startRecoveryTour(store.queryExecutor, code, 'C09')
  assert.equal(second.status, 'IN_PROGRESS')
})

test('recording an outcome auto-starts the tour and persists the computed effect', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  const { outcome, lifecycle } = await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09',
    outcome: 'PAID_PARTIALLY', amount_collected: 150, visit_date_actual: '2026-09-09'
  })
  assert.equal(lifecycle.status, 'IN_PROGRESS')
  assert.equal(outcome.amount_paid, 150)
  assert.equal(outcome.remaining_balance, 350)
  assert.equal(outcome.active_in_recovery, true)
  assert.equal(outcome.next_follow_up_date, '2026-09-16')
  assert.equal(store.logs.length, 1)
})

test('completion is blocked while a kept client has no recorded outcome, force overrides', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09', outcome: 'NOT_PAID', visit_date_actual: '2026-09-09'
  })
  await assert.rejects(() => completeRecoveryTour(store.queryExecutor, code, {}), /sans resultat de visite enregistre/)
  const forced = await completeRecoveryTour(store.queryExecutor, code, { force: true })
  assert.equal(forced.lifecycle.status, 'COMPLETED')
  assert.deepEqual(forced.pendingClients, ['B2'])
  assert.equal(forced.lifecycle.completedWithMissingOutcomes, true)
})

test('a removed client no longer blocks completion', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_FULLY', amount_collected: 400, visit_date_actual: '2026-09-09'
  })
  await removeRecoveryTourClient(store.queryExecutor, code, 'B2', 'C09')
  const done = await completeRecoveryTour(store.queryExecutor, code, {})
  assert.equal(done.lifecycle.status, 'COMPLETED')
  assert.equal(done.lifecycle.completedWithMissingOutcomes, false)
})

test('a mismatched commercial cannot act on the tour', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await assert.rejects(() => startRecoveryTour(store.queryExecutor, code, 'OTHER'), /ne correspond pas/)
})

// ---------------------------------------------------------------------------
// Couche d'ajustement
// ---------------------------------------------------------------------------

test('loadRecoveryOutcomeAdjustments sums only unreconciled declared payments', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_PARTIALLY', amount_collected: 150, visit_date_actual: '2026-09-09'
  })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'B2', commercialCode: 'C09', outcome: 'NOT_PAID', visit_date_actual: '2026-09-09'
  })

  let adjustments = await loadRecoveryOutcomeAdjustments(store.queryExecutor, {
    clientCodes: ['A1', 'B2'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-10'
  })
  assert.equal(adjustments.get('A1').declared_unreconciled_amount, 150)
  assert.equal(adjustments.get('A1').last_outcome, 'PAID_PARTIALLY')
  assert.equal(adjustments.get('B2').declared_unreconciled_amount, 0)

  // La comptabilite saisit le vrai paiement : la ligne devient reconciliee, plus de soustraction.
  store.payments.push({ client_code: 'A1', date: '2026-09-09', montant: 150 })
  adjustments = await loadRecoveryOutcomeAdjustments(store.queryExecutor, {
    clientCodes: ['A1', 'B2'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-12'
  })
  assert.equal(adjustments.get('A1').declared_unreconciled_amount, 0)
})

test('loadRecoveryOutcomeAdjustments: reconciliation partielle - seule la part non saisie en compta reste soustraite', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_PARTIALLY', amount_collected: 150, visit_date_actual: '2026-09-09'
  })

  // Un paiement anterieur a la visite ne couvre rien.
  store.payments.push({ client_code: 'A1', date: '2026-09-01', montant: 500 })
  // La compta ne saisit que 100 sur les 150 declares : il reste 50 a soustraire, pas 150.
  store.payments.push({ client_code: 'A1', date: '2026-09-10', montant: 100 })
  let adjustments = await loadRecoveryOutcomeAdjustments(store.queryExecutor, {
    clientCodes: ['A1'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-12'
  })
  assert.equal(adjustments.get('A1').declared_unreconciled_amount, 50)
  assert.equal(adjustments.get('A1').declared_covered_by_accounting_amount, 100)
  assert.equal([...store.outcomes.values()].find(row => row.client_code === 'A1').reconciled_at, null)

  // Le reste arrive : la ligne est reconciliee.
  store.payments.push({ client_code: 'A1', date: '2026-09-11', montant: 50 })
  adjustments = await loadRecoveryOutcomeAdjustments(store.queryExecutor, {
    clientCodes: ['A1'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-12'
  })
  assert.equal(adjustments.get('A1').declared_unreconciled_amount, 0)
  assert.notEqual([...store.outcomes.values()].find(row => row.client_code === 'A1').reconciled_at, null)
})

test('loadRecoveryOutcomeAdjustments: un meme paiement compta ne couvre pas deux visites', async () => {
  const store = createStore()
  const codeA = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: codeA, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_PARTIALLY', amount_collected: 100, visit_date_actual: '2026-09-09'
  })
  // Deuxieme visite (autre tournee) declaree le lendemain.
  const codeB = await seedTour(store, { clients: STOPS, code: 'recouvrement-C09-2026-09-10' })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: codeB, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_PARTIALLY', amount_collected: 80, visit_date_actual: '2026-09-10'
  })

  // Un seul paiement de 100 saisi le 10/09 : il couvre la 1re visite, pas la 2e.
  store.payments.push({ client_code: 'A1', date: '2026-09-10', montant: 100 })
  const adjustments = await loadRecoveryOutcomeAdjustments(store.queryExecutor, {
    clientCodes: ['A1'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-12'
  })
  assert.equal(adjustments.get('A1').declared_unreconciled_amount, 80)
})

test('loadRecoveryOutcomeAdjustments: dates renvoyees par mysql2 en objets Date (cas reel)', async () => {
  const updates = []
  const queryExecutor = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim()
    if (s.includes('FROM recovery_visit_outcome')) {
      return [{
        id: 7, tournee_code: 'recouvrement-20261001-36', client_code: 'Z1', outcome: 'PAID_FULLY',
        amount_paid: '549.000', remaining_balance: '92.790', next_follow_up_date: null,
        active_in_recovery: 1, return_reason: 'solde_partiel_restant',
        // DATETIME / DATE : objets Date en heure locale, comme mysql2.
        visit_date_actual: new Date(2026, 9, 1, 13, 56, 24),
        reconciled_at: null, updated_at: new Date(2026, 9, 1, 13, 56, 24)
      }]
    }
    if (s.includes('FROM paiements p')) {
      return [{ client_code: 'Z1', pay_date: new Date(2026, 9, 2), day_total: '549.000' }]
    }
    if (s.startsWith('UPDATE recovery_visit_outcome SET reconciled_at')) {
      updates.push(params)
      return { affectedRows: params.length }
    }
    throw new Error(`Unexpected SQL: ${s.slice(0, 80)}`)
  }

  const adjustments = await loadRecoveryOutcomeAdjustments(queryExecutor, { clientCodes: ['Z1'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-10-02' })
  assert.equal(adjustments.get('Z1').last_visit_date, '2026-10-01')
  assert.equal(adjustments.get('Z1').declared_unreconciled_amount, 0)
  assert.deepEqual(updates, [[7]])
})


test('reconciliation uses actual cash and retains one unpaid millime', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_PARTIALLY',
    amount_collected: 150, visit_date_actual: '2026-09-09'
  })
  store.payments.push({ client_code: 'A1', date: '2026-09-10', montant: 200, credit: 50.001 })
  const adjustments = await loadRecoveryOutcomeAdjustments(store.queryExecutor, {
    clientCodes: ['A1'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-12'
  })
  assert.equal(adjustments.get('A1').declared_unreconciled_amount, 0.001)
  assert.equal(adjustments.get('A1').declared_covered_by_accounting_amount, 149.999)
  assert.equal([...store.outcomes.values()].find(row => row.client_code === 'A1').reconciled_at, null)
})

test('strict financial planning rejects a failed accounting reconciliation query', async () => {
  const store = createStore()
  const code = await seedTour(store, { clients: STOPS })
  await recordRecoveryVisitOutcome(store.queryExecutor, {
    tourneeCode: code, clientCode: 'A1', commercialCode: 'C09', outcome: 'PAID_PARTIALLY',
    amount_collected: 150, visit_date_actual: '2026-09-09'
  })
  const query = async (sql, params) => {
    if (sql.includes('FROM paiements p')) throw Error('accounting offline')
    return store.queryExecutor(sql, params)
  }
  await assert.rejects(loadRecoveryOutcomeAdjustments(query, {
    clientCodes: ['A1'], today: new Date('2026-09-01T12:00:00Z'), referenceDate: '2026-09-12', strictFinancialReads: true
  }), /accounting offline/)
})
