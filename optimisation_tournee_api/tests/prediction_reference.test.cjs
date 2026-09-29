const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const {
  isHighExpectedCa,
  isHighPurchaseProbability,
  isLowPurchaseProbability,
  isViablePurchaseProbability,
  liftSignal,
  loadPredictionReference
} = require('../prediction_reference')
const {
  computeSalesVisitScore,
  SALES_SCORE_VERSION,
  SALES_SCORE_VERSION_RELATIVE
} = require('../sales_prediction_core')
const { detectProbabilityUnit } = require('../next_best_visit_engine')
const { __testables: learning } = require('../sales_learning_candidate_service')

const REFERENCE = { purchase_probability_pct: 2.5, expected_ca: 6 }

function scoreInput(purchaseProbability, predictedCa) {
  return { predicted_ca: predictedCa, purchase_probability: purchaseProbability, habit_score: 40, recency_score: 40 }
}

test('lift signal: 0 at zero, ~0.29 at the average, 1.0 from 10x the average', () => {
  assert.equal(liftSignal(0, 2.5), 0)
  assert.ok(Math.abs(liftSignal(2.5, 2.5) - Math.log(2) / Math.log(11)) < 1e-12)
  assert.equal(liftSignal(25, 2.5), 1)
  assert.equal(liftSignal(5, 0), 0)
  assert.equal(liftSignal(null, 2.5), 0)
})

const pythonCommand = process.env.PYTHON_COMMAND || 'python'
const pythonAvailable = spawnSync(pythonCommand, ['--version']).status === 0

