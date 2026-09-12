const test = require('node:test')
const assert = require('node:assert/strict')

const {
  buildRecoveryPlanIntegrityReport,
  assertRecoveryTourValidationAllowed,
  resolveBlockPhysicalCapacity
} = require('../coverage_plan_integrity')

function makeClient(code, expected) {
  return { client_id: code, client_code: code, recovery_expected_collection_amount: expected }
}

function makeBlock({ slotId = 'S1', clients = [], expectedTotal = null, capacity = {} } = {}) {
  return {
    slot_id: slotId,
    date: '2026-09-10',
    commercial_code: 'C01',
    clients_count: clients.length,
    clients,
    expected_collection_total: expectedTotal,
    capacity
  }
}

// Case A - le maximum n'est pas une cible : 8 eligibles, max 100 => 8 planifies.
test('Case A: max_clients is an upper bound, never a target', () => {
  const clients = Array.from({ length: 8 }, (_, index) => makeClient(`A${index}`, 100))
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({ clients, expectedTotal: 800 })],
    planningContext: { requestedUserMinVisits: 0, requestedUserMaxVisits: 100, selectedClientsCount: 8 },
    eligibilityDiagnostic: { population_before_filtering: 12, eligible_count: 8, excluded_count: 4, reasonCounts: { non_positive_total_balance: 4 } }
  })

  assert.equal(report.blocks[0].distinct_client_count, 8)
  assert.equal(report.blocks[0].max_status, 'respected')
  assert.equal(report.diagnostics.planned_clients, 8)
  assert.equal(report.validatable, true)
  assert.equal(report.blocking_reasons.length, 0)
})

// Case B - minimum relaxe uniquement quand necessaire, avec raison explicite.
test('Case B: min_clients is relaxed transparently when not enough eligible clients', () => {
  const clients = Array.from({ length: 8 }, (_, index) => makeClient(`B${index}`, 50))
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({ clients, expectedTotal: 400 })],
    planningContext: { requestedUserMinVisits: 10, requestedUserMaxVisits: 0, selectedClientsCount: 8 },
    eligibilityDiagnostic: { population_before_filtering: 8, eligible_count: 8, excluded_count: 0, reasonCounts: {} }
  })

  assert.equal(report.blocks[0].min_status, 'relaxed')
  assert.equal(report.blocks[0].min_relaxed_reason, 'not_enough_eligible_clients_for_min')
  assert.equal(report.min_status, 'relaxed')
  assert.equal(report.min_relaxed, true)
  assert.equal(report.result_status, 'PARTIAL')
  // Un minimum relaxe reste validable tant que la relaxation est enregistree (warning).
  assert.equal(report.validatable, true)
  assert.ok(report.warnings.some(item => item.code === 'min_relaxed'))
})

// Case C - la capacite operationnelle reelle limite un block meme si max = 100.
test('Case C: real operational capacity limits a block below the configured maximum', () => {
  const clients = Array.from({ length: 25 }, (_, index) => makeClient(`C${index}`, 40))
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({
      clients,
      expectedTotal: 1000,
      capacity: { hard_capacity: 25, hard_capacity_known: true }
    })],
    planningContext: { requestedUserMinVisits: 100, requestedUserMaxVisits: 100, selectedClientsCount: 200 },
    eligibilityDiagnostic: { population_before_filtering: 300, eligible_count: 200, excluded_count: 100, reasonCounts: {} }
  })

  assert.equal(report.blocks[0].distinct_client_count, 25)
  assert.equal(report.blocks[0].max_status, 'respected')
  assert.equal(report.blocks[0].physical_capacity, 25)
  assert.equal(report.blocks[0].min_status, 'relaxed')
  assert.equal(report.blocks[0].min_relaxed_reason, 'operational_capacity_limit')
  assert.equal(report.diagnostics.deferred_clients, 175)
})

