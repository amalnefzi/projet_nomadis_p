'use strict'

// Validation d'integrite du plan de recouvrement APRES optimisation.
//
// Objectifs (cf. CLAUDE_FINAL_INTELLIGENT_RECOVERY_PROMPT) :
//  - max_clients est une limite haute STRICTE, jamais une cible : un block qui la depasse
//    rend le plan INFEASIBLE et non validable ;
//  - min_clients est une preference : elle peut etre relaxee, mais seulement avec un
//    statut explicite (`relaxed`) et une raison ;
//  - invariant : block.expected_collection_total == SUM(clients[].expected_collection_amount) ;
//  - le total global est TOUJOURS recalcule a partir des blocks finaux (jamais un total
//    perime d'un plan precedent ou de toute la population eligible) ;
//  - chaque client planifie / differe / exclu doit avoir une raison.

const COLLECTION_TOLERANCE_TND = 0.01

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100
}

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function blockClientCount(block = {}) {
  const declared = toFiniteNumberOrNull(block.clients_count)
  if (declared !== null) return Math.max(0, Math.round(declared))
  return Array.isArray(block.clients) ? block.clients.length : 0
}

// Capacite operationnelle reelle du block : on prend la borne la plus fiable disponible.
function resolveBlockPhysicalCapacity(block = {}) {
  const capacity = block.capacity && typeof block.capacity === 'object' ? block.capacity : {}
  const known = Boolean(capacity.hard_capacity_known) || Boolean(capacity.time_capacity_known)

  const orderedCandidates = [
    capacity.hard_capacity,
    capacity.effective_max_clients,
    capacity.required_target_capacity,
    capacity.recommended_capacity,
    capacity.historical_soft_capacity,
    capacity.max_visits,
    block.total_capacity
  ]
  for (const candidate of orderedCandidates) {
    const numeric = toFiniteNumberOrNull(candidate)
    if (numeric !== null && numeric > 0) {
      return { value: Math.floor(numeric), known }
    }
  }
  return { value: null, known: false }
}

// Montant prevu aujourd'hui du client (null / non estimable => 0 dans le total du block).
function resolveClientExpectedCollection(client = {}) {
  const candidate =
    client.recovery_expected_collection_today ??
    client.expected_collection_today ??
    client.recovery_expected_collection_amount ??
    client.expected_collection_amount ??
    client?.priority_breakdown?.expected_collection_amount
  return Math.max(0, toFiniteNumberOrNull(candidate) || 0)
}

