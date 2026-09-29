'use strict'

// Cycle de vie d'une tournee VENTE validee depuis le "Dashboard actuel" (mode_tournee=vente,
// endpoint /api/tournees/plan/validate) + resultat REEL de visite par client.
//
// Meme principe que recovery_tour_lifecycle_service.js, applique a la vente :
//  - Valider le plan fige seulement l'itineraire + les predictions (CA, quantite, score) au
//    moment de la validation. Ce n'est jamais une vente enregistree.
//  - Cycle : PLANNED -> IN_PROGRESS -> COMPLETED.
//      PLANNED     : le plan vient d'etre valide, consultable immediatement.
//      IN_PROGRESS : un resultat de visite a ete saisi pour au moins un client.
//      COMPLETED   : cloture ; bloque tant qu'un client actif n'a pas de resultat reel
//                    enregistre, sauf `force` (alors marque completed_with_missing_outcomes).
//  - Le resultat reel (visite, achat, CA reel, quantite reelle) n'est jamais deduit de la
//    validation : il doit etre saisi explicitement par le commercial.

const {
  normalizeProductBasket,
  compareProductBaskets,
  summarizeProductBasketComparisons
} = require('./sales_basket_ground_truth_service')

const DASHBOARD_SALES_TOUR_STATUSES = Object.freeze(['PLANNED', 'IN_PROGRESS', 'COMPLETED'])
const EXECUTION_STATUSES = Object.freeze(['pending', 'visited', 'not_visited'])

function normalizeText(value) {
  if (value === null || value === undefined) return null
  const normalized = String(value).trim()
  return normalized || null
}

function normalizeExecutionStatus(value) {
  const normalized = String(value || '').trim().toLowerCase()
  return EXECUTION_STATUSES.includes(normalized) ? normalized : 'pending'
}

function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function normalizeSqlDateOnly(value) {
  if (!value) return null
  const text = String(value).trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}

function normalizeBooleanOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'boolean') return value
  const normalized = String(value).trim().toLowerCase()
  if (['1', 'true', 'oui', 'yes'].includes(normalized)) return true
  if (['0', 'false', 'non', 'no'].includes(normalized)) return false
  return null
}

function parseProductsJson(rawValue) {
  if (!rawValue) return []
  try {
    const parsed = JSON.parse(rawValue)
    return normalizeProductBasket(Array.isArray(parsed) ? parsed : [])
  } catch (error) {
    return []
  }
}

function makeError(message, statusCode) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

// ---------------------------------------------------------------------------
// Persistance
// ---------------------------------------------------------------------------

// Ajoute une colonne manquante sur une table deja existante (installations creees avant
// l'introduction de ce champ). Best-effort : silencieux si la table/le moteur ne supporte
// pas SHOW COLUMNS (ex: mock de test), la CREATE TABLE ci-dessous couvre deja les nouvelles
// installations.
async function ensureColumnExists(queryExecutor, tableName, columnName, definition) {
  try {
    const rows = await queryExecutor(`SHOW COLUMNS FROM \`${tableName}\` LIKE ?`, [columnName])
    if (Array.isArray(rows) && rows.length > 0) return false
    await queryExecutor(`ALTER TABLE \`${tableName}\` ADD COLUMN \`${columnName}\` ${definition}`)
    return true
  } catch (error) {
    return false
  }
}

