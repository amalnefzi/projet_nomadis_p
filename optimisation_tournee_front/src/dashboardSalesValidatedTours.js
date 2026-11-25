import { buildConsultationDateParams } from './tourConsultationDates.js'
// Helpers purs pour la consultation des tournees vente validees depuis le "Dashboard actuel".
// (Endpoints backend : /api/tournees/dashboard-sales/validated-tours[/:code])

function normalizeText(value) {
  const normalized = String(value ?? '').trim()
  return normalized || ''
}

function normalizeNullableNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function hasValidGps(latitude, longitude) {
  const lat = normalizeNullableNumber(latitude)
  const lon = normalizeNullableNumber(longitude)
  if (lat === null || lon === null) return false
  // -1/-1 et 0/0 sont des valeurs de remplissage laissees par l'ERP source, pas de vraies
  // coordonnees.
  if (lat === -1 || lon === -1) return false
  if (lat === 0 && lon === 0) return false
  return true
}

export function buildDashboardSalesValidatedToursParams(filters = {}) {
  const params = buildConsultationDateParams(filters)
  const commercialCode = normalizeText(filters.commercialCode)
  const tourneeCode = normalizeText(filters.tourneeCode)
  if (commercialCode) params.commercial_code = commercialCode
  if (tourneeCode) params.tournee_code = tourneeCode
  return params
}

export function normalizeDashboardSalesValidatedTourSummaries(tours = [], commerciaux = []) {
  const labelByCode = new Map(
    (Array.isArray(commerciaux) ? commerciaux : []).map(option => [
      normalizeText(option?.value ?? option?.code),
      normalizeText(option?.label ?? option?.displayName)
    ])
  )

  return (Array.isArray(tours) ? tours : [])
    .map(tour => {
      const tourneeCode = normalizeText(tour?.tournee_code)
      const commercialCode = normalizeText(tour?.commercial_code)
      return {
        tourneeCode,
        date: normalizeText(tour?.date),
        dayLabel: normalizeText(tour?.day_label),
        commercialCode,
        commercialLabel: labelByCode.get(commercialCode) || commercialCode || 'Commercial inconnu',
        routeCode: normalizeText(tour?.route_code),
        depotCode: normalizeText(tour?.depot_code),
        clientsCount: Number(tour?.clients_count || 0),
        status: normalizeText(tour?.status) || 'PLANNED',
        sourceEngine: normalizeText(tour?.source_engine),
        sourceEngineLabel: tour?.source_engine === 'plan_v2'
          ? 'Plan de tournee vente'
          : (tour?.source_engine === 'dashboard' ? 'Dashboard vente' : null)
      }
    })
    .filter(tour => tour.tourneeCode)
}

export function buildDashboardSalesValidatedTourHeaderModel(tour = {}, commerciaux = []) {
  const commercialCode = normalizeText(tour?.commercial_code)
  const labelByCode = new Map(
    (Array.isArray(commerciaux) ? commerciaux : []).map(option => [
      normalizeText(option?.value ?? option?.code),
      normalizeText(option?.label ?? option?.displayName)
    ])
  )
  return {
    tourneeCode: normalizeText(tour?.tournee_code),
    date: normalizeText(tour?.date),
    dayLabel: normalizeText(tour?.day_label),
    commercialCode,
    commercialLabel: labelByCode.get(commercialCode) || commercialCode || 'Commercial inconnu',
    routeCode: normalizeText(tour?.route_code) || 'Non defini',
    depotCode: normalizeText(tour?.depot_code) || 'Non defini',
    clientsCount: Number(tour?.clients_count || (Array.isArray(tour?.stops) ? tour.stops.length : 0)),
    lifecycleStatus: normalizeText(tour?.lifecycle_status) || 'PLANNED',
    startedAt: normalizeText(tour?.started_at) || null,
    completedAt: normalizeText(tour?.completed_at) || null,
    completedWithMissingOutcomes: Boolean(tour?.completed_with_missing_outcomes),
    outcomesRecordedCount: Number(tour?.outcomes_recorded_count || 0),
    clientsPendingOutcome: Array.isArray(tour?.clients_pending_outcome) ? tour.clients_pending_outcome : [],
    canComplete: Boolean(tour?.can_complete),
    sourceEngine: normalizeText(tour?.source_engine),
    sourceEngineLabel: tour?.source_engine === 'plan_v2'
      ? 'Plan de tournee vente'
      : (tour?.source_engine === 'dashboard' ? 'Dashboard vente' : null)
  }
}

