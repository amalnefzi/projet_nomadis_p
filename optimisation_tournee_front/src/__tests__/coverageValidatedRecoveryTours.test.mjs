import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildRecoveryValidatedToursParams,
  buildRecoveryValidatedTourHeaderModel,
  buildRecoveryValidatedTourRows,
  buildRecoveryValidatedTourRouteStops,
  normalizeRecoveryValidatedTourSummaries
} from '../coverageValidatedRecoveryTours.js'

const COMMERCIAUX = [
  { value: 'C01', label: 'Commercial Nord (C01)' },
  { value: 'C02', label: 'Commercial Sud (C02)' }
]

test('buildRecoveryValidatedToursParams keeps only non-empty trimmed filters', () => {
  assert.deepEqual(
    buildRecoveryValidatedToursParams({ date: '2026-09-07', commercialCode: '', tourneeCode: '  ' }),
    { date: '2026-09-07' }
  )
  assert.deepEqual(
    buildRecoveryValidatedToursParams({ date: '', commercialCode: 'C01', tourneeCode: 'recouvrement' }),
    { commercial_code: 'C01', tournee_code: 'recouvrement' }
  )
  assert.deepEqual(buildRecoveryValidatedToursParams({}), {})
})

test('normalizeRecoveryValidatedTourSummaries resolves commercial labels and drops rows without a code', () => {
  const summaries = normalizeRecoveryValidatedTourSummaries([
    { tournee_code: 'recouvrement-20260907-C01', date: '2026-09-07', commercial_code: 'C01', route_code: 'R01', clients_count: 4 },
    { tournee_code: '', commercial_code: 'C02' }
  ], COMMERCIAUX)

  assert.equal(summaries.length, 1)
  assert.deepEqual(summaries[0], {
    tourneeCode: 'recouvrement-20260907-C01',
    date: '2026-09-07',
    dayLabel: '',
    commercialCode: 'C01',
    commercialLabel: 'Commercial Nord (C01)',
    routeCode: 'R01',
    depotCode: '',
    clientsCount: 4
  })
})

test('buildRecoveryValidatedTourRows preserves the validated itinerary order (rang)', () => {
  const rows = buildRecoveryValidatedTourRows({
    commercial_code: 'C01',
    stops: [
      { client_code: '00152', client_name: 'Client A', rang: 3, latitude: 36.8, longitude: 10.1, adresse: 'Rue A' },
      { client_code: '152', client_name: 'Client B', rang: 1, latitude: 0, longitude: 0 },
      { client_code: '300', client_name: 'Client C', rang: 2, latitude: 36.9, longitude: 10.2 }
    ]
  })

  assert.deepEqual(rows.map(row => [row.rang, row.clientCode]), [
    [1, '152'],
    [2, '300'],
    [3, '00152']
  ])
  assert.equal(rows[0].gpsAvailable, false)
  assert.equal(rows[1].gpsAvailable, true)
  assert.equal(rows[2].address, 'Rue A')
})

test('buildRecoveryValidatedTourHeaderModel exposes a stable header with fallbacks', () => {
  assert.deepEqual(
    buildRecoveryValidatedTourHeaderModel({
      tournee_code: 'recouvrement-20260907-C02',
      date: '2026-09-07',
      commercial_code: 'C02',
      stops: [{ client_code: 'a' }, { client_code: 'b' }]
    }, COMMERCIAUX),
    {
      tourneeCode: 'recouvrement-20260907-C02',
      date: '2026-09-07',
      dayLabel: '',
      commercialCode: 'C02',
      commercialLabel: 'Commercial Sud (C02)',
      routeCode: 'Non defini',
      depotCode: 'Non defini',
      clientsCount: 2,
      frozenSnapshotAvailable: false,
      resultStatus: null,
      minRelaxed: false,
      minRelaxedReason: null,
      minClientsInput: null,
      maxClientsInput: null,
      expectedCollectionTotal: null,
      lifecycleStatus: 'PLANNED',
      startedAt: null,
      completedAt: null,
      completedWithMissingOutcomes: false,
      outcomesRecordedCount: 0,
      clientsPendingOutcome: [],
      canComplete: false
    }
  )
})

