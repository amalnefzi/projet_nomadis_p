'use strict'

// ---------------------------------------------------------------------------
// Coeur de calcul VENTE partage par les deux interfaces :
//   - Dashboard vente actuel        (GET /api/tournees/plan?mode_tournee=vente)
//   - Plan de tournee vente V2       (POST /api/tournees/next-best-visits)
//
// Objectif : une seule fonction de score, deterministe et JAMAIS relative a la
// population, de sorte qu'un meme client, un meme jour, un meme mode d'objectif
// -> exactement le meme score quel que soit le moteur qui l'appelle.
//
// Remplace :
//   - l'usage "vente" de computePriorityScore (server.js)
//   - computeOpportunityScore (visit_opportunity_scoring.js) et sa normalisation
//     par context.maxPredictedCa / context.maxRecommendedQuantity (relative a la
//     population) + son denominateur variable (somme des seuls signaux non-null).
// ---------------------------------------------------------------------------

const { liftSignal } = require('./prediction_reference')

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min))
}

function roundScore(value) {
  return Math.round((Number(value) || 0) * 10) / 10
}

// Interpolation lineaire sur une table de paliers [[x0,y0],...] triee par x.
function interpolateThresholds(value, thresholds) {
  const numeric = Number(value)
  const points = Array.isArray(thresholds) ? thresholds : []
  if (points.length === 0) return 0
  if (!Number.isFinite(numeric) || numeric <= points[0][0]) return points[0][1]
  const last = points[points.length - 1]
  if (numeric >= last[0]) return last[1]
  for (let index = 1; index < points.length; index += 1) {
    const [prevX, prevY] = points[index - 1]
    const [currX, currY] = points[index]
    if (numeric <= currX) {
      const span = currX - prevX
      const ratio = span > 0 ? (numeric - prevX) / span : 0
      return prevY + (ratio * (currY - prevY))
    }
  }
  return last[1]
}

// CA attendu par client (Vn_predit = CA_si_achat x proba, en TND) -> sous-score 0..1.
// Paliers ABSOLUS : le meme montant donne toujours le meme sous-score.
const SALES_EXPECTED_CA_THRESHOLDS = Object.freeze([
  [0, 0], [20, 0.15], [60, 0.35], [150, 0.6], [400, 0.85], [1000, 1]
])

// References absolues pour normaliser les penalites (jamais relatives a la population).
const SALES_DETOUR_KM_REFERENCE = 35
const SALES_VISIT_MINUTES_REFERENCE = 90

// Jeux de poids par mode d'objectif. Le denominateur du score est FIXE = somme des
// poids POSITIFS du jeu ; un signal absent vaut 0 (neutre) mais reste dans le
// denominateur -> deux clients sont toujours sur la meme echelle.
//
// `dashboard_today` = strictement les 2 composantes de l'ancien computePriorityScore
// (expected_ca 0.58 / purchase_signal 0.42) -> le dashboard garde exactement son score.
const SALES_SCORE_WEIGHT_SETS = Object.freeze({
  dashboard_today: {
    expected_ca: 0.58,
    purchase_signal: 0.42
  },
  balanced: {
    expected_ca: 0.30,
    purchase_signal: 0.28,
    cadence_due: 0.16,
    strategic_client: 0.06,
    inactivity_risk: 0.08,
    geographic_synergy: 0.06,
    max_days_without_contact: 0.06,
    recent_purchase_penalty: -0.10,
    detour_penalty: -0.06,
    time_penalty: -0.03
  },
  maximize_sales: {
    expected_ca: 0.40,
    purchase_signal: 0.34,
    cadence_due: 0.10,
    strategic_client: 0.06,
    inactivity_risk: 0.04,
    geographic_synergy: 0.06,
    max_days_without_contact: 0.00,
    recent_purchase_penalty: -0.08,
    detour_penalty: -0.05,
    time_penalty: -0.02
  },
  reactivate_at_risk: {
    expected_ca: 0.16,
    purchase_signal: 0.18,
    cadence_due: 0.16,
    strategic_client: 0.06,
    inactivity_risk: 0.24,
    geographic_synergy: 0.06,
    max_days_without_contact: 0.14,
    recent_purchase_penalty: -0.06,
    detour_penalty: -0.06,
    time_penalty: -0.02
  },
  commercial_priority: {
    expected_ca: 0.24,
    purchase_signal: 0.22,
    cadence_due: 0.14,
    strategic_client: 0.18,
    inactivity_risk: 0.10,
    geographic_synergy: 0.06,
    max_days_without_contact: 0.06,
    recent_purchase_penalty: -0.05,
    detour_penalty: -0.05,
    time_penalty: -0.02
  }
})

