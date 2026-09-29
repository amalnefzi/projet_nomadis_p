'use strict'

// Adaptateur : le score des opportunites de visite (plan de tournee vente V2) utilise
// desormais le MEME coeur de calcul que le dashboard vente -> sales_prediction_core.
//
// Avant : computeOpportunityScore normalisait predicted_ca / recommended_quantity par le
// max de la population (context.maxPredictedCa) => le meme client changeait de score selon
// les autres clients du plan ; et son denominateur ne sommait que les signaux non-null.
// Maintenant : computeSalesVisitScore est deterministe, a seuils absolus, denominateur fixe.
//
// Les cles de sortie (visit_opportunity_score, score_components, weights, score_breakdown)
// sont conservees pour ne rien casser en aval (optimiseur d'affectation, diagnostics, tests).

const {
  computeSalesVisitScore,
  resolveSalesScoreWeightSet,
  SALES_SCORE_WEIGHT_SETS,
  roundScore
} = require('./sales_prediction_core')

// Compat : ancien nom expose dans les diagnostics (`objective_weights`).
const OBJECTIVE_WEIGHT_SETS = SALES_SCORE_WEIGHT_SETS

function resolveObjectiveWeightSet(mode = 'balanced') {
  return resolveSalesScoreWeightSet(mode)
}

function mapOpportunityToScoreInput(opportunity = {}) {
  const preselectionDistanceKm = opportunity.preselection_distance_estimate_km
    ?? opportunity.incremental_distance_estimate
  return {
    predicted_ca: Number(opportunity.predicted_ca ?? opportunity.expected_order_value) || 0,
    purchase_probability: Number(opportunity.purchase_probability) || 0,
    habit_score: Number(opportunity.habit_score) || 0,
    recency_score: Number(opportunity.recency_score) || 0,
    cadence_due_score: opportunity.cadence_due_score,
    strategic_client_score: opportunity.strategic_client_score,
    inactivity_risk: opportunity.inactivity_risk,
    geographic_synergy_score: opportunity.geographic_synergy_score,
    max_days_without_contact_guardrail: opportunity.max_days_without_contact_guardrail,
    days_since_last_purchase: opportunity.days_since_last_purchase,
    distance_km: preselectionDistanceKm,
    estimated_visit_time_minutes: opportunity.estimated_visit_time_minutes
  }
}

function computeOpportunityScore(opportunity = {}, context = {}) {
  const scored = computeSalesVisitScore(
    mapOpportunityToScoreInput(opportunity),
    { objectiveMode: context.objectiveMode, predictionReference: context.predictionReference || null }
  )

  const breakdownComponents = {}
  Object.entries(scored.weights).forEach(([key, weight]) => {
    const normalizedValue = scored.sub_scores[key]
    breakdownComponents[key] = {
      weight,
      normalized_value: normalizedValue,
      ignored: scored.missing_signals.includes(key)
    }
  })

  return {
    visit_opportunity_score: scored.score,
    score_components: scored.sub_scores,
    weights: scored.weights,
    score_breakdown: {
      components: breakdownComponents,
      ignored_signals: scored.missing_signals,
      objective_mode: scored.objective_mode,
      score_version: scored.score_version,
      reconstructed_score: scored.score
    }
  }
}

module.exports = {
  OBJECTIVE_WEIGHT_SETS,
  computeOpportunityScore,
  resolveObjectiveWeightSet,
  roundScore
}
