'use strict'

const { businessTodayIso } = require('./dashboardDateGuard')
const { loadHistoricalRecoveryOutcomes } = require('./historical_recovery_outcomes')

// Cycle de vie d'une tournee de RECOUVREMENT validee + resultat REEL de visite par client.
//
// Regles metier (cf. CLAUDE_FINAL_INTELLIGENT_RECOVERY_PROMPT) :
//  - "Figer l'itineraire" / valider une tournee n'est JAMAIS un encaissement. Il gele
//    seulement l'itineraire planifie.
//  - Cycle : PLANNED -> IN_PROGRESS -> COMPLETED.
//      PLANNED     : le systeme a genere la tournee, consultable immediatement.
//      IN_PROGRESS : le commercial demarre ; il peut garder ou retirer des clients.
//      COMPLETED   : cloture UNIQUEMENT quand chaque client garde a un resultat de visite
//                    reel enregistre (sinon OUTCOME_NOT_RECORDED et jamais "recouvre").
//  - Le statut de paiement ne change QUE sur un paiement reel enregistre ou un resultat de
//    visite clairement enregistre. Jamais deduit de la validation, de la cloture, de
//    l'ouverture de la consultation ou du montant estime.

const {
  addRoundedDays,
  buildValidRecoveryPaymentSqlCondition,
  diffDays,
  formatSqlDate,
  normalizeSqlDate,
  parseSqlDate
} = require('./coverage_recovery_profiles')

const RECOVERY_TOUR_STATUSES = Object.freeze(['PLANNED', 'IN_PROGRESS', 'COMPLETED'])
const RECOVERY_VISIT_OUTCOMES = Object.freeze([
  'PAID_FULLY',
  'PAID_PARTIALLY',
  'NOT_PAID',
  'PAYMENT_REFUSED',
  'CLIENT_ABSENT',
  'PAYMENT_PROMISED',
  'TO_REVISIT'
])
// Aucun resultat enregistre : la valeur par defaut. Un client dans cet etat n'est JAMAIS
// considere comme recouvre avec succes.
const OUTCOME_NOT_RECORDED = 'OUTCOME_NOT_RECORDED'
const ALL_RECOVERY_OUTCOMES = Object.freeze([...RECOVERY_VISIT_OUTCOMES, OUTCOME_NOT_RECORDED])

const OUTCOMES_WITH_AMOUNT = new Set(['PAID_FULLY', 'PAID_PARTIALLY'])
const RECONCILIATION_TOLERANCE_TND = 0.0005
const DEFAULT_FOLLOW_UP_DAYS = 7
const PROMISED_FALLBACK_DAYS = 3
const ABSENT_FOLLOW_UP_DAYS = 2

function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function normalizeText(value) {
  if (value === null || value === undefined) return null
  const normalized = String(value).trim()
  return normalized || null
}

function normalizeOutcome(value) {
  const normalized = String(value || '').trim().toUpperCase()
  return ALL_RECOVERY_OUTCOMES.includes(normalized) ? normalized : OUTCOME_NOT_RECORDED
}

function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeNonNegativeAmount(value) {
  const parsed = toFiniteOrNull(value)
  if (parsed === null) return null
  return parsed < 0 ? 0 : round3(parsed)
}

function normalizeDateTime(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return formatDateTime(new Date())
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    const error = new Error('visit_date_actual doit etre une date/heure valide.')
    error.statusCode = 400
    throw error
  }
  return formatDateTime(parsed)
}

function formatDateTime(date) {
  const pad = num => String(num).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
}