const SALES_SCORE_VERSION = 'computeSalesVisitScore-v3-unified'
// Meme score, mais proba et CA attendu compares aux moyennes apprises par le modele.
const SALES_SCORE_VERSION_RELATIVE = 'computeSalesVisitScore-v4-relative'

function resolveSalesScoreWeightSet(mode) {
  const normalized = String(mode || 'balanced').trim().toLowerCase()
  return SALES_SCORE_WEIGHT_SETS[normalized] || SALES_SCORE_WEIGHT_SETS.balanced
}

function normalizeInactivityRisk(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (normalized === 'high') return 1
  if (normalized === 'medium') return 0.6
  if (normalized === 'low') return 0.25
  return null
}

// Penalite d'achat trop recent : plus l'achat est proche, plus on depriorise.
function normalizeRecentPurchasePenalty(daysSinceLastPurchase) {
  const days = Number(daysSinceLastPurchase)
  if (!Number.isFinite(days)) return null
  if (days <= 1) return 1
  if (days <= 2) return 0.8
  if (days <= 3) return 0.6
  if (days <= 5) return 0.35
  return 0
}

/**
 * Score de visite VENTE, 0..100, deterministe.
 *
 * @param {object} input
 *   predicted_ca            {number}  Vn_predit (esperance CA) en TND
 *   purchase_probability    {number}  0..100
 *   habit_score             {number}  0..100 (optionnel)
 *   recency_score           {number}  0..100 (optionnel)
 *   cadence_due_score       {number}  0..100 (optionnel ; absent cote dashboard)
 *   strategic_client_score  {number}  0..100 (optionnel)
 *   inactivity_risk         {'high'|'medium'|'low'|null}
 *   geographic_synergy_score{number}  0..100 (optionnel)
 *   max_days_without_contact_guardrail {boolean}
 *   days_since_last_purchase{number}  (optionnel)
 *   distance_km             {number}  detour estime (optionnel)
 *   estimated_visit_time_minutes {number} (optionnel)
 * @param {object} context  { objectiveMode, predictionReference }
 *   predictionReference : bloc "reference" du modele (prediction_reference.js). Present :
 *   proba et CA attendu sont mesures en "x la moyenne du modele" ; absent : paliers fixes.
 * @returns {{ score:number, sub_scores:object, weights:object, objective_mode:string,
 *            missing_signals:string[], score_version:string }}
 */
// Plafond du signal "x la moyenne" pour la priorite du Dashboard. A 10 x (plafond commun),
// tous les bons clients du jour saturent (proba 54 % et 71 %, CA 24 et 40 TND -> meme
// signal plein) et seule l'habitude d'achat les departage : le classement devenait
// arbitraire en tete de liste. Backtest dist_demo (entraine au 30/09/2026, teste du 01 au
// 21/10, 124 tournees, top 20) : 10 x -> scores des 200 meilleurs entre 98,0 et 99,3,
// 31,7 % d'acheteurs, 463 TND ; 40 x -> 86,9 a 95,3, 31,9 % d'acheteurs, 473 TND.
// Limite au mode dashboard_today : le plan V2 et le filtrage Python gardent 10 x.
const DASHBOARD_VISIT_SCORE_LIFT_MAX = 40

