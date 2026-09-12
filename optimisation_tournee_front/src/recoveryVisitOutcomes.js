// Helpers purs pour le cycle de vie d'une tournee de recouvrement et la saisie du resultat
// REEL de visite par client.
//
// Regles metier :
//  - "Figer l'itineraire" / valider n'est JAMAIS un encaissement : cela gele l'itineraire.
//  - Cycle : PLANNED -> IN_PROGRESS -> COMPLETED.
//  - Le statut de paiement ne change que sur un paiement reel ou un resultat de visite
//    clairement enregistre. Jamais deduit de la validation, de la cloture, de l'ouverture
//    de la consultation ou du montant estime.

export const OUTCOME_NOT_RECORDED = 'OUTCOME_NOT_RECORDED'

export const RECOVERY_TOUR_STATUS_LABELS = {
  PLANNED: 'Planifiee',
  IN_PROGRESS: 'En cours',
  COMPLETED: 'Terminee'
}

// Les 7 resultats reels + l'etat par defaut (aucun resultat).
export const RECOVERY_VISIT_OUTCOME_OPTIONS = [
  { value: 'PAID_FULLY', label: 'Paye integralement', requiresAmount: true, allowsPromisedDate: false },
  { value: 'PAID_PARTIALLY', label: 'Paye partiellement', requiresAmount: true, allowsPromisedDate: false },
  { value: 'NOT_PAID', label: 'Non paye', requiresAmount: false, allowsPromisedDate: false },
  { value: 'PAYMENT_REFUSED', label: 'Paiement refuse', requiresAmount: false, allowsPromisedDate: false },
  { value: 'CLIENT_ABSENT', label: 'Client absent', requiresAmount: false, allowsPromisedDate: false },
  { value: 'PAYMENT_PROMISED', label: 'Paiement promis', requiresAmount: false, allowsPromisedDate: true },
  { value: 'TO_REVISIT', label: 'A revisiter', requiresAmount: false, allowsPromisedDate: false }
]

export const RECOVERY_VISIT_OUTCOME_LABELS = RECOVERY_VISIT_OUTCOME_OPTIONS.reduce(
  (accumulator, option) => {
    accumulator[option.value] = option.label
    return accumulator
  },
  { [OUTCOME_NOT_RECORDED]: 'Resultat non enregistre' }
)

export const RECOVERY_RETURN_REASON_LABELS = {
  solde_regle: 'Solde regle — sort de la file de recouvrement',
  solde_partiel_restant: 'Paiement declare integral mais un reliquat subsiste',
  paiement_partiel: 'Paiement partiel — reste un solde a recouvrer',
  paiement_promis: 'Paiement promis — relance a la date promise',
  client_absent: 'Client absent — repasser rapidement',
  paiement_refuse: 'Paiement refuse — reste actif en recouvrement',
  non_paye: 'Non paye — reste actif en recouvrement',
  a_revisiter: 'A revisiter — reste actif en recouvrement',
  visite_sans_resultat_enregistre: 'Aucun resultat enregistre — non recouvre',
  retire_de_la_tournee: 'Retire de cette tournee — reste eligible a un plan futur'
}

function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeText(value) {
  const normalized = String(value ?? '').trim()
  return normalized || ''
}

export function recoveryOutcomeOption(outcome) {
  return RECOVERY_VISIT_OUTCOME_OPTIONS.find(option => option.value === outcome) || null
}

export function recoveryOutcomeLabel(outcome) {
  return RECOVERY_VISIT_OUTCOME_LABELS[outcome] || RECOVERY_VISIT_OUTCOME_LABELS[OUTCOME_NOT_RECORDED]
}

export function recoveryReturnReasonLabel(reason) {
  return RECOVERY_RETURN_REASON_LABELS[reason] || reason || 'Non renseignee'
}

// Valide un brouillon de resultat AVANT envoi. La distinction "valider" != "paiement" est
// materialisee ici : un montant n'est autorise QUE sur PAID_FULLY / PAID_PARTIALLY.
export function validateRecoveryOutcomeDraft(draft = {}, frozenRow = {}) {
  const errors = []
  const outcome = normalizeText(draft.outcome)
  const option = recoveryOutcomeOption(outcome)

  if (!option) {
    errors.push('Choisissez un resultat de visite.')
    return { valid: false, errors }
  }

  const amount = toFiniteOrNull(draft.amountCollected ?? draft.amount_collected)
  const total = toFiniteOrNull(frozenRow.totalBalance ?? frozenRow.total_balance ?? frozenRow.plannedCollection)

  if (option.requiresAmount) {
    if (amount === null || !(amount > 0)) {
      errors.push('Indiquez le montant reellement encaisse (superieur a 0).')
    } else if (outcome === 'PAID_PARTIALLY' && total !== null && total > 0 && amount >= total) {
      errors.push('Un paiement partiel doit rester inferieur au solde du. Utilisez "Paye integralement".')
    }
  } else if (amount !== null && amount > 0) {
    errors.push('Aucun montant ne doit etre saisi pour ce resultat.')
  }

  const today = new Date().toISOString().slice(0, 10)

  if (option.allowsPromisedDate) {
    const promised = normalizeText(draft.promisedDate ?? draft.promised_date)
    if (promised && promised < today) {
      errors.push('La date de paiement promise ne peut pas etre dans le passe.')
    }
  }

  // Date de prochaine visite choisie (« je repasse le … ») : valable pour tout resultat
  // sauf un paiement integral qui solde tout.
  const followUp = normalizeText(draft.nextFollowUpDate ?? draft.next_follow_up_date)
  if (followUp && followUp < today) {
    errors.push('La date de prochaine visite ne peut pas etre dans le passe.')
  }
  if (followUp && outcome === 'PAID_FULLY') {
    errors.push('Aucune date de prochaine visite pour un paiement integral.')
  }

  return { valid: errors.length === 0, errors }
}

