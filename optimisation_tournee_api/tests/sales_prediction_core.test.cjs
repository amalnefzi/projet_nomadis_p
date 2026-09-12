'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  computeSalesVisitScore,
  splitPredictedBasketByCategory,
  buildSalesVisitPredictionSnapshot,
  SALES_SCORE_VERSION
} = require('../sales_prediction_core')

// Reference : ancienne formule computePriorityScore (server.js) en usage vente.
function legacyPriorityScore(chiffrePredit, probAchat, habitScore, recencyScore) {
  const thresholds = [[0, 0], [20, 0.15], [60, 0.35], [150, 0.6], [400, 0.85], [1000, 1]]
  const interp = value => {
    if (value <= thresholds[0][0]) return thresholds[0][1]
    const last = thresholds[thresholds.length - 1]
    if (value >= last[0]) return last[1]
    for (let i = 1; i < thresholds.length; i += 1) {
      const [px, py] = thresholds[i - 1]
      const [cx, cy] = thresholds[i]
      if (value <= cx) return py + ((value - px) / (cx - px)) * (cy - py)
    }
    return last[1]
  }
  const caScore = interp(Math.max(0, chiffrePredit))
  const purchaseSignal = Math.min(1, Math.max(0, ((probAchat * 0.75) + (habitScore * 0.15) + (recencyScore * 0.10)) / 100))
  return Math.round(Math.min(100, Math.max(0, (0.58 * caScore + 0.42 * purchaseSignal) * 100)) * 10) / 10
}

test('dashboard_today reproduit exactement l ancien computePriorityScore', () => {
  const cases = [
    { predicted_ca: 0, purchase_probability: 0, habit_score: 0, recency_score: 0 },
    { predicted_ca: 45, purchase_probability: 30, habit_score: 40, recency_score: 20 },
    { predicted_ca: 250, purchase_probability: 55, habit_score: 70, recency_score: 60 },
    { predicted_ca: 5000, purchase_probability: 90, habit_score: 100, recency_score: 100 }
  ]
  for (const input of cases) {
    const { score } = computeSalesVisitScore(input, { objectiveMode: 'dashboard_today' })
    assert.equal(
      score,
      legacyPriorityScore(input.predicted_ca, input.purchase_probability, input.habit_score, input.recency_score)
    )
  }
})

test('score deterministe : meme entree -> meme score', () => {
  const input = { predicted_ca: 180, purchase_probability: 42, habit_score: 55, recency_score: 33, cadence_due_score: 60 }
  const a = computeSalesVisitScore(input, { objectiveMode: 'balanced' }).score
  const b = computeSalesVisitScore(input, { objectiveMode: 'balanced' }).score
  assert.equal(a, b)
})

test('score jamais relatif a la population : aucun parametre de contexte max*', () => {
  const input = { predicted_ca: 300, purchase_probability: 50, habit_score: 40, recency_score: 40, cadence_due_score: 50 }
  // Le meme client est score identiquement, qu on lui passe ou non des "max" de population.
  const withoutContext = computeSalesVisitScore(input, { objectiveMode: 'balanced' }).score
  const withBogusContext = computeSalesVisitScore(input, { objectiveMode: 'balanced', maxPredictedCa: 99999, maxRecommendedQuantity: 12345 }).score
  assert.equal(withoutContext, withBogusContext)
})

test('denominateur FIXE : un signal manquant ne change pas l echelle des autres', () => {
  const base = { predicted_ca: 200, purchase_probability: 60, habit_score: 50, recency_score: 50 }
  const withCadence = computeSalesVisitScore({ ...base, cadence_due_score: 0 }, { objectiveMode: 'balanced' })
  const withoutCadence = computeSalesVisitScore(base, { objectiveMode: 'balanced' })
  // cadence absente == cadence a 0 (valeur neutre), meme denominateur -> meme score.
  assert.equal(withCadence.score, withoutCadence.score)
  assert.ok(withoutCadence.missing_signals.includes('cadence_due'))
})

test('penalites : un gros detour fait baisser le score', () => {
  const base = { predicted_ca: 300, purchase_probability: 70, habit_score: 60, recency_score: 60, cadence_due_score: 70 }
  const near = computeSalesVisitScore({ ...base, distance_km: 1 }, { objectiveMode: 'balanced' }).score
  const far = computeSalesVisitScore({ ...base, distance_km: 40 }, { objectiveMode: 'balanced' }).score
  assert.ok(far < near)
})

test('splitPredictedBasketByCategory : panier classe vs filet plat', () => {
  const classified = splitPredictedBasketByCategory(
    [{ nom: 'CHIPS 50G', quantite: 6 }, { nom: 'HUILE 1L', quantite: 4 }],
    10
  )
  assert.equal(classified.category_split_source, 'predicted_basket')
  assert.equal(classified.chips + classified.agro + classified.bur, 10)

  const flat = splitPredictedBasketByCategory([], 10)
  assert.equal(flat.category_split_source, 'flat_default_ratio')
  assert.equal(flat.agro + flat.chips + flat.bur, 10)
})

test('buildSalesVisitPredictionSnapshot : schema unique, tolere les alias dashboard et V2', () => {
  const fromDashboard = buildSalesVisitPredictionSnapshot({ chiffre_brut: 120, ca_if_buy: 300, qte_reco: 8, prob_achat: 40, score_ia: 55 })
  const fromV2 = buildSalesVisitPredictionSnapshot({ predicted_ca: 120, predicted_ca_if_buy: 300, recommended_quantity: 8, purchase_probability: 40, priority: 55 })
  assert.equal(fromDashboard.predicted_ca, 120)
  assert.equal(fromV2.predicted_ca, 120)
  assert.equal(fromDashboard.predicted_ca_if_buy, fromV2.predicted_ca_if_buy)
  assert.equal(fromDashboard.ai_score_version, SALES_SCORE_VERSION)
})