function computeSalesVisitScore(input = {}, context = {}) {
  const objectiveMode = String(context.objectiveMode || 'balanced').trim().toLowerCase()
  const weights = resolveSalesScoreWeightSet(objectiveMode)
  const reference = context.predictionReference || null
  const maxLift = objectiveMode === 'dashboard_today' ? DASHBOARD_VISIT_SCORE_LIFT_MAX : undefined
  const expectedCa = Math.max(0, Number(input.predicted_ca) || 0)
  // Proba sur une echelle 0..100 : brute (ancien modele) ou "x la moyenne" (reference).
  const purchaseSignalPct = reference
    ? liftSignal(input.purchase_probability, reference.purchase_probability_pct, maxLift) * 100
    : (Number(input.purchase_probability) || 0)

  const rawValues = {
    expected_ca: reference
      ? liftSignal(expectedCa, reference.expected_ca, maxLift)
      : interpolateThresholds(expectedCa, SALES_EXPECTED_CA_THRESHOLDS),
    purchase_signal: clamp(
      ((purchaseSignalPct * 0.75) +
        ((Number(input.habit_score) || 0) * 0.15) +
        ((Number(input.recency_score) || 0) * 0.10)) / 100,
      0,
      1
    ),
    cadence_due: Number.isFinite(Number(input.cadence_due_score)) ? clamp(Number(input.cadence_due_score) / 100, 0, 1) : null,
    strategic_client: Number.isFinite(Number(input.strategic_client_score)) ? clamp(Number(input.strategic_client_score) / 100, 0, 1) : null,
    inactivity_risk: normalizeInactivityRisk(input.inactivity_risk),
    geographic_synergy: Number.isFinite(Number(input.geographic_synergy_score)) ? clamp(Number(input.geographic_synergy_score) / 100, 0, 1) : null,
    max_days_without_contact: input.max_days_without_contact_guardrail ? 1 : 0,
    recent_purchase_penalty: normalizeRecentPurchasePenalty(input.days_since_last_purchase),
    detour_penalty: Number.isFinite(Number(input.distance_km)) && Number(input.distance_km) > 0
      ? clamp(Number(input.distance_km) / SALES_DETOUR_KM_REFERENCE, 0, 1)
      : null,
    time_penalty: Number.isFinite(Number(input.estimated_visit_time_minutes)) && Number(input.estimated_visit_time_minutes) > 0
      ? clamp(Number(input.estimated_visit_time_minutes) / SALES_VISIT_MINUTES_REFERENCE, 0, 1)
      : null
  }

  const subScores = {}
  const missingSignals = []
  let weightedTotal = 0
  let positiveWeightTotal = 0

  Object.entries(weights).forEach(([key, weight]) => {
    if (weight > 0) positiveWeightTotal += weight
    let value = rawValues[key]
    if (value == null) {
      // Signal absent -> valeur NEUTRE (0). Il n'est jamais retire du denominateur.
      missingSignals.push(key)
      value = 0
    }
    subScores[key] = roundScore(value * 100)
    weightedTotal += value * weight
  })

  const denominator = positiveWeightTotal > 0 ? positiveWeightTotal : 1
  const score = roundScore(clamp((weightedTotal / denominator) * 100, 0, 100))

  return {
    score,
    sub_scores: subScores,
    weights,
    objective_mode: objectiveMode,
    missing_signals: missingSignals,
    score_version: reference ? SALES_SCORE_VERSION_RELATIVE : SALES_SCORE_VERSION
  }
}

// ---------------------------------------------------------------------------
// Panier predit -> repartition par categorie (agro / chips / bureautique).
// Repris tel quel du dashboard (server.js) pour etre partage. Le ratio fixe
// 45/35/20 ne sert QUE de dernier filet, marque par category_split_source.
// ---------------------------------------------------------------------------
const SALES_CATEGORY_FLAT_RATIO = Object.freeze({ agro: 0.45, chips: 0.35, bur: 0.20 })