export function buildRecoveryOutcomePayload(draft = {}, { commercialCode = '' } = {}) {
  const outcome = normalizeText(draft.outcome)
  const option = recoveryOutcomeOption(outcome)
  const payload = {
    outcome,
    commercial_code: normalizeText(commercialCode) || undefined,
    note: normalizeText(draft.note) || undefined
  }
  if (option?.requiresAmount) {
    payload.amount_collected = toFiniteOrNull(draft.amountCollected ?? draft.amount_collected)
  }
  if (option?.allowsPromisedDate) {
    payload.promised_date = normalizeText(draft.promisedDate ?? draft.promised_date) || undefined
  }
  const followUp = normalizeText(draft.nextFollowUpDate ?? draft.next_follow_up_date)
  if (followUp && outcome !== 'PAID_FULLY') {
    payload.next_follow_up_date = followUp
  }
  if (draft.visitDateActual ?? draft.visit_date_actual) {
    payload.visit_date_actual = normalizeText(draft.visitDateActual ?? draft.visit_date_actual)
  }
  return payload
}

// Modele d'affichage de la consultation : fusionne l'itineraire fige et le resultat reel
// persiste. Aucun recalcul de paiement cote client.
export function buildRecoveryConsultationRows(tour = {}) {
  const stops = Array.isArray(tour?.stops) ? tour.stops : []
  return stops
    .map((stop, index) => {
      const clientCode = normalizeText(stop?.client_code) || `client-${index + 1}`
      const outcome = normalizeText(stop?.visit_outcome) || OUTCOME_NOT_RECORDED
      const removed = Boolean(stop?.removed_from_tour)
      const plannedCollection = toFiniteOrNull(stop?.planned_collection ?? stop?.expected_collection_today)
      const amountPaid = toFiniteOrNull(stop?.amount_paid)
      const remainingBalance = toFiniteOrNull(stop?.remaining_balance)
      const activeInRecovery = stop?.active_in_recovery === undefined ? true : Boolean(stop.active_in_recovery)
      const willReturn = !removed && activeInRecovery
      return {
        key: `${clientCode}-${index + 1}`,
        rang: Number(stop?.rang) || index + 1,
        clientId: normalizeText(stop?.client_id),
        clientCode,
        clientName: normalizeText(stop?.client_name) || clientCode,
        address: normalizeText(stop?.adresse) || 'Adresse non specifiee',
        latitude: toFiniteOrNull(stop?.latitude),
        longitude: toFiniteOrNull(stop?.longitude),
        // Itineraire fige.
        frozenTotalBalance: toFiniteOrNull(stop?.total_credit_balance ?? stop?.total_balance),
        frozenDueAmount: toFiniteOrNull(stop?.due_credit_balance ?? stop?.due_amount),
        plannedCollection,
        expectedCollectionConfidence: normalizeText(stop?.expected_collection_confidence) || 'not_estimable',
        // Resultat reel.
        visitOutcome: outcome,
        visitOutcomeLabel: recoveryOutcomeLabel(outcome),
        outcomeRecorded: outcome !== OUTCOME_NOT_RECORDED,
        amountPaid,
        remainingBalance,
        nextFollowUpDate: normalizeText(stop?.next_follow_up_date) || null,
        promisedDate: normalizeText(stop?.promised_date) || null,
        returnReason: normalizeText(stop?.return_reason) || null,
        returnReasonLabel: recoveryReturnReasonLabel(normalizeText(stop?.return_reason)),
        activeInRecovery,
        removedFromTour: removed,
        note: normalizeText(stop?.outcome_note) || null,
        visitDateActual: normalizeText(stop?.visit_date_actual) || null,
        willReturnToNextPlan: willReturn
      }
    })
    .sort((left, right) => left.rang - right.rang)
}

export function canCompleteRecoveryTour(rows = []) {
  const consultationRows = Array.isArray(rows) ? rows : []
  const relevant = consultationRows.filter(row => !row.removedFromTour)
  if (relevant.length === 0) return false
  return relevant.every(row => row.visitOutcome && row.visitOutcome !== OUTCOME_NOT_RECORDED)
}

export function summarizeRecoveryTourProgress(rows = []) {
  const consultationRows = Array.isArray(rows) ? rows : []
  const active = consultationRows.filter(row => !row.removedFromTour)
  const recorded = active.filter(row => row.visitOutcome !== OUTCOME_NOT_RECORDED)
  const collected = recorded.reduce((sum, row) => sum + Math.max(0, Number(row.amountPaid) || 0), 0)
  return {
    total: active.length,
    recorded: recorded.length,
    pending: active.length - recorded.length,
    removed: consultationRows.length - active.length,
    amountCollected: Math.round(collected * 1000) / 1000,
    stillActiveInRecovery: recorded.filter(row => row.activeInRecovery).length
  }
}