test('buildRecoveryValidatedTourRows carries the frozen financial snapshot in visit order', () => {
  const rows = buildRecoveryValidatedTourRows({
    stops: [
      { client_code: '152', rang: 1, expected_collection_today: 90.5, expected_collection_confidence: 'medium', recovery_priority_score: 71.2, due_credit_balance: 300 },
      { client_code: '00152', rang: 2, expected_collection_today: null, expected_collection_confidence: 'not_estimable', recovery_priority_score: 88.4, due_credit_balance: 500 }
    ]
  })
  assert.deepEqual(
    rows.map(row => [row.rang, row.clientCode, row.expectedCollectionToday, row.expectedCollectionConfidence, row.recoveryPriorityScore, row.dueAmount]),
    [
      [1, '152', 90.5, 'medium', 71.2, 300],
      [2, '00152', null, 'not_estimable', 88.4, 500]
    ]
  )
})

test('buildRecoveryValidatedTourRows carries the persisted real visit outcome', () => {
  const [row] = buildRecoveryValidatedTourRows({
    stops: [{
      client_code: '152', rang: 1,
      planned_collection: 150, visit_outcome: 'PAID_PARTIALLY', amount_paid: 200,
      remaining_balance: 300, next_follow_up_date: '2026-09-16', return_reason: 'paiement_partiel',
      active_in_recovery: true, will_return_to_next_plan: true
    }]
  })
  assert.equal(row.visitOutcome, 'PAID_PARTIALLY')
  assert.equal(row.amountPaid, 200)
  assert.equal(row.remainingBalance, 300)
  assert.equal(row.nextFollowUpDate, '2026-09-16')
  assert.equal(row.returnReason, 'paiement_partiel')
  assert.equal(row.willReturnToNextPlan, true)
})

test('buildRecoveryValidatedTourHeaderModel exposes the lifecycle status', () => {
  const header = buildRecoveryValidatedTourHeaderModel({
    tournee_code: 'recouvrement-20260907-C01',
    lifecycle_status: 'IN_PROGRESS',
    started_at: '2026-09-07 08:00:00',
    clients_pending_outcome: ['a', 'b'],
    can_complete: false,
    stops: [{ client_code: 'a' }, { client_code: 'b' }]
  }, COMMERCIAUX)
  assert.equal(header.lifecycleStatus, 'IN_PROGRESS')
  assert.equal(header.startedAt, '2026-09-07 08:00:00')
  assert.deepEqual(header.clientsPendingOutcome, ['a', 'b'])
  assert.equal(header.canComplete, false)
})

test('buildRecoveryValidatedTourHeaderModel surfaces the plan status and minimum relaxation', () => {
  const header = buildRecoveryValidatedTourHeaderModel({
    tournee_code: 'recouvrement-20260907-C01',
    date: '2026-09-07',
    commercial_code: 'C01',
    result_status: 'PARTIAL',
    min_relaxed: true,
    min_relaxed_reason: 'not_enough_eligible_clients_for_min',
    min_clients_input: 10,
    max_clients_input: 40,
    expected_collection_total: 210.55,
    frozen_snapshot_available: true,
    stops: [{ client_code: 'a' }]
  }, COMMERCIAUX)

  assert.equal(header.resultStatus, 'PARTIAL')
  assert.equal(header.minRelaxed, true)
  assert.equal(header.minRelaxedReason, 'not_enough_eligible_clients_for_min')
  assert.equal(header.minClientsInput, 10)
  assert.equal(header.maxClientsInput, 40)
  assert.equal(header.expectedCollectionTotal, 210.55)
  assert.equal(header.frozenSnapshotAvailable, true)
})

test('buildRecoveryValidatedTourRouteStops maps rows to ordered route stops', () => {
  const stops = buildRecoveryValidatedTourRouteStops([
    { clientId: '10', clientCode: '00152', clientName: 'A', address: 'Rue A', latitude: 36.8, longitude: 10.1, rang: 1 }
  ])
  assert.deepEqual(stops, [
    { id: '10', client_id: '10', client_code: '00152', nom: 'A', adresse: 'Rue A', latitude: 36.8, longitude: 10.1, step: 1 }
  ])
})
