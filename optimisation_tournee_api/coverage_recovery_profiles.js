// Documents de vente livrés qui génèrent une dette client (le BL est le document réel ;
// la facture est marginale et atypique dans les données observées).
// Les FACTURES ne comptent pas : elles facturent des BL deja comptes (code_commande pointe
// vers le BL) et aucun paiement n'est jamais impute sur une facture (dist_utic1 : 0 sur 96,
// tous les paiements citent un BL). Les ajouter compterait la dette deux fois.
const RECOVERY_CREDIT_DOC_TYPES = Object.freeze(['bl', 'blf'])
const RECOVERY_CREDIT_NOTE_DOC_TYPE = 'avoir'
const RECOVERY_CREDIT_SOURCE = 'entetecommercials.net_a_payer_minus_paiements'
const RECOVERY_PAYMENT_SOURCE = 'paiements.client_code_exact'
const RECOVERY_DEFAULT_GRACE_DAYS = 7
// Un document ouvert d'un seul tenant au-dela de ce montant (TND) est signale "a verifier" :
// il fausse a lui seul le classement (le BL moyen vaut ~200 TND). Signalement uniquement.
const RECOVERY_EXCEPTIONAL_AMOUNT_THRESHOLD = 20000
// Suffixe ajoute par l'ERP aux codes documents, absent de paiements.code_bl.
const RECOVERY_ERP_DOC_CODE_SUFFIX = 'BA12'
const RECOVERY_MIN_DEBT_DAYS = 2
const RECOVERY_MIN_SALE_GAP_DAYS = 2
const RECOVERY_MIN_PAYMENT_GAP_DAYS = 3

// Score de recouvrement (0-100) : DETERMINISTE, regle fixe sur l'ARGENT du et son RETARD.
// Meme client => meme score quel que soit le commercial ou la population affichee.
// Pas de distance, pas de montant prevu, pas de comportement de paiement :
//   score = 70 x part_dette + 30 x part_retard
//   part_dette  = log10(1 + montant_du) / log10(1 + 100 000)   (plafonnee a 1)
//                 => chaque dette x10 rapporte +14 points ; 100 000 DT et plus = 70 points
//   part_retard = min(jours de retard / 90, 1)                  => 90 jours et plus = 30 points
// Une grosse dette passe toujours devant une petite dette au meme retard ; a dette egale,
// le plus en retard passe devant. En cas d'egalite de score, la plus grosse dette d'abord.
const RECOVERY_SCORE_WEIGHTS = Object.freeze({
  debt_amount: 0.7,
  overdue_days: 0.3
})
const RECOVERY_SCORE_DEBT_REFERENCE_DT = 100000
const RECOVERY_SCORE_OVERDUE_REFERENCE_DAYS = 90

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

// Interpolation lineaire sur une table de paliers [[x0,y0],[x1,y1],...] triee par x.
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

// Fenetre de visite de recouvrement : nombre de jours pendant lesquels une visite peut
// "capter" un paiement du client.
const RECOVERY_VISIT_WINDOW_DAYS = 7

// Probabilite (0..1) que le client paie sur la fenetre de visite, estimee depuis SA
// frequence de paiement historique (processus de renouvellement : P ~ fenetre / intervalle
// moyen entre paiements). Repli sur la frequence observee si l'intervalle est inconnu.
// null si l'historique est insuffisant (< 2 paiements) : dans ce cas on ne pondere pas.
function computeRecoveryPaymentLikelihood({
  paymentCount = 0,
  paymentIntervalDays = null,
  paymentsLast90d = null,
  historySpanDays = null
} = {}) {
  const payments = Math.max(0, Math.round(Number(paymentCount) || 0))
  if (payments < 2) return null

  const interval = Number(paymentIntervalDays)
  if (Number.isFinite(interval) && interval > 0) {
    return clamp(RECOVERY_VISIT_WINDOW_DAYS / interval, 0.05, 0.9)
  }

  const span = Number(historySpanDays)
  const recent90 = Number(paymentsLast90d)
  if (Number.isFinite(recent90) && recent90 >= 0 && Number.isFinite(span) && span > 0) {
    const windows = Math.max(1, Math.min(span, 90) / RECOVERY_VISIT_WINDOW_DAYS)
    return clamp(recent90 / windows, 0.05, 0.9)
  }

  if (Number.isFinite(span) && span > 0) {
    const windows = Math.max(1, span / RECOVERY_VISIT_WINDOW_DAYS)
    return clamp(payments / windows, 0.05, 0.9)
  }
  return 0.2
}

// Remboursements REELS de dette : un jour donne, seul ce que le client paie AU-DELA de ce
// qui lui est livre ce jour-la reduit sa dette. Le paiement comptant d'une livraison n'est
// pas un remboursement : le compter faisait passer pour "bon payeur" (un paiement par
// semaine) tout client qui paie ses BL a la livraison sans jamais toucher a son reliquat.
// Backtest dist_demo (6 dates, fenetre 7 j) : ~190 payeurs et ~11 700 TND annonces contre
// 2 a 6 payeurs et 78 a 530 TND reellement rembourses.
const RECOVERY_MIN_REPAYMENT_TND = 1

function computeDebtRepaymentBehavior({ payments = [], documents = [], referenceDate } = {}) {
  const deliveredByDate = new Map()
  documents
    .filter(doc => RECOVERY_CREDIT_DOC_TYPES.includes(doc.doc_type) && doc.doc_date)
    .forEach(doc => {
      const day = String(doc.doc_date)
      deliveredByDate.set(day, (deliveredByDate.get(day) || 0) + Math.max(0, Number(doc.net_a_payer) || 0))
    })
  const paidByDate = new Map()
  payments
    .filter(payment => payment.payment_date && Number(payment.payment_collected) > 0)
    .forEach(payment => {
      const day = String(payment.payment_date)
      paidByDate.set(day, (paidByDate.get(day) || 0) + Number(payment.payment_collected))
    })

  const repayments = [...paidByDate.entries()]
    .map(([day, paid]) => ({ day, amount: roundMoney(paid - (deliveredByDate.get(day) || 0)) }))
    .filter(entry => entry.amount >= RECOVERY_MIN_REPAYMENT_TND)
    .sort((left, right) => left.day.localeCompare(right.day))

  const amounts = repayments.map(entry => entry.amount)
  const intervals = []
  for (let index = 1; index < repayments.length; index += 1) {
    const interval = diffDays(repayments[index - 1].day, repayments[index].day)
    if (interval !== null) intervals.push(interval)
  }
  const recentAmounts = repayments
    .filter(entry => {
      const gap = diffDays(entry.day, referenceDate)
      return gap !== null && gap <= 180
    })
    .map(entry => entry.amount)
  const intervalDays = median(intervals) ?? average(intervals)
  const cadenceDays = Number.isFinite(Number(intervalDays)) && Number(intervalDays) > 0 ? roundScore(Number(intervalDays)) : null
  const lastDate = repayments.length ? repayments[repayments.length - 1].day : null
  const expectedDate = cadenceDays && lastDate ? addRoundedDays(lastDate, cadenceDays) : null
  const daysSinceExpected = diffDays(expectedDate, referenceDate)
  const inWindow = days => repayments.filter(entry => {
    const gap = diffDays(entry.day, referenceDate)
    return gap !== null && gap <= days
  })

  return {
    count: repayments.length,
    usualAmount: roundScore(median(recentAmounts) ?? median(amounts) ?? average(amounts) ?? 0) || null,
    averageAmount: amounts.length ? roundScore(average(amounts)) : null,
    totalAmount: roundMoney(amounts.reduce((sum, value) => sum + value, 0)),
    intervalDays: Number.isFinite(Number(intervalDays)) ? Number(intervalDays) : null,
    cadenceDays,
    lastDate,
    last90dCount: inWindow(90).length,
    paid30d: roundMoney(inWindow(30).reduce((sum, entry) => sum + entry.amount, 0)),
    missedCycles: cadenceDays ? computeRecoveryMissedPaymentCycles({ daysSinceExpectedPayment: daysSinceExpected, paymentCadenceDays: cadenceDays }) : 0
  }
}

// Nombre de cycles de paiement manques : retard sur l'echeance attendue divise par la
// cadence habituelle du client. 0 si la cadence est inconnue ou si le client n'est pas
// en retard.
function computeRecoveryMissedPaymentCycles({ daysSinceExpectedPayment, paymentCadenceDays } = {}) {
  const overdueDays = Number(daysSinceExpectedPayment)
  const cadence = Number(paymentCadenceDays)
  if (!Number.isFinite(overdueDays) || overdueDays <= 0) return 0
  if (!Number.isFinite(cadence) || cadence <= 0) return 0
  return overdueDays / cadence
}

function roundScore(value) {
  return Math.round(Number(value || 0) * 10) / 10
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function firstDefinedSqlDate(...values) {
  for (const value of values) {
    const normalized = normalizeSqlDate(value)
    if (normalized) return normalized
  }
  return null
}

// Impute une file de paiements sur une liste de BL triés par date (du plus ancien au plus
// récent). Imputation exacte d'abord via code_bl, puis FIFO pour le reliquat + les avoirs,
// diminue des remboursements (argent rendu au client, qui ne reduit plus sa dette).
function allocateRecoveryPayments({ invoices = [], payments = [], creditNotesTotal = 0, refundsTotal = 0 }) {
  // L'ERP suffixe le code du document par 'BA12' alors que paiements.code_bl le cite sans
  // (ex. BL '6-BLV 14000098BA12' <- code_bl '6-BLV 14000098') : 12 833 paiements sur 13 195
  // dans dist_utic1, contre 277 egalites exactes. On indexe donc aussi le code sans ce
  // suffixe ; l'egalite exacte reste prioritaire.
  const invoicesByCode = new Map()
  invoices.filter(invoice => invoice.doc_code).forEach(invoice => {
    invoicesByCode.set(String(invoice.doc_code), invoice)
  })
  invoices.filter(invoice => invoice.doc_code).forEach(invoice => {
    const code = String(invoice.doc_code)
    if (code.endsWith(RECOVERY_ERP_DOC_CODE_SUFFIX)) {
      const baseCode = code.slice(0, -RECOVERY_ERP_DOC_CODE_SUFFIX.length)
      if (baseCode && !invoicesByCode.has(baseCode)) invoicesByCode.set(baseCode, invoice)
    }
  })

  payments.forEach(payment => {
    if (!payment.payment_code_bl) return
    const target = invoicesByCode.get(String(payment.payment_code_bl))
    if (!target) return
    // Vente A CREDIT (montant mis en credit, rien d'encaisse) : sa date d'echeance est celle
    // a laquelle le client doit payer ce BL, meme si la ligne n'impute aucun montant. Sans
    // cela, le BL retombait sur le delai par defaut (dist_demo : echeance ERP 17/10 -> 23/10).
    if (Number(payment.payment_credit) > 0 && payment.echeance &&
        (!target.matched_echeance || payment.echeance < target.matched_echeance)) {
      target.matched_echeance = payment.echeance
    }
    if (!(payment.allocatable > 0)) return
    const applied = Math.min(target.remaining, payment.allocatable)
    target.remaining = roundMoney(target.remaining - applied)
    payment.allocatable = roundMoney(payment.allocatable - applied)
    if (applied > 0 && payment.echeance && (!target.matched_echeance || payment.echeance < target.matched_echeance)) {
      target.matched_echeance = payment.echeance
    }
  })

  let fifoPool = Math.max(0, roundMoney(
    payments.reduce((sum, payment) => sum + Math.max(0, payment.allocatable), 0) +
    Math.max(0, Number(creditNotesTotal) || 0) -
    Math.max(0, Number(refundsTotal) || 0)
  ))
  for (const invoice of invoices) {
    if (fifoPool <= 0) break
    const applied = Math.min(invoice.remaining, fifoPool)
    invoice.remaining = roundMoney(invoice.remaining - applied)
    fifoPool = roundMoney(fifoPool - applied)
  }

  return { invoices, unallocatedPool: fifoPool }
}

function parseSqlDate(value) {
  if (!value) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    return new Date(Date.UTC(
      value.getFullYear(),
      value.getMonth(),
      value.getDate()
    ))
  }
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}:\d{2})?$/)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!year || !month || !day) return null
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null
  }
  return parsed
}

