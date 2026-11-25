import test from 'node:test'
import assert from 'node:assert/strict'
import { metric, calibrationExplanation, referenceExplanation, strategyExplanation, comparisonSeries, maeReduction } from '../modelPerformance.js'

test('missing metrics never display zero; accuracy already uses percentage units', () => {
  for (const value of [null, undefined, NaN, Infinity, '98.5']) assert.equal(metric(value), 'Non renseigné')
  assert.equal(metric(0, 4), '0')
  assert.equal(metric(98.5, 1, ' %'), '98,5 %')
})

test('calibration direction follows the recorded ratio, not final reference means', () => {
  assert.match(calibrationExplanation(1.1732), /17,3 %.*en plus/)
  assert.match(calibrationExplanation(0.8), /20 %.*en moins/)
  assert.match(calibrationExplanation(1), /proche/)
  assert.match(calibrationExplanation(null), /non renseigné/)
})

test('reference labels distinguish data included in refit and unknown provenance', () => {
  assert.match(referenceExplanation('recent_split_final_model'), /incluse.*réentraînement/)
  assert.match(referenceExplanation('test_split'), /test déclaré/)
  assert.match(referenceExplanation(null), /non renseigné/)
})

test('constant fallback never claims the lowest MAE or negative R2 without evidence', () => {
  assert.match(strategyExplanation({ selected: 'constant', model_metrics: { r2: -0.1 }, baseline_metrics: { r2: -0.2 } }), /ne garantit pas/)
  assert.doesNotMatch(strategyExplanation({ selected: 'constant' }), /R² négatifs/)
  assert.equal(strategyExplanation(null), 'Stratégie non renseignée.')
})

test('comparison keeps negative R2 left of zero and uses one scale for both candidates', () => {
  const plot = comparisonSeries({ model_metrics: { r2: -0.25 }, baseline_metrics: { r2: 0.5 } }, 'r2')
  assert.equal(plot.minimum, -0.25)
  assert.equal(plot.maximum, 1)
  assert.equal(plot.zero, 20)
  assert.equal(plot.items[0].start, 0)
  assert.equal(plot.items[0].width, 20)
  assert.equal(plot.items[1].start, plot.zero)
  assert.equal(plot.items[1].width, 40)
  const mae = comparisonSeries({ model_metrics: { mae: 10 }, baseline_metrics: { mae: 20 } })
  assert.equal(mae.items[0].width, 50)
  assert.equal(mae.items[1].width, 100)
})

test('missing comparisons stay missing and percentage reduction handles zero and worse models', () => {
  assert.equal(comparisonSeries({}).items[0].value, null)
  assert.equal(comparisonSeries({}).items[0].width, 0)
  assert.equal(maeReduction({}), null)
  assert.equal(maeReduction({ model_metrics: { mae: 0 }, baseline_metrics: { mae: 20 } }), 100)
  assert.equal(maeReduction({ model_metrics: { mae: 30 }, baseline_metrics: { mae: 20 } }), -50)
  assert.equal(maeReduction({ model_metrics: { mae: 0 }, baseline_metrics: { mae: 0 } }), null)
})