async function ensureDashboardSalesLifecycleTables(queryExecutor) {
  await queryExecutor(`
    CREATE TABLE IF NOT EXISTS dashboard_sales_tour_lifecycle (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      tournee_code VARCHAR(191) NOT NULL,
      commercial_code VARCHAR(191) DEFAULT NULL,
      planned_date DATE DEFAULT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PLANNED',
      started_at DATETIME DEFAULT NULL,
      completed_at DATETIME DEFAULT NULL,
      completed_with_missing_outcomes TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_dashboard_sales_tour_lifecycle_code (tournee_code),
      KEY idx_dashboard_sales_tour_lifecycle_status (status),
      KEY idx_dashboard_sales_tour_lifecycle_business (commercial_code, planned_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await queryExecutor(`
    CREATE TABLE IF NOT EXISTS dashboard_sales_visit_outcome (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      tournee_code VARCHAR(191) NOT NULL,
      client_code VARCHAR(191) NOT NULL,
      client_id VARCHAR(191) DEFAULT NULL,
      commercial_code VARCHAR(191) DEFAULT NULL,
      planned_date DATE DEFAULT NULL,
      rang INT DEFAULT NULL,
      predicted_ca DECIMAL(15,3) DEFAULT NULL,
      predicted_qte DECIMAL(15,3) DEFAULT NULL,
      prob_achat DECIMAL(9,4) DEFAULT NULL,
      score_ia DECIMAL(9,3) DEFAULT NULL,
      predicted_products_json TEXT DEFAULT NULL,
      execution_status VARCHAR(20) NOT NULL DEFAULT 'pending',
      purchase_made TINYINT(1) DEFAULT NULL,
      actual_ca DECIMAL(15,3) DEFAULT NULL,
      actual_quantity DECIMAL(15,3) DEFAULT NULL,
      actual_products_json TEXT DEFAULT NULL,
      no_purchase_reason VARCHAR(191) DEFAULT NULL,
      non_visit_reason VARCHAR(191) DEFAULT NULL,
      note TEXT DEFAULT NULL,
      visit_date_actual DATETIME DEFAULT NULL,
      recorded_by_commercial VARCHAR(191) DEFAULT NULL,
      reconciled_at DATETIME DEFAULT NULL,
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_dashboard_sales_visit_outcome_tour_client (tournee_code, client_code),
      KEY idx_dashboard_sales_visit_outcome_client (client_code, planned_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await ensureColumnExists(queryExecutor, 'dashboard_sales_visit_outcome', 'predicted_products_json', 'TEXT DEFAULT NULL')
  await ensureColumnExists(queryExecutor, 'dashboard_sales_visit_outcome', 'actual_products_json', 'TEXT DEFAULT NULL')
}

function mapLifecycleRow(row = null) {
  if (!row) return null
  return {
    tourneeCode: normalizeText(row.tournee_code),
    commercialCode: normalizeText(row.commercial_code),
    plannedDate: normalizeSqlDateOnly(row.planned_date),
    status: DASHBOARD_SALES_TOUR_STATUSES.includes(String(row.status)) ? String(row.status) : 'PLANNED',
    startedAt: row.started_at == null ? null : String(row.started_at),
    completedAt: row.completed_at == null ? null : String(row.completed_at),
    completedWithMissingOutcomes: Boolean(Number(row.completed_with_missing_outcomes || 0))
  }
}

function mapOutcomeRow(row = {}) {
  return {
    tournee_code: normalizeText(row.tournee_code),
    client_code: normalizeText(row.client_code),
    client_id: normalizeText(row.client_id),
    commercial_code: normalizeText(row.commercial_code),
    planned_date: normalizeSqlDateOnly(row.planned_date),
    rang: row.rang == null ? null : Number(row.rang),
    predicted_ca: toFiniteOrNull(row.predicted_ca),
    predicted_qte: toFiniteOrNull(row.predicted_qte),
    prob_achat: toFiniteOrNull(row.prob_achat),
    score_ia: toFiniteOrNull(row.score_ia),
    predicted_products: parseProductsJson(row.predicted_products_json),
    execution_status: normalizeExecutionStatus(row.execution_status),
    purchase_made: row.purchase_made === null || row.purchase_made === undefined
      ? null
      : Boolean(Number(row.purchase_made)),
    actual_ca: toFiniteOrNull(row.actual_ca),
    actual_quantity: toFiniteOrNull(row.actual_quantity),
    actual_products: parseProductsJson(row.actual_products_json),
    no_purchase_reason: normalizeText(row.no_purchase_reason),
    non_visit_reason: normalizeText(row.non_visit_reason),
    note: normalizeText(row.note),
    visit_date_actual: row.visit_date_actual == null ? null : String(row.visit_date_actual),
    recorded_by_commercial: normalizeText(row.recorded_by_commercial),
    reconciled_at: row.reconciled_at == null ? null : String(row.reconciled_at),
    updated_at: row.updated_at == null ? null : String(row.updated_at)
  }
}

const LIFECYCLE_SELECT = `
  SELECT tournee_code, commercial_code, planned_date, status, started_at, completed_at,
         completed_with_missing_outcomes
  FROM dashboard_sales_tour_lifecycle
  WHERE tournee_code = ?
  LIMIT 1
`

async function loadDashboardSalesTourLifecycle(queryExecutor, tourneeCode) {
  const code = normalizeText(tourneeCode)
  if (!code) return null
  const rows = await queryExecutor(LIFECYCLE_SELECT, [code])
  return Array.isArray(rows) && rows[0] ? mapLifecycleRow(rows[0]) : null
}

// Cree (ou laisse tel quel) la ligne de cycle de vie en PLANNED. Appele a la validation du
// plan de route vente : aucune confirmation supplementaire n'est requise pour consulter.
async function ensureDashboardSalesTourLifecycleRow(queryExecutor, { tourneeCode, commercialCode = null, plannedDate = null } = {}) {
  const code = normalizeText(tourneeCode)
  if (!code) return null
  const existing = await loadDashboardSalesTourLifecycle(queryExecutor, code)
  if (existing) {
    await queryExecutor(
      `UPDATE dashboard_sales_tour_lifecycle
       SET commercial_code = COALESCE(?, commercial_code),
           planned_date = COALESCE(?, planned_date),
           updated_at = CURRENT_TIMESTAMP
       WHERE tournee_code = ?`,
      [normalizeText(commercialCode), normalizeSqlDateOnly(plannedDate), code]
    )
    return loadDashboardSalesTourLifecycle(queryExecutor, code)
  }
  await queryExecutor(
    `INSERT INTO dashboard_sales_tour_lifecycle (tournee_code, commercial_code, planned_date, status)
     VALUES (?, ?, ?, 'PLANNED')`,
    [code, normalizeText(commercialCode), normalizeSqlDateOnly(plannedDate)]
  )
  return loadDashboardSalesTourLifecycle(queryExecutor, code)
}

// Amorce une ligne de resultat "pending" par client du plan fige, avec les predictions
// figees au moment de la validation (CA predit, quantite, probabilite, score). Ne remplace
// jamais un resultat deja saisi (ON DUPLICATE KEY ne touche pas execution_status/actual_*).
async function seedDashboardSalesVisitOutcomes(queryExecutor, { tourneeCode, commercialCode = null, plannedDate = null, stops = [] } = {}) {
  const code = normalizeText(tourneeCode)
  if (!code) return 0
  const normalizedStops = (Array.isArray(stops) ? stops : [])
    .filter(stop => normalizeText(stop?.client_code ?? stop?.nbr_client))
  let seeded = 0
  for (const stop of normalizedStops) {
    const clientCode = normalizeText(stop.client_code ?? stop.nbr_client)
    const predictedProducts = normalizeProductBasket(stop.predicted_products ?? stop.produits)
    await queryExecutor(
      `INSERT INTO dashboard_sales_visit_outcome
        (tournee_code, client_code, client_id, commercial_code, planned_date, rang,
         predicted_ca, predicted_qte, prob_achat, score_ia, predicted_products_json, execution_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
       ON DUPLICATE KEY UPDATE
         client_id = COALESCE(VALUES(client_id), client_id),
         commercial_code = COALESCE(VALUES(commercial_code), commercial_code),
         planned_date = COALESCE(VALUES(planned_date), planned_date),
         rang = VALUES(rang),
         predicted_ca = VALUES(predicted_ca),
         predicted_qte = VALUES(predicted_qte),
         prob_achat = VALUES(prob_achat),
         score_ia = VALUES(score_ia),
         predicted_products_json = VALUES(predicted_products_json),
         updated_at = CURRENT_TIMESTAMP`,
      [
        code,
        clientCode,
        normalizeText(stop.client_id),
        normalizeText(commercialCode),
        normalizeSqlDateOnly(plannedDate),
        toFiniteOrNull(stop.rang),
        toFiniteOrNull(stop.predicted_ca ?? stop.chiffre_brut),
        toFiniteOrNull(stop.predicted_qte ?? stop.qte_reco),
        toFiniteOrNull(stop.prob_achat),
        toFiniteOrNull(stop.score_ia),
        predictedProducts.length ? JSON.stringify(predictedProducts) : null
      ]
    )
    seeded += 1
  }
  return seeded
}

const OUTCOME_SELECT_COLUMNS = `
  tournee_code, client_code, client_id, commercial_code, planned_date, rang,
  predicted_ca, predicted_qte, prob_achat, score_ia, predicted_products_json,
  execution_status, purchase_made,
  actual_ca, actual_quantity, actual_products_json, no_purchase_reason, non_visit_reason, note,
  visit_date_actual, recorded_by_commercial, reconciled_at, updated_at
`

function normalizeLearningDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    const month = String(value.getMonth() + 1).padStart(2, '0')
    const day = String(value.getDate()).padStart(2, '0')
    return `${value.getFullYear()}-${month}-${day}`
  }
  return normalizeSqlDateOnly(value)
}

// Resultats reels saisis sur les tournees validees depuis le Dashboard, mis au format des
// lignes sales_v2_visit_feedback (mapFeedbackRow) : l'apprentissage automatique apprend
// ainsi des visites des DEUX ecrans vente. `filters` est deja normalise
// (parseMonitoringFilters : start_date, end_date, commercial_codes).
async function fetchDashboardSalesLearningRecords(queryExecutor, filters = {}) {
  const whereClauses = []
  const params = []
  if (filters.start_date) {
    whereClauses.push('planned_date >= ?')
    params.push(filters.start_date)
  }
  if (filters.end_date) {
    whereClauses.push('planned_date <= ?')
    params.push(filters.end_date)
  }
  const commercialCodes = Array.isArray(filters.commercial_codes) ? filters.commercial_codes : []
  if (commercialCodes.length) {
    whereClauses.push(`commercial_code IN (${commercialCodes.map(() => '?').join(', ')})`)
    params.push(...commercialCodes)
  }

  let rows
  try {
    rows = await queryExecutor(
      `SELECT tournee_code, client_code, client_id, commercial_code, planned_date,
              predicted_ca, predicted_qte, prob_achat, score_ia,
              execution_status, purchase_made, actual_ca, actual_quantity,
              visit_date_actual, no_purchase_reason, non_visit_reason, note,
              created_at, updated_at
       FROM dashboard_sales_visit_outcome
       ${whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : ''}
       ORDER BY planned_date ASC, commercial_code ASC, client_code ASC, tournee_code ASC`,
      params
    )
  } catch (error) {
    // Aucune tournee Dashboard jamais validee sur cette base : rien a apprendre.
    if (error?.code === 'ER_NO_SUCH_TABLE') return []
    throw error
  }

  return (Array.isArray(rows) ? rows : []).map(row => {
    const tourneeCode = normalizeText(row.tournee_code)
    const clientCode = normalizeText(row.client_code)
    const plannedDate = normalizeLearningDate(row.planned_date)
    return {
      source_engine: 'dashboard',
      planned_visit_id: `dashboard:${tourneeCode}:${clientCode}`,
      client_id: normalizeText(row.client_id),
      client_code: clientCode,
      commercial_code: normalizeText(row.commercial_code),
      planned_date: plannedDate,
      tournee_code: tourneeCode,
      execution_status: normalizeExecutionStatus(row.execution_status),
      purchase_made: normalizeBooleanOrNull(row.purchase_made),
      actual_ca: toFiniteOrNull(row.actual_ca),
      actual_quantity: toFiniteOrNull(row.actual_quantity),
      visit_date_actual: row.visit_date_actual == null ? null : String(row.visit_date_actual),
      note: normalizeText(row.note),
      non_visit_reason: normalizeText(row.non_visit_reason),
      no_purchase_reason: normalizeText(row.no_purchase_reason),
      // Predictions figees a la validation (meme unite que le snapshot V2 : prob en %).
      prediction_snapshot: {
        predicted_ca: toFiniteOrNull(row.predicted_ca),
        recommended_quantity: toFiniteOrNull(row.predicted_qte),
        purchase_probability: toFiniteOrNull(row.prob_achat),
        priority: toFiniteOrNull(row.score_ia),
        planned_date: plannedDate
      },
      created_at: row.created_at == null ? null : String(row.created_at),
      updated_at: row.updated_at == null ? null : String(row.updated_at)
    }
  })
}

async function loadDashboardSalesVisitOutcomes(queryExecutor, tourneeCode) {
  const code = normalizeText(tourneeCode)
  if (!code) return []
  const rows = await queryExecutor(
    `SELECT ${OUTCOME_SELECT_COLUMNS} FROM dashboard_sales_visit_outcome WHERE tournee_code = ? ORDER BY rang ASC, client_code ASC`,
    [code]
  )
  return (Array.isArray(rows) ? rows : []).map(mapOutcomeRow)
}

async function loadDashboardSalesVisitOutcomeRow(queryExecutor, tourneeCode, clientCode) {
  const code = normalizeText(tourneeCode)
  const client = normalizeText(clientCode)
  if (!code || !client) return null
  const rows = await queryExecutor(
    `SELECT ${OUTCOME_SELECT_COLUMNS} FROM dashboard_sales_visit_outcome WHERE tournee_code = ? AND client_code = ? LIMIT 1`,
    [code, client]
  )
  return Array.isArray(rows) && rows[0] ? mapOutcomeRow(rows[0]) : null
}

function assertCommercialMatch(lifecycle, commercialCode) {
  const expected = normalizeText(lifecycle?.commercialCode)
  const provided = normalizeText(commercialCode)
  if (expected && provided && expected !== provided) {
    throw makeError(`Le commercial ${provided} ne correspond pas a la tournee (${expected}).`, 403)
  }
}

async function startDashboardSalesTour(queryExecutor, tourneeCode, commercialCode = null) {
  const code = normalizeText(tourneeCode)
  const lifecycle = await loadDashboardSalesTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee vente validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    throw makeError(`La tournee ${code} est deja terminee.`, 409)
  }
  if (lifecycle.status === 'PLANNED') {
    await queryExecutor(
      `UPDATE dashboard_sales_tour_lifecycle
       SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
       WHERE tournee_code = ? AND status = 'PLANNED'`,
      [code]
    )
  }
  return loadDashboardSalesTourLifecycle(queryExecutor, code)
}