function formatSqlDate(value) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null
  return value.toISOString().slice(0, 10)
}

function normalizeSqlDate(value) {
  return formatSqlDate(parseSqlDate(value))
}

function diffDays(dateA, dateB) {
  const first = parseSqlDate(dateA)
  const second = parseSqlDate(dateB)
  if (!first || !second) return null
  return Math.max(0, Math.floor((second.getTime() - first.getTime()) / 86400000))
}

function addRoundedDays(dateValue, days) {
  const baseDate = parseSqlDate(dateValue)
  const numericDays = Number(days)
  if (!baseDate || !Number.isFinite(numericDays)) return null
  baseDate.setUTCDate(baseDate.getUTCDate() + Math.round(numericDays))
  return formatSqlDate(baseDate)
}

function median(values = []) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = values
    .map(value => Number(value))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) {
    return sorted[mid]
  }
  return (sorted[mid - 1] + sorted[mid]) / 2
}

function average(values = []) {
  const numericValues = (Array.isArray(values) ? values : [])
    .map(value => Number(value))
    .filter(Number.isFinite)
  if (numericValues.length === 0) return null
  return numericValues.reduce((sum, value) => sum + value, 0) / numericValues.length
}

function normalizeClientId(value) {
  if (value === null || value === undefined) return null
  const normalized = String(value).trim()
  return normalized || null
}

function normalizeExactClientCode(value) {
  if (value === null || value === undefined) return null
  const normalized = String(value).trim()
  return normalized || null
}

// Sur un BL/BLF, `annule` est un drapeau ('1' = annule). Sur un AVOIR, la meme colonne
// contient la reference du BL retourne (ex. '6-BLMAG VL 19002195') : l'avoir reste valide.
// Sans `typeColumnName`, seul le drapeau est lu (comportement historique).
function buildRecoveryNonCancelledDocumentSqlCondition(columnName = 'e.annule', typeColumnName = null) {
  const flagCondition = `${columnName} IS NULL OR TRIM(${columnName}) = '' OR TRIM(${columnName}) = '0'`
  if (!typeColumnName) return `(${flagCondition})`
  return `(${flagCondition} OR (${typeColumnName} = '${RECOVERY_CREDIT_NOTE_DOC_TYPE}' AND TRIM(${columnName}) <> '1'))`
}

function buildRecoveryPaymentBaseSqlConditions(alias) {
  return [
    `${alias}.deleted_at IS NULL`,
    `${alias}.date IS NOT NULL`,
    `(${alias}.codeAnnulation IS NULL OR TRIM(${alias}.codeAnnulation) = '')`
  ]
}

// Encaissements reels uniquement (montant > 0).
function buildValidRecoveryPaymentSqlCondition(alias = 'p') {
  const [deleted, dated, notCancelled] = buildRecoveryPaymentBaseSqlConditions(alias)
  return [deleted, dated, `CAST(COALESCE(${alias}.montant, '0') AS DECIMAL(15,3)) > 0`, notCancelled].join(' AND ')
}

// Mouvements de paiement pour le calcul du solde : encaissements (montant > 0) ET
// negatifs (montant < 0). L'ERP ecrit un paiement negatif sur l'avoir quand la partie
// deja payee d'un BL retourne est rendue au client : l'ignorer sous-estime la dette.
// Seuls les negatifs rattaches a un avoir sont retenus (cf. loadRecoveryProfiles).
function buildRecoveryPaymentMovementSqlCondition(alias = 'p') {
  const [deleted, dated, notCancelled] = buildRecoveryPaymentBaseSqlConditions(alias)
  return [deleted, dated, `CAST(COALESCE(${alias}.montant, '0') AS DECIMAL(15,3)) <> 0`, notCancelled].join(' AND ')
}

function buildSqlPlaceholders(values = []) {
  return values.map(() => '?').join(', ')
}

function normalizeClientRow(row = {}) {
  return {
    client_id: normalizeClientId(row.client_id ?? row.id),
    client_code: normalizeExactClientCode(row.client_code ?? row.nbr_client ?? row.code),
    plafond_credit: Number(row.plafond_credit ?? row.plafond ?? 0),
    encours_credit: Number(row.encours_credit ?? 0),
    delai_paiement: Number(row.delai_paiement ?? 0),
    nom: row.nom || null,
    adresse: row.adresse || null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    region: row.region || null,
    commercia_zone: row.commercia_zone || null,
    date_jour: row.date_jour || null
  }
}

function estimateLikelyRecoveryAmount({
  encoursCredit,
  avgPaymentAmount,
  maxPaymentAmount,
  totalPaid30d,
  nbPaymentsHist,
  nbDocsCredit
}) {
  const encours = Number(encoursCredit || 0)
  if (encours <= 0) return 0

  const avgPaid = Number(avgPaymentAmount || 0)
  const maxPaid = Number(maxPaymentAmount || 0)
  const paid30d = Number(totalPaid30d || 0)
  const trancheRatio = nbDocsCredit > 0 ? Number(nbPaymentsHist || 0) / nbDocsCredit : 0
  const tendsToPayByTranches = trancheRatio > 1.2

  let estimated = avgPaid

  if (tendsToPayByTranches) {
    estimated = Math.max(avgPaid, paid30d > 0 ? paid30d * 0.6 : 0)
  } else {
    estimated = Math.max(avgPaid * 1.15, maxPaid * 0.5, paid30d > 0 ? paid30d * 0.4 : 0)
  }

  if (estimated <= 0) {
    estimated = Math.min(encours, maxPaid || avgPaid || encours * 0.25)
  }

  return roundScore(clamp(estimated, 0, encours))
}

// Score de priorite de recouvrement, 0-100, DETERMINISTE.
//  - Montant du (35%)       : palier fixe sur la dette echue/reelle en DT.
//  - Retard / cadence (40%) : pire des deux signaux -> jours de retard OU cycles manques.
//  - Comportement de paiement historique (20%) : score 0..1 deja borne.
//  - Signal impaye existant (5%) : 1 si au moins un paiement impaye connu.
// La distance n'entre jamais dans ce score. Le montant prevu aujourd'hui non plus : le
// score et l'estimation d'encaissement sont deux valeurs distinctes.
function computeRecoveryDebtScorePart(dueBalance) {
  const due = Math.max(0, Number(dueBalance) || 0)
  return clamp(Math.log10(1 + due) / Math.log10(1 + RECOVERY_SCORE_DEBT_REFERENCE_DT), 0, 1)
}

function computeRecoveryOverdueScorePart(daysOverdue) {
  const days = Math.max(0, Number(daysOverdue) || 0)
  return clamp(days / RECOVERY_SCORE_OVERDUE_REFERENCE_DAYS, 0, 1)
}

// Les autres champs eventuellement passes (cadence, comportement, impaye, montant prevu)
// sont ignores : seuls le montant du et les jours de retard comptent.
function computeSmartRecoveryScore({ dueBalance, daysOverdue } = {}) {
  const composite =
    (RECOVERY_SCORE_WEIGHTS.debt_amount * computeRecoveryDebtScorePart(dueBalance)) +
    (RECOVERY_SCORE_WEIGHTS.overdue_days * computeRecoveryOverdueScorePart(daysOverdue))
  return roundScore(clamp(composite * 100, 0, 100))
}

// Montant prevu aujourd'hui : base sur le COMPORTEMENT DE PAIEMENT historique du client,
// jamais recopie de la dette. Plafonne toujours au montant du. Renvoie null si l'historique
// est insuffisant.
function estimateExpectedCollectionToday({
  dueBalance,
  usualPaymentAmount,
  averagePaymentAmount,
  paymentCount = 0,
  totalPaid30d = 0,
  paymentCadenceDays = null,
  missedPaymentCycles = 0
} = {}) {
  const due = Math.max(0, Number(dueBalance) || 0)
  const usual = Number(usualPaymentAmount) > 0
    ? Number(usualPaymentAmount)
    : (Number(averagePaymentAmount) > 0 ? Number(averagePaymentAmount) : 0)
  const payments = Math.max(0, Math.round(Number(paymentCount) || 0))

  // Historique insuffisant : au moins 2 jours de paiement distincts, ou 1 paiement recent
  // (30 j) avec un montant habituel connu.
  const hasEnoughHistory = (payments >= 2 && usual > 0) ||
    (payments >= 1 && usual > 0 && Number(totalPaid30d) > 0)
  if (!hasEnoughHistory || due <= 0) {
    return {
      amount: null,
      confidence: 'not_estimable',
      reason: 'insufficient_payment_history'
    }
  }

  // Base = paiement habituel, avec un rattrapage MODESTE si des cycles ont ete manques
  // (ex. paie 100/semaine et 1 semaine de retard => ~135, jamais toute la dette).
  const clampedMissed = clamp(Number(missedPaymentCycles) || 0, 0, 3)
  let estimate = usual * (1 + (0.35 * Math.min(clampedMissed, 2)))

  // Pas de saut au solde complet sur la base d'UN gros versement passe : au backtest
  // (dist_utic1, T0 2026-06-30 / 2026-08-31) cette regle sur-estimait x3.7 a x5.4 parmi les
  // clients qui ont reellement paye, contre x1.0 a x1.6 pour le paiement habituel.

  // Plafond dur : jamais plus que le montant du.
  estimate = clamp(estimate, 0, due)
  estimate = roundScore(estimate)

  let confidence = 'low'
  let reason = 'usual_payment_amount'
  if (payments >= 4 && Number(paymentCadenceDays) > 0) {
    confidence = 'high'
    reason = 'stable_cadence_and_amount'
  } else if (payments >= 2) {
    confidence = 'medium'
    reason = 'recent_payment_pattern'
  }
  if (clampedMissed >= 1) {
    reason = 'usual_payment_amount_with_catch_up'
  }

  return { amount: estimate, confidence, reason }
}

