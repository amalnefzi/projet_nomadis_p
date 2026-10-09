const test = require('node:test')
const assert = require('node:assert/strict')
const { assignVisitOpportunities, buildCommercialSlots } = require('../visit_assignment_optimizer')
const { runValidationScenario } = require('../next_best_visit_validation_lab')

function opportunity(id, overrides = {}) {
  return {
    client_id: id, client_code: id, client_name: id,
    visit_opportunity_id: `opportunity-${id}`, visit_cycle_id: `cycle-${id}`,
    cycle_source: 'cadence_cycle', candidate_date: '2026-10-12',
    preferred_date: '2026-10-12', earliest_allowed_date: '2026-10-12',
    latest_allowed_date: '2026-10-12', date_flexibility_type: 'fixed',
    portfolio_status: 'due_now', decision_mode: 'predictive',
    possible_commercial_codes: ['C01'], availability_status: 'estimated_available',
    confidence: 80, purchase_probability: 80, purchase_prediction_known: true,
    predicted_ca: 200, expected_order_value: 200, visit_opportunity_score: 60,
    ...overrides
  }
}

function select(opportunities, objectiveMode = 'maximize_sales', options = {}) {
  return assignVisitOpportunities({
    opportunities,
    slots: buildCommercialSlots({ planningDates: ['2026-10-12'],
      selectedCommercials: [{ value: 'C01', label: 'Commercial 1' }], requestMaxVisits: 1 }),
    options: { objectiveMode, respectAvailability: 'strict', ...options }
  }).blocks.flatMap(block => block.clients)
}

test('sales maximization prioritizes expected sales; balanced keeps the mixed score', () => {
  const rows = [opportunity('NEAR', { predicted_ca: 255, visit_opportunity_score: 90 }),
    opportunity('VALUE', { predicted_ca: 300, visit_opportunity_score: 60 })]
  assert.equal(select(rows)[0].client_code, 'VALUE')
  assert.equal(select(rows, 'balanced')[0].client_code, 'NEAR')
  assert.equal(select(rows)[0].assignment_selection_policy, 'expected_sales_within_urgency_tier')
})

test('sales maximization preserves urgency tiers and capacity', () => {
  const rows = [opportunity('RICH', { predicted_ca: 9000 }),
    opportunity('OVERDUE', { portfolio_status: 'overdue', predicted_ca: 100 })]
  const selected = select(rows)
  assert.equal(selected.length, 1)
  assert.equal(selected[0].client_code, 'OVERDUE')
})

test('a high predicted sale cannot bypass availability, compatibility, confidence or not-due guards', () => {
  for (const forbidden of [
    { availability_status: 'explicit_unavailable' },
    { possible_commercial_codes: ['C02'] },
    { confidence: 10 },
    { portfolio_status: 'not_due' }
  ]) {
    const selected = select([opportunity('BLOCKED', { predicted_ca: 9000, ...forbidden }),
      opportunity('ELIGIBLE')], 'maximize_sales', { minimumConfidence: 50 })
    assert.deepEqual(selected.map(row => row.client_code), ['ELIGIBLE'])
  }
})

test('unknown or invalid sales values stay behind known values within the same tier', () => {
  for (const value of [null, '', NaN, Infinity, -1]) {
    const selected = select([opportunity('UNKNOWN', {
      predicted_ca: value, expected_order_value: null, visit_opportunity_score: 99
    }), opportunity('KNOWN', { predicted_ca: 0, visit_opportunity_score: 40 })])
    assert.equal(selected[0].client_code, 'KNOWN')
  }
})

test('equal sales values fall back to score then a deterministic identity', () => {
  const rows = [opportunity('B', { visit_opportunity_score: 70 }), opportunity('A', { visit_opportunity_score: 70 })]
  assert.equal(select(rows)[0].client_code, 'A')
  assert.equal(select([...rows].reverse())[0].client_code, 'A')
  assert.equal(select([opportunity('A', { visit_opportunity_score: 40 }), opportunity('B')])[0].client_code, 'B')
})

test('the production engine forwards the objective to assignment: original lab regression', async () => {
  const result = await runValidationScenario('objective_maximize_sales')
  assert.equal(result.status, 'PASS', result.failures.join('\n'))
  assert.equal(result.deterministic, true)
  assert.deepEqual(result.actual_result.blocks.flatMap(b => b.clients.map(c => c.client_code)), ['OBJ_SALES'])
})