// Case D - le maximum est dur : jamais depasse.
test('Case D: a block exceeding max_clients makes the plan INFEASIBLE and non-validatable', () => {
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({ clients: [makeClient('D1', 10), makeClient('D2', 20)], expectedTotal: 30 })],
    planningContext: { requestedUserMinVisits: 0, requestedUserMaxVisits: 1, selectedClientsCount: 2 },
    eligibilityDiagnostic: { population_before_filtering: 2, eligible_count: 2, excluded_count: 0, reasonCounts: {} }
  })

  assert.equal(report.blocks[0].max_status, 'exceeded')
  assert.equal(report.result_status, 'INFEASIBLE')
  assert.equal(report.validatable, false)
  assert.ok(report.blocking_reasons.some(item => item.code === 'maximum_input_limit'))
})

// Case E - bornes incoherentes rejetees.
test('Case E: min_clients greater than max_clients is rejected at validation', () => {
  const gate = assertRecoveryTourValidationAllowed({
    stops: [{ client_code: 'E1' }],
    minClients: 10,
    maxClients: 1
  })
  assert.equal(gate.allowed, false)
  assert.equal(gate.code, 'invalid_min_max')
})

// Invariant collecte : block.expected_collection_total == SUM(clients[].expected_collection_amount).
test('collection total invariant: block total is recomputed from selected client amounts (0.01 TND)', () => {
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({
      clients: [makeClient('X1', 120.05), makeClient('X2', 79.90)],
      expectedTotal: 999.99 // total optimiseur volontairement faux
    })],
    planningContext: { requestedUserMinVisits: 0, requestedUserMaxVisits: 0, selectedClientsCount: 2 },
    eligibilityDiagnostic: { population_before_filtering: 2, eligible_count: 2, excluded_count: 0, reasonCounts: {} }
  })

  assert.equal(report.blocks[0].expected_collection_total, 199.95)
  assert.equal(report.blocks[0].expected_collection_matches, false)
  assert.ok(report.warnings.some(item => item.code === 'expected_collection_total_mismatch'))
  assert.equal(report.global_expected_collection_total, 199.95)
})

// Pas de total perime : le total global vient TOUJOURS des blocks finaux.
test('changing plan never reuses a stale global total: it is always summed from final blocks', () => {
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [
      makeBlock({ slotId: 'S1', clients: [makeClient('a', 30), makeClient('b', 20)], expectedTotal: 50 }),
      makeBlock({ slotId: 'S2', clients: [makeClient('c', 15)], expectedTotal: 15 })
    ],
    summary: { expected_collection_total: 999999, total_collection_estimated: 888888 },
    planningContext: { requestedUserMinVisits: 0, requestedUserMaxVisits: 0, selectedClientsCount: 3 },
    eligibilityDiagnostic: { population_before_filtering: 3, eligible_count: 3, excluded_count: 0, reasonCounts: {} }
  })

  assert.equal(report.global_expected_collection_total, 65)
  assert.equal(report.global_expected_collection_total_recomputed, true)
  assert.equal(report.diagnostics.expected_collection_after_selection, 65)
})

// Diagnostics : chaque client exclu / differe a une raison.
test('diagnostics expose planned, deferred and excluded counts with reason counts', () => {
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({ clients: [makeClient('p1', 100), makeClient('p2', 100)], expectedTotal: 200 })],
    planningContext: { requestedUserMinVisits: 0, requestedUserMaxVisits: 0, totalSlots: 4, totalConfiguredCapacity: 6 },
    eligibilityDiagnostic: {
      population_before_filtering: 9,
      clients_with_positive_credit: 6,
      eligible_count: 5,
      excluded_count: 4,
      expected_collection_total_eligible: 640,
      reasonCounts: { no_positive_credit: 3, missing_recovery_data: 1 }
    }
  })

  assert.equal(report.diagnostics.clients_before_filtering, 9)
  assert.equal(report.diagnostics.clients_with_positive_credit, 6)
  assert.equal(report.diagnostics.eligible_clients, 5)
  assert.equal(report.diagnostics.planned_clients, 2)
  assert.equal(report.diagnostics.deferred_clients, 3)
  assert.equal(report.diagnostics.excluded_clients, 4)
  assert.equal(report.diagnostics.available_slots, 4)
  assert.equal(report.diagnostics.operational_capacity, 6)
  assert.equal(report.diagnostics.expected_collection_before_selection, 640)
  assert.equal(report.diagnostics.expected_collection_after_selection, 200)
  assert.equal(report.diagnostics.expected_collection_delta, -440)
  assert.ok(report.diagnostics.expected_collection_change_reasons.includes('clients_eligibles_non_planifies'))
  assert.deepEqual(report.diagnostics.reason_counts, { no_positive_credit: 3, missing_recovery_data: 1 })
  assert.equal(report.result_status, 'PARTIAL')
})