// Couche d'ajustement : retire du solde vivant les encaissements DECLARES lors d'une visite
// de recouvrement qui ne sont PAS encore reconcilies dans `paiements`. Une fois que la
// comptabilite saisit le vrai paiement, `loadRecoveryOutcomeAdjustments` marque la ligne
// `reconciled_at` et le montant n'est plus soustrait (aucun double comptage).
// Le paiement n'est JAMAIS deduit de la validation, de la cloture ou de l'estimation :
// uniquement d'un resultat de visite explicitement enregistre avec un montant reel.
function applyRecoveryOutcomeAdjustmentsToProfiles(profiles = [], outcomeAdjustmentsByClientCode = null) {
  if (!(outcomeAdjustmentsByClientCode instanceof Map) || outcomeAdjustmentsByClientCode.size === 0) {
    return Array.isArray(profiles) ? profiles : []
  }

  ;(Array.isArray(profiles) ? profiles : []).forEach(profile => {
    const clientCode = normalizeExactClientCode(profile?.client_code)
    if (!clientCode) return
    const adjustment = outcomeAdjustmentsByClientCode.get(clientCode)
    if (!adjustment) return

    // Historique / audit : toujours expose, meme sans montant a soustraire.
    profile.recovery = profile.recovery || {}
    profile.recovery.previous_outcome = adjustment.last_outcome || null
    profile.recovery.previous_visit_date = adjustment.last_visit_date || null
    profile.recovery.previous_next_follow_up_date = adjustment.next_follow_up_date || null
    profile.recovery.previous_return_reason = adjustment.return_reason || null
    profile.recovery.previous_active_in_recovery = adjustment.active_in_recovery === undefined
      ? null
      : Boolean(adjustment.active_in_recovery)

    // Date de prochaine visite/relance fixee lors de la derniere visite : le client est mis
    // EN ATTENTE jusqu'a cette date (il ne revient au plan qu'a partir de la), sauf s'il est
    // deja sorti du recouvrement (solde regle). Elle devient aussi la date de paiement
    // attendue pour toute la logique de periode en aval.
    const holdDate = normalizeSqlDate(adjustment.next_follow_up_date)
    if (holdDate && adjustment.active_in_recovery !== false) {
      profile.recovery.next_follow_up_hold_date = holdDate
      profile.payment_behavior = profile.payment_behavior || {}
      profile.payment_behavior.expected_next_payment_date = holdDate
      profile.payment_behavior.expected_next_payment_date_source = 'recovery_follow_up'
    }

    const declared = Math.max(0, Number(adjustment.declared_unreconciled_amount) || 0)
    profile.recovery.outcome_adjusted_amount = declared
    if (declared <= 0) return

    const oldTotal = Math.max(0, Number(profile.credit?.total_balance) || 0)
    if (oldTotal <= 0) return

    const newTotal = roundMoney(Math.max(0, oldTotal - declared))
    const scale = oldTotal > 0 ? newTotal / oldTotal : 0
    const oldDue = Math.max(0, Number(profile.credit?.due_amount) || 0)
    const newDue = roundMoney(clamp(oldDue - declared, 0, newTotal))

    profile.credit.total_balance = newTotal
    profile.credit.total_credit_balance = newTotal
    profile.credit.due_amount = newDue
    profile.credit.due_credit_balance = newDue
    profile.credit.age_bucket_0_30 = roundMoney((Number(profile.credit.age_bucket_0_30) || 0) * scale)
    profile.credit.age_bucket_31_60 = roundMoney((Number(profile.credit.age_bucket_31_60) || 0) * scale)
    profile.credit.age_bucket_61_90 = roundMoney((Number(profile.credit.age_bucket_61_90) || 0) * scale)
    profile.credit.age_bucket_90_plus = roundMoney((Number(profile.credit.age_bucket_90_plus) || 0) * scale)

    profile.legacy = profile.legacy || {}
    profile.legacy.effective_due_balance = roundMoney(newDue > 0 ? newDue : newTotal)
    profile.legacy.severe_overdue_balance = roundMoney((Number(profile.legacy.severe_overdue_balance) || 0) * scale)
    if (newTotal <= 0) {
      profile.legacy.is_due_today = 0
    }

    // Recale l'estimation d'encaissement du jour et le reliquat apres paiement estime sur
    // le solde ajuste (jamais au-dessus du nouveau solde).
    const estimatedToday = profile.recovery.expected_collection_today
    if (estimatedToday !== null && estimatedToday !== undefined && Number.isFinite(Number(estimatedToday))) {
      const cappedToday = roundScore(clamp(Number(estimatedToday), 0, newTotal))
      profile.recovery.expected_collection_today = cappedToday
      profile.recovery.expected_collection_amount = cappedToday
      profile.recovery.remaining_balance_after_expected_payment = roundMoney(Math.max(0, newTotal - cappedToday))
      profile.legacy.likely_recovery_amount = cappedToday
      const likelihood = Number(profile.recovery.payment_likelihood)
      if (Number.isFinite(likelihood) && likelihood > 0) {
        profile.recovery.expected_collection_probability_weighted = roundScore(cappedToday * likelihood)
      }
    } else {
      profile.recovery.remaining_balance_after_expected_payment = newTotal
    }
  })

  return profiles
}

function buildDefaultProfile(clientRow = {}) {
  return {
    client_id: clientRow.client_id,
    client_code: clientRow.client_code,
    credit: {
      total_balance: null,
      // Alias explicites demandes par le metier (memes valeurs que total_balance / due_amount).
      total_credit_balance: null,
      due_amount: null,
      due_credit_balance: null,
      oldest_credit_date: null,
      last_credit_date: null,
      days_past_due: null,
      age_bucket_0_30: null,
      age_bucket_31_60: null,
      age_bucket_61_90: null,
      age_bucket_90_plus: null,
      // Plus gros montant ouvert : son montant restant et son retard propre (days_past_due
      // est le retard du document le plus ANCIEN, parfois un petit reliquat), plus un
      // signalement des montants exceptionnels a verifier.
      main_balance_amount: null,
      main_balance_days_past_due: null,
      has_exceptional_amount: false,
      // Montant paye en trop (credit en faveur du client), 0 sinon.
      client_credit_balance: null
    },
    payment_behavior: {
      last_payment_date: null,
      average_payment_amount: null,
      median_payment_amount: null,
      // Paiement habituel = mediane des paiements recents, moyenne en repli.
      usual_payment_amount: null,
      maximum_payment_amount: null,
      total_paid_history: null,
      payment_count: null,
      average_payment_interval_days: null,
      median_payment_interval_days: null,
      payment_cadence_days: null,
      payment_cadence_available: false,
      missed_payment_cycles: null,
      // Echeance du plus vieux BL impaye (date document + delai), distincte de la cadence.
      invoice_due_date: null,
      // Date de prochain paiement deduite de la cadence (uniquement si cadence connue).
      cadence_expected_payment_date: null,
      expected_next_payment_date: null,
      expected_next_payment_date_source: null,
      days_since_expected_payment: null,
      payment_behavior_score: null
    },
    recovery: {
      expected_collection_amount: null,
      // Montant realiste attendu lors de la visite du jour (base comportement, jamais dette).
      expected_collection_today: null,
      expected_collection_confidence: 'not_estimable',
      expected_collection_reason: 'insufficient_payment_history',
      remaining_balance_after_expected_payment: null,
      // Probabilite que le client paie sur la fenetre de visite (null si historique court).
      payment_likelihood: null,
      // Montant attendu pondere par cette probabilite : sert aux totaux de plan.
      expected_collection_probability_weighted: null,
      collection_priority_score: null
    },
    sources: {
      credit: null,
      payments: null
    },
    diagnostics: {
      historical_code_status: clientRow.client_code ? 'matched' : 'missing_client_code',
      skipped_credit_rows: 0,
      skipped_payment_rows: 0,
      payment_query_failed: false,
      payment_history_start: null,
      // Documents anterieurs au debut de l'historique des paiements, ignores.
      excluded_before_history_docs: 0,
      excluded_before_history_amount: 0
    },
    legacy: {
      plafond_credit: Number(clientRow.plafond_credit || 0),
      encours_reference: Number(clientRow.encours_credit || 0),
      delai_paiement: Math.max(0, Math.round(Number(clientRow.delai_paiement || 0))),
      effective_due_balance: null,
      nb_docs_credit: null,
      avg_credit_amount: null,
      max_credit_amount: null,
      severe_overdue_balance: null,
      overdue_weighted_ratio: null,
      severe_overdue_ratio: null,
      days_since_oldest_debt: null,
      earliest_due_date: null,
      dominant_commercial_code: null,
      has_impaye: 0,
      last_sale_date: null,
      days_since_last_sale: null,
      days_since_last_payment: null,
      total_paid_30d: null,
      nb_payment_refs: null,
      nb_payments_90d: null,
      likely_recovery_amount: null,
      is_due_today: null,
      days_to_due: null
    }
  }
}

function hasFiniteRecoveryNumber(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
}

function compareRecoveryProfileEntries(leftEntry, rightEntry) {
  const leftProfile = leftEntry?.profile || leftEntry || {}
  const rightProfile = rightEntry?.profile || rightEntry || {}

  const leftCode = normalizeExactClientCode(leftProfile.client_code) || ''
  const rightCode = normalizeExactClientCode(rightProfile.client_code) || ''
  const byCode = leftCode.localeCompare(rightCode)
  if (byCode !== 0) return byCode

  const leftId = normalizeClientId(leftProfile.client_id) || ''
  const rightId = normalizeClientId(rightProfile.client_id) || ''
  const byId = leftId.localeCompare(rightId)
  if (byId !== 0) return byId

  const leftReason = leftEntry?.reason || ''
  const rightReason = rightEntry?.reason || ''
  const byReason = leftReason.localeCompare(rightReason)
  if (byReason !== 0) return byReason

  const leftExpected = String(leftProfile?.payment_behavior?.expected_next_payment_date || '')
  const rightExpected = String(rightProfile?.payment_behavior?.expected_next_payment_date || '')
  const byExpected = leftExpected.localeCompare(rightExpected)
  if (byExpected !== 0) return byExpected

  const leftDue = Number(leftProfile?.credit?.due_amount || 0)
  const rightDue = Number(rightProfile?.credit?.due_amount || 0)
  if (leftDue !== rightDue) return leftDue - rightDue

  const leftBalance = Number(leftProfile?.credit?.total_balance || 0)
  const rightBalance = Number(rightProfile?.credit?.total_balance || 0)
  if (leftBalance !== rightBalance) return leftBalance - rightBalance

  return 0
}

