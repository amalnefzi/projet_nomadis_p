const test = require('node:test')
const assert = require('node:assert/strict')

const {
  assignVisitOpportunities,
  buildCommercialSlots
} = require('../visit_assignment_optimizer')
const { normalizeNextBestVisitRequest, DEFAULT_MIN_VISIT_VALUE } = require('../next_best_visit_engine')

function makeOpportunity(id, overrides = {}) {
  return {
    visit_opportunity_id: `opp-${id}`,
    visit_cycle_id: `cycle-${id}`,
    cycle_source: 'cadence_cycle',
    client_id: String(id),
    client_code: String(id).padStart(5, '0'),
    candidate_date: '2026-11-27',
    preferred_date: '2026-11-27',
    earliest_allowed_date: '2026-11-27',
    latest_allowed_date: '2026-11-27',
    date_flexibility_type: 'fixed',
    purchase_prediction_known: true,
    purchase_probability: 40,
    expected_order_value: 50,
    confidence: 70,
    visit_opportunity_score: 50,
    possible_commercial_codes: ['C01'],
    availability_status: 'estimated_available',
    portfolio_status: 'overdue',
    decision_mode: 'predictive',
    explanation_codes: [],
    explanation_reasons: [],
    ...overrides
  }
}

function run(opportunities, options = {}) {
  return assignVisitOpportunities({
    opportunities,
    slots: buildCommercialSlots({
      planningDates: ['2026-11-27'],
      selectedCommercials: [{ value: 'C01', label: 'C01' }],
      requestMaxVisits: 30
    }),
    options: { minimumVisitsPreference: 20, ...options }
  })
}

function selectedCodes(assignment) {
  return assignment.blocks.flatMap(block => block.clients.map(visit => visit.client_code)).sort()
}

test('a known low-value visit is not planned, even when overdue and the target load is unmet', () => {
  const assignment = run([
    makeOpportunity(1, { expected_order_value: 120 }),
    makeOpportunity(2, { expected_order_value: 6.5 }),
    makeOpportunity(3, { expected_order_value: 0.6 })
  ], { minimumVisitValue: 10 })

  assert.deepEqual(selectedCodes(assignment), ['00001'])
  const rejectedCodes = assignment.rejected_opportunities.flatMap(item => item.rejection_reason_codes)
  assert.ok(rejectedCodes.includes('LOW_VISIT_VALUE'))
})

test('unknown predictions (exploration) and forced contacts are kept below the minimum', () => {
  const assignment = run([
    makeOpportunity(1, { expected_order_value: 0, purchase_prediction_known: false, decision_mode: 'exploration' }),
    makeOpportunity(2, { expected_order_value: 3, max_days_without_contact_guardrail: true })
  ], { minimumVisitValue: 10 })

  assert.deepEqual(selectedCodes(assignment), ['00001', '00002'])
})

test('no minimum value keeps the historical behaviour', () => {
  const assignment = run([
    makeOpportunity(1, { expected_order_value: 120 }),
    makeOpportunity(2, { expected_order_value: 0.6 })
  ])
  assert.deepEqual(selectedCodes(assignment), ['00001', '00002'])
})

test('request normalization: default when absent, explicit 0 disables, comma decimals accepted', () => {
  assert.equal(normalizeNextBestVisitRequest({}).minVisitValue, DEFAULT_MIN_VISIT_VALUE)
  assert.equal(normalizeNextBestVisitRequest({ min_visit_value: null }).minVisitValue, DEFAULT_MIN_VISIT_VALUE)
  assert.equal(normalizeNextBestVisitRequest({ min_visit_value: 0 }).minVisitValue, 0)
  assert.equal(normalizeNextBestVisitRequest({ min_visit_value: '12,5' }).minVisitValue, 12.5)
})