async function markDashboardSalesTourInProgress(queryExecutor, tourneeCode) {
  const code = normalizeText(tourneeCode)
  if (!code) return null
  await queryExecutor(
    `UPDATE dashboard_sales_tour_lifecycle
     SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND status = 'PLANNED'`,
    [code]
  )
  return loadDashboardSalesTourLifecycle(queryExecutor, code)
}

// Cloture : autorisee uniquement si chaque client a un resultat de visite (execution_status
// != 'pending'). Sinon 409, sauf `force` (les clients restent 'pending', jamais deduits).
async function completeDashboardSalesTour(queryExecutor, tourneeCode, { force = false, commercialCode = null } = {}) {
  const code = normalizeText(tourneeCode)
  const lifecycle = await loadDashboardSalesTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee vente validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    return { lifecycle, pendingClients: [] }
  }

  const outcomes = await loadDashboardSalesVisitOutcomes(queryExecutor, code)
  const pendingClients = outcomes
    .filter(row => row.execution_status === 'pending')
    .map(row => row.client_code)

  if (pendingClients.length > 0 && !force) {
    throw makeError(
      `Impossible de terminer la tournee ${code} : ${pendingClients.length} client(s) sans resultat de visite enregistre.`,
      409
    )
  }

  await queryExecutor(
    `UPDATE dashboard_sales_tour_lifecycle
     SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP,
         completed_with_missing_outcomes = ?, updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND status IN ('PLANNED', 'IN_PROGRESS')`,
    [pendingClients.length > 0 ? 1 : 0, code]
  )

  return {
    lifecycle: await loadDashboardSalesTourLifecycle(queryExecutor, code),
    pendingClients
  }
}