function isRecoveryProfileRecoverable(profile = {}, strictMode = true) {
  const dueAmount = Number(profile.credit?.due_amount || 0)
  const effectiveDueBalance = Number(profile.legacy?.effective_due_balance || 0)
  const daysSinceOldestDebt = profile.legacy?.days_since_oldest_debt
  const graceDays = Math.max(2, Number(profile.legacy?.delai_paiement || 0))
  const daysSinceLastSale = profile.legacy?.days_since_last_sale
  const daysSinceLastPayment = profile.legacy?.days_since_last_payment
  const daysToDue = Number(profile.legacy?.days_to_due || 0)
  const isDueToday = Number(profile.legacy?.is_due_today || 0) === 1
  const severeOverdueBalance = Number(profile.legacy?.severe_overdue_balance || 0)
  const plafondCredit = Number(profile.legacy?.plafond_credit || 0)
  const selectedDueBalance = strictMode ? dueAmount : effectiveDueBalance

  if (selectedDueBalance <= 0) {
    return false
  }

  if (strictMode) {
    if (daysSinceOldestDebt != null && daysSinceOldestDebt < RECOVERY_MIN_DEBT_DAYS) {
      return false
    }

    if (daysSinceOldestDebt != null && daysSinceOldestDebt < graceDays) {
      return false
    }

    if (daysSinceLastSale != null && daysSinceLastSale < Math.max(RECOVERY_MIN_SALE_GAP_DAYS, Math.min(graceDays, 7))) {
      return false
    }

    if (daysSinceLastPayment != null && daysSinceLastPayment < RECOVERY_MIN_PAYMENT_GAP_DAYS) {
      return false
    }

    return dueAmount > 0
  }

  const urgentExposure = selectedDueBalance >= Math.max(150, plafondCredit * 0.35)
  const canVisitToday = isDueToday || severeOverdueBalance > 0 || urgentExposure

  if (!canVisitToday) {
    return false
  }

  if (daysSinceLastPayment != null && daysSinceLastPayment < 1) {
    return false
  }

  if (daysSinceLastSale != null && daysSinceLastSale < 1) {
    return false
  }

  return daysToDue >= 0
}

function classifyRecoveryProfilesForPeriod({
  profiles = [],
  startDate,
  endDate
} = {}) {
  const normalizedStartDate = formatSqlDate(parseSqlDate(startDate))
  const normalizedEndDate = formatSqlDate(parseSqlDate(endDate))

  if (!normalizedStartDate || !normalizedEndDate) {
    throw new Error('classifyRecoveryProfilesForPeriod requires valid startDate and endDate.')
  }
  if (normalizedStartDate > normalizedEndDate) {
    throw new Error('classifyRecoveryProfilesForPeriod requires startDate to be on or before endDate.')
  }

  const reasonCounts = Object.create(null)
  const eligibleEntries = []
  const excludedEntries = []

  function registerDecision(bucket, profile, reason) {
    reasonCounts[reason] = (reasonCounts[reason] || 0) + 1
    bucket.push({ profile, reason })
  }

  ;(Array.isArray(profiles) ? profiles : []).forEach(profile => {
    const historicalCodeStatus = profile?.diagnostics?.historical_code_status
    const clientId = normalizeClientId(profile?.client_id)
    const clientCode = normalizeExactClientCode(profile?.client_code)
    const hasExactIdentity = Boolean(clientId && clientCode) &&
      historicalCodeStatus !== 'missing_client_code' &&
      historicalCodeStatus !== 'ambiguous_exact_code'

    if (!hasExactIdentity) {
      registerDecision(excludedEntries, profile, 'missing_exact_identity')
      return
    }

    // Mise en attente : une date de prochaine visite fixee lors d'une visite precedente
    // (« je repasse le … ») retire le client du plan jusqu'a cette date, puis le fait
    // revenir des que la date est atteinte.
    const holdUntil = formatSqlDate(parseSqlDate(profile?.recovery?.next_follow_up_hold_date))
    if (holdUntil && holdUntil > normalizedEndDate) {
      registerDecision(excludedEntries, profile, 'held_until_follow_up_date')
      return
    }

    const rawTotalBalance = profile?.credit?.total_balance
    const rawDueAmount = profile?.credit?.due_amount
    const rawExpectedPaymentDate = profile?.payment_behavior?.expected_next_payment_date
    const hasTotalBalance = hasFiniteRecoveryNumber(rawTotalBalance)
    const hasDueAmount = hasFiniteRecoveryNumber(rawDueAmount)
    const hasExpectedPaymentDate = rawExpectedPaymentDate !== null &&
      rawExpectedPaymentDate !== undefined &&
      String(rawExpectedPaymentDate).trim() !== ''

    if (!hasTotalBalance || (!hasDueAmount && !hasExpectedPaymentDate)) {
      registerDecision(excludedEntries, profile, 'missing_recovery_data')
      return
    }

    const totalBalance = Number(rawTotalBalance)
    if (!(totalBalance > 0)) {
      registerDecision(excludedEntries, profile, 'non_positive_total_balance')
      return
    }

    // La date de relance fixee est atteinte (<= fin de periode) : le client revient au plan
    // tant qu'il garde un solde, quelle que soit la part echue.
    if (holdUntil && holdUntil <= normalizedEndDate) {
      registerDecision(eligibleEntries, profile, 'follow_up_visit_due')
      return
    }

    const dueAmount = hasDueAmount ? Number(rawDueAmount) : 0
    if (dueAmount > 0) {
      registerDecision(eligibleEntries, profile, 'positive_due_amount')
      return
    }

    const relaxedRecoverable = isRecoveryProfileRecoverable(profile, false)

    const normalizedExpectedPaymentDate = formatSqlDate(parseSqlDate(rawExpectedPaymentDate))
    if (!normalizedExpectedPaymentDate) {
      if (relaxedRecoverable) {
        registerDecision(eligibleEntries, profile, 'positive_total_balance_relaxed')
        return
      }
      registerDecision(excludedEntries, profile, 'missing_recovery_data')
      return
    }

    if (normalizedExpectedPaymentDate < normalizedStartDate) {
      registerDecision(eligibleEntries, profile, 'expected_payment_overdue')
      return
    }

    if (normalizedExpectedPaymentDate <= normalizedEndDate) {
      registerDecision(eligibleEntries, profile, 'expected_payment_in_period')
      return
    }

    if (relaxedRecoverable) {
      registerDecision(eligibleEntries, profile, 'positive_total_balance_relaxed')
      return
    }

    registerDecision(excludedEntries, profile, 'payment_due_after_period')
  })

  eligibleEntries.sort(compareRecoveryProfileEntries)
  excludedEntries.sort(compareRecoveryProfileEntries)

  return {
    eligibleProfiles: eligibleEntries.map(entry => entry.profile),
    excludedProfiles: excludedEntries.map(entry => ({
      client_id: normalizeClientId(entry.profile?.client_id),
      client_code: normalizeExactClientCode(entry.profile?.client_code),
      reason: entry.reason,
      profile: entry.profile
    })),
    reasonCounts,
    eligibleCount: eligibleEntries.length,
    excludedCount: excludedEntries.length,
    totalCount: eligibleEntries.length + excludedEntries.length
  }
}

// Debut de l'historique des paiements COMPLET en base. Un export partiel peut contenir des
// BL bien plus anciens que le premier paiement (dist_demo : BL depuis 2023, paiements
// depuis 12/2025), et les premiers jours importes peuvent etre incomplets (dist_demo : du
// 1er au 12/12/2025, 25 a 83 % des BL ont un paiement, puis ~100 % chaque jour). Les BL de
// cette periode apparaitraient comme des dettes alors qu'on ne sait pas s'ils ont ete
// regles : le recouvrement ne retient donc que les documents a partir de cette date.
// RECOVERY_HISTORY_START=AAAA-MM-JJ force une date, RECOVERY_HISTORY_START=none desactive.
// Le calcul parcourt les tables (~1 s sur dist_demo) : resultat garde 10 min par source de
// donnees (cle = la fonction queryRows, que le serveur garde stable). Une absence de
// resultat n'est jamais mise en cache.
const PAYMENT_HISTORY_START_TTL_MS = 10 * 60 * 1000
const paymentHistoryStartCache = new WeakMap()
const PAYMENT_HISTORY_WINDOW_DAYS = 7
const PAYMENT_HISTORY_WARMUP_DAYS = 60
const PAYMENT_HISTORY_WINDOW_RATIO = 0.98
const PAYMENT_HISTORY_DAY_RATIO = 0.95

// Premier jour a partir duquel les paiements couvrent les livraisons a leur niveau HABITUEL
// (couverture d'apres les 60 premiers jours) : ce jour-la >= 95 % et les 7 jours suivants
// >= 98 % de ce niveau. Relatif, pour ne pas confondre une base ou les clients achetent
// beaucoup a credit (couverture habituelle 70 %) avec un import incomplet.
// days : [{ day: 'AAAA-MM-JJ', delivered, paid }] tries par date, depuis le 1er paiement.
function detectCompletePaymentHistoryStart(days = []) {
  const rows = (Array.isArray(days) ? days : [])
    .map(row => ({ day: normalizeSqlDate(row?.day), delivered: Number(row?.delivered) || 0, paid: Number(row?.paid) || 0 }))
    .filter(row => row.day)
    .sort((left, right) => left.day.localeCompare(right.day))
  if (!rows.length) return null
  const steadyRows = rows.length > PAYMENT_HISTORY_WARMUP_DAYS + 30 ? rows.slice(PAYMENT_HISTORY_WARMUP_DAYS) : rows
  const steadyDelivered = steadyRows.reduce((sum, row) => sum + row.delivered, 0)
  const steadyCoverage = steadyDelivered > 0 ? steadyRows.reduce((sum, row) => sum + row.paid, 0) / steadyDelivered : 0
  if (!(steadyCoverage > 0)) return rows[0].day
  for (let index = 0; index < rows.length; index += 1) {
    const day = rows[index]
    const dayCoverage = day.delivered > 0 ? day.paid / day.delivered : 1
    if (dayCoverage < steadyCoverage * PAYMENT_HISTORY_DAY_RATIO) continue
    const window = rows.slice(index, index + PAYMENT_HISTORY_WINDOW_DAYS)
    const delivered = window.reduce((sum, row) => sum + row.delivered, 0)
    const coverage = delivered > 0 ? window.reduce((sum, row) => sum + row.paid, 0) / delivered : 1
    if (coverage >= steadyCoverage * PAYMENT_HISTORY_WINDOW_RATIO) return day.day
  }
  return rows[0].day
}

async function resolveRecoveryPaymentHistoryStart(queryRows, connection = null, { now = Date.now() } = {}) {
  const override = String(process.env.RECOVERY_HISTORY_START || '').trim()
  if (override.toLowerCase() === 'none') return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(override)) return override
  const cached = paymentHistoryStartCache.get(queryRows)
  if (cached && now - cached.at < PAYMENT_HISTORY_START_TTL_MS) {
    return cached.value
  }
  // Livraisons (BL/BLF) et encaissements par jour, depuis le premier paiement connu.
  const rows = await queryRows(`
    SELECT DATE_FORMAT(daily_flow.day, '%Y-%m-%d') AS day,
           SUM(daily_flow.delivered) AS delivered,
           SUM(daily_flow.paid) AS paid
    FROM (
      SELECT history_doc.effective_doc_date AS day,
             CAST(COALESCE(history_doc.net_a_payer, '0') AS DECIMAL(15,3)) AS delivered,
             0 AS paid
      FROM entetecommercials AS history_doc
      WHERE history_doc.deleted_at IS NULL
        AND history_doc.type_norm IN (${RECOVERY_CREDIT_DOC_TYPES.map(type => `'${type}'`).join(', ')})
        AND ${buildRecoveryNonCancelledDocumentSqlCondition('history_doc.annule', 'history_doc.type_norm')}
        AND history_doc.net_a_payer > 0
      UNION ALL
      SELECT history_payment.date AS day, 0 AS delivered,
             CAST(COALESCE(history_payment.montant, '0') AS DECIMAL(15,3)) AS paid
      FROM paiements AS history_payment
      WHERE ${buildValidRecoveryPaymentSqlCondition('history_payment')}
    ) AS daily_flow
    WHERE daily_flow.day >= (
      SELECT MIN(first_payment.date) FROM paiements AS first_payment
      WHERE ${buildValidRecoveryPaymentSqlCondition('first_payment')}
    )
    GROUP BY daily_flow.day
    ORDER BY daily_flow.day
  `, [], connection)
  const value = detectCompletePaymentHistoryStart(rows) || null
  if (value) paymentHistoryStartCache.set(queryRows, { value, at: now })
  else paymentHistoryStartCache.delete(queryRows)
  return value
}