test('Node and Python compute the same lift signal (dashboard and V2 rank alike)', { skip: !pythonAvailable && 'python indisponible' }, () => {
  const cases = [[0, 2.5], [1.2, 2.5], [2.5, 2.5], [7.5, 2.5], [40, 2.5], [3, 6], [55, 6]]
  const result = spawnSync(pythonCommand, [
    '-c',
    'import json, sys; sys.path.insert(0, sys.argv[1]); from nomadis_model_strategy import lift_signal; ' +
    'print(json.dumps([lift_signal(v, r) for v, r in json.loads(sys.argv[2])]))',
    path.join(__dirname, '..'),
    JSON.stringify(cases)
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const pythonValues = JSON.parse(result.stdout)
  cases.forEach(([value, reference], index) => {
    assert.ok(Math.abs(pythonValues[index] - liftSignal(value, reference)) < 1e-12, `case ${value}/${reference}`)
  })
})

test('the reference is read from model_strategy.json and re-read after a promotion', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prediction-reference-'))
  assert.equal(loadPredictionReference(baseDir), null)

  const strategyPath = path.join(baseDir, 'model_strategy.json')
  fs.writeFileSync(strategyPath, JSON.stringify({ strategy_version: 1 }), 'utf8')
  assert.equal(loadPredictionReference(baseDir), null)

  fs.writeFileSync(strategyPath, JSON.stringify({ reference: { ...REFERENCE, rows: 10 } }), 'utf8')
  assert.deepEqual(loadPredictionReference(baseDir), REFERENCE)

  fs.writeFileSync(strategyPath, JSON.stringify({ reference: { purchase_probability_pct: 4.25, expected_ca: 9 } }), 'utf8')
  const later = new Date(Date.now() + 5000)
  fs.utimesSync(strategyPath, later, later)
  assert.deepEqual(loadPredictionReference(baseDir), { purchase_probability_pct: 4.25, expected_ca: 9 })
})

test('without a reference the shared score is exactly the historical one', () => {
  const legacy = computeSalesVisitScore(scoreInput(30, 120), { objectiveMode: 'balanced' })
  const explicitNull = computeSalesVisitScore(scoreInput(30, 120), { objectiveMode: 'balanced', predictionReference: null })
  assert.deepEqual(explicitNull, legacy)
  assert.equal(legacy.score_version, SALES_SCORE_VERSION)
})

test('with a reference, realistic probabilities still rank clients and the score is scale-invariant', () => {
  const context = { objectiveMode: 'balanced', predictionReference: REFERENCE }
  const average = computeSalesVisitScore(scoreInput(2.5, 6), context)
  const strong = computeSalesVisitScore(scoreInput(7.5, 18), context)
  assert.ok(strong.score > average.score)
  assert.equal(strong.score_version, SALES_SCORE_VERSION_RELATIVE)

  // Meme client, modele dont toutes les valeurs (et les moyennes) sont 10x plus grandes.
  const scaled = computeSalesVisitScore(scoreInput(25, 60), {
    objectiveMode: 'balanced',
    predictionReference: { purchase_probability_pct: 25, expected_ca: 60 }
  })
  assert.equal(scaled.score, average.score)
})

test('explanation and viability thresholds switch from fixed values to multiples of the average', () => {
  // Sans reference : seuils fixes historiques.
  assert.equal(isHighPurchaseProbability(59, null, 60), false)
  assert.equal(isHighPurchaseProbability(60, null, 60), true)
  assert.equal(isLowPurchaseProbability(24, null, 25), true)
  assert.equal(isViablePurchaseProbability(8, null, 8), true)
  assert.equal(isHighExpectedCa(100, null, 100), true)

  // Avec reference (moyenne 2.5%, CA attendu moyen 6 DT) : une proba de 8% est 3.2x la
  // moyenne -> haute, alors que "8% >= 60%" ne l'aurait jamais ete.
  assert.equal(isHighPurchaseProbability(8, REFERENCE, 60), true)
  assert.equal(isHighPurchaseProbability(5, REFERENCE, 60), false)
  assert.equal(isLowPurchaseProbability(2, REFERENCE, 25), true)
  assert.equal(isLowPurchaseProbability(3, REFERENCE, 25), false)
  assert.equal(isViablePurchaseProbability(1.3, REFERENCE, 8), true)
  assert.equal(isHighExpectedCa(18, REFERENCE, 100), true)
})

test('with a reference, probabilities all below 1% are no longer mistaken for 0..1 ratios', () => {
  const visits = [{ purchase_probability: 0.4 }, { purchase_probability: 0.9 }]
  const legacy = detectProbabilityUnit(visits)
  assert.equal(legacy.probability_unit, 'ratio_0_1')
  assert.equal(legacy.expected_sales_count, 1.3)

  const withReference = detectProbabilityUnit(visits, REFERENCE)
  assert.equal(withReference.probability_unit, 'percentage_0_100')
  assert.equal(withReference.expected_sales_count, 0)
  assert.equal(withReference.high_probability_threshold, 7.5)
})

test('promotion gate ignores a target served by a fallback in both models, compares it otherwise', () => {
  const metrics = (auc, logloss, caMae, qtyMae, qtyServed) => ({
    purchase_probability: { comparable_count: 500, auc, logloss },
    ca_if_buy: { comparable_count: 100, mae: caMae, rmse: caMae * 1.5, served_by_model: true },
    quantity_if_buy: { comparable_count: 100, mae: qtyMae, rmse: qtyMae * 1.5, served_by_model: qtyServed }
  })
  const evaluate = (current, candidate) => learning.evaluateCandidatePromotionEligibility({
    candidate: {
      status: 'candidate',
      comparison_status: 'success',
      base_current_model_version: 'v1',
      feature_schema_version: 's1',
      targets_retrained: ['purchase_probability', 'ca_if_buy', 'quantity_if_buy'],
      current_model: current,
      candidate_model: candidate
    },
    currentModel: { model_version: 'v1', feature_schema_version: 's1' },
    policy: learning.resolvePromotionPolicy()
  })

  // Quantite legerement moins bonne, mais servie par la constante des deux cotes.
  const notServed = evaluate(metrics(0.876, 0.309, 122, 21.83, false), metrics(0.888, 0.055, 116, 21.91, false))
  assert.equal(notServed.promotion_status, 'promotable')
  assert.equal(notServed.target_results.quantity_if_buy.status, 'not_served')

  // Servie par le modele d'un cote : la degradation compte.
  const served = evaluate(metrics(0.876, 0.309, 122, 21.83, true), metrics(0.888, 0.055, 116, 21.91, false))
  assert.equal(served.promotion_status, 'current_retained')
  assert.equal(served.target_results.quantity_if_buy.status, 'current_better')
})