function buildRecoveryPlanIntegrityReport({
  blocks = [],
  summary = {},
  planningContext = {},
  eligibilityDiagnostic = null
} = {}) {
  const requestedMin = Math.max(0, Math.round(Number(planningContext.requestedUserMinVisits || 0)))
  const requestedMax = Math.max(0, Math.round(Number(planningContext.requestedUserMaxVisits || 0)))

  const usedBlocks = (Array.isArray(blocks) ? blocks : []).filter(block => blockClientCount(block) > 0)

  const eligibleCount = Math.max(0, Math.round(Number(
    eligibilityDiagnostic?.eligible_count ??
    eligibilityDiagnostic?.eligibleCount ??
    planningContext.selectedClientsCount ??
    0
  )))
  const populationBeforeFiltering = Math.max(eligibleCount, Math.round(Number(
    eligibilityDiagnostic?.population_before_filtering ??
    eligibilityDiagnostic?.totalCount ??
    eligibleCount
  )))
  const excludedCount = Math.max(0, Math.round(Number(
    eligibilityDiagnostic?.excluded_count ?? eligibilityDiagnostic?.excludedCount ?? 0
  )))
  const positiveCreditCount = toFiniteNumberOrNull(eligibilityDiagnostic?.clients_with_positive_credit)
  const reasonCounts = { ...(eligibilityDiagnostic?.reasonCounts || {}) }
  const eligibleExpectedCollectionTotal = toFiniteNumberOrNull(
    eligibilityDiagnostic?.expected_collection_total_eligible
  )

  const blockReports = []
  const blockingReasons = []
  const warnings = []
  let plannedClients = 0
  let globalExpectedCollection = 0
  let anyMinRelaxed = false

  for (const block of usedBlocks) {
    const clients = Array.isArray(block.clients) ? block.clients : []
    const identities = clients.map(client => String(client?.client_id ?? client?.client_code ?? '').trim())
    const nonEmptyIdentities = identities.filter(Boolean)
    const distinctIdentities = new Set(nonEmptyIdentities)
    const distinctCount = distinctIdentities.size || clients.length
    const duplicateCount = Math.max(0, nonEmptyIdentities.length - distinctIdentities.size)
    plannedClients += distinctCount

    const expectedSum = round2(
      clients.reduce((sum, client) => sum + resolveClientExpectedCollection(client), 0)
    )
    const reportedTotal = toFiniteNumberOrNull(block.expected_collection_total)
    const expectedMatches = reportedTotal === null
      ? true
      : Math.abs(reportedTotal - expectedSum) <= COLLECTION_TOLERANCE_TND
    globalExpectedCollection = round2(globalExpectedCollection + expectedSum)

    const physical = resolveBlockPhysicalCapacity(block)
    const blockViolations = []
    const blockWarnings = []

    let maxStatus = 'not_applicable'
    if (requestedMax > 0) {
      maxStatus = distinctCount > requestedMax ? 'exceeded' : 'respected'
      if (maxStatus === 'exceeded') {
        blockViolations.push({
          code: 'maximum_input_limit',
          message: `Block ${block.slot_id || block.date || '?'} : ${distinctCount} clients pour un maximum autorise de ${requestedMax}.`
        })
      }
    }

    let minStatus = 'not_applicable'
    let minRelaxedReason = null
    if (requestedMin > 0) {
      if (distinctCount >= requestedMin) {
        minStatus = 'respected'
      } else {
        minStatus = 'relaxed'
        anyMinRelaxed = true
        if (requestedMax > 0 && requestedMax < requestedMin) {
          minRelaxedReason = 'maximum_input_limit'
        } else if (eligibleCount < requestedMin) {
          minRelaxedReason = 'not_enough_eligible_clients_for_min'
        } else if (physical.known && physical.value !== null && physical.value < requestedMin) {
          minRelaxedReason = 'operational_capacity_limit'
        } else {
          minRelaxedReason = 'no_available_slot'
        }
        blockWarnings.push({
          code: 'min_relaxed',
          message: `Minimum demande ${requestedMin} non atteint (${distinctCount} client(s)) : ${minRelaxedReason}.`
        })
      }
    }

    if (!expectedMatches) {
      blockWarnings.push({
        code: 'expected_collection_total_mismatch',
        message: `Total collecte du block recalcule ${expectedSum} != total optimiseur ${reportedTotal}. Le total recalcule fait foi.`
      })
    }
    if (duplicateCount > 0) {
      blockViolations.push({
        code: 'duplicate_client',
        message: `${duplicateCount} client(s) duplique(s) dans le block ${block.slot_id || block.date || '?'}.`
      })
    }

    blockingReasons.push(...blockViolations.map(item => ({ ...item, slot_id: block.slot_id || null })))
    warnings.push(...blockWarnings.map(item => ({ ...item, slot_id: block.slot_id || null })))

    blockReports.push({
      slot_id: block.slot_id || null,
      date: block.date || null,
      commercial_code: block.commercial_code || null,
      distinct_client_count: distinctCount,
      requested_min: requestedMin || null,
      requested_max: requestedMax || null,
      physical_capacity: physical.value,
      physical_capacity_known: physical.known,
      min_status: minStatus,
      min_relaxed_reason: minRelaxedReason,
      max_status: maxStatus,
      expected_collection_total: expectedSum,
      expected_collection_sum: expectedSum,
      expected_collection_total_optimizer: reportedTotal,
      expected_collection_matches: expectedMatches,
      violations: blockViolations,
      warnings: blockWarnings
    })
  }

  const deferredClients = Math.max(0, eligibleCount - plannedClients)

  let resultStatus = 'OK'
  if (blockingReasons.length > 0) {
    resultStatus = 'INFEASIBLE'
  } else if (plannedClients === 0) {
    resultStatus = 'INFEASIBLE'
  } else if (anyMinRelaxed || deferredClients > 0 || excludedCount > 0) {
    resultStatus = 'PARTIAL'
  }

  // Un plan sans client planifie ou avec une violation dure n'est jamais validable.
  const validatable = blockingReasons.length === 0 && plannedClients > 0

  // Explication du changement de total prevu : difference entre la population eligible et
  // les clients reellement selectionnes.
  const collectionDelta = eligibleExpectedCollectionTotal === null
    ? null
    : round2(globalExpectedCollection - eligibleExpectedCollectionTotal)
  const collectionChangeReasons = []
  if (collectionDelta !== null && collectionDelta < 0) {
    if (deferredClients > 0) collectionChangeReasons.push('clients_eligibles_non_planifies')
    if (anyMinRelaxed) collectionChangeReasons.push('minimum_relaxe')
    if (requestedMax > 0) collectionChangeReasons.push('limite_max_appliquee')
    if (blockReports.some(block => block.physical_capacity_known)) collectionChangeReasons.push('capacite_operationnelle')
    if (collectionChangeReasons.length === 0) collectionChangeReasons.push('selection_par_priorite')
  }

  return {
    result_status: resultStatus,
    validatable,
    min_status: requestedMin > 0 ? (anyMinRelaxed ? 'relaxed' : 'respected') : 'not_applicable',
    min_relaxed: anyMinRelaxed,
    max_clients_input: requestedMax || null,
    min_clients_input: requestedMin || null,
    blocking_reasons: blockingReasons,
    warnings,
    // Le total global vient TOUJOURS des blocks finaux, jamais du resume optimiseur.
    global_expected_collection_total: globalExpectedCollection,
    global_expected_collection_total_recomputed: true,
    // Ce total est un PLAFOND : somme du montant habituel de chaque client S'IL PAIE.
    // Il n'applique aucune probabilite de paiement (pas encore d'historique de
    // resultats de visite pour la calibrer). A retuner via un backtest sur
    // `recovery_visit_outcome` reels (cf. scripts/recovery_estimate_backtest.cjs).
    global_expected_collection_basis: 'usual_payment_amount_if_client_pays',
    global_expected_collection_is_ceiling: true,
    blocks: blockReports,
    diagnostics: {
      clients_before_filtering: populationBeforeFiltering,
      clients_with_positive_credit: positiveCreditCount === null ? null : Math.max(0, Math.round(positiveCreditCount)),
      eligible_clients: eligibleCount,
      planned_clients: plannedClients,
      deferred_clients: deferredClients,
      excluded_clients: excludedCount,
      available_slots: Math.max(0, Math.round(Number(planningContext.totalSlots || 0))),
      operational_capacity: Math.max(0, Math.round(Number(planningContext.totalConfiguredCapacity || 0))),
      expected_collection_before_selection: eligibleExpectedCollectionTotal === null
        ? null
        : round2(eligibleExpectedCollectionTotal),
      expected_collection_after_selection: globalExpectedCollection,
      expected_collection_delta: collectionDelta,
      expected_collection_change_reasons: collectionChangeReasons,
      reason_counts: reasonCounts
    }
  }
}

