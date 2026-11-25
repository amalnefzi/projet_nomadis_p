import { buildConsultationDateParams } from './tourConsultationDates.js'
// Helpers purs pour la consultation des tournees de recouvrement validees.
// (Endpoints backend : /api/tournees/recovery-coverage/validated-tours[/:code])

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

export function buildRecoveryValidatedToursParams(filters = {}) {
  const params = buildConsultationDateParams(filters)
  const commercialCode = normalizeText(filters.commercialCode)
  const tourneeCode = normalizeText(filters.tourneeCode)
  if (commercialCode) params.commercial_code = commercialCode
  if (tourneeCode) params.tournee_code = tourneeCode
  return params
}

export function normalizeRecoveryValidatedTourSummaries(tours = [], commerciaux = []) {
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
        clientsCount: Number(tour?.clients_count || 0)
      }
    })
    .filter(tour => tour.tourneeCode)
}

export function buildRecoveryValidatedTourHeaderModel(tour = {}, commerciaux = []) {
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
    frozenSnapshotAvailable: Boolean(tour?.frozen_snapshot_available),
    resultStatus: normalizeText(tour?.result_status) || null,
    minRelaxed: Boolean(tour?.min_relaxed),
    minRelaxedReason: normalizeText(tour?.min_relaxed_reason) || null,
    minClientsInput: normalizeNullableNumber(tour?.min_clients_input),
    maxClientsInput: normalizeNullableNumber(tour?.max_clients_input),
    expectedCollectionTotal: normalizeNullableNumber(tour?.expected_collection_total),
    // Cycle de vie de la tournee de recouvrement.
    lifecycleStatus: normalizeText(tour?.lifecycle_status) || 'PLANNED',
    startedAt: normalizeText(tour?.started_at) || null,
    completedAt: normalizeText(tour?.completed_at) || null,
    completedWithMissingOutcomes: Boolean(tour?.completed_with_missing_outcomes),
    outcomesRecordedCount: Number(tour?.outcomes_recorded_count || 0),
    clientsPendingOutcome: Array.isArray(tour?.clients_pending_outcome) ? tour.clients_pending_outcome : [],
    canComplete: Boolean(tour?.can_complete)
  }
}

// Preserve strictement l'ordre de visite valide (`rang`) et l'instantane financier fige a
// la validation : on ne recalcule rien pendant la consultation.
export function buildRecoveryValidatedTourRows(tour = {}) {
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
        // Montant PREVU aujourd'hui fige (estimation ; null = non estimable), distinct de la dette.
        expectedCollectionToday: normalizeNullableNumber(stop?.expected_collection_today ?? stop?.expected_collection_amount),
        expectedCollectionConfidence: normalizeText(stop?.expected_collection_confidence) || 'not_estimable',
        expectedCollectionReason: normalizeText(stop?.expected_collection_reason) || 'insufficient_payment_history',
        remainingBalanceAfterExpectedPayment: normalizeNullableNumber(stop?.remaining_balance_after_expected_payment),
        usualPaymentAmount: normalizeNullableNumber(stop?.usual_payment_amount),
        recoveryPriorityScore: normalizeNullableNumber(stop?.recovery_priority_score),
        totalBalance: normalizeNullableNumber(stop?.total_credit_balance ?? stop?.total_balance),
        dueAmount: normalizeNullableNumber(stop?.due_credit_balance ?? stop?.due_amount),
        daysOverdue: normalizeNullableNumber(stop?.days_overdue),
        paymentCadenceDays: normalizeNullableNumber(stop?.payment_cadence_days),
        expectedNextPaymentDate: normalizeText(stop?.expected_next_payment_date) || null,
        // Resultat REEL de visite persiste (jamais deduit de la validation / consultation).
        plannedCollection: normalizeNullableNumber(stop?.planned_collection ?? stop?.expected_collection_today ?? stop?.expected_collection_amount),
        visitOutcome: normalizeText(stop?.visit_outcome) || 'OUTCOME_NOT_RECORDED',
        amountPaid: normalizeNullableNumber(stop?.amount_paid),
        remainingBalance: normalizeNullableNumber(stop?.remaining_balance),
        nextFollowUpDate: normalizeText(stop?.next_follow_up_date) || null,
        promisedDate: normalizeText(stop?.promised_date) || null,
        returnReason: normalizeText(stop?.return_reason) || null,
        activeInRecovery: stop?.active_in_recovery === undefined ? true : Boolean(stop.active_in_recovery),
        removedFromTour: Boolean(stop?.removed_from_tour),
        willReturnToNextPlan: stop?.will_return_to_next_plan === undefined
          ? (stop?.active_in_recovery === undefined ? true : Boolean(stop.active_in_recovery))
          : Boolean(stop.will_return_to_next_plan),
        outcomeNote: normalizeText(stop?.outcome_note) || null,
        visitDateActual: normalizeText(stop?.visit_date_actual) || null
      }
    })
    .sort((left, right) => left.rang - right.rang)
}

export function buildRecoveryValidatedTourRouteStops(rows = []) {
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
