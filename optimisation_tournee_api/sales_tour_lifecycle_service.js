'use strict'

const { compareTours } = require('./tourPagination')
const { normalizeConsultationDates } = require('./tourConsultationDates')

// ---------------------------------------------------------------------------
// Facade UNIQUE des tournees vente validees, quel que soit le moteur qui les a
// produites :
//   - source_engine 'dashboard' : Dashboard vente actuel (frequence 'plan_route_vente',
//     tables dashboard_sales_tour_lifecycle / dashboard_sales_visit_outcome).
//   - source_engine 'plan_v2'   : Plan de tournee vente V2 (frequence 'sales_v2',
//     tables sales_v2_validated_tours / sales_v2_visit_feedback).
//
// Objectif : une tournee validee depuis N'IMPORTE laquelle des deux interfaces est
// visible et pilotable depuis les DEUX. On ne migre pas les tables : on lit les deux
// piles et on renvoie une forme normalisee commune, avec un champ `source_engine`.
//
// Les fonctions concretes des deux piles sont injectees via `deps` pour eviter tout
// require circulaire avec server.js.
// ---------------------------------------------------------------------------

const DASHBOARD_FREQUENCE = 'plan_route_vente'
const V2_FREQUENCE = 'sales_v2'

function normalizeLifecycleStatus(rawStatus) {
  const value = String(rawStatus || '').trim().toLowerCase()
  if (['planned', 'validated', 'valide', 'validee'].includes(value)) return 'PLANNED'
  if (['in_progress', 'en_cours'].includes(value)) return 'IN_PROGRESS'
  if (['completed', 'terminee', 'termine', 'done'].includes(value)) return 'COMPLETED'
  if (['replaced', 'remplacee'].includes(value)) return 'REPLACED'
  return String(rawStatus || 'PLANNED').toUpperCase()
}