// Resume expose aux ecrans : date de debut de l'historique des paiements et documents
// anterieurs ignores (pour l'avertissement affiche au responsable).
function summarizeRecoveryHistoryCoverage(profiles = []) {
  let start = null
  let excludedDocs = 0
  let excludedAmount = 0
  let excludedClients = 0
  ;(Array.isArray(profiles) ? profiles : []).forEach(profile => {
    const diagnostics = profile?.diagnostics || {}
    if (diagnostics.payment_history_start) start = diagnostics.payment_history_start
    const docs = Number(diagnostics.excluded_before_history_docs) || 0
    excludedDocs += docs
    excludedAmount += Number(diagnostics.excluded_before_history_amount) || 0
    if (docs > 0) excludedClients += 1
  })
  return {
    payment_history_start: start,
    excluded_docs: excludedDocs,
    excluded_amount: roundMoney(excludedAmount),
    excluded_clients: excludedClients
  }
}

async function loadRecoveryProfiles({
  clientIds = [],
  referenceDate,
  connection = null,
  queryRows,
  clientRows = null,
  outcomeAdjustmentsByClientCode = null,
  // undefined : resolu depuis la table paiements ; null : aucun filtre.
  paymentHistoryStart,
  logger = console
}) {
  if (typeof queryRows !== 'function') {
    throw new Error('loadRecoveryProfiles requires a queryRows function.')
  }

  const normalizedClientIds = [...new Set(
    (Array.isArray(clientIds) ? clientIds : [])
      .map(normalizeClientId)
      .filter(Boolean)
  )]

  if (normalizedClientIds.length === 0) {
    return []
  }

  let baseClients = Array.isArray(clientRows) && clientRows.length > 0
    ? clientRows.map(normalizeClientRow)
    : []

  if (baseClients.length === 0) {
    const idPlaceholders = buildSqlPlaceholders(normalizedClientIds)
    const fetchedClients = await queryRows(`
      SELECT
        c.id AS client_id,
        c.code AS client_code,
        CAST(COALESCE(c.plafond_credit, '0') AS DECIMAL(15,3)) AS plafond_credit,
        CAST(COALESCE(c.encours_actuelement, '0') AS DECIMAL(15,3)) AS encours_credit,
        CAST(COALESCE(c.delai_paiement, '0') AS DECIMAL(15,3)) AS delai_paiement,
        c.nom,
        c.adresse_facturation AS adresse,
        c.latitude,
        c.longitude,
        c.region
      FROM clients c
      WHERE c.deleted_at IS NULL
        AND c.isactif = '1'
        AND c.id IN (${idPlaceholders})
    `, normalizedClientIds, connection)
    baseClients = fetchedClients.map(normalizeClientRow)
  }

  const clientOrder = new Map(normalizedClientIds.map((clientId, index) => [clientId, index]))
  const clientsById = new Map()
  const clientIdsByCode = new Map()

  baseClients.forEach(clientRow => {
    if (!clientRow.client_id || !clientOrder.has(clientRow.client_id)) return
    clientsById.set(clientRow.client_id, clientRow)
    const exactCode = clientRow.client_code
    if (!exactCode) return
    if (!clientIdsByCode.has(exactCode)) {
      clientIdsByCode.set(exactCode, [])
    }
    clientIdsByCode.get(exactCode).push(clientRow.client_id)
  })

  const exactClientCodes = [...new Set(
    [...clientsById.values()]
      .map(clientRow => clientRow.client_code)
      .filter(Boolean)
  )]

  const ambiguousClientCodes = new Set(
    [...clientIdsByCode.entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([clientCode]) => clientCode)
  )

  const profilesById = new Map(
    [...clientsById.values()].map(clientRow => {
      const profile = buildDefaultProfile(clientRow)
      if (ambiguousClientCodes.has(clientRow.client_code)) {
        profile.diagnostics.historical_code_status = 'ambiguous_exact_code'
      }
      return [clientRow.client_id, profile]
    })
  )

  if (exactClientCodes.length === 0) {
    return normalizedClientIds
      .map(clientId => profilesById.get(clientId))
      .filter(Boolean)
  }

  let historyStart = paymentHistoryStart === undefined ? null : normalizeSqlDate(paymentHistoryStart)
  if (paymentHistoryStart === undefined) {
    try {
      historyStart = await resolveRecoveryPaymentHistoryStart(queryRows, connection)
    } catch (error) {
      historyStart = null
      if (logger && typeof logger.warn === 'function') {
        logger.warn('Debut de l\'historique des paiements introuvable, aucun document ignore:', error.message)
      }
    }
  }
  profilesById.forEach(profile => {
    profile.diagnostics.payment_history_start = historyStart
  })

  const codePlaceholders = buildSqlPlaceholders(exactClientCodes)
  const nonCancelledDocumentCondition = buildRecoveryNonCancelledDocumentSqlCondition('e.annule', 'e.type_norm')

  const docTypePlaceholders = [...RECOVERY_CREDIT_DOC_TYPES, RECOVERY_CREDIT_NOTE_DOC_TYPE]
    .map(() => '?')
    .join(', ')

  // Documents livrés (BL/BLF = dette) + avoirs (= crédit client). On prend net_a_payer
  // (montant TTC du document), jamais e.solde qui n'est pas maintenu dans les donnees.
  // doc_date : la date du document. Certains documents ont une `date` invalide
  // (ex. '0000-00-00', '2025-02-29', partie date manquante) que MySQL renvoie NULL :
  // on retombe alors sur DATE(e.created_at) pour ne pas perdre une dette reelle
  // (ces montants deviennent simplement "tres en retard").
  // doc_type/doc_date/client_code_trimmed lisent les colonnes generees STORED
  // (migration 005) au lieu de re-evaluer TRIM()/DATE()/LOWER() a la volee : la
  // requete etait auparavant un scan complet de la table (colonnes indexables
  // enveloppees dans des fonctions -> l'optimiseur ne peut pas utiliser l'index
  // sur client_code). effective_doc_date reproduit exactement l'ancien
  // COALESCE(NULLIF(DATE(date),'0000-00-00'), DATE(created_at)).
  const documentRows = await queryRows(`
    SELECT
      e.client_code,
      e.code AS doc_code,
      e.type_norm AS doc_type,
      e.doc_date AS doc_date,
      DATE(e.created_at) AS doc_created_date,
      COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) AS doc_commercial_code,
      CAST(COALESCE(e.net_a_payer, '0') AS DECIMAL(15,3)) AS doc_net_a_payer
    FROM entetecommercials e
    WHERE e.deleted_at IS NULL
      AND e.type_norm IN (${docTypePlaceholders})
      AND ${nonCancelledDocumentCondition}
      AND e.effective_doc_date <= ?
      AND e.client_code_trimmed IN (${codePlaceholders})
  `, [...RECOVERY_CREDIT_DOC_TYPES, RECOVERY_CREDIT_NOTE_DOC_TYPE, referenceDate, ...exactClientCodes], connection)

  let paymentRows = []
  let paymentQueryFailed = false

  try {
    // client_code_trimmed lit la colonne generee STORED (migration 005) : p.date
    // est deja de type DATE (pas de conversion a refaire), seul TRIM(client_code)
    // empechait l'usage de l'index -- la requete etait un scan complet.
    paymentRows = await queryRows(`
      SELECT
        p.id AS payment_id,
        p.client_code,
        p.date AS payment_date,
        CAST(COALESCE(p.montant, '0') AS DECIMAL(15,3)) AS payment_montant,
        CAST(COALESCE(p.credit, '0') AS DECIMAL(15,3)) AS payment_credit,
        NULLIF(TRIM(p.code_bl), '') AS payment_code_bl,
        DATE(p.date_echeance_credit) AS echeance_credit,
        DATE(p.date_echeance_traite) AS echeance_traite,
        DATE(p.date_echeance_cheque) AS echeance_cheque,
        p.codeAnnulation,
        p.recouvrement,
        p.impaye
      FROM paiements p
      WHERE ${buildRecoveryPaymentMovementSqlCondition('p')}
        AND p.date <= ?
        AND p.client_code_trimmed IN (${codePlaceholders})
    `, [referenceDate, ...exactClientCodes], connection)
  } catch (error) {
    paymentQueryFailed = true
    if (logger && typeof logger.error === 'function') {
      logger.error('Impossible de lire les paiements pour le recouvrement:', error.message)
    }
  }

  const documentsByClientId = new Map()
  const paymentsByClientId = new Map()

  function attachHistoricalRow(targetMap, clientCode, payload, skippedField) {
    const exactCode = normalizeExactClientCode(clientCode)
    if (!exactCode) return
    const matchedClientIds = clientIdsByCode.get(exactCode) || []

    if (matchedClientIds.length !== 1) {
      matchedClientIds.forEach(clientId => {
        const profile = profilesById.get(clientId)
        if (profile) {
          profile.diagnostics[skippedField] += 1
        }
      })
      return
    }

    const clientId = matchedClientIds[0]
    if (!targetMap.has(clientId)) {
      targetMap.set(clientId, [])
    }
    targetMap.get(clientId).push(payload)
  }

  ;(documentRows || []).forEach(row => {
    const netAPayer = Number(row.doc_net_a_payer || 0)
    // Date reelle si valide, sinon date de creation (document a `date` corrompue).
    const parsedDocDate = normalizeSqlDate(row.doc_date)
    const docDate = parsedDocDate || normalizeSqlDate(row.doc_created_date)
    if (historyStart && docDate && String(docDate) < historyStart) {
      const exactCode = normalizeExactClientCode(row.client_code)
      const matchedClientIds = (exactCode && clientIdsByCode.get(exactCode)) || []
      if (matchedClientIds.length === 1) {
        const profile = profilesById.get(matchedClientIds[0])
        if (profile) {
          profile.diagnostics.excluded_before_history_docs += 1
          profile.diagnostics.excluded_before_history_amount = roundMoney(
            profile.diagnostics.excluded_before_history_amount + (Number.isFinite(netAPayer) ? netAPayer : 0)
          )
        }
      }
      return
    }
    attachHistoricalRow(
      documentsByClientId,
      row.client_code,
      {
        doc_code: row.doc_code != null && String(row.doc_code).trim() !== '' ? String(row.doc_code).trim() : null,
        doc_type: String(row.doc_type || '').trim().toLowerCase(),
        doc_date: docDate,
        doc_date_source: parsedDocDate ? 'document_date' : (docDate ? 'created_at_fallback' : null),
        doc_commercial_code: row.doc_commercial_code ? String(row.doc_commercial_code).trim() : null,
        net_a_payer: Number.isFinite(netAPayer) ? netAPayer : 0
      },
      'skipped_credit_rows'
    )
  })

  ;(paymentRows || []).forEach(row => {
    const montant = Number(row.payment_montant ?? row.payment_amount ?? 0)
    const creditPart = Math.max(0, Number(row.payment_credit || 0))
    const safeMontant = Number.isFinite(montant) ? montant : 0
    attachHistoricalRow(
      paymentsByClientId,
      row.client_code,
      {
        payment_id: normalizeClientId(row.payment_id),
        payment_date: normalizeSqlDate(row.payment_date),
        payment_montant: safeMontant,
        payment_credit: creditPart,
        payment_collected: Math.max(0, roundMoney(safeMontant - creditPart)),
        payment_refunded: safeMontant < 0 ? roundMoney(-safeMontant) : 0,
        payment_code_bl: row.payment_code_bl ? String(row.payment_code_bl).trim() : null,
        echeance: firstDefinedSqlDate(row.echeance_credit, row.echeance_traite, row.echeance_cheque),
        codeAnnulation: row.codeAnnulation,
        recouvrement: row.recouvrement,
        impaye: Number(row.impaye || 0)
      },
      'skipped_payment_rows'
    )
  })

  profilesById.forEach(profile => {
    profile.diagnostics.payment_query_failed = paymentQueryFailed
  })

  profilesById.forEach((profile, clientId) => {
    const clientRow = clientsById.get(clientId) || {}
    const delaiPaiementJours = Math.max(0, Math.round(Number(clientRow.delai_paiement || 0)))
    const graceDays = Math.max(1, delaiPaiementJours || RECOVERY_DEFAULT_GRACE_DAYS)

    profile.legacy.delai_paiement = delaiPaiementJours

    const rawDocs = documentsByClientId.get(clientId) || []
    const invoices = rawDocs
      .filter(doc => (doc.doc_type === 'bl' || doc.doc_type === 'blf') && doc.doc_date)
      .map(doc => {
        const original = Math.max(0, roundMoney(Number(doc.net_a_payer) || 0))
        return {
          doc_code: doc.doc_code || null,
          doc_date: doc.doc_date,
          doc_commercial_code: doc.doc_commercial_code || null,
          original_amount: original,
          remaining: original,
          matched_echeance: null
        }
      })
      .sort((left, right) => String(left.doc_date).localeCompare(String(right.doc_date)))
    const creditNotesTotal = rawDocs
      .filter(doc => doc.doc_type === RECOVERY_CREDIT_NOTE_DOC_TYPE)
      .reduce((sum, doc) => sum + Math.abs(Number(doc.net_a_payer) || 0), 0)

    const rawPayments = (paymentsByClientId.get(clientId) || [])
      .filter(payment => payment.payment_date)
      .map(payment => ({ ...payment, allocatable: Math.max(0, Number(payment.payment_collected) || 0) }))
      .sort((left, right) => String(left.payment_date).localeCompare(String(right.payment_date)))

    // Remboursement = paiement negatif rattache a un AVOIR du client (code_bl = code de
    // l'avoir, parfois sans le suffixe 'BA12'). Un negatif sur un BL est la contre-passation
    // d'un paiement deja annule (codeAnnulation) : le compter doublerait l'annulation.
    const creditNoteCodes = rawDocs
      .filter(doc => doc.doc_type === RECOVERY_CREDIT_NOTE_DOC_TYPE && doc.doc_code)
      .map(doc => String(doc.doc_code))
    const refundsTotal = rawPayments
      .filter(payment => payment.payment_refunded > 0 && payment.payment_code_bl &&
        creditNoteCodes.some(code => code.startsWith(String(payment.payment_code_bl))))
      .reduce((sum, payment) => sum + payment.payment_refunded, 0)

    const { unallocatedPool } = allocateRecoveryPayments({ invoices, payments: rawPayments, creditNotesTotal, refundsTotal })
    // Paiements + avoirs non absorbes par les BL : le client a paye PLUS que ses BL. Ce
    // n'est pas une dette (total_balance reste vide/0) mais un credit en sa faveur, expose
    // pour ne pas le perdre (et pour que la reconciliation retrouve un solde negatif).
    profile.credit.client_credit_balance = roundMoney(Math.max(0, Number(unallocatedPool) || 0))

    const outstanding = invoices.filter(invoice => invoice.remaining > 0)

    if (outstanding.length > 0) {
      let totalBalance = 0
      let dueAmount = 0
      let overdue0to30 = 0
      let overdue31to60 = 0
      let overdue61to90 = 0
      let overdue90plus = 0
      let maxDocPastDue = 0
      let oldestCreditDate = null
      let lastCreditDate = null
      let totalOriginal = 0
      let maxOriginal = 0
      let earliestDueDate = null
      let mainBalanceAmount = 0
      let mainBalanceDaysPastDue = 0

      outstanding.forEach(invoice => {
        const remaining = Number(invoice.remaining) || 0
        totalBalance += remaining
        totalOriginal += invoice.original_amount
        if (invoice.original_amount > maxOriginal) maxOriginal = invoice.original_amount

        if (!oldestCreditDate || String(invoice.doc_date) < String(oldestCreditDate)) {
          oldestCreditDate = invoice.doc_date
        }
        if (!lastCreditDate || String(invoice.doc_date) > String(lastCreditDate)) {
          lastCreditDate = invoice.doc_date
        }

        const dueDate = invoice.matched_echeance || addRoundedDays(invoice.doc_date, graceDays)
        if (dueDate && (!earliestDueDate || String(dueDate) < String(earliestDueDate))) {
          earliestDueDate = dueDate
        }

        const daysPastDoc = Math.max(0, diffDays(dueDate, referenceDate) ?? 0)
        if (daysPastDoc > maxDocPastDue) maxDocPastDue = daysPastDoc
        if (remaining > mainBalanceAmount) {
          mainBalanceAmount = remaining
          mainBalanceDaysPastDue = daysPastDoc
        }

        if (daysPastDoc > 0) {
          dueAmount += remaining
          if (daysPastDoc > 90) overdue90plus += remaining
          else if (daysPastDoc > 60) overdue61to90 += remaining
          else if (daysPastDoc > 30) overdue31to60 += remaining
          else overdue0to30 += remaining
        }
      })

      const effectiveDueBalance = dueAmount > 0 ? dueAmount : totalBalance
      const severeOverdueBalance = overdue61to90 + overdue90plus
      const daysSinceOldestDebt = diffDays(oldestCreditDate, referenceDate)
      const daysToDue = daysSinceOldestDebt == null ? 0 : Math.max(0, graceDays - daysSinceOldestDebt)

      profile.credit = {
        total_balance: roundMoney(totalBalance),
        total_credit_balance: roundMoney(totalBalance),
        due_amount: roundMoney(dueAmount),
        due_credit_balance: roundMoney(dueAmount),
        oldest_credit_date: oldestCreditDate,
        last_credit_date: lastCreditDate,
        days_past_due: maxDocPastDue,
        main_balance_amount: roundMoney(mainBalanceAmount),
        main_balance_days_past_due: mainBalanceDaysPastDue,
        has_exceptional_amount: mainBalanceAmount >= RECOVERY_EXCEPTIONAL_AMOUNT_THRESHOLD,
        age_bucket_0_30: roundMoney(overdue0to30),
        age_bucket_31_60: roundMoney(overdue31to60),
        age_bucket_61_90: roundMoney(overdue61to90),
        age_bucket_90_plus: roundMoney(overdue90plus)
      }
      profile.sources.credit = RECOVERY_CREDIT_SOURCE
      profile.legacy.effective_due_balance = roundMoney(effectiveDueBalance)
      profile.legacy.nb_docs_credit = outstanding.length
      profile.legacy.avg_credit_amount = outstanding.length > 0 ? roundScore(totalOriginal / outstanding.length) : null
      profile.legacy.max_credit_amount = roundScore(maxOriginal)
      profile.legacy.severe_overdue_balance = roundMoney(severeOverdueBalance)
      profile.legacy.overdue_weighted_ratio = totalBalance > 0
        ? clamp(((overdue0to30 * 0.25) + (overdue31to60 * 0.55) + (overdue61to90 * 0.8) + (overdue90plus * 1.0)) / totalBalance, 0, 1)
        : null
      profile.legacy.severe_overdue_ratio = totalBalance > 0
        ? clamp(severeOverdueBalance / totalBalance, 0, 1)
        : null
      profile.legacy.days_since_oldest_debt = daysSinceOldestDebt
      profile.legacy.earliest_due_date = earliestDueDate
      profile.legacy.is_due_today = (dueAmount > 0 || daysToDue <= 0) ? 1 : 0
      profile.legacy.days_to_due = daysToDue
    }

    // Commercial habituel = commercial_code dominant dans les BL du client
    // (les BL, plus fiables que clients.user_code souvent vide).
    const commercialTally = new Map()
    invoices.forEach(invoice => {
      const code = invoice.doc_commercial_code
      if (!code) return
      const entry = commercialTally.get(code) || { count: 0, lastDate: '' }
      entry.count += 1
      if (String(invoice.doc_date) > entry.lastDate) entry.lastDate = String(invoice.doc_date)
      commercialTally.set(code, entry)
    })
    const dominantCommercial = [...commercialTally.entries()].sort((left, right) =>
      right[1].count - left[1].count ||
      right[1].lastDate.localeCompare(left[1].lastDate) ||
      String(left[0]).localeCompare(String(right[0]))
    )[0]
    profile.legacy.dominant_commercial_code = dominantCommercial ? dominantCommercial[0] : null
    profile.legacy.has_impaye = rawPayments.some(payment => Number(payment.impaye) === 1) ? 1 : 0

    profile.legacy.last_sale_date = invoices.length > 0 ? invoices[invoices.length - 1].doc_date : null
    profile.legacy.days_since_last_sale = diffDays(profile.legacy.last_sale_date, referenceDate)

    const paymentHistory = rawPayments.filter(payment => Number(payment.payment_collected) > 0)

    if (paymentHistory.length > 0) {
      const paymentAmounts = paymentHistory.map(payment => Number(payment.payment_collected) || 0)
      const paymentByDate = new Map()
      const paymentRefSet = new Set()
      let totalPaid30d = 0
      let nbPayments90d = 0

      paymentHistory.forEach(payment => {
        const paymentDate = String(payment.payment_date)
        paymentByDate.set(paymentDate, (paymentByDate.get(paymentDate) || 0) + Number(payment.payment_collected || 0))
        if (payment.payment_code_bl) {
          paymentRefSet.add(payment.payment_code_bl)
        } else if (payment.payment_id) {
          paymentRefSet.add(`P-${payment.payment_id}`)
        }
        const daysFromReference = diffDays(payment.payment_date, referenceDate)
        if (daysFromReference !== null && daysFromReference <= 30) {
          totalPaid30d += Number(payment.payment_collected || 0)
        }
        if (daysFromReference !== null && daysFromReference <= 90) {
          nbPayments90d += 1
        }
      })

      const paymentDates = [...paymentByDate.keys()].sort()
      const paymentIntervals = []
      for (let index = 1; index < paymentDates.length; index += 1) {
        const interval = diffDays(paymentDates[index - 1], paymentDates[index])
        if (interval !== null) {
          paymentIntervals.push(interval)
        }
      }

      const averagePaymentAmount = average(paymentAmounts)
      const medianPaymentAmount = median(paymentAmounts)
      const maximumPaymentAmount = Math.max(...paymentAmounts)
      const totalPaidHistory = paymentAmounts.reduce((sum, value) => sum + value, 0)
      const averagePaymentIntervalDays = average(paymentIntervals)
      const medianPaymentIntervalDays = median(paymentIntervals)

      // Paiement HABITUEL : mediane des paiements RECENTS (<= 180 j), sinon mediane globale,
      // sinon moyenne. Sert de base a l'estimation d'encaissement, jamais la dette.
      const recentPaymentAmounts = paymentHistory
        .filter(payment => {
          const gap = diffDays(payment.payment_date, referenceDate)
          return gap !== null && gap <= 180
        })
        .map(payment => Number(payment.payment_collected) || 0)
      const usualPaymentAmount = roundScore(
        median(recentPaymentAmounts) ??
        medianPaymentAmount ??
        averagePaymentAmount ??
        0
      ) || null

      // Cadence de paiement : intervalle median prefere, moyenne en repli (cf. regle metier).
      const expectedIntervalDays = medianPaymentIntervalDays ?? averagePaymentIntervalDays
      const paymentCadenceDays = Number.isFinite(Number(expectedIntervalDays)) && Number(expectedIntervalDays) > 0
        ? roundScore(Number(expectedIntervalDays))
        : null
      const paymentCadenceAvailable = paymentCadenceDays !== null
      const lastPaymentDate = paymentDates[paymentDates.length - 1]
      // Date de paiement deduite de la cadence : UNIQUEMENT si la cadence est connue.
      const cadenceExpectedPaymentDate = paymentCadenceAvailable
        ? addRoundedDays(lastPaymentDate, expectedIntervalDays)
        : null
      // Echeance du plus vieux BL impaye (date document + delai) : distincte de la cadence.
      const invoiceDueDate = profile.legacy.earliest_due_date || null
      // Priorite a l'echeance reelle du BL, sinon la date deduite de la cadence.
      const expectedNextPaymentDate = invoiceDueDate || cadenceExpectedPaymentDate
      const expectedNextPaymentDateSource = invoiceDueDate
        ? 'invoice_due_date'
        : (cadenceExpectedPaymentDate ? 'payment_cadence' : null)
      const daysSinceExpectedPayment = diffDays(expectedNextPaymentDate, referenceDate)
      // Cycles de paiement manques : ex. cadence 7 j + 7 j de retard => 1 cycle manque.
      const missedPaymentCycles = paymentCadenceAvailable
        ? roundScore(computeRecoveryMissedPaymentCycles({ daysSinceExpectedPayment, paymentCadenceDays }))
        : null
      const effectiveDueBalance = Number(profile.legacy.effective_due_balance || 0)
      const paymentBehaviorScore = effectiveDueBalance > 0
        ? clamp(
            (averagePaymentAmount > 0 ? 0.35 : 0) +
            (maximumPaymentAmount >= Math.max(effectiveDueBalance * 0.35, 50) ? 0.25 : 0) +
            (totalPaid30d > 0 ? 0.20 : 0) +
            (paymentHistory.length > 0 ? 0.20 : 0),
            0,
            1
          )
        : null

      profile.payment_behavior = {
        last_payment_date: lastPaymentDate,
        average_payment_amount: roundScore(averagePaymentAmount),
        median_payment_amount: roundScore(medianPaymentAmount),
        usual_payment_amount: usualPaymentAmount,
        maximum_payment_amount: roundScore(maximumPaymentAmount),
        total_paid_history: roundScore(totalPaidHistory),
        payment_count: paymentHistory.length,
        average_payment_interval_days: averagePaymentIntervalDays,
        median_payment_interval_days: medianPaymentIntervalDays,
        payment_cadence_days: paymentCadenceDays,
        payment_cadence_available: paymentCadenceAvailable,
        missed_payment_cycles: missedPaymentCycles,
        invoice_due_date: invoiceDueDate,
        cadence_expected_payment_date: cadenceExpectedPaymentDate,
        expected_next_payment_date: expectedNextPaymentDate,
        expected_next_payment_date_source: expectedNextPaymentDateSource,
        days_since_expected_payment: daysSinceExpectedPayment,
        payment_behavior_score: paymentBehaviorScore
      }
      profile.sources.payments = RECOVERY_PAYMENT_SOURCE
      profile.legacy.total_paid_30d = roundScore(totalPaid30d)
      profile.legacy.nb_payment_refs = paymentRefSet.size
      profile.legacy.nb_payments_90d = nbPayments90d
      profile.legacy.days_since_last_payment = diffDays(lastPaymentDate, referenceDate)
      // Etendue de l'historique de paiement observe (1er paiement -> reference), pour
      // estimer la frequence de paiement du client.
      profile.legacy.payment_history_span_days = diffDays(paymentDates[0], referenceDate)
    } else if (profile.legacy.earliest_due_date) {
      // Aucun historique de paiement : on n'a que l'echeance du BL, pas de cadence.
      profile.payment_behavior.invoice_due_date = profile.legacy.earliest_due_date
      profile.payment_behavior.payment_cadence_available = false
      profile.payment_behavior.expected_next_payment_date = profile.legacy.earliest_due_date
      profile.payment_behavior.expected_next_payment_date_source = 'invoice_due_date'
      profile.payment_behavior.days_since_expected_payment = diffDays(profile.legacy.earliest_due_date, referenceDate)
    }

    // Comportement de REMBOURSEMENT (hors paiement comptant des livraisons) : seule base de
    // l'estimation d'encaissement et de la probabilite de paiement ci-dessous.
    const repayment = computeDebtRepaymentBehavior({ payments: rawPayments, documents: rawDocs, referenceDate })
    profile.payment_behavior.repayment_count = repayment.count
    profile.payment_behavior.usual_repayment_amount = repayment.usualAmount
    profile.payment_behavior.total_repaid_history = repayment.totalAmount
    profile.payment_behavior.repayment_cadence_days = repayment.cadenceDays
    profile.payment_behavior.last_repayment_date = repayment.lastDate

    if (Number(profile.legacy.effective_due_balance || 0) > 0) {
      // MONTANT PREVU AUJOURD'HUI : strictement base sur les remboursements passes du
      // client (montant habituel + rattrapage modeste). Jamais recopie de la dette ni du
      // montant echu. Plafonne au montant du. null si historique insuffisant.
      const dueBalance = Number(profile.legacy.effective_due_balance || 0)
      const totalBalanceValue = Number(profile.credit?.total_balance || dueBalance)
      const estimation = estimateExpectedCollectionToday({
        dueBalance,
        usualPaymentAmount: Number(repayment.usualAmount || 0),
        averagePaymentAmount: Number(repayment.averageAmount || 0),
        paymentCount: repayment.count,
        totalPaid30d: repayment.paid30d,
        paymentCadenceDays: repayment.cadenceDays,
        missedPaymentCycles: repayment.missedCycles
      })

      profile.recovery.expected_collection_today = estimation.amount
      profile.recovery.expected_collection_confidence = estimation.confidence
      profile.recovery.expected_collection_reason = estimation.reason
      // Alias retro-compatible : les consommateurs existants lisent expected_collection_amount.
      // 0 quand non estimable (jamais la dette).
      profile.recovery.expected_collection_amount = estimation.amount === null ? 0 : estimation.amount
      profile.recovery.remaining_balance_after_expected_payment = estimation.amount === null
        ? roundMoney(totalBalanceValue)
        : roundMoney(Math.max(0, totalBalanceValue - estimation.amount))
      // likely_recovery_amount conserve pour compat ; = estimation du jour (ou 0).
      profile.legacy.likely_recovery_amount = estimation.amount === null ? 0 : estimation.amount

      // expected_collection_today = montant SI le client paie (plafond). Pour un total de
      // plan realiste, on le pondere par la probabilite que le client paie sur la fenetre
      // de visite (frequence de paiement historique). Champs distincts : l'estimation par
      // client reste le plafond, le montant pondere sert aux agregats.
      const paymentLikelihood = computeRecoveryPaymentLikelihood({
        paymentCount: repayment.count,
        paymentIntervalDays: Number(repayment.intervalDays) || null,
        paymentsLast90d: repayment.last90dCount,
        historySpanDays: Number(profile.legacy.payment_history_span_days)
      })
      profile.recovery.payment_likelihood = paymentLikelihood
      profile.recovery.expected_collection_probability_weighted =
        (estimation.amount === null || paymentLikelihood === null)
          ? null
          : roundScore(estimation.amount * paymentLikelihood)
    }
  })

  // Couche d'ajustement : retire du solde vivant les encaissements declares en visite non
  // encore reconcilies dans `paiements`. Applique AVANT le score pour qu'un client
  // integralement paye tombe hors du perimetre et qu'un paiement partiel revienne avec le
  // solde reduit.
  applyRecoveryOutcomeAdjustmentsToProfiles([...profilesById.values()], outcomeAdjustmentsByClientCode)

  // Score de recouvrement (0-100) : DETERMINISTE, seuils fixes, sans normalisation sur la
  // population selectionnee et sans distance. Cf. computeSmartRecoveryScore.
  ;[...profilesById.values()]
    .filter(profile => Number(profile.legacy?.effective_due_balance || 0) > 0)
    .forEach(profile => {
      // Le score N'UTILISE PAS expected_collection_today : valeur distincte.
      profile.recovery.collection_priority_score = computeSmartRecoveryScore({
        dueBalance: Number(profile.legacy?.effective_due_balance || 0),
        daysOverdue: Number(profile.credit?.days_past_due || 0),
        daysSinceExpectedPayment: Number(profile.payment_behavior?.days_since_expected_payment || 0),
        paymentCadenceDays: Number(profile.payment_behavior?.payment_cadence_days || 0),
        missedPaymentCycles: profile.payment_behavior?.missed_payment_cycles,
        paymentBehaviorScore: Number(profile.payment_behavior?.payment_behavior_score || 0),
        hasImpaye: Number(profile.legacy?.has_impaye || 0) === 1
      })
    })

  return normalizedClientIds
    .map(clientId => profilesById.get(clientId))
    .filter(Boolean)
}