// Verifie qu'une tournee de recouvrement (un seul block = un commercial + une date) peut
// etre validee. La validation est BLOQUEE si :
//  - min_clients > max_clients ;
//  - le maximum dur est depasse ;
//  - un client est duplique ;
//  - un client selectionne n'a pas de credit valide positif ;
//  - le total prevu annonce est incoherent avec la somme des clients.
//
// Un minimum relaxe (PARTIAL) N'EST PAS bloquant : le plan reste executable, la relaxation
// est une simple information stockee dans l'instantane. Aucun acquittement n'est demande.
function assertRecoveryTourValidationAllowed({
  stops = [],
  maxClients = 0,
  minClients = 0,
  claimedExpectedCollectionTotal = null
} = {}) {
  const normalizedStops = Array.isArray(stops) ? stops : []
  const identities = normalizedStops
    .map(stop => String(stop?.client_id ?? stop?.client_code ?? '').trim())
    .filter(Boolean)
  const distinctCount = new Set(identities).size || normalizedStops.length
  const normalizedMax = Math.max(0, Math.round(Number(maxClients || 0)))
  const normalizedMin = Math.max(0, Math.round(Number(minClients || 0)))

  if (normalizedStops.length === 0) {
    return { allowed: false, code: 'empty_plan', message: 'La tournee ne contient aucun client.' }
  }
  if (normalizedMin > 0 && normalizedMax > 0 && normalizedMin > normalizedMax) {
    return { allowed: false, code: 'invalid_min_max', message: 'min_clients ne peut pas etre superieur a max_clients.' }
  }
  if (normalizedMax > 0 && distinctCount > normalizedMax) {
    return {
      allowed: false,
      code: 'maximum_input_limit',
      message: `La tournee contient ${distinctCount} clients pour un maximum autorise de ${normalizedMax}.`
    }
  }
  if (identities.length !== new Set(identities).size) {
    return { allowed: false, code: 'duplicate_client', message: 'La tournee contient des clients dupliques.' }
  }

  // Client sans credit valide : on ne bloque que si l'info est presente et non positive
  // (le solde total OU le montant du est explicitement <= 0). Un champ absent = plan
  // deja filtre en amont.
  const clientWithoutCredit = normalizedStops.find(stop => {
    const totalBalance = toFiniteNumberOrNull(stop?.recovery_total_balance ?? stop?.total_balance)
    const dueAmount = toFiniteNumberOrNull(stop?.recovery_due_amount ?? stop?.due_amount)
    if (totalBalance !== null && totalBalance <= 0 && (dueAmount === null || dueAmount <= 0)) return true
    return false
  })
  if (clientWithoutCredit) {
    return {
      allowed: false,
      code: 'no_positive_credit',
      message: `Le client ${clientWithoutCredit.client_code || clientWithoutCredit.client_id || '?'} n'a pas de credit valide positif.`
    }
  }

  // Total prevu incoherent : la somme des collectes estimees des clients doit correspondre
  // au total annonce (a 0.01 TND pres).
  const claimedTotal = toFiniteNumberOrNull(claimedExpectedCollectionTotal)
  if (claimedTotal !== null) {
    const knownAmounts = normalizedStops
      .map(stop => toFiniteNumberOrNull(stop?.expected_collection_amount ?? stop?.recovery_expected_collection_amount))
      .filter(value => value !== null)
    if (knownAmounts.length === normalizedStops.length) {
      const computedTotal = round2(knownAmounts.reduce((sum, value) => sum + Math.max(0, value), 0))
      if (Math.abs(computedTotal - claimedTotal) > COLLECTION_TOLERANCE_TND) {
        return {
          allowed: false,
          code: 'inconsistent_total',
          message: `Total prevu incoherent : annonce ${round2(claimedTotal)} TND, recalcule ${computedTotal} TND.`
        }
      }
    }
  }

  return { allowed: true, code: null, message: null }
}

module.exports = {
  COLLECTION_TOLERANCE_TND,
  buildRecoveryPlanIntegrityReport,
  assertRecoveryTourValidationAllowed,
  resolveBlockPhysicalCapacity
}