// Enregistre le resultat REEL d'une visite (visite/non visite, achat, CA reel, quantite
// reelle). Fait passer la tournee en IN_PROGRESS.
async function recordDashboardSalesVisitOutcome(queryExecutor, {
  tourneeCode,
  clientCode,
  commercialCode = null,
  execution_status: rawExecutionStatus,
  executionStatus,
  purchase_made: rawPurchaseMade,
  purchaseMade,
  actual_ca: rawActualCa,
  actualCa,
  actual_quantity: rawActualQuantity,
  actualQuantity,
  actual_products: rawActualProducts,
  actualProducts,
  no_purchase_reason: rawNoPurchaseReason,
  noPurchaseReason,
  non_visit_reason: rawNonVisitReason,
  nonVisitReason,
  note,
  visit_date_actual: rawVisitDateActual,
  visitDateActual
} = {}) {
  const code = normalizeText(tourneeCode)
  const client = normalizeText(clientCode)
  if (!code || !client) {
    throw makeError('tournee_code et client_code sont requis.', 400)
  }

  const lifecycle = await loadDashboardSalesTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee vente validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    throw makeError(`La tournee ${code} est terminee : les resultats sont figes.`, 409)
  }

  const existing = await loadDashboardSalesVisitOutcomeRow(queryExecutor, code, client)
  if (!existing) {
    throw makeError(`Le client ${client} n'est pas dans la tournee ${code}.`, 404)
  }

  const executionStatusValue = normalizeExecutionStatus(executionStatus ?? rawExecutionStatus)
  let purchaseMadeValue = null
  let actualCaValue = null
  let actualQuantityValue = null
  let actualProductsValue = []
  let noPurchaseReasonValue = null
  let nonVisitReasonValue = null

  if (executionStatusValue === 'visited') {
    purchaseMadeValue = normalizeBooleanOrNull(purchaseMade ?? rawPurchaseMade)
    if (purchaseMadeValue === true) {
      actualCaValue = toFiniteOrNull(actualCa ?? rawActualCa)
      if (actualCaValue === null || actualCaValue < 0) {
        throw makeError('actual_ca doit etre un montant positif ou nul quand un achat est realise.', 400)
      }
      actualCaValue = round3(actualCaValue)
      actualQuantityValue = toFiniteOrNull(actualQuantity ?? rawActualQuantity)
      if (actualQuantityValue !== null) actualQuantityValue = round3(Math.max(0, actualQuantityValue))
      actualProductsValue = normalizeProductBasket(actualProducts ?? rawActualProducts)
    } else if (purchaseMadeValue === false) {
      actualCaValue = 0
      actualQuantityValue = 0
      noPurchaseReasonValue = normalizeText(noPurchaseReason ?? rawNoPurchaseReason)
    }
  } else if (executionStatusValue === 'not_visited') {
    nonVisitReasonValue = normalizeText(nonVisitReason ?? rawNonVisitReason)
  }

  const visitDateActualValue = normalizeText(visitDateActual ?? rawVisitDateActual) || new Date().toISOString().slice(0, 19).replace('T', ' ')

  await queryExecutor(
    `UPDATE dashboard_sales_visit_outcome
     SET execution_status = ?, purchase_made = ?, actual_ca = ?, actual_quantity = ?,
         actual_products_json = ?, no_purchase_reason = ?, non_visit_reason = ?, note = ?,
         visit_date_actual = ?, recorded_by_commercial = ?, reconciled_at = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND client_code = ?`,
    [
      executionStatusValue,
      purchaseMadeValue === null ? null : (purchaseMadeValue ? 1 : 0),
      actualCaValue,
      actualQuantityValue,
      actualProductsValue.length ? JSON.stringify(actualProductsValue) : null,
      noPurchaseReasonValue,
      nonVisitReasonValue,
      normalizeText(note),
      visitDateActualValue,
      normalizeText(commercialCode),
      code,
      client
    ]
  )

  await markDashboardSalesTourInProgress(queryExecutor, code)

  return {
    outcome: await loadDashboardSalesVisitOutcomeRow(queryExecutor, code, client),
    lifecycle: await loadDashboardSalesTourLifecycle(queryExecutor, code)
  }
}

