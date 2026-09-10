import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  buildCoverageBlockValidationPayload,
  buildCoverageBlockValidationScopeKey,
  shouldApplyCoverageValidationResponse,
  shouldStartCoverageValidationRequest
} from '../coveragePlannerDetails.js'

test('coverage validation payload matches the existing endpoint contract and keeps OSRM order', () => {
  const payload = buildCoverageBlockValidationPayload({
    slot_id: '2026-09-02::RC01',
    date: '2026-09-02',
    day_label: 'Mercredi',
    commercial_code: 'RC01',
    commercial_label: 'Recouvrement Centre',
    route_code: 'RC-09',
    clients: [
      {
        client_id: '3406',
        client_code: '00959',
        client_name: 'Client A',
        adresse: 'Rue 1',
        latitude: 36.8,
        longitude: 10.1
      },
      {
        client_id: '3407',
        client_code: '00152',
        client_name: 'Client B',
        adresse: 'Rue 2',
        latitude: 36.9,
        longitude: 10.2
      }
    ]
  }, {
    orderedStops: [
      { client_id: '3407', client_code: '00152', step: 1 },
      { client_id: '3406', client_code: '00959', step: 2 }
    ]
  }, {
    depotOrigin: {
      depot_code: 'DEP-3',
      nom: 'Depot Nord'
    },
    predictionRunCode: 'pred-coverage-77'
  })

  const emptyRecoverySnapshot = {
    expected_collection_amount: null,
    recovery_expected_collection_today: null,
    recovery_expected_collection_confidence: 'not_estimable',
    recovery_expected_collection_reason: 'insufficient_payment_history',
    recovery_remaining_balance_after_expected_payment: null,
    recovery_usual_payment_amount: null,
    recovery_priority_score: null,
    recovery_total_balance: null,
    recovery_due_amount: null,
    recovery_days_past_due: null,
    recovery_payment_cadence_days: null,
    recovery_expected_next_payment_date: null,
    recovery_days_since_expected_payment: null
  }

  assert.deepEqual(payload, {
    date: '2026-09-02',
    day_label: 'Mercredi',
    commercial_code: 'RC01',
    commercial_label: 'Recouvrement Centre',
    route_code: 'RC-09',
    depot_code: 'DEP-3',
    depot_name: 'Depot Nord',
    planning_mode: '',
    min_clients: null,
    max_clients: null,
    result_status: '',
    plan_relaxed: false,
    min_relaxed_reason: '',
    expected_collection_total: null,
    prediction_run_code: 'pred-coverage-77',
    stops: [
      {
        client_id: '3406',
        client_code: '00959',
        client_name: 'Client A',
        adresse: 'Rue 1',
        latitude: 36.8,
        longitude: 10.1,
        rang: 2,
        ...emptyRecoverySnapshot
      },
      {
        client_id: '3407',
        client_code: '00152',
        client_name: 'Client B',
        adresse: 'Rue 2',
        latitude: 36.9,
        longitude: 10.2,
        rang: 1,
        ...emptyRecoverySnapshot
      }
    ]
  })
})

test('coverage validation payload forwards plan integrity (min/max, relaxation info) and the frozen client snapshot', () => {
  const payload = buildCoverageBlockValidationPayload(
    {
      slot_id: 'S1',
      date: '2026-09-10',
      commercial_code: 'C01',
      planning_mode: 'recovery_coverage',
      clients: [
        {
          client_id: '10',
          client_code: '00152',
          client_name: 'Client A',
          latitude: 36.8,
          longitude: 10.1,
          recovery_expected_collection_today: 120.5,
          recovery_expected_collection_confidence: 'medium',
          recovery_priority_score: 88.2,
          recovery_due_credit_balance: 400
        }
      ]
    },
    { orderedStops: [{ client_id: '10', client_code: '00152', step: 1 }] },
    {
      planIntegrity: {
        result_status: 'PARTIAL',
        min_relaxed: true,
        min_clients_input: 10,
        max_clients_input: 50,
        global_expected_collection_total: 120.5,
        blocks: [{ slot_id: 'S1', requested_min: 10, requested_max: 50, min_relaxed_reason: 'not_enough_eligible_clients_for_min', max_status: 'respected' }]
      }
    }
  )

  assert.equal(payload.result_status, 'PARTIAL')
  assert.equal(payload.plan_relaxed, true)
  assert.equal(payload.min_relaxed_acknowledged, undefined)
  assert.equal(payload.min_clients, 10)
  assert.equal(payload.max_clients, 50)
  assert.equal(payload.min_relaxed_reason, 'not_enough_eligible_clients_for_min')
  assert.equal(payload.stops[0].expected_collection_amount, 120.5)
  assert.equal(payload.stops[0].recovery_expected_collection_today, 120.5)
  assert.equal(payload.stops[0].recovery_expected_collection_confidence, 'medium')
  assert.equal(payload.stops[0].recovery_priority_score, 88.2)
  assert.equal(payload.stops[0].recovery_due_amount, 400)
})

