const test = require('node:test')
const assert = require('node:assert/strict')

const {
  normalizeProductBasket,
  compareProductBaskets,
  summarizeProductBasketComparisons
} = require('../sales_basket_ground_truth_service')

test('normalizeProductBasket accepts both V2 and legacy shapes', () => {
  const v2Shape = normalizeProductBasket([
    { product_code: 'RANI', product_label: 'Ranifloat', estimated_quantity: '2' }
  ])
  assert.deepEqual(v2Shape, [
    { product_id: null, product_code: 'RANI', product_label: 'Ranifloat', quantity: 2 }
  ])

  const legacyShape = normalizeProductBasket([{ nom: 'Chamallows', quantite: 1 }])
  assert.deepEqual(legacyShape, [
    { product_id: null, product_code: null, product_label: 'Chamallows', quantity: 1 }
  ])

  assert.deepEqual(normalizeProductBasket([{ nom: '', quantite: 5 }]), [])
  assert.deepEqual(normalizeProductBasket(null), [])
})

test('compareProductBaskets: exact match with quantity gap', () => {
  const comparison = compareProductBaskets(
    [{ product_code: 'RANI', product_label: 'Ranifloat', quantity: 5 }],
    [{ product_code: 'RANI', product_label: 'Ranifloat', quantity: 2 }]
  )
  assert.equal(comparison.matched_products.length, 1)
  assert.equal(comparison.matched_products[0].quantity_error, -3)
  assert.equal(comparison.missed_products.length, 0)
  assert.equal(comparison.unexpected_products.length, 0)
  assert.equal(comparison.basket_matches, true)
})

test('compareProductBaskets: wrong product bought (predicted bonbon, real biscuit)', () => {
  const comparison = compareProductBaskets(
    [{ product_label: 'Bonbon', quantity: 5 }],
    [{ product_label: 'Biscuit', quantity: 3 }]
  )
  assert.equal(comparison.matched_products.length, 0)
  assert.equal(comparison.missed_products.length, 1)
  assert.equal(comparison.missed_products[0].product_label, 'Bonbon')
  assert.equal(comparison.unexpected_products.length, 1)
  assert.equal(comparison.unexpected_products[0].product_label, 'Biscuit')
  assert.equal(comparison.basket_matches, false)
})

test('compareProductBaskets: matches by label when product_code is absent (legacy)', () => {
  const comparison = compareProductBaskets(
    [{ nom: 'Chamallows', quantite: 2 }],
    [{ nom: 'chamallows', quantite: 2 }]
  )
  assert.equal(comparison.matched_products.length, 1)
  assert.equal(comparison.basket_matches, true)
})

test('compareProductBaskets: empty real basket -> everything predicted is missed', () => {
  const comparison = compareProductBaskets(
    [{ product_label: 'Ranifloat', quantity: 2 }, { product_label: 'Chamallows', quantity: 1 }],
    []
  )
  assert.equal(comparison.missed_products.length, 2)
  assert.equal(comparison.has_actual_basket, false)
  assert.equal(comparison.basket_matches, false)
})

test('compareProductBaskets: empty predicted basket -> everything real is unexpected', () => {
  const comparison = compareProductBaskets([], [{ product_label: 'Biscuit', quantity: 3 }])
  assert.equal(comparison.unexpected_products.length, 1)
  assert.equal(comparison.has_predicted_basket, false)
  assert.equal(comparison.basket_matches, false)
})

test('summarizeProductBasketComparisons aggregates match rate and top offenders', () => {
  const comparisons = [
    compareProductBaskets([{ product_label: 'Bonbon', quantity: 5 }], [{ product_label: 'Bonbon', quantity: 5 }]),
    compareProductBaskets([{ product_label: 'Bonbon', quantity: 5 }], [{ product_label: 'Biscuit', quantity: 3 }]),
    compareProductBaskets([{ product_label: 'Bonbon', quantity: 2 }], [{ product_label: 'Biscuit', quantity: 1 }]),
    compareProductBaskets([], []) // pas comparable (aucun panier des deux cotes)
  ]
  const summary = summarizeProductBasketComparisons(comparisons)
  assert.equal(summary.comparable_visits, 3)
  assert.equal(summary.basket_match_rate, Number((1 / 3).toFixed(3)))
  assert.equal(summary.top_missed_products[0].product_label, 'Bonbon')
  assert.equal(summary.top_missed_products[0].count, 2)
  assert.equal(summary.top_unexpected_products[0].product_label, 'Biscuit')
  assert.equal(summary.top_unexpected_products[0].count, 2)
})