export function buildDashboardSalesValidatedTourRows(tour = {}) {
  const stops = Array.isArray(tour?.stops) ? tour.stops : []
  return stops
    .map((stop, index) => {
      const clientCode = normalizeText(stop?.client_code) || `client-${index + 1}`
      return {
        key: `${clientCode}-${index + 1}`,
        rang: Number(stop?.rang) || index + 1,
        clientId: normalizeText(stop?.client_id),
        clientCode,
        clientName: normalizeText(stop?.client_name) || clientCode,
        address: normalizeText(stop?.adresse) || 'Adresse non specifiee',
        latitude: normalizeNullableNumber(stop?.latitude),
        longitude: normalizeNullableNumber(stop?.longitude),
        gpsAvailable: hasValidGps(stop?.latitude, stop?.longitude),
        predictedCa: normalizeNullableNumber(stop?.predicted_ca),
        predictedQte: normalizeNullableNumber(stop?.predicted_qte),
        probAchat: normalizeNullableNumber(stop?.prob_achat),
        scoreIa: normalizeNullableNumber(stop?.score_ia),
        predictedProducts: Array.isArray(stop?.predicted_products) ? stop.predicted_products : [],
        executionStatus: normalizeText(stop?.execution_status) || 'pending',
        purchaseMade: stop?.purchase_made === null || stop?.purchase_made === undefined ? null : Boolean(stop.purchase_made),
        actualCa: normalizeNullableNumber(stop?.actual_ca),
        actualQuantity: normalizeNullableNumber(stop?.actual_quantity),
        actualProducts: Array.isArray(stop?.actual_products) ? stop.actual_products : [],
        noPurchaseReason: normalizeText(stop?.no_purchase_reason) || null,
        nonVisitReason: normalizeText(stop?.non_visit_reason) || null,
        outcomeNote: normalizeText(stop?.outcome_note) || null,
        visitDateActual: normalizeText(stop?.visit_date_actual) || null
      }
    })
    .sort((left, right) => left.rang - right.rang)
}

export function buildDashboardSalesValidatedTourRouteStops(rows = []) {
  return (Array.isArray(rows) ? rows : []).map(row => ({
    id: row.clientId || row.clientCode,
    client_id: row.clientId || '',
    client_code: row.clientCode || '',
    nom: row.clientName,
    adresse: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    step: row.rang
  }))
}

export const DASHBOARD_SALES_TOUR_STATUS_LABELS = {
  PLANNED: 'Planifiee',
  IN_PROGRESS: 'En cours',
  COMPLETED: 'Terminee'
}

export const DASHBOARD_SALES_EXECUTION_STATUS_OPTIONS = [
  { value: 'visited', label: 'Visite effectuee' },
  { value: 'not_visited', label: 'Non visite' }
]

export function buildDashboardSalesOutcomePayload(draft = {}) {
  const payload = {
    execution_status: draft.executionStatus,
    note: draft.note || undefined
  }
  if (draft.executionStatus === 'visited') {
    payload.purchase_made = draft.purchaseMade === '' ? null : draft.purchaseMade === 'true'
    if (payload.purchase_made === true) {
      payload.actual_ca = draft.actualCa === '' ? null : draft.actualCa
      payload.actual_quantity = draft.actualQuantity === '' ? null : draft.actualQuantity
      if (Array.isArray(draft.actualProducts) && draft.actualProducts.length) {
        payload.actual_products = draft.actualProducts
      }
    } else if (payload.purchase_made === false) {
      payload.no_purchase_reason = draft.noPurchaseReason || undefined
    }
  } else if (draft.executionStatus === 'not_visited') {
    payload.non_visit_reason = draft.nonVisitReason || undefined
  }
  return payload
}

export function validateDashboardSalesOutcomeDraft(draft = {}) {
  const errors = []
  if (!draft.executionStatus) {
    errors.push('Selectionne un statut de visite.')
    return { valid: false, errors }
  }
  if (draft.executionStatus === 'visited') {
    if (draft.purchaseMade !== 'true' && draft.purchaseMade !== 'false') {
      errors.push('Precise si un achat a ete realise.')
    } else if (draft.purchaseMade === 'true') {
      const amount = Number(draft.actualCa)
      if (draft.actualCa === '' || !Number.isFinite(amount) || amount < 0) {
        errors.push('Le CA reel doit etre un montant positif ou nul.')
      }
    }
  }
  return { valid: errors.length === 0, errors }
}