// distanceMap / maxDistanceKm ne servent QU'A exposer distance_km pour le calcul
// d'itineraire : ils n'entrent jamais dans le score de priorite de recouvrement.
function buildRecoveryPlanRowsFromProfiles({
  profiles = [],
  clients = [],
  distanceMap = new Map(),
  maxDistanceKm = 0 // eslint-disable-line no-unused-vars -- conserve pour compat d'API
}) {
  const clientsById = new Map(
    (Array.isArray(clients) ? clients : [])
      .map(normalizeClientRow)
      .filter(clientRow => clientRow.client_id)
      .map(clientRow => [clientRow.client_id, clientRow])
  )

  const enrichedProfiles = (Array.isArray(profiles) ? profiles : [])
    .map(profile => {
      const clientRow = clientsById.get(normalizeClientId(profile?.client_id)) || {}
      const distanceKey = normalizeExactClientCode(clientRow.client_code ?? profile?.client_code)
      const distanceKm = distanceKey && distanceMap instanceof Map
        ? Number(distanceMap.get(String(distanceKey)) || 0)
        : 0
      return {
        profile,
        clientRow,
        distance_km: roundScore(distanceKm)
      }
    })
    .filter(item => item.profile && item.profile.client_id)

  function isRecoverable(item, strictMode) {
    return isRecoveryProfileRecoverable(item.profile, strictMode)
  }

  function buildRow(item, selectedDueBalance, filterRelaxed = false) {
    const profile = item.profile
    const clientRow = item.clientRow
    // Montant prevu aujourd'hui : estimation comportementale (peut etre null = non estimable).
    // C'est un PLAFOND (montant si le client paie).
    const expectedCollectionToday = profile.recovery?.expected_collection_today ?? null
    const expectedCollectionForTotal = expectedCollectionToday === null ? 0 : Number(expectedCollectionToday)
    // Montant pondere par la probabilite de paiement : sert aux totaux de plan realistes.
    const paymentLikelihood = profile.recovery?.payment_likelihood ?? null
    const weightedCollectionRaw = profile.recovery?.expected_collection_probability_weighted
    const weightedCollection = (weightedCollectionRaw !== null && weightedCollectionRaw !== undefined)
      ? Number(weightedCollectionRaw)
      : (expectedCollectionToday === null
        ? null
        : (paymentLikelihood !== null ? roundScore(expectedCollectionForTotal * Number(paymentLikelihood)) : expectedCollectionForTotal))
    const weightedCollectionForTotal = weightedCollection === null ? 0 : Number(weightedCollection)
    const totalBalanceValue = Number(profile.credit?.total_balance ?? selectedDueBalance)
    const remainingAfterPayment = profile.recovery?.remaining_balance_after_expected_payment
      ?? roundMoney(Math.max(0, totalBalanceValue - expectedCollectionForTotal))
    // Score deterministe : distance (item.distance_km) et montant prevu N'entrent PAS dans le score.
    const scoreIa = computeSmartRecoveryScore({
      dueBalance: selectedDueBalance,
      daysOverdue: Number(profile.credit?.days_past_due || 0),
      daysSinceExpectedPayment: Number(profile.payment_behavior?.days_since_expected_payment || 0),
      paymentCadenceDays: Number(profile.payment_behavior?.payment_cadence_days || 0),
      missedPaymentCycles: profile.payment_behavior?.missed_payment_cycles,
      paymentBehaviorScore: Number(profile.payment_behavior?.payment_behavior_score || 0),
      hasImpaye: Number(profile.legacy?.has_impaye || 0) === 1
    })

    profile.recovery.collection_priority_score = scoreIa

    return {
      client_id: profile.client_id,
      nbr_client: profile.client_code,
      // chiffre_brut alimente les totaux de plan et la selection par objectif : on prend le
      // montant PONDERE (realiste), pas le plafond.
      chiffre_brut: weightedCollectionForTotal,
      chiffre: `${weightedCollectionForTotal.toFixed(1)} TND`,
      vente_reelle: 0,
      score_ia: scoreIa,
      qte_reco: roundScore(weightedCollectionForTotal),
      recovery_filter_relaxed: Boolean(filterRelaxed),
      details: { agro: 0, chips: 0, bur: 0 },
      produits: [],
      prob_achat: 0,
      habit_score: 0,
      recency_score: 0,
      distance_km: item.distance_km,
      date_jour: clientRow.date_jour || null,
      commercia_zone: clientRow.commercia_zone || null,
      region: clientRow.region === 'GT' ? 'Grand Tunis' : (clientRow.region || null),
      recouvrement: 1,
      nom: clientRow.nom || null,
      adresse: clientRow.adresse || 'Adresse non specifiee',
      latitude: clientRow.latitude ?? null,
      longitude: clientRow.longitude ?? null,
      canonical_client_key: profile.client_id,
      // Dette : distincte du montant prevu.
      encours_credit: roundMoney(selectedDueBalance),
      encours_total: profile.credit?.total_balance,
      total_credit_balance: profile.credit?.total_credit_balance ?? profile.credit?.total_balance ?? null,
      due_credit_balance: profile.credit?.due_credit_balance ?? profile.credit?.due_amount ?? null,
      // Montant prevu aujourd'hui : PLAFOND (si le client paie). null si non estimable.
      collecte_prevue: expectedCollectionToday === null ? null : roundScore(Number(expectedCollectionToday)),
      expected_collection_today: expectedCollectionToday === null ? null : roundScore(Number(expectedCollectionToday)),
      // Montant pondere par la probabilite de paiement (realiste, pour les totaux).
      collecte_prevue_ponderee: weightedCollection === null ? null : roundScore(Number(weightedCollection)),
      expected_collection_probability_weighted: weightedCollection === null ? null : roundScore(Number(weightedCollection)),
      payment_likelihood: paymentLikelihood === null ? null : roundScore(Number(paymentLikelihood) * 100) / 100,
      expected_collection_confidence: profile.recovery?.expected_collection_confidence ?? 'not_estimable',
      expected_collection_reason: profile.recovery?.expected_collection_reason ?? 'insufficient_payment_history',
      remaining_balance_after_expected_payment: remainingAfterPayment,
      usual_payment_amount: profile.payment_behavior?.usual_payment_amount ?? null,
      likely_recovery_amount: roundScore(expectedCollectionForTotal),
      plafond_credit: roundScore(Number(profile.legacy?.plafond_credit || 0)),
      nb_docs_credit: profile.legacy?.nb_docs_credit,
      last_sale_date: profile.legacy?.last_sale_date || null,
      last_payment_date: profile.payment_behavior?.last_payment_date || null,
      oldest_credit_date: profile.credit?.oldest_credit_date || null,
      total_paid_30d: profile.legacy?.total_paid_30d,
      avg_payment_amount: profile.payment_behavior?.average_payment_amount,
      median_payment_amount: profile.payment_behavior?.median_payment_amount,
      max_payment_amount: profile.payment_behavior?.maximum_payment_amount,
      total_paid_hist: profile.payment_behavior?.total_paid_history,
      nb_payments_hist: profile.payment_behavior?.payment_count,
      nb_payment_refs: profile.legacy?.nb_payment_refs,
      nb_payments_90d: profile.legacy?.nb_payments_90d,
      average_payment_interval_days: profile.payment_behavior?.average_payment_interval_days,
      median_payment_interval_days: profile.payment_behavior?.median_payment_interval_days,
      payment_cadence_days: profile.payment_behavior?.payment_cadence_days,
      payment_cadence_available: profile.payment_behavior?.payment_cadence_available ?? false,
      missed_payment_cycles: profile.payment_behavior?.missed_payment_cycles,
      days_overdue: profile.credit?.days_past_due,
      main_balance_amount: profile.credit?.main_balance_amount ?? null,
      main_balance_days_overdue: profile.credit?.main_balance_days_past_due ?? null,
      has_exceptional_amount: Boolean(profile.credit?.has_exceptional_amount),
      invoice_due_date: profile.payment_behavior?.invoice_due_date || null,
      cadence_expected_payment_date: profile.payment_behavior?.cadence_expected_payment_date || null,
      expected_next_payment_date: profile.payment_behavior?.expected_next_payment_date || null,
      expected_next_payment_date_source: profile.payment_behavior?.expected_next_payment_date_source || null,
      days_since_expected_payment: profile.payment_behavior?.days_since_expected_payment,
      payment_behavior_score: profile.payment_behavior?.payment_behavior_score,
      collection_priority_score: scoreIa,
      is_due_today: profile.legacy?.is_due_today,
      days_to_due: profile.legacy?.days_to_due
    }
  }

  // Selection PAR CLIENT (plus de bascule tout-ou-rien) : les clients recouvrables en
  // mode strict d'abord, puis on complete avec ceux qui ne passent qu'en mode relache
  // (marques `recovery_filter_relaxed`).
  const strictItems = enrichedProfiles.filter(item => isRecoverable(item, true))
  const strictIds = new Set(strictItems.map(item => normalizeClientId(item.profile?.client_id)))
  const relaxedOnlyItems = enrichedProfiles.filter(item =>
    !strictIds.has(normalizeClientId(item.profile?.client_id)) && isRecoverable(item, false)
  )

  const rows = [
    ...strictItems.map(item => buildRow(item, Number(item.profile.credit?.due_amount || 0), false)),
    ...relaxedOnlyItems.map(item => buildRow(item, Number(item.profile.legacy?.effective_due_balance || 0), true))
  ].sort((left, right) =>
    Number(right.score_ia || 0) - Number(left.score_ia || 0) ||
    // A score egal (dette au plafond, retard au plafond) : la plus grosse dette d'abord.
    Number(right.encours_credit || 0) - Number(left.encours_credit || 0)
  )

  let recoveryFilterMode = 'strict'
  if (strictItems.length === 0 && relaxedOnlyItems.length > 0) {
    recoveryFilterMode = 'relaxed'
  } else if (relaxedOnlyItems.length > 0) {
    recoveryFilterMode = 'mixed'
  }

  return {
    rows,
    recoveryFilterMode,
    strict_count: strictItems.length,
    relaxed_count: relaxedOnlyItems.length
  }
}

