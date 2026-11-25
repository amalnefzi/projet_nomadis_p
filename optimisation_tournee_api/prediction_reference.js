'use strict'
// ---------------------------------------------------------------------------
// Seuils RELATIFS aux moyennes apprises par le modele.
//
// train_auto.py ecrit dans model_strategy.json un bloc "reference" : la probabilite
// d'achat moyenne et le CA attendu moyen QUE DONNE CE MODELE sur la periode recente
// (ventes non vues pour le modele d'examen ; incluses dans le refit pour le modele final,
// voir reference.computed_on).
// Au lieu de seuils fixes calibres a la main ("proba >= 50%", "CA >= 100 DT") qui ne
// valent que pour une echelle de probabilites donnee, on compare chaque client a ces
// moyennes. Un retrain sur d'autres donnees (ex. la vraie base) recale tout seul.
//
// Pas de reference (ancien modele, fixture de test) -> null -> seuils fixes historiques :
// la bascule se fait en meme temps que la promotion du nouveau modele.
//
// Meme constantes et meme formule que nomadis_model_strategy.py (serving Python).
// ---------------------------------------------------------------------------
const fs = require('node:fs')
const path = require('node:path')

const LIFT_SIGNAL_MAX = 10
// Equivalents relatifs des anciens seuils fixes (voir chaque appelant).
const LIFT_LIKELY = 1
const LIFT_HIGH = 3
const LIFT_VIABLE = 0.5
const EXPECTED_CA_LIFT_LIKELY = 0.5
const EXPECTED_CA_LIFT_HIGH = 3

function toPositiveNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function normalizePredictionReference(raw) {
  if (!raw || typeof raw !== 'object') return null
  const purchaseProbabilityPct = toPositiveNumber(raw.purchase_probability_pct)
  const expectedCa = toPositiveNumber(raw.expected_ca)
  if (purchaseProbabilityPct == null || expectedCa == null) return null
  return {
    purchase_probability_pct: purchaseProbabilityPct,
    expected_ca: expectedCa
  }
}

let cachedReference = { key: null, value: null }

// Lit la reference du modele EN PRODUCTION (model_strategy.json a cote des .pkl).
// Mise en cache par taille + date de modification : relue automatiquement apres une
// promotion ou un rollback.
function loadPredictionReference(baseDir = __dirname) {
  const strategyPath = path.join(path.resolve(baseDir || __dirname), 'model_strategy.json')
  let stats
  try {
    stats = fs.statSync(strategyPath)
  } catch {
    return null
  }
  const key = `${strategyPath}:${stats.size}:${stats.mtimeMs}`
  if (cachedReference.key === key) return cachedReference.value

  let value = null
  try {
    value = normalizePredictionReference(JSON.parse(fs.readFileSync(strategyPath, 'utf8'))?.reference)
  } catch {
    value = null
  }
  cachedReference = { key, value }
  return value
}

// 0..1 : 0 si nul, ~0.29 a la moyenne, ~0.58 a 3x, 1.0 a 10x la moyenne et au-dela.
// maxLift : au-dela de maxLift fois la moyenne, signal plein (1). Par defaut le meme plafond
// que le serving Python (parite verifiee par les tests).
function liftSignal(value, referenceValue, maxLift = LIFT_SIGNAL_MAX) {
  const numeric = Number(value)
  const reference = Number(referenceValue)
  if (!Number.isFinite(numeric) || !Number.isFinite(reference) || reference <= 0 || numeric <= 0) return 0
  return Math.min(1, Math.log1p(numeric / reference) / Math.log1p(maxLift))
}

function purchaseLift(purchaseProbabilityPct, reference) {
  const numeric = Number(purchaseProbabilityPct)
  if (!reference || !Number.isFinite(numeric)) return null
  return numeric / reference.purchase_probability_pct
}

function expectedCaLift(expectedCa, reference) {
  const numeric = Number(expectedCa)
  if (!reference || !Number.isFinite(numeric)) return null
  return numeric / reference.expected_ca
}

// Chaque helper prend le seuil fixe historique : il s'applique sans reference.
function isHighPurchaseProbability(purchaseProbabilityPct, reference, legacyThresholdPct) {
  const numeric = Number(purchaseProbabilityPct)
  if (!Number.isFinite(numeric)) return false
  return reference ? purchaseLift(numeric, reference) >= LIFT_HIGH : numeric >= legacyThresholdPct
}

function isLowPurchaseProbability(purchaseProbabilityPct, reference, legacyThresholdPct) {
  const numeric = Number(purchaseProbabilityPct)
  if (!Number.isFinite(numeric)) return false
  return reference ? purchaseLift(numeric, reference) < LIFT_LIKELY : numeric < legacyThresholdPct
}

function isViablePurchaseProbability(purchaseProbabilityPct, reference, legacyThresholdPct) {
  const numeric = Number(purchaseProbabilityPct)
  if (!Number.isFinite(numeric)) return false
  return reference ? purchaseLift(numeric, reference) >= LIFT_VIABLE : numeric >= legacyThresholdPct
}

function isHighExpectedCa(expectedCa, reference, legacyThreshold) {
  const numeric = Number(expectedCa)
  if (!Number.isFinite(numeric)) return false
  return reference ? expectedCaLift(numeric, reference) >= EXPECTED_CA_LIFT_HIGH : numeric >= legacyThreshold
}

function isLikelyExpectedCa(expectedCa, reference, legacyThreshold) {
  const numeric = Number(expectedCa)
  if (!Number.isFinite(numeric)) return false
  return reference ? expectedCaLift(numeric, reference) >= EXPECTED_CA_LIFT_LIKELY : numeric >= legacyThreshold
}

module.exports = {
  EXPECTED_CA_LIFT_HIGH,
  EXPECTED_CA_LIFT_LIKELY,
  LIFT_HIGH,
  LIFT_LIKELY,
  LIFT_SIGNAL_MAX,
  LIFT_VIABLE,
  expectedCaLift,
  isHighExpectedCa,
  isHighPurchaseProbability,
  isLikelyExpectedCa,
  isLowPurchaseProbability,
  isViablePurchaseProbability,
  liftSignal,
  loadPredictionReference,
  normalizePredictionReference,
  purchaseLift
}