// ---------------------------------------------------------------------------
// Comparaison prevision / reel (auto-suffisante : basee sur l'instantane fige a la
// validation + le resultat reel saisi, sans dependre de ia_prediction_feedback).
// ---------------------------------------------------------------------------

function computeMaeAndBias(pairs) {
  if (!pairs.length) return { mae: null, bias: null, count: 0 }
  const errors = pairs.map(([predicted, actual]) => actual - predicted)
  const mae = errors.reduce((sum, error) => sum + Math.abs(error), 0) / errors.length
  const bias = errors.reduce((sum, error) => sum + error, 0) / errors.length
  return { mae: round3(mae), bias: round3(bias), count: pairs.length }
}

function buildDashboardSalesTourComparison(outcomeRows = []) {
  const rows = Array.isArray(outcomeRows) ? outcomeRows : []

  const outcomeCounts = {
    pending: 0,
    not_visited: 0,
    visited_and_bought: 0,
    visited_no_purchase: 0
  }

  const caPairs = []
  const qtePairs = []
  const basketComparisons = []
  let visitedCount = 0
  let purchasedCount = 0

  rows.forEach(row => {
    if (row.execution_status === 'pending') {
      outcomeCounts.pending += 1
      return
    }
    if (row.execution_status === 'not_visited') {
      outcomeCounts.not_visited += 1
      return
    }
    // visited
    visitedCount += 1
    const predictedCa = row.predicted_ca ?? 0
    const actualCa = row.actual_ca ?? 0
    caPairs.push([predictedCa, actualCa])
    basketComparisons.push(compareProductBaskets(row.predicted_products, row.actual_products))

    if (row.purchase_made) {
      outcomeCounts.visited_and_bought += 1
      purchasedCount += 1
      if (row.predicted_qte !== null && row.actual_quantity !== null) {
        qtePairs.push([row.predicted_qte, row.actual_quantity])
      }
    } else {
      outcomeCounts.visited_no_purchase += 1
    }
  })

  return {
    outcome_counts: outcomeCounts,
    summary: {
      ca: computeMaeAndBias(caPairs),
      quantity: computeMaeAndBias(qtePairs),
      conversion_rate: visitedCount > 0 ? round3(purchasedCount / visitedCount) : null,
      visited_count: visitedCount,
      purchased_count: purchasedCount
    },
    basket_comparison: summarizeProductBasketComparisons(basketComparisons)
  }
}

module.exports = {
  DASHBOARD_SALES_TOUR_STATUSES,
  EXECUTION_STATUSES,
  ensureDashboardSalesLifecycleTables,
  loadDashboardSalesTourLifecycle,
  ensureDashboardSalesTourLifecycleRow,
  seedDashboardSalesVisitOutcomes,
  fetchDashboardSalesLearningRecords,
  loadDashboardSalesVisitOutcomes,
  loadDashboardSalesVisitOutcomeRow,
  startDashboardSalesTour,
  markDashboardSalesTourInProgress,
  completeDashboardSalesTour,
  recordDashboardSalesVisitOutcome,
  buildDashboardSalesTourComparison,
  mapLifecycleRow,
  mapOutcomeRow
}