// mysql2 renvoie les DATETIME en objets Date (heure locale du serveur) : String(date)
// donnerait "Thu Oct 01 2026 ...", illisible par normalizeSqlDate (la reconciliation ne
// trouvait alors jamais la date de visite). On reconstitue la valeur stockee
// (YYYY-MM-DD HH:MM:SS) avec les getters locaux, comme mysql2 l'a interpretee.
function toDateTimeTextOrNull(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    const pad = num => String(num).padStart(2, '0')
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ` +
      `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`
  }
  return String(value)
}

function dateOnlyFromDateTime(value) {
  const normalized = normalizeSqlDate(String(value || '').slice(0, 10))
  return normalized || formatSqlDate(new Date())
}

// ---------------------------------------------------------------------------
// Regles de saisie et effet metier d'un resultat de visite
// ---------------------------------------------------------------------------

function normalizeRecoveryOutcomeInput(raw = {}, { frozenClient = {} } = {}) {
  const outcome = normalizeOutcome(raw.outcome ?? raw.visit_outcome)
  const visitDateActual = normalizeDateTime(raw.visit_date_actual)
  const note = normalizeText(raw.note)
  const frozenTotal = toFiniteOrNull(frozenClient.total_balance ?? frozenClient.frozen_total_balance)
  const frozenDue = toFiniteOrNull(frozenClient.due_amount ?? frozenClient.frozen_due_amount)
  const totalReference = frozenTotal ?? frozenDue ?? 0

  const record = {
    outcome,
    visit_date_actual: visitDateActual,
    note,
    amount_paid: null,
    promised_date: null,
    next_follow_up_date_override: null
  }

  // Date de prochaine visite/relance choisie explicitement par le commercial (« je repasse
  // le … »). Valable pour n'importe quel resultat sauf un paiement integral qui solde tout.
  const followUpOverride = normalizeSqlDate(raw.next_follow_up_date)
  if (raw.next_follow_up_date && !followUpOverride) {
    const error = new Error('next_follow_up_date doit etre au format YYYY-MM-DD.')
    error.statusCode = 400
    throw error
  }
  if (followUpOverride) {
    const base = dateOnlyFromDateTime(visitDateActual)
    if (followUpOverride < base) {
      const error = new Error('next_follow_up_date ne peut pas etre anterieure a la date de visite.')
      error.statusCode = 400
      throw error
    }
    record.next_follow_up_date_override = followUpOverride
  }

  const requestedAmount = normalizeNonNegativeAmount(raw.amount_collected ?? raw.amount_paid)

  if (outcome === 'PAID_FULLY') {
    const amount = requestedAmount !== null && requestedAmount > 0
      ? requestedAmount
      : round3(Math.max(0, totalReference))
    if (!(amount > 0)) {
      const error = new Error('PAID_FULLY requiert un montant encaisse positif.')
      error.statusCode = 400
      throw error
    }
    record.amount_paid = amount
  } else if (outcome === 'PAID_PARTIALLY') {
    if (requestedAmount === null || !(requestedAmount > 0)) {
      const error = new Error('PAID_PARTIALLY requiert un montant encaisse positif.')
      error.statusCode = 400
      throw error
    }
    if (totalReference > 0 && requestedAmount >= totalReference) {
      const error = new Error('PAID_PARTIALLY : le montant encaisse doit rester inferieur au solde du. Utilisez PAID_FULLY.')
      error.statusCode = 400
      throw error
    }
    record.amount_paid = requestedAmount
  } else if (outcome === 'PAYMENT_PROMISED') {
    record.amount_paid = 0
    const promised = normalizeSqlDate(raw.promised_date) || record.next_follow_up_date_override
    if (raw.promised_date && !normalizeSqlDate(raw.promised_date)) {
      const error = new Error('promised_date doit etre au format YYYY-MM-DD.')
      error.statusCode = 400
      throw error
    }
    if (promised) {
      const base = dateOnlyFromDateTime(visitDateActual)
      if (promised < base) {
        const error = new Error('promised_date ne peut pas etre anterieure a la date de visite.')
        error.statusCode = 400
        throw error
      }
      record.promised_date = promised
    }
  } else if (outcome === OUTCOME_NOT_RECORDED) {
    record.amount_paid = null
  } else {
    // NOT_PAID / PAYMENT_REFUSED / CLIENT_ABSENT / TO_REVISIT
    record.amount_paid = 0
  }

  return record
}

const RETURN_REASON_BY_OUTCOME = Object.freeze({
  PAID_PARTIALLY: 'paiement_partiel',
  PAYMENT_PROMISED: 'paiement_promis',
  CLIENT_ABSENT: 'client_absent',
  PAYMENT_REFUSED: 'paiement_refuse',
  NOT_PAID: 'non_paye',
  TO_REVISIT: 'a_revisiter',
  OUTCOME_NOT_RECORDED: 'visite_sans_resultat_enregistre'
})

// Renvoie l'effet metier fige d'un resultat : montant paye, solde restant, maintien dans la
// file de recouvrement, date de prochaine relance (cadence-aware) et raison de retour /
// non-retour au prochain plan.
function computeRecoveryOutcomeEffect(record = {}, frozenClient = {}) {
  const outcome = normalizeOutcome(record.outcome)
  const frozenTotal = toFiniteOrNull(frozenClient.total_balance ?? frozenClient.frozen_total_balance)
  const frozenDue = toFiniteOrNull(frozenClient.due_amount ?? frozenClient.frozen_due_amount)
  const total = Math.max(0, frozenTotal ?? frozenDue ?? 0)
  const amountPaid = OUTCOMES_WITH_AMOUNT.has(outcome)
    ? Math.max(0, Number(record.amount_paid) || 0)
    : (outcome === OUTCOME_NOT_RECORDED ? null : 0)

  const remainingBalance = amountPaid === null
    ? round3(total)
    : round3(Math.max(0, total - amountPaid))

  const fullySettled = outcome === 'PAID_FULLY' && remainingBalance <= RECONCILIATION_TOLERANCE_TND
  const activeInRecovery = !fullySettled

  const baseDate = dateOnlyFromDateTime(record.visit_date_actual)
  const followUpOverride = normalizeSqlDate(record.next_follow_up_date_override)
  let nextFollowUpDate = null
  if (activeInRecovery) {
    if (followUpOverride && followUpOverride >= baseDate) {
      // Date de prochaine visite choisie par le commercial : elle prime.
      nextFollowUpDate = followUpOverride
    } else if (outcome === 'PAYMENT_PROMISED') {
      const promised = normalizeSqlDate(record.promised_date)
      nextFollowUpDate = (promised && promised >= baseDate)
        ? promised
        : addRoundedDays(baseDate, PROMISED_FALLBACK_DAYS)
    } else if (outcome === 'CLIENT_ABSENT') {
      nextFollowUpDate = addRoundedDays(baseDate, ABSENT_FOLLOW_UP_DAYS)
    } else {
      const cadence = toFiniteOrNull(frozenClient.payment_cadence_days)
      const delai = toFiniteOrNull(frozenClient.delai_paiement)
      const offset = (cadence !== null && cadence > 0)
        ? cadence
        : ((delai !== null && delai > 0) ? delai : DEFAULT_FOLLOW_UP_DAYS)
      nextFollowUpDate = addRoundedDays(baseDate, offset)
    }
  }

  let returnReason
  if (fullySettled) {
    returnReason = 'solde_regle'
  } else if (outcome === 'PAID_FULLY') {
    // Paiement "integral" declare mais un reliquat subsiste (montant sous-estime).
    returnReason = 'solde_partiel_restant'
  } else {
    returnReason = RETURN_REASON_BY_OUTCOME[outcome] || 'non_paye'
  }

  return {
    outcome,
    amount_paid: amountPaid === null ? null : round3(amountPaid),
    remaining_balance: remainingBalance,
    active_in_recovery: activeInRecovery,
    next_follow_up_date: nextFollowUpDate,
    return_reason: returnReason
  }
}

// ---------------------------------------------------------------------------
// Persistance
// ---------------------------------------------------------------------------

async function ensureRecoveryLifecycleTables(queryExecutor) {
  await queryExecutor(`
    CREATE TABLE IF NOT EXISTS recovery_tour_lifecycle (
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
      UNIQUE KEY uq_recovery_tour_lifecycle_code (tournee_code),
      KEY idx_recovery_tour_lifecycle_status (status),
      KEY idx_recovery_tour_lifecycle_business (commercial_code, planned_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await queryExecutor(`
    CREATE TABLE IF NOT EXISTS recovery_visit_outcome (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      tournee_code VARCHAR(191) NOT NULL,
      client_code VARCHAR(191) NOT NULL,
      client_id VARCHAR(191) DEFAULT NULL,
      commercial_code VARCHAR(191) DEFAULT NULL,
      planned_date DATE DEFAULT NULL,
      outcome VARCHAR(40) NOT NULL DEFAULT 'OUTCOME_NOT_RECORDED',
      planned_collection_amount DECIMAL(15,3) DEFAULT NULL,
      frozen_total_balance DECIMAL(15,3) DEFAULT NULL,
      frozen_due_amount DECIMAL(15,3) DEFAULT NULL,
      payment_cadence_days DECIMAL(15,3) DEFAULT NULL,
      amount_paid DECIMAL(15,3) DEFAULT NULL,
      remaining_balance DECIMAL(15,3) DEFAULT NULL,
      promised_date DATE DEFAULT NULL,
      next_follow_up_date DATE DEFAULT NULL,
      active_in_recovery TINYINT(1) NOT NULL DEFAULT 1,
      return_reason VARCHAR(60) DEFAULT NULL,
      removed_from_tour TINYINT(1) NOT NULL DEFAULT 0,
      note TEXT DEFAULT NULL,
      visit_date_actual DATETIME DEFAULT NULL,
      recorded_by_commercial VARCHAR(191) DEFAULT NULL,
      reconciled_at DATETIME DEFAULT NULL,
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_recovery_visit_outcome_tour_client (tournee_code, client_code),
      KEY idx_recovery_visit_outcome_client (client_code, planned_date),
      KEY idx_recovery_visit_outcome_reconcile (client_code, reconciled_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)

  await queryExecutor(`
    CREATE TABLE IF NOT EXISTS recovery_visit_outcome_log (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      tournee_code VARCHAR(191) NOT NULL,
      client_code VARCHAR(191) NOT NULL,
      outcome VARCHAR(40) NOT NULL,
      amount_paid DECIMAL(15,3) DEFAULT NULL,
      remaining_balance DECIMAL(15,3) DEFAULT NULL,
      recorded_by_commercial VARCHAR(191) DEFAULT NULL,
      snapshot_json LONGTEXT DEFAULT NULL,
      recorded_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_recovery_visit_outcome_log_tour_client (tournee_code, client_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  `)
}

function mapLifecycleRow(row = null) {
  if (!row) return null
  return {
    tourneeCode: normalizeText(row.tournee_code),
    commercialCode: normalizeText(row.commercial_code),
    plannedDate: normalizeSqlDate(row.planned_date),
    status: RECOVERY_TOUR_STATUSES.includes(String(row.status)) ? String(row.status) : 'PLANNED',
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
    planned_date: normalizeSqlDate(row.planned_date),
    outcome: normalizeOutcome(row.outcome),
    planned_collection_amount: toFiniteOrNull(row.planned_collection_amount),
    frozen_total_balance: toFiniteOrNull(row.frozen_total_balance),
    frozen_due_amount: toFiniteOrNull(row.frozen_due_amount),
    payment_cadence_days: toFiniteOrNull(row.payment_cadence_days),
    amount_paid: toFiniteOrNull(row.amount_paid),
    remaining_balance: toFiniteOrNull(row.remaining_balance),
    promised_date: normalizeSqlDate(row.promised_date),
    next_follow_up_date: normalizeSqlDate(row.next_follow_up_date),
    active_in_recovery: Boolean(Number(row.active_in_recovery ?? 1)),
    return_reason: normalizeText(row.return_reason),
    removed_from_tour: Boolean(Number(row.removed_from_tour || 0)),
    note: normalizeText(row.note),
    visit_date_actual: toDateTimeTextOrNull(row.visit_date_actual),
    recorded_by_commercial: normalizeText(row.recorded_by_commercial),
    reconciled_at: toDateTimeTextOrNull(row.reconciled_at),
    updated_at: toDateTimeTextOrNull(row.updated_at)
  }
}

const LIFECYCLE_SELECT = `
  SELECT tournee_code, commercial_code, planned_date, status, started_at, completed_at,
         completed_with_missing_outcomes
  FROM recovery_tour_lifecycle
  WHERE tournee_code = ?
  LIMIT 1
`

async function loadRecoveryTourLifecycle(queryExecutor, tourneeCode) {
  const code = normalizeText(tourneeCode)
  if (!code) return null
  const rows = await queryExecutor(LIFECYCLE_SELECT, [code])
  return Array.isArray(rows) && rows[0] ? mapLifecycleRow(rows[0]) : null
}

// Cree (ou laisse tel quel) la ligne de cycle de vie en PLANNED. Appele a la validation :
// aucune confirmation supplementaire n'est requise pour consulter la tournee.
async function ensureRecoveryTourLifecycleRow(queryExecutor, { tourneeCode, commercialCode = null, plannedDate = null } = {}) {
  const code = normalizeText(tourneeCode)
  if (!code) return null
  const existing = await loadRecoveryTourLifecycle(queryExecutor, code)
  if (existing) {
    await queryExecutor(
      `UPDATE recovery_tour_lifecycle
       SET commercial_code = COALESCE(?, commercial_code),
           planned_date = COALESCE(?, planned_date),
           updated_at = CURRENT_TIMESTAMP
       WHERE tournee_code = ?`,
      [normalizeText(commercialCode), normalizeSqlDate(plannedDate), code]
    )
    return loadRecoveryTourLifecycle(queryExecutor, code)
  }
  await queryExecutor(
    `INSERT INTO recovery_tour_lifecycle (tournee_code, commercial_code, planned_date, status)
     VALUES (?, ?, ?, 'PLANNED')`,
    [code, normalizeText(commercialCode), normalizeSqlDate(plannedDate)]
  )
  return loadRecoveryTourLifecycle(queryExecutor, code)
}

// Amorce une ligne de resultat OUTCOME_NOT_RECORDED par client du plan fige. Ne remplace
// jamais un resultat deja saisi (aucun paiement deduit de la validation).
async function seedRecoveryVisitOutcomes(queryExecutor, { tourneeCode, commercialCode = null, plannedDate = null, stops = [] } = {}) {
  const code = normalizeText(tourneeCode)
  if (!code) return 0
  const normalizedStops = (Array.isArray(stops) ? stops : []).filter(stop => normalizeText(stop?.client_code))
  let seeded = 0
  for (const stop of normalizedStops) {
    const clientCode = normalizeText(stop.client_code)
    const frozenTotal = toFiniteOrNull(
      stop.recovery_total_balance ?? stop.total_balance ?? stop.recovery_total_credit_balance
    )
    const frozenDue = toFiniteOrNull(stop.recovery_due_amount ?? stop.due_amount ?? stop.recovery_due_credit_balance)
    const plannedCollection = toFiniteOrNull(
      stop.recovery_expected_collection_today ?? stop.expected_collection_amount ?? stop.recovery_expected_collection_amount
    )
    const cadence = toFiniteOrNull(stop.recovery_payment_cadence_days ?? stop.payment_cadence_days)
    await queryExecutor(
      `INSERT INTO recovery_visit_outcome
        (tournee_code, client_code, client_id, commercial_code, planned_date, outcome,
         planned_collection_amount, frozen_total_balance, frozen_due_amount, payment_cadence_days,
         amount_paid, remaining_balance, active_in_recovery, return_reason)
       VALUES (?, ?, ?, ?, ?, 'OUTCOME_NOT_RECORDED', ?, ?, ?, ?, NULL, ?, 1, 'visite_sans_resultat_enregistre')
       ON DUPLICATE KEY UPDATE
         client_id = COALESCE(VALUES(client_id), client_id),
         commercial_code = COALESCE(VALUES(commercial_code), commercial_code),
         planned_date = COALESCE(VALUES(planned_date), planned_date),
         remaining_balance = IF(outcome = 'OUTCOME_NOT_RECORDED', VALUES(remaining_balance), remaining_balance),
         planned_collection_amount = IF(outcome = 'OUTCOME_NOT_RECORDED', VALUES(planned_collection_amount), planned_collection_amount),
         frozen_total_balance = IF(outcome = 'OUTCOME_NOT_RECORDED', VALUES(frozen_total_balance), frozen_total_balance),
         frozen_due_amount = IF(outcome = 'OUTCOME_NOT_RECORDED', VALUES(frozen_due_amount), frozen_due_amount),
         payment_cadence_days = IF(outcome = 'OUTCOME_NOT_RECORDED', VALUES(payment_cadence_days), payment_cadence_days),
         updated_at = CURRENT_TIMESTAMP`,
      [
        code,
        clientCode,
        normalizeText(stop.client_id),
        normalizeText(commercialCode),
        normalizeSqlDate(plannedDate),
        plannedCollection,
        frozenTotal,
        frozenDue,
        cadence,
        frozenTotal
      ]
    )
    seeded += 1
  }
  return seeded
}

const OUTCOME_SELECT_COLUMNS = `
  tournee_code, client_code, client_id, commercial_code, planned_date, outcome,
  planned_collection_amount, frozen_total_balance, frozen_due_amount, payment_cadence_days,
  amount_paid, remaining_balance, promised_date, next_follow_up_date, active_in_recovery,
  return_reason, removed_from_tour, note, visit_date_actual, recorded_by_commercial,
  reconciled_at, updated_at
`

async function loadRecoveryVisitOutcomes(queryExecutor, tourneeCode) {
  const code = normalizeText(tourneeCode)
  if (!code) return []
  const rows = await queryExecutor(
    `SELECT ${OUTCOME_SELECT_COLUMNS} FROM recovery_visit_outcome WHERE tournee_code = ? ORDER BY client_code ASC`,
    [code]
  )
  return (Array.isArray(rows) ? rows : []).map(mapOutcomeRow)
}

async function loadRecoveryVisitOutcomeRow(queryExecutor, tourneeCode, clientCode) {
  const code = normalizeText(tourneeCode)
  const client = normalizeText(clientCode)
  if (!code || !client) return null
  const rows = await queryExecutor(
    `SELECT ${OUTCOME_SELECT_COLUMNS} FROM recovery_visit_outcome WHERE tournee_code = ? AND client_code = ? LIMIT 1`,
    [code, client]
  )
  return Array.isArray(rows) && rows[0] ? mapOutcomeRow(rows[0]) : null
}

function makeError(message, statusCode) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function assertCommercialMatch(lifecycleOrRow, commercialCode) {
  const expected = normalizeText(lifecycleOrRow?.commercialCode ?? lifecycleOrRow?.commercial_code)
  const provided = normalizeText(commercialCode)
  if (expected && provided && expected !== provided) {
    throw makeError(`Le commercial ${provided} ne correspond pas a la tournee (${expected}).`, 403)
  }
}

async function startRecoveryTour(queryExecutor, tourneeCode, commercialCode = null) {
  const code = normalizeText(tourneeCode)
  const lifecycle = await loadRecoveryTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee de recouvrement validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    throw makeError(`La tournee ${code} est deja terminee.`, 409)
  }
  if (lifecycle.status === 'PLANNED') {
    await queryExecutor(
      `UPDATE recovery_tour_lifecycle
       SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
       WHERE tournee_code = ? AND status = 'PLANNED'`,
      [code]
    )
  }
  return loadRecoveryTourLifecycle(queryExecutor, code)
}

async function markRecoveryTourInProgress(queryExecutor, tourneeCode) {
  const code = normalizeText(tourneeCode)
  if (!code) return null
  await queryExecutor(
    `UPDATE recovery_tour_lifecycle
     SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND status = 'PLANNED'`,
    [code]
  )
  return loadRecoveryTourLifecycle(queryExecutor, code)
}

// Cloture : autorisee UNIQUEMENT si chaque client garde a un resultat reel. Sinon 409, sauf
// `force` : les clients sans resultat restent OUTCOME_NOT_RECORDED (jamais "recouvres") et
// la tournee est marquee terminee avec un drapeau explicite.
async function completeRecoveryTour(queryExecutor, tourneeCode, { force = false, commercialCode = null } = {}) {
  const code = normalizeText(tourneeCode)
  const lifecycle = await loadRecoveryTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee de recouvrement validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    return { lifecycle, pendingClients: [] }
  }

  const outcomes = await loadRecoveryVisitOutcomes(queryExecutor, code)
  const pendingClients = outcomes
    .filter(row => !row.removed_from_tour && row.outcome === OUTCOME_NOT_RECORDED)
    .map(row => row.client_code)

  if (pendingClients.length > 0 && !force) {
    throw makeError(
      `Impossible de terminer la tournee ${code} : ${pendingClients.length} client(s) sans resultat de visite enregistre.`,
      409
    )
  }

  await queryExecutor(
    `UPDATE recovery_tour_lifecycle
     SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP,
         completed_with_missing_outcomes = ?, updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND status IN ('PLANNED', 'IN_PROGRESS')`,
    [pendingClients.length > 0 ? 1 : 0, code]
  )

  return {
    lifecycle: await loadRecoveryTourLifecycle(queryExecutor, code),
    pendingClients
  }
}

async function removeRecoveryTourClient(queryExecutor, tourneeCode, clientCode, commercialCode = null) {
  const code = normalizeText(tourneeCode)
  const client = normalizeText(clientCode)
  const lifecycle = await loadRecoveryTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee de recouvrement validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    throw makeError(`La tournee ${code} est terminee : impossible de retirer un client.`, 409)
  }
  const row = await loadRecoveryVisitOutcomeRow(queryExecutor, code, client)
  if (!row) {
    throw makeError(`Le client ${client} n'est pas dans la tournee ${code}.`, 404)
  }
  if (row.outcome !== OUTCOME_NOT_RECORDED && row.outcome !== null) {
    throw makeError(`Le client ${client} a deja un resultat de visite : il ne peut plus etre retire.`, 409)
  }
  await queryExecutor(
    `UPDATE recovery_visit_outcome
     SET removed_from_tour = 1, active_in_recovery = 1, return_reason = 'retire_de_la_tournee',
         updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND client_code = ?`,
    [code, client]
  )
  await markRecoveryTourInProgress(queryExecutor, code)
  return loadRecoveryVisitOutcomeRow(queryExecutor, code, client)
}

// Enregistre le resultat REEL d'une visite. Persiste en base (le frontend seul ne suffit
// pas). Fait passer la tournee en IN_PROGRESS. N'ecrit jamais dans `paiements`.
async function recordRecoveryVisitOutcome(queryExecutor, {
  tourneeCode,
  clientCode,
  commercialCode = null,
  ...raw
} = {}) {
  const code = normalizeText(tourneeCode)
  const client = normalizeText(clientCode)
  if (!code || !client) {
    throw makeError('tournee_code et client_code sont requis.', 400)
  }

  const lifecycle = await loadRecoveryTourLifecycle(queryExecutor, code)
  if (!lifecycle) {
    throw makeError(`Aucune tournee de recouvrement validee pour le code ${code}.`, 404)
  }
  assertCommercialMatch(lifecycle, commercialCode)
  if (lifecycle.status === 'COMPLETED') {
    throw makeError(`La tournee ${code} est terminee : les resultats sont figes.`, 409)
  }

  const existing = await loadRecoveryVisitOutcomeRow(queryExecutor, code, client)
  if (!existing) {
    throw makeError(`Le client ${client} n'est pas dans la tournee ${code}.`, 404)
  }
  if (existing.removed_from_tour) {
    throw makeError(`Le client ${client} a ete retire de la tournee ${code}.`, 409)
  }

  const frozenClient = {
    total_balance: existing.frozen_total_balance ?? existing.planned_collection_amount ?? null,
    due_amount: existing.frozen_due_amount ?? null,
    payment_cadence_days: existing.payment_cadence_days ?? null,
    delai_paiement: toFiniteOrNull(raw.delai_paiement)
  }

  const record = normalizeRecoveryOutcomeInput({ ...raw, outcome: raw.outcome ?? raw.visit_outcome }, { frozenClient })
  const effect = computeRecoveryOutcomeEffect(record, frozenClient)

  await queryExecutor(
    `UPDATE recovery_visit_outcome
     SET outcome = ?, amount_paid = ?, remaining_balance = ?, promised_date = ?,
         next_follow_up_date = ?, active_in_recovery = ?, return_reason = ?, note = ?,
         visit_date_actual = ?, recorded_by_commercial = ?, reconciled_at = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE tournee_code = ? AND client_code = ?`,
    [
      effect.outcome,
      effect.amount_paid,
      effect.remaining_balance,
      record.promised_date,
      effect.next_follow_up_date,
      effect.active_in_recovery ? 1 : 0,
      effect.return_reason,
      record.note,
      record.visit_date_actual,
      normalizeText(commercialCode),
      code,
      client
    ]
  )

  await queryExecutor(
    `INSERT INTO recovery_visit_outcome_log
      (tournee_code, client_code, outcome, amount_paid, remaining_balance, recorded_by_commercial, snapshot_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      code,
      client,
      effect.outcome,
      effect.amount_paid,
      effect.remaining_balance,
      normalizeText(commercialCode),
      JSON.stringify({ record, effect, frozen_client: frozenClient })
    ]
  )

  await markRecoveryTourInProgress(queryExecutor, code)

  return {
    outcome: await loadRecoveryVisitOutcomeRow(queryExecutor, code, client),
    lifecycle: await loadRecoveryTourLifecycle(queryExecutor, code)
  }
}

// ---------------------------------------------------------------------------
// Couche d'ajustement pour la generation du prochain plan
// ---------------------------------------------------------------------------

// Pour chaque client, renvoie la somme des encaissements DECLARES en visite qui ne sont pas
// encore reconcilies dans `paiements`, plus le dernier resultat / la prochaine relance /
// la raison de retour pour l'audit et l'affichage.
// Reconciliation partielle : seule la part du montant declare pas encore couverte par les
// `paiements` saisis depuis la visite reste soustraite. Effet de bord opportuniste :
// `reconciled_at` est rempli quand la compta couvre tout le montant declare.
async function loadRecoveryOutcomeAdjustments(queryExecutor, { clientCodes = [], referenceDate = null, strictFinancialReads = false, today = new Date() } = {}) {
  const normalizedCodes = [...new Set(
    (Array.isArray(clientCodes) ? clientCodes : []).map(normalizeText).filter(Boolean)
  )]
  if (normalizedCodes.length === 0) {
    return new Map()
  }

  const reference = normalizeSqlDate(referenceDate) || formatSqlDate(new Date())
  const historical = reference < businessTodayIso(today)
  const placeholders = normalizedCodes.map(() => '?').join(', ')
  const rows = historical ? await loadHistoricalRecoveryOutcomes(queryExecutor, normalizedCodes, reference) : await queryExecutor(
    `SELECT id, tournee_code, client_code, outcome, amount_paid, remaining_balance,
            next_follow_up_date, active_in_recovery, return_reason, visit_date_actual,
            reconciled_at, updated_at
     FROM recovery_visit_outcome
     WHERE removed_from_tour = 0
       AND client_code IN (${placeholders})
     ORDER BY client_code ASC, updated_at ASC, id ASC`,
    normalizedCodes
  )

  const outcomeRows = (Array.isArray(rows) ? rows : []).map(mapOutcomeRow).map((row, index) => ({
    ...row,
    id: Array.isArray(rows) ? rows[index]?.id : null
  })).filter(row => {
    const visitDate = normalizeSqlDate(String(row.visit_date_actual || '').slice(0, 10))
    return visitDate && visitDate <= reference
  })

  // Reconciliation PARTIELLE : les paiements valides saisis en compta depuis la visite
  // (date >= date de visite, <= date de reference) couvrent le montant declare. Seule la part
  // NON couverte reste soustraite du solde vivant ; la ligne est marquee `reconciled_at` quand
  // tout est couvert. Les paiements sont consommes par client, visite la plus ancienne d'abord
  // (lignes deja reconciliees comprises), pour qu'un meme paiement ne couvre pas deux visites.
  const declaredItems = outcomeRows
    .map(row => ({
      row,
      sinceDate: normalizeSqlDate(String(row.visit_date_actual || '').slice(0, 10)),
      declared: Number(row.amount_paid) || 0
    }))
    .filter(item => item.declared > 0 && item.sinceDate)
  const pendingItems = declaredItems.filter(item => !item.row.reconciled_at)
  // Map<row, montant declare encore non couvert par la compta>
  const outstandingByRow = new Map(pendingItems.map(item => [item.row, item.declared]))

  if (pendingItems.length > 0) {
    const candidateCodes = [...new Set(pendingItems.map(item => item.row.client_code))]
    const candidateItems = declaredItems.filter(item => candidateCodes.includes(item.row.client_code))
    const minSince = candidateItems.reduce(
      (min, item) => (item.sinceDate < min ? item.sinceDate : min),
      candidateItems[0].sinceDate
    )
    // Map<client_code, Array<{ date, total }>>
    const paymentsByClient = new Map()
    try {
      const codePlaceholders = candidateCodes.map(() => '?').join(', ')
      const paymentDayRows = await queryExecutor(
        `SELECT TRIM(p.client_code) AS client_code, DATE(p.date) AS pay_date,
                CAST(COALESCE(SUM(GREATEST(0, CAST(COALESCE(p.montant, '0') AS DECIMAL(15,3)) - GREATEST(0, CAST(COALESCE(p.credit, '0') AS DECIMAL(15,3))))), 0) AS DECIMAL(15,3)) AS day_total
         FROM paiements p
         WHERE ${buildValidRecoveryPaymentSqlCondition('p')}
           AND DATE(p.date) >= ?
           AND DATE(p.date) <= ?
           AND TRIM(p.client_code) IN (${codePlaceholders})
         GROUP BY TRIM(p.client_code), DATE(p.date)`,
        [minSince, reference, ...candidateCodes]
      )
      ;(Array.isArray(paymentDayRows) ? paymentDayRows : []).forEach(dayRow => {
        const code = normalizeText(dayRow.client_code)
        if (!code) return
        if (!paymentsByClient.has(code)) paymentsByClient.set(code, [])
        paymentsByClient.get(code).push({
          // DATE() revient en objet Date : normalizeSqlDate le lit directement.
          date: normalizeSqlDate(dayRow.pay_date),
          remaining: Number(dayRow.day_total) || 0
        })
      })
    } catch (error) {
      if (strictFinancialReads) throw error
      // Legacy readers retain their fallback; planning must fail closed.
    }

    const reconciledIds = []
    for (const code of candidateCodes) {
      const days = (paymentsByClient.get(code) || [])
        .filter(entry => entry.date && entry.date <= reference)
        .sort((left, right) => String(left.date).localeCompare(String(right.date)))
      const items = candidateItems
        .filter(item => item.row.client_code === code)
        .sort((left, right) =>
          String(left.sinceDate).localeCompare(String(right.sinceDate)) ||
          (Number(left.row.id) || 0) - (Number(right.row.id) || 0)
        )
      for (const item of items) {
        let uncovered = item.declared
        for (const day of days) {
          if (uncovered <= 0) break
          if (day.date < item.sinceDate || day.remaining <= 0) continue
          const used = Math.min(day.remaining, uncovered)
          day.remaining = round3(day.remaining - used)
          uncovered = round3(uncovered - used)
        }
        if (item.row.reconciled_at) continue
        if (uncovered <= RECONCILIATION_TOLERANCE_TND) {
          item.row.reconciled_at = formatDateTime(new Date())
          outstandingByRow.delete(item.row)
          if (item.row.id != null) reconciledIds.push(item.row.id)
        } else {
          outstandingByRow.set(item.row, uncovered)
        }
      }
    }

    if (!historical && reconciledIds.length > 0) {
      try {
        const idPlaceholders = reconciledIds.map(() => '?').join(', ')
        await queryExecutor(
          `UPDATE recovery_visit_outcome SET reconciled_at = CURRENT_TIMESTAMP WHERE id IN (${idPlaceholders})`,
          reconciledIds
        )
      } catch (error) {
        // best-effort
      }
    }
  }

  const byClient = new Map()
  for (const row of outcomeRows) {
    const key = row.client_code
    const current = byClient.get(key) || {
      declared_unreconciled_amount: 0,
      declared_covered_by_accounting_amount: 0,
      last_outcome: null,
      last_visit_date: null,
      next_follow_up_date: null,
      active_in_recovery: true,
      return_reason: null
    }
    const declared = Number(row.amount_paid) || 0
    if (declared > 0 && !row.reconciled_at) {
      const uncovered = outstandingByRow.has(row) ? outstandingByRow.get(row) : declared
      current.declared_unreconciled_amount = round3(current.declared_unreconciled_amount + uncovered)
      current.declared_covered_by_accounting_amount = round3(
        current.declared_covered_by_accounting_amount + (declared - uncovered)
      )
    }
    // Le dernier resultat connu (les lignes sont triees par updated_at croissant).
    if (row.outcome && row.outcome !== OUTCOME_NOT_RECORDED) {
      current.last_outcome = row.outcome
      current.last_visit_date = normalizeSqlDate(String(row.visit_date_actual || '').slice(0, 10))
      current.next_follow_up_date = row.next_follow_up_date
      current.active_in_recovery = row.active_in_recovery
      current.return_reason = row.return_reason
    }
    byClient.set(key, current)
  }

  return byClient
}

module.exports = {
  RECOVERY_TOUR_STATUSES,
  RECOVERY_VISIT_OUTCOMES,
  OUTCOME_NOT_RECORDED,
  ALL_RECOVERY_OUTCOMES,
  RETURN_REASON_BY_OUTCOME,
  normalizeRecoveryOutcomeInput,
  computeRecoveryOutcomeEffect,
  ensureRecoveryLifecycleTables,
  loadRecoveryTourLifecycle,
  ensureRecoveryTourLifecycleRow,
  seedRecoveryVisitOutcomes,
  loadRecoveryVisitOutcomes,
  loadRecoveryVisitOutcomeRow,
  startRecoveryTour,
  markRecoveryTourInProgress,
  completeRecoveryTour,
  removeRecoveryTourClient,
  recordRecoveryVisitOutcome,
  loadRecoveryOutcomeAdjustments,
  mapLifecycleRow,
  mapOutcomeRow
}