// Un plan sans client planifie n'est jamais validable.
test('empty plan is INFEASIBLE and not validatable', () => {
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [],
    planningContext: { requestedUserMinVisits: 5, requestedUserMaxVisits: 20 },
    eligibilityDiagnostic: { population_before_filtering: 10, eligible_count: 0, excluded_count: 10, reasonCounts: { no_positive_credit: 10 } }
  })
  assert.equal(report.result_status, 'INFEASIBLE')
  assert.equal(report.validatable, false)
})

test('duplicate client in a block is a hard violation', () => {
  const report = buildRecoveryPlanIntegrityReport({
    blocks: [makeBlock({ clients: [makeClient('dup', 50), makeClient('dup', 50)], expectedTotal: 100 })],
    planningContext: { requestedUserMinVisits: 0, requestedUserMaxVisits: 0, selectedClientsCount: 1 },
    eligibilityDiagnostic: { population_before_filtering: 1, eligible_count: 1, excluded_count: 0, reasonCounts: {} }
  })
  assert.ok(report.blocking_reasons.some(item => item.code === 'duplicate_client'))
  assert.equal(report.validatable, false)
})

test('assertRecoveryTourValidationAllowed enforces the hard max but never blocks on a relaxed minimum', () => {
  assert.equal(
    assertRecoveryTourValidationAllowed({ stops: [{ client_code: 'a' }, { client_code: 'b' }], maxClients: 1 }).code,
    'maximum_input_limit'
  )
  // Un minimum relaxe (PARTIAL) reste validable sans acquittement.
  assert.equal(
    assertRecoveryTourValidationAllowed({ stops: [{ client_code: 'a' }], minClients: 10 }).allowed,
    true
  )
  assert.equal(
    assertRecoveryTourValidationAllowed({ stops: [{ client_code: 'a' }, { client_code: 'b' }], maxClients: 5 }).allowed,
    true
  )
})

test('assertRecoveryTourValidationAllowed blocks a client without valid positive credit', () => {
  const result = assertRecoveryTourValidationAllowed({
    stops: [
      { client_code: 'ok', recovery_total_balance: 300, recovery_due_amount: 120 },
      { client_code: 'nocredit', recovery_total_balance: 0, recovery_due_amount: 0 }
    ]
  })
  assert.equal(result.allowed, false)
  assert.equal(result.code, 'no_positive_credit')
})

test('assertRecoveryTourValidationAllowed blocks an inconsistent announced collection total', () => {
  const inconsistent = assertRecoveryTourValidationAllowed({
    stops: [
      { client_code: 'a', expected_collection_amount: 100 },
      { client_code: 'b', expected_collection_amount: 50 }
    ],
    claimedExpectedCollectionTotal: 999
  })
  assert.equal(inconsistent.allowed, false)
  assert.equal(inconsistent.code, 'inconsistent_total')

  const consistent = assertRecoveryTourValidationAllowed({
    stops: [
      { client_code: 'a', expected_collection_amount: 100 },
      { client_code: 'b', expected_collection_amount: 50.004 }
    ],
    claimedExpectedCollectionTotal: 150
  })
  assert.equal(consistent.allowed, true)
})

test('assertRecoveryTourValidationAllowed rejects an empty plan', () => {
  assert.equal(assertRecoveryTourValidationAllowed({ stops: [] }).code, 'empty_plan')
})

test('resolveBlockPhysicalCapacity prefers the hard capacity and reports if it is known', () => {
  assert.deepEqual(
    resolveBlockPhysicalCapacity({ capacity: { hard_capacity: 12, hard_capacity_known: true, recommended_capacity: 30 } }),
    { value: 12, known: true }
  )
  assert.deepEqual(
    resolveBlockPhysicalCapacity({ capacity: { recommended_capacity: 18 } }),
    { value: 18, known: false }
  )
  assert.deepEqual(resolveBlockPhysicalCapacity({ capacity: {} }), { value: null, known: false })
})