test('coverage validation helpers block double submit and ignore obsolete async responses', () => {
  assert.equal(
    shouldStartCoverageValidationRequest({
      isSubmitting: true,
      validationPhase: 'idle',
      isValidated: false
    }),
    false
  )

  assert.equal(
    shouldStartCoverageValidationRequest({
      isSubmitting: false,
      validationPhase: 'validating',
      isValidated: false
    }),
    false
  )

  assert.equal(
    shouldStartCoverageValidationRequest({
      isSubmitting: false,
      validationPhase: 'idle',
      isValidated: true
    }),
    false
  )

  assert.equal(
    shouldStartCoverageValidationRequest({
      isSubmitting: false,
      validationPhase: 'idle',
      isValidated: false
    }),
    true
  )

  assert.equal(
    shouldApplyCoverageValidationResponse({
      requestId: 4,
      activeRequestId: 4,
      requestScopeKey: 'scope-a',
      activeScopeKey: 'scope-b',
      isMounted: true
    }),
    false
  )

  assert.equal(
    shouldApplyCoverageValidationResponse({
      requestId: 5,
      activeRequestId: 5,
      requestScopeKey: 'scope-a',
      activeScopeKey: 'scope-a',
      isMounted: true
    }),
    true
  )
})

test('coverage validation scope keys stay distinct across blocks', () => {
  const firstKey = buildCoverageBlockValidationScopeKey({
    slot_id: 'slot-a',
    date: '2026-09-02',
    commercial_code: 'RC01',
    clients: [{ client_id: '1', client_code: '00152' }]
  })
  const secondKey = buildCoverageBlockValidationScopeKey({
    slot_id: 'slot-b',
    date: '2026-09-02',
    commercial_code: 'RC01',
    clients: [{ client_id: '1', client_code: '00152' }]
  })

  assert.notEqual(firstKey, secondKey)
})

test('coverage planner ui restores the validation button on the selected block and keeps state per block', () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'CoveragePlanner.jsx'),
    'utf8'
  )

  assert.equal(source.includes("const [validationStateByBlockKey, setValidationStateByBlockKey] = useState({})"), true)
  assert.equal(source.includes('const selectedBlockValidationState = validationStateByBlockKey[selectedBlockValidationKey] || DEFAULT_COVERAGE_VALIDATION_STATE'), true)
  assert.equal(source.includes("const validationButtonDisabled = selectedBlockValidationState.phase === 'validating' ||"), true)
  // Un plan infaisable / un maximum depasse / un minimum relaxe non acquitte bloquent la validation.
  assert.equal(source.includes('validationBlockedByIntegrity'), true)
  assert.equal(source.includes("const validationButtonLabel = selectedBlockValidationState.phase === 'validating'"), true)
  assert.equal(source.includes('const payload = buildCoverageBlockValidationPayload('), true)
  assert.equal(source.includes('`${API_URL}/api/tournees/coverage-plan/validate`'), true)
  assert.equal(source.includes('onClick={handleValidateSelectedBlock}'), true)
  assert.equal(source.includes('selectedBlockHasClients ? ('), true)
  // "Valider le plan" enregistre l'itineraire sans enregistrer de paiement.
  assert.equal(source.includes("'Valider le plan'"), true)
  assert.equal(source.includes('Validation en cours...'), true)
  assert.equal(source.includes("'Plan valide'"), true)
  assert.equal(source.includes('Code tournee :'), true)
})