function toNumberOrNull(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Determine a quel moteur appartient un code de tournee (lecture de tournees.frequence).
async function resolveSalesTourEngine(queryAsync, tourneeCode) {
  const code = String(tourneeCode || '').trim()
  if (!code) return null
  const rows = await queryAsync(
    `SELECT DISTINCT frequence FROM tournees WHERE code = ? AND deleted_at IS NULL`,
    [code]
  )
  const frequences = (Array.isArray(rows) ? rows : []).map(row => String(row.frequence || '').trim())
  if (frequences.includes(V2_FREQUENCE)) return 'plan_v2'
  if (frequences.includes(DASHBOARD_FREQUENCE)) return 'dashboard'
  return null
}

// ---- LISTE unifiee -------------------------------------------------------
function normalizeListSummary(tour, sourceEngine) {
  return {
    tournee_code: String(tour.tournee_code || '').trim(),
    source_engine: sourceEngine,
    date: tour.date || tour.planned_date || null,
    commercial_code: tour.commercial_code == null ? null : String(tour.commercial_code).trim(),
    route_code: tour.route_code == null ? null : String(tour.route_code).trim(),
    depot_code: tour.depot_code == null ? null : String(tour.depot_code).trim(),
    day_label: tour.day_label == null ? null : String(tour.day_label).trim(),
    libelle: tour.libelle == null ? null : String(tour.libelle).trim(),
    clients_count: Number(tour.clients_count || 0),
    status: normalizeLifecycleStatus(tour.status || tour.lifecycle_status),
    started_at: tour.started_at ?? null,
    completed_at: tour.completed_at ?? null
  }
}

async function listUnifiedSalesValidatedTours(deps, filters = {}) {
  normalizeConsultationDates(filters)
  const { fetchDashboardSalesValidatedTours, fetchValidatedSalesTours } = deps
  const requestedEngine = String(filters.sourceEngine || '').trim().toLowerCase() || null

  const [dashboardTours, v2Tours] = await Promise.all([
    (requestedEngine && requestedEngine !== 'dashboard')
      ? Promise.resolve([])
      : Promise.resolve().then(() => fetchDashboardSalesValidatedTours(filters)),
    (requestedEngine && requestedEngine !== 'plan_v2')
      ? Promise.resolve([])
      : Promise.resolve().then(() => fetchValidatedSalesTours(filters))
  ])

  const merged = [
    ...(Array.isArray(dashboardTours) ? dashboardTours : []).map(tour => normalizeListSummary(tour, 'dashboard')),
    ...(Array.isArray(v2Tours) ? v2Tours : []).map(tour => normalizeListSummary(tour, 'plan_v2'))
  ].filter(tour => tour.tournee_code)

  merged.sort(compareTours)

  return merged
}

// ---- DETAIL unifie -----------------------------------------------------
function normalizeDashboardStop(stop) {
  return {
    rang: stop.rang ?? null,
    client_id: stop.client_id ?? null,
    client_code: String(stop.client_code || '').trim(),
    client_name: stop.client_name ?? stop.client_code ?? null,
    adresse: stop.adresse ?? null,
    latitude: toNumberOrNull(stop.latitude),
    longitude: toNumberOrNull(stop.longitude),
    planned_visit_id: null,
    predicted_ca: toNumberOrNull(stop.predicted_ca),
    predicted_ca_if_buy: toNumberOrNull(stop.predicted_ca_if_buy),
    predicted_qte: toNumberOrNull(stop.predicted_qte),
    prob_achat: toNumberOrNull(stop.prob_achat),
    score_ia: toNumberOrNull(stop.score_ia),
    predicted_products: Array.isArray(stop.predicted_products) ? stop.predicted_products : [],
    execution_status: stop.execution_status || 'pending',
    purchase_made: stop.purchase_made ?? null,
    actual_ca: toNumberOrNull(stop.actual_ca),
    actual_quantity: toNumberOrNull(stop.actual_quantity),
    actual_products: Array.isArray(stop.actual_products) ? stop.actual_products : [],
    no_purchase_reason: stop.no_purchase_reason ?? null,
    non_visit_reason: stop.non_visit_reason ?? null,
    note: stop.outcome_note ?? stop.note ?? null,
    visit_date_actual: stop.visit_date_actual ?? null
  }
}

function normalizeV2Stop(stop) {
  const snapshot = stop.prediction_snapshot || {}
  return {
    rang: stop.rang ?? null,
    client_id: stop.client_id ?? null,
    client_code: String(stop.client_code || '').trim(),
    client_name: stop.client_name ?? stop.client_code ?? null,
    adresse: stop.adresse ?? null,
    latitude: toNumberOrNull(stop.latitude),
    longitude: toNumberOrNull(stop.longitude),
    planned_visit_id: stop.planned_visit_id ?? null,
    predicted_ca: toNumberOrNull(stop.predicted_ca ?? snapshot.predicted_ca),
    predicted_ca_if_buy: toNumberOrNull(stop.predicted_ca_if_buy ?? snapshot.predicted_ca_if_buy),
    predicted_qte: toNumberOrNull(stop.recommended_quantity ?? snapshot.recommended_quantity),
    prob_achat: toNumberOrNull(stop.purchase_probability ?? snapshot.purchase_probability),
    score_ia: toNumberOrNull(snapshot.score ?? snapshot.priority),
    predicted_products: Array.isArray(stop.recommended_products) ? stop.recommended_products : [],
    execution_status: stop.execution_status || 'pending',
    purchase_made: stop.purchase_made ?? null,
    actual_ca: toNumberOrNull(stop.actual_ca),
    actual_quantity: toNumberOrNull(stop.actual_quantity),
    actual_products: Array.isArray(stop.actual_products) ? stop.actual_products : [],
    no_purchase_reason: stop.no_purchase_reason ?? null,
    non_visit_reason: stop.non_visit_reason ?? null,
    note: stop.note ?? null,
    visit_date_actual: stop.visit_date_actual ?? null
  }
}

async function getUnifiedSalesValidatedTourDetail(deps, tourneeCode) {
  const { queryAsync, fetchDashboardSalesValidatedTourDetail, fetchValidatedSalesTourDetail, resolveDepotOrigin } = deps
  const engine = await resolveSalesTourEngine(queryAsync, tourneeCode)

  // La consultation d'une tournee validee ne recalculait jamais la position du depot (elle
  // restait a null cote front, sans aucun avertissement) : on la resout ici, comme pour la
  // generation d'un plan, pour que l'ecran de consultation affiche le meme avertissement
  // "position par defaut" quand le depot n'a pas de vraies coordonnees en base.
  const resolveOrigin = async (routeCode, commercialCode) => {
    if (typeof resolveDepotOrigin !== 'function') return null
    try {
      return await resolveDepotOrigin(routeCode || null, commercialCode || null)
    } catch (error) {
      return null
    }
  }

  if (engine === 'plan_v2') {
    const detail = await fetchValidatedSalesTourDetail(tourneeCode)
    const stops = (Array.isArray(detail.stops) ? detail.stops : []).map(normalizeV2Stop)
    const pending = stops.filter(stop => stop.execution_status === 'pending').map(stop => stop.client_code)
    const lifecycleStatus = normalizeLifecycleStatus(detail.status)
    return {
      tournee_code: detail.tournee_code,
      source_engine: 'plan_v2',
      date: detail.date,
      day_label: detail.day_label ?? null,
      commercial_code: detail.commercial_code ?? null,
      route_code: detail.route_code ?? null,
      depot_code: detail.depot_code ?? null,
      depot_origin: await resolveOrigin(detail.route_code, detail.commercial_code),
      libelle: detail.libelle ?? null,
      clients_count: stops.length,
      lifecycle_status: lifecycleStatus,
      started_at: detail.started_at ?? null,
      completed_at: detail.completed_at ?? null,
      completed_with_missing_outcomes: Boolean(detail.completed_with_missing_outcomes),
      clients_pending_outcome: pending,
      can_complete: lifecycleStatus !== 'COMPLETED' && pending.length === 0,
      stops
    }
  }

  // defaut : dashboard (couvre aussi le cas engine === null -> laisse remonter le 404).
  const detail = await fetchDashboardSalesValidatedTourDetail(tourneeCode)
  const stops = (Array.isArray(detail.stops) ? detail.stops : []).map(normalizeDashboardStop)
  return {
    tournee_code: detail.tournee_code,
    source_engine: 'dashboard',
    date: detail.date,
    day_label: detail.day_label ?? null,
    commercial_code: detail.commercial_code ?? null,
    route_code: detail.route_code ?? null,
    depot_code: detail.depot_code ?? null,
    depot_origin: await resolveOrigin(detail.route_code, detail.commercial_code),
    libelle: detail.libelle ?? null,
    clients_count: stops.length,
    lifecycle_status: normalizeLifecycleStatus(detail.lifecycle_status),
    started_at: detail.started_at ?? null,
    completed_at: detail.completed_at ?? null,
    completed_with_missing_outcomes: Boolean(detail.completed_with_missing_outcomes),
    clients_pending_outcome: Array.isArray(detail.clients_pending_outcome) ? detail.clients_pending_outcome : [],
    can_complete: Boolean(detail.can_complete),
    stops
  }
}

// ---- MUTATIONS unifiees (dispatch vers le moteur proprietaire) ---------
async function startUnifiedSalesTour(deps, tourneeCode, commercialCode) {
  const { queryAsync, startDashboardSalesTour, markValidatedTourInProgress } = deps
  const engine = await resolveSalesTourEngine(queryAsync, tourneeCode)
  if (engine === 'plan_v2') {
    const tour = await markValidatedTourInProgress(queryAsync, tourneeCode)
    return { source_engine: 'plan_v2', lifecycle: { status: 'IN_PROGRESS' }, tour }
  }
  const lifecycle = await startDashboardSalesTour(queryAsync, tourneeCode, commercialCode || null)
  return { source_engine: 'dashboard', lifecycle }
}

async function recordUnifiedSalesVisitOutcome(deps, params) {
  const {
    queryAsync,
    recordDashboardSalesVisitOutcome,
    upsertSalesVisitFeedback,
    markValidatedTourInProgress
  } = deps
  const tourneeCode = String(params.tourneeCode || '').trim()
  const clientCode = String(params.clientCode || '').trim()
  const engine = await resolveSalesTourEngine(queryAsync, tourneeCode)

  if (engine === 'plan_v2') {
    // Resout planned_visit_id (+ identite figee a la validation) a partir de (tournee, client).
    const rows = await queryAsync(
      `SELECT planned_visit_id, commercial_code, planned_date FROM sales_v2_visit_feedback WHERE tournee_code = ? AND client_code = ? LIMIT 1`,
      [tourneeCode, clientCode]
    )
    const existingRow = rows && rows[0] ? rows[0] : null
    const plannedVisitId = existingRow ? String(existingRow.planned_visit_id) : null
    if (!plannedVisitId) {
      const error = new Error(`Aucune visite planifiee pour le client ${clientCode} dans la tournee ${tourneeCode}.`)
      error.statusCode = 404
      throw error
    }
    const record = await upsertSalesVisitFeedback(queryAsync, {
      tournee_code: tourneeCode,
      client_code: clientCode,
      commercial_code: existingRow.commercial_code,
      planned_date: existingRow.planned_date,
      execution_status: params.execution_status,
      purchase_made: params.purchase_made,
      actual_ca: params.actual_ca,
      actual_quantity: params.actual_quantity,
      note: params.note,
      non_visit_reason: params.non_visit_reason,
      no_purchase_reason: params.no_purchase_reason,
      visit_date_actual: params.visit_date_actual
    }, plannedVisitId, { updateOnly: true })
    if (record?.tournee_code && String(record.execution_status || 'pending') !== 'pending') {
      try { await markValidatedTourInProgress(queryAsync, record.tournee_code) } catch (error) { /* best effort */ }
    }
    return { source_engine: 'plan_v2', outcome: record }
  }

  const result = await recordDashboardSalesVisitOutcome(queryAsync, {
    tourneeCode,
    clientCode,
    commercialCode: params.commercialCode || null,
    execution_status: params.execution_status,
    purchase_made: params.purchase_made,
    actual_ca: params.actual_ca,
    actual_quantity: params.actual_quantity,
    no_purchase_reason: params.no_purchase_reason,
    non_visit_reason: params.non_visit_reason,
    note: params.note,
    visit_date_actual: params.visit_date_actual
  })
  return { source_engine: 'dashboard', outcome: result.outcome, lifecycle: result.lifecycle }
}

async function completeUnifiedSalesTour(deps, tourneeCode, options = {}) {
  const { queryAsync, completeDashboardSalesTour, completeValidatedTour } = deps
  const engine = await resolveSalesTourEngine(queryAsync, tourneeCode)
  if (engine === 'plan_v2') {
    const tour = await completeValidatedTour(queryAsync, tourneeCode)
    return { source_engine: 'plan_v2', tour }
  }
  const result = await completeDashboardSalesTour(queryAsync, tourneeCode, {
    force: Boolean(options.force),
    commercialCode: options.commercialCode || null
  })
  return { source_engine: 'dashboard', lifecycle: result.lifecycle, pending_clients: result.pendingClients }
}

async function getUnifiedSalesTourComparison(deps, tourneeCode) {
  const {
    queryAsync,
    ensureDashboardSalesLifecycleTables,
    loadDashboardSalesVisitOutcomes,
    buildDashboardSalesTourComparison,
    loadValidatedTourHeaderByCode,
    loadSalesVisitFeedbackRecordsByTourneeCode,
    buildValidatedTourComparison
  } = deps
  const engine = await resolveSalesTourEngine(queryAsync, tourneeCode)
  if (engine === 'plan_v2') {
    const header = await loadValidatedTourHeaderByCode(queryAsync, tourneeCode)
    if (!header) {
      const error = new Error(`Aucune tournee validee trouvee pour le code ${tourneeCode}.`)
      error.statusCode = 404
      throw error
    }
    const records = await loadSalesVisitFeedbackRecordsByTourneeCode(queryAsync, tourneeCode)
    return { source_engine: 'plan_v2', tournee_code: header.tourneeCode, tournee_status: header.status, ...buildValidatedTourComparison(records) }
  }
  await ensureDashboardSalesLifecycleTables(queryAsync)
  const outcomes = await loadDashboardSalesVisitOutcomes(queryAsync, tourneeCode)
  if (!outcomes.length) {
    const error = new Error(`Aucune tournee vente validee trouvee pour le code ${tourneeCode}.`)
    error.statusCode = 404
    throw error
  }
  return { source_engine: 'dashboard', tournee_code: String(tourneeCode).trim(), ...buildDashboardSalesTourComparison(outcomes) }
}

// Retrait (soft-delete) d'une tournee vente TERMINEE de la liste de consultation, quel que
// soit le moteur. Ne touche jamais une tournee encore Planifiee / En cours.
async function deleteUnifiedSalesTour(deps, tourneeCode) {
  const { queryAsync, loadDashboardSalesTourLifecycle, loadValidatedTourHeaderByCode } = deps
  const code = String(tourneeCode || '').trim()
  if (!code) {
    const error = new Error('Le code de tournee est requis.')
    error.statusCode = 400
    throw error
  }
  const engine = await resolveSalesTourEngine(queryAsync, code)

  let frequence = DASHBOARD_FREQUENCE
  let isCompleted = false
  if (engine === 'plan_v2') {
    frequence = V2_FREQUENCE
    const header = await loadValidatedTourHeaderByCode(queryAsync, code)
    isCompleted = normalizeLifecycleStatus(header?.status) === 'COMPLETED'
  } else {
    const lifecycle = await loadDashboardSalesTourLifecycle(queryAsync, code).catch(() => null)
    isCompleted = normalizeLifecycleStatus(lifecycle?.status) === 'COMPLETED'
  }

  if (!isCompleted) {
    const error = new Error(`La tournee ${code} n'est pas terminee : seule une tournee terminee peut etre supprimee de la liste.`)
    error.statusCode = 409
    throw error
  }

  const result = await queryAsync(
    `UPDATE tournees SET deleted_at = CURRENT_TIMESTAMP WHERE deleted_at IS NULL AND frequence = ? AND code = ?`,
    [frequence, code]
  )
  if (!result?.affectedRows) {
    const error = new Error(`Aucune tournee vente validee trouvee pour le code ${code}.`)
    error.statusCode = 404
    throw error
  }
  return { source_engine: engine || 'dashboard', message: `Tournee ${code} supprimee de la liste.` }
}

module.exports = {
  DASHBOARD_FREQUENCE,
  V2_FREQUENCE,
  normalizeLifecycleStatus,
  resolveSalesTourEngine,
  listUnifiedSalesValidatedTours,
  getUnifiedSalesValidatedTourDetail,
  startUnifiedSalesTour,
  recordUnifiedSalesVisitOutcome,
  completeUnifiedSalesTour,
  getUnifiedSalesTourComparison,
  deleteUnifiedSalesTour
}