module.exports = {
  RECOVERY_CREDIT_DOC_TYPES,
  RECOVERY_CREDIT_NOTE_DOC_TYPE,
  RECOVERY_CREDIT_SOURCE,
  RECOVERY_PAYMENT_SOURCE,
  RECOVERY_DEFAULT_GRACE_DAYS,
  RECOVERY_SCORE_WEIGHTS,
  RECOVERY_SCORE_DEBT_REFERENCE_DT,
  RECOVERY_SCORE_OVERDUE_REFERENCE_DAYS,
  addRoundedDays,
  allocateRecoveryPayments,
  applyRecoveryOutcomeAdjustmentsToProfiles,
  buildRecoveryNonCancelledDocumentSqlCondition,
  buildValidRecoveryPaymentSqlCondition,
  buildRecoveryPaymentMovementSqlCondition,
  classifyRecoveryProfilesForPeriod,
  buildRecoveryPlanRowsFromProfiles,
  computeSmartRecoveryScore,
  computeRecoveryMissedPaymentCycles,
  computeRecoveryPaymentLikelihood,
  RECOVERY_VISIT_WINDOW_DAYS,
  diffDays,
  estimateExpectedCollectionToday,
  formatSqlDate,
  interpolateThresholds,
  estimateLikelyRecoveryAmount,
  loadRecoveryProfiles,
  detectCompletePaymentHistoryStart,
  resolveRecoveryPaymentHistoryStart,
  summarizeRecoveryHistoryCoverage,
  normalizeSqlDate,
  parseSqlDate
}
