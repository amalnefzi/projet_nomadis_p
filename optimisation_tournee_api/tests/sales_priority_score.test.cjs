const test = require('node:test')
const assert = require('node:assert/strict')

const { __testables } = require('../server.js')
const { computePriorityScore, SALES_SCORE_WEIGHTS } = __testables

test.after(async () => {
  if (typeof __testables.closeOpenHandles === 'function') {
    await __testables.closeOpenHandles()
  }
})

test('sales priority score: weights sum to 1 and exclude distance', () => {
  const total = Object.values(SALES_SCORE_WEIGHTS).reduce((sum, value) => sum + value, 0)
  assert.ok(Math.abs(total - 1) < 1e-9)
})

test('sales priority score is deterministic: independent of the population max', () => {
  // 3e arg conserve pour la compat mais ignore : le max de la population ne doit
  // plus changer le score d'un client.
  const alone = computePriorityScore(300, 300, 45, 10, 5, 12, 40)
  const inCrowd = computePriorityScore(300, 999999, 45, 10, 5, 12, 40)
  assert.equal(alone, inCrowd)
})

test('sales priority score is independent of distance', () => {
  const near = computePriorityScore(300, 1000, 45, 10, 5, 1, 50)
  const far = computePriorityScore(300, 1000, 45, 10, 5, 480, 500)
  assert.equal(near, far)
})

test('sales priority score is monotonic in expected CA and in purchase probability', () => {
  const low = computePriorityScore(50, 1000, 20, 0, 0, 10, 40)
  const midCa = computePriorityScore(400, 1000, 20, 0, 0, 10, 40)
  const midProb = computePriorityScore(50, 1000, 80, 0, 0, 10, 40)
  assert.ok(midCa > low)
  assert.ok(midProb > low)
})

test('sales priority score stays within [0, 100] and is not saturated for a single client', () => {
  const score = computePriorityScore(250, 250, 40, 20, 10, 8, 30)
  assert.ok(score > 0 && score < 100)
  const maxed = computePriorityScore(5000, 5000, 100, 100, 100, 0, 30)
  assert.equal(maxed, 100)
})

const { classifySalesProductCategory, splitPredictedBasketByCategory } = __testables

test('classifySalesProductCategory matches the real-sales keyword rules', () => {
  assert.equal(classifySalesProductCategory('CHIPS NATURE 30G'), 'chips')
  assert.equal(classifySalesProductCategory('BISCUIT CHOCO'), 'chips')
  assert.equal(classifySalesProductCategory('PAPIER HYGIENIQUE'), 'bur')
  assert.equal(classifySalesProductCategory('RAMETTE BUREAUTIQUE'), 'bur')
  assert.equal(classifySalesProductCategory('HUILE 1L'), 'agro')
})

test('splitPredictedBasketByCategory follows the real basket composition, not a fixed ratio', () => {
  const split = splitPredictedBasketByCategory(
    [{ nom: 'CHIPS X', quantite: 8 }, { nom: 'HUILE', quantite: 2 }],
    10
  )
  assert.equal(split.agro, 2)
  assert.equal(split.chips, 8)
  assert.equal(split.bur, 0)
  assert.equal(split.category_split_source, 'predicted_basket')
  assert.equal(split.agro + split.chips + split.bur, 10)
})

test('splitPredictedBasketByCategory falls back to the flat ratio only with an empty basket', () => {
  const split = splitPredictedBasketByCategory([], 10)
  assert.equal(split.category_split_source, 'flat_default_ratio')
  assert.equal(split.agro + split.chips + split.bur, 10)
})
