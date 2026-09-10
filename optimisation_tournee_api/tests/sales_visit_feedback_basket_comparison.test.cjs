const test = require('node:test')
const assert = require('node:assert/strict')

const { buildValidatedTourComparison } = require('../sales_visit_feedback_service')

function record(overrides = {}) {
  return {
    planned_visit_id: 'sv2_visit_test',
    client_id: '1',
    client_code: 'C1',
    commercial_code: 'CO1',
    planned_date: '2026-09-10',
    execution_status: 'pending',
    purchase_made: null,
    actual_ca: null,
    actual_quantity: null,
    actual_products: [],
    prediction_snapshot: {
      predicted_ca: 100,
      predicted_ca_if_buy: 100,
      recommended_quantity: 5,
      predicted_quantity_if_buy: 5,
      recommended_products: [{ product_code: 'BONBON', product_label: 'Bonbon', estimated_quantity: 5 }]
    },
    ...overrides
  }
}

test('buildValidatedTourComparison exposes basket_comparison for visited records', () => {
  const records = [
    record({
      execution_status: 'visited',
      purchase_made: true,
      actual_ca: 90,
      actual_quantity: 3,
      actual_products: [{ product_label: 'Biscuit', quantity: 3 }]
    }),
    record({
      client_code: 'C2',
      execution_status: 'pending'
    })
  ]

  const comparison = buildValidatedTourComparison(records)

  assert.ok(comparison.basket_comparison)
  assert.equal(comparison.basket_comparison.comparable_visits, 1)
  assert.equal(comparison.basket_comparison.basket_match_rate, 0)
  assert.equal(comparison.basket_comparison.top_missed_products[0].product_label, 'Bonbon')
  assert.equal(comparison.basket_comparison.top_unexpected_products[0].product_label, 'Biscuit')
})

test('buildValidatedTourComparison: correct product bought yields basket_match_rate 1', () => {
  const records = [
    record({
      execution_status: 'visited',
      purchase_made: true,
      actual_ca: 100,
      actual_quantity: 5,
      actual_products: [{ product_code: 'BONBON', product_label: 'Bonbon', quantity: 5 }]
    })
  ]

  const comparison = buildValidatedTourComparison(records)
  assert.equal(comparison.basket_comparison.basket_match_rate, 1)
  assert.equal(comparison.basket_comparison.top_missed_products.length, 0)
  assert.equal(comparison.basket_comparison.top_unexpected_products.length, 0)
})