function classifySalesProductCategory(name) {
  const upper = String(name || '').toUpperCase()
  if (/CHIPS|SNACK|CHAMALLOW|BISCUIT/.test(upper)) return 'chips'
  if (/BUR|PAPIER/.test(upper)) return 'bur'
  return 'agro'
}

function splitPredictedBasketByCategory(produits = [], totalQuantity = 0) {
  const total = Math.max(0, Math.round(Number(totalQuantity) || 0))
  const list = Array.isArray(produits) ? produits : []
  const weights = { agro: 0, chips: 0, bur: 0 }
  let weightTotal = 0
  for (const produit of list) {
    const quantite = Math.max(0, Number(produit?.quantite ?? produit?.qte ?? produit?.quantity) || 0)
    if (quantite <= 0) continue
    weights[classifySalesProductCategory(produit?.nom ?? produit?.name ?? produit?.libelle)] += quantite
    weightTotal += quantite
  }

  let source = 'predicted_basket'
  if (weightTotal <= 0) {
    weights.agro = SALES_CATEGORY_FLAT_RATIO.agro
    weights.chips = SALES_CATEGORY_FLAT_RATIO.chips
    weights.bur = SALES_CATEGORY_FLAT_RATIO.bur
    weightTotal = 1
    source = 'flat_default_ratio'
  }

  const agro = Math.floor(total * (weights.agro / weightTotal))
  const chips = Math.floor(total * (weights.chips / weightTotal))
  let bur = Math.floor(total * (weights.bur / weightTotal))
  const remainder = total - (agro + chips + bur)
  const split = { agro, chips, bur }
  if (remainder > 0) {
    const dominant = Object.entries(weights).sort((a, b) => b[1] - a[1])[0][0]
    split[dominant] += remainder
  }
  return { ...split, category_split_source: source }
}

// ---------------------------------------------------------------------------
// Snapshot fige unique (persistance dashboard ET V2).
// ---------------------------------------------------------------------------
function buildSalesVisitPredictionSnapshot(row = {}, extra = {}) {
  const num = value => (Number.isFinite(Number(value)) ? Number(value) : null)
  return {
    predicted_ca: num(row.predicted_ca ?? row.chiffre_brut ?? row.chiffre),
    predicted_ca_if_buy: num(row.predicted_ca_if_buy ?? row.ca_if_buy),
    recommended_quantity: num(row.recommended_quantity ?? row.qte_reco ?? row.predicted_qte),
    predicted_quantity_if_buy: num(row.predicted_quantity_if_buy ?? row.qte_if_buy),
    purchase_probability: num(row.purchase_probability ?? row.prob_achat),
    score: num(row.score ?? row.score_ia ?? row.priority),
    objective_mode: extra.objective_mode ?? row.objective_mode ?? null,
    portfolio_status: extra.portfolio_status ?? row.portfolio_status ?? null,
    planned_date: extra.planned_date ?? row.planned_date ?? null,
    category_split: extra.category_split ?? row.details ?? null,
    recommended_products: extra.recommended_products ?? row.predicted_products ?? row.produits ?? null,
    prediction_run_code: extra.prediction_run_code ?? row.prediction_run_code ?? null,
    ai_score_version: extra.ai_score_version ?? SALES_SCORE_VERSION,
    model_version: extra.model_version ?? null,
    features_version: extra.features_version ?? null
  }
}

module.exports = {
  clamp,
  roundScore,
  interpolateThresholds,
  computeSalesVisitScore,
  resolveSalesScoreWeightSet,
  splitPredictedBasketByCategory,
  classifySalesProductCategory,
  buildSalesVisitPredictionSnapshot,
  SALES_EXPECTED_CA_THRESHOLDS,
  SALES_SCORE_WEIGHT_SETS,
  SALES_SCORE_VERSION,
  SALES_SCORE_VERSION_RELATIVE,
  SALES_DETOUR_KM_REFERENCE,
  SALES_VISIT_MINUTES_REFERENCE
}
