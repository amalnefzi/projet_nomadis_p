// Portefeuille clients + notifications : "le systeme connait chaque client par coeur".
// Pour chaque client actif : dernier achat (tout l'historique), rythme d'achat habituel,
// retard sur ce rythme, credit restant, statut. Les notifications signalent les evenements
// RECENTS (nouveau client, client qui passe en retard, credit) et menent a la fiche client.
// Module autonome : le retirer = supprimer ce fichier et sa ligne dans server.js.
const { loadRecoveryProfiles } = require('./coverage_recovery_profiles')
const {
  salesDocCondition,
  docCommercialExpr,
  trimOrNull,
  addDays,
  daysBetween,
  resolveCommercialScope
} = require('./insights_routes')

const NEW_CLIENT_DAYS = 30
const LATE_RATIO = 1.5
const LATE_MIN_EXTRA_DAYS = 3
const LOST_RATIO = 3
const LOST_MIN_EXTRA_DAYS = 7
const CADENCE_INTERVALS = 12
// Au-dela de 90 jours sans achat, un client est perdu quel que soit son rythme.
const ABSOLUTE_LOST_DAYS = 90
// Alertes de retard reservees aux clients reguliers (au moins un achat par mois) : pour un
// client qui achete tous les 2-3 mois, un silence n'a rien d'anormal.
const NOTIFY_MAX_CADENCE_DAYS = 30
const NOTIFY_EVENT_WINDOW_DAYS = 7
const NOTIFY_CREDIT_DUE_WINDOW_DAYS = 30
const PORTFOLIO_TTL_MS = 5 * 60 * 1000
const NOTIFICATION_REFRESH_MS = 5 * 60 * 1000

const STATUS_ORDER = ['credit_echu', 'retard', 'nouveau', 'perdu', 'historique_court', 'sans_achat', 'regulier']
const STATUS_LABELS = {
  credit_echu: 'Crédit échu',
  retard: 'En retard',
  nouveau: 'Nouveau',
  perdu: 'Perdu',
  historique_court: 'Historique court',
  sans_achat: 'Jamais acheté',
  regulier: 'Régulier'
}

const roundMoney = value => Math.round((Number(value) || 0) * 1000) / 1000

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

// Rythme habituel = mediane des intervalles entre deux jours d'achat sur les 12 derniers
// mois (meme calcul que la fiche client), sinon sur les 12 derniers intervalles connus.
// Seuils : en retard a 1,5 x ce rythme (au moins rythme + 3 j : un client quotidien n'est
// pas "en retard" apres 2 jours), perdu a 3 x (au moins rythme + 7 j) ou apres 90 jours.
function describePurchaseRhythm(purchaseDays = [], referenceDate) {
  const days = [...new Set(purchaseDays)].filter(Boolean).sort()
  const last = days.length ? days[days.length - 1] : null
  const yearDays = days.filter(day => day >= addDays(referenceDate, -364))
  const recent = yearDays.length >= 3 ? yearDays : days.slice(-(CADENCE_INTERVALS + 1))
  const intervals = []
  for (let index = 1; index < recent.length; index += 1) intervals.push(daysBetween(recent[index - 1], recent[index]))
  const cadence = intervals.length >= 2 ? median(intervals) : null
  const daysSince = last ? daysBetween(last, referenceDate) : null
  const lateThreshold = cadence ? Math.ceil(Math.max(cadence * LATE_RATIO, cadence + LATE_MIN_EXTRA_DAYS)) : null
  const lostThreshold = cadence
    ? Math.min(ABSOLUTE_LOST_DAYS, Math.ceil(Math.max(cadence * LOST_RATIO, cadence + LOST_MIN_EXTRA_DAYS)))
    : ABSOLUTE_LOST_DAYS
  return {
    last_purchase: last,
    purchase_days: days.length,
    cadence_days: cadence == null ? null : Math.round(cadence * 10) / 10,
    days_since_last_purchase: daysSince,
    late_threshold_days: lateThreshold,
    lost_threshold_days: lostThreshold,
    expected_next_purchase: cadence && last ? addDays(last, Math.round(cadence)) : null,
    late_since: lateThreshold && last ? addDays(last, lateThreshold) : null,
    lost_since: lostThreshold && last ? addDays(last, lostThreshold) : null
  }
}

function resolveClientStatus({ createdOn, rhythm, credit, referenceDate }) {
  if (credit && Number(credit.due_amount) > 0) return 'credit_echu'
  if (createdOn && daysBetween(createdOn, referenceDate) <= NEW_CLIENT_DAYS && daysBetween(createdOn, referenceDate) >= 0) return 'nouveau'
  if (!rhythm.last_purchase) return 'sans_achat'
  if (rhythm.days_since_last_purchase >= rhythm.lost_threshold_days) return 'perdu'
  if (!rhythm.cadence_days) return 'historique_court'
  if (rhythm.days_since_last_purchase >= rhythm.late_threshold_days) return 'retard'
  return 'regulier'
}

// Construit une ligne par client actif. purchaseRows : [{ code, day, ca, commercial }] tries.
function buildClientPortfolio({ clients = [], purchaseRows = [], creditByCode = new Map(), referenceDate, commercialNames = new Map() }) {
  const purchasesByCode = new Map()
  purchaseRows.forEach(row => {
    const code = String(row.code || '').trim()
    if (!code) return
    if (!purchasesByCode.has(code)) purchasesByCode.set(code, [])
    purchasesByCode.get(code).push(row)
  })
  const yearStart = addDays(referenceDate, -364)

  return clients.map(client => {
    const code = String(client.code || '').trim()
    const purchases = purchasesByCode.get(code) || []
    const rhythm = describePurchaseRhythm(purchases.map(row => row.day), referenceDate)
    const credit = creditByCode.get(code) || null
    const lastCommercial = purchases.length ? trimOrNull(purchases[purchases.length - 1].commercial) : null
    const commercial = trimOrNull(client.home_commercial) || lastCommercial
    const createdOn = trimOrNull(client.created_on)
    const status = resolveClientStatus({ createdOn, rhythm, credit, referenceDate })
    const yearPurchases = purchases.filter(row => row.day >= yearStart)
    return {
      code,
      nom: trimOrNull([trimOrNull(client.nom), trimOrNull(client.prenom)].filter((part, index, parts) => part && parts.indexOf(part) === index).join(' ')) || code,
      commercial,
      commercial_name: commercialNames.get(commercial) || commercial,
      route: trimOrNull(client.route),
      delegation: trimOrNull(client.delegation),
      created_on: createdOn,
      ...rhythm,
      days_late: rhythm.cadence_days && rhythm.days_since_last_purchase != null
        ? Math.max(0, Math.round(rhythm.days_since_last_purchase - rhythm.cadence_days))
        : null,
      last_purchase_amount: purchases.length ? roundMoney(purchases[purchases.length - 1].ca) : null,
      ca_12m: roundMoney(yearPurchases.reduce((sum, row) => sum + (Number(row.ca) || 0), 0)),
      purchases_12m: yearPurchases.length,
      credit_balance: credit ? roundMoney(credit.total_balance) : 0,
      credit_due: credit ? roundMoney(credit.due_amount) : 0,
      credit_days_past_due: credit ? credit.days_past_due : null,
      credit_oldest_date: credit ? credit.oldest_credit_date : null,
      credit_last_date: credit ? credit.last_credit_date : null,
      credit_due_date: credit ? credit.due_date : null,
      status,
      status_label: STATUS_LABELS[status]
    }
  })
}

const fmtDate = iso => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '')
const fmtTnd = value => `${Number(value || 0).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} TND`
const isRecent = (date, referenceDate, windowDays) => Boolean(date) &&
  daysBetween(date, referenceDate) >= 0 && daysBetween(date, referenceDate) <= windowDays

// Evenements RECENTS seulement (sinon le premier lancement noierait le responsable sous
// des centaines d'alertes anciennes, toujours visibles dans le portefeuille). La cle de
// dedoublonnage fait qu'une alerte n'est creee qu'une fois ; un nouvel achat change la cle
// (date du dernier achat), donc un client qui retombe en retard est de nouveau signale.
function planPortfolioNotifications(rows = [], referenceDate) {
  const notifications = []
  rows.forEach(row => {
    const base = { client_code: row.code, commercial_code: row.commercial || null }
    if (isRecent(row.created_on, referenceDate, NOTIFY_EVENT_WINDOW_DAYS)) {
      notifications.push({
        ...base,
        type: 'nouveau_client',
        dedupe_key: `nouveau:${row.code}`,
        event_date: row.created_on,
        title: `Nouveau client : ${row.nom} (${row.code})`,
        message: `Ajouté le ${fmtDate(row.created_on)}${row.route ? ` sur la route ${row.route}` : ''}${row.commercial ? ` (${row.commercial_name})` : ''}.`
      })
    }
    const regular = row.cadence_days && row.cadence_days <= NOTIFY_MAX_CADENCE_DAYS
    if (regular && row.lost_since && row.days_since_last_purchase >= row.lost_threshold_days && isRecent(row.lost_since, referenceDate, NOTIFY_EVENT_WINDOW_DAYS)) {
      notifications.push({
        ...base,
        type: 'client_perdu',
        dedupe_key: `perdu:${row.code}:${row.last_purchase}`,
        event_date: row.lost_since,
        title: `Client en perte : ${row.nom} (${row.code})`,
        message: `N'achète plus depuis ${row.days_since_last_purchase} j (habituellement tous les ${Math.round(row.cadence_days)} j). Dernier achat le ${fmtDate(row.last_purchase)}.`
      })
    } else if (regular && row.late_since && row.days_since_last_purchase >= row.late_threshold_days && row.days_since_last_purchase < row.lost_threshold_days && isRecent(row.late_since, referenceDate, NOTIFY_EVENT_WINDOW_DAYS)) {
      notifications.push({
        ...base,
        type: 'client_retard',
        dedupe_key: `retard:${row.code}:${row.last_purchase}`,
        event_date: row.late_since,
        title: `Client en retard : ${row.nom} (${row.code})`,
        message: `N'achète plus depuis ${row.days_since_last_purchase} j (habituellement tous les ${Math.round(row.cadence_days)} j). Dernier achat le ${fmtDate(row.last_purchase)}.`
      })
    }
    if (row.credit_due > 0 && isRecent(row.credit_due_date, referenceDate, NOTIFY_CREDIT_DUE_WINDOW_DAYS)) {
      notifications.push({
        ...base,
        type: 'credit_echu',
        dedupe_key: `credit_echu:${row.code}:${row.credit_oldest_date}`,
        event_date: row.credit_due_date,
        title: `Crédit échu : ${row.nom} (${row.code})`,
        message: `${fmtTnd(row.credit_due)} à recouvrer, échéance du ${fmtDate(row.credit_due_date)} dépassée.`
      })
    }
    if (row.credit_balance > 0 && isRecent(row.credit_last_date, referenceDate, NOTIFY_EVENT_WINDOW_DAYS)) {
      notifications.push({
        ...base,
        type: 'credit_nouveau',
        dedupe_key: `credit_nouveau:${row.code}:${row.credit_last_date}`,
        event_date: row.credit_last_date,
        title: `Vente à crédit : ${row.nom} (${row.code})`,
        message: `Crédit restant ${fmtTnd(row.credit_balance)} (dernière vente à crédit le ${fmtDate(row.credit_last_date)}).`
      })
    }
  })
  return notifications
}

// Urgence de visite (0-100) d'un client du portefeuille, comparable au score IA de vente
// (0-100) : la tournee prend le plus haut des deux. Echelle calee sur le score du Dashboard
// (bons acheteurs predits ~80-93) : un client tres en retard (55-78) passe devant les
// prospects moyens, jamais devant les meilleurs ; nouveau client 48-54. Credit echu > client regulier en retard
// > nouveau client ; dans chaque cas, plus c'est grave (montant, retard, valeur du client),
// plus c'est urgent. null si rien d'urgent : le client n'entre alors que par l'IA.
// includeCredit=false (tournee de VENTE) : le credit releve de la tournee de recouvrement.
function computeVisitUrgency(row, { includeCredit = true } = {}) {
  if (!row) return null
  const reasons = []
  let score = 0
  // Motif dominant (celui qui donne le score), pour la couleur affichee a l'ecran.
  let kind = null
  const raise = (value, reasonKind) => {
    if (value > score) { score = value; kind = reasonKind }
  }
  if (includeCredit && row.status === 'credit_echu' && row.credit_due > 0) {
    const days = Math.max(0, Number(row.credit_days_past_due) || 0)
    raise(Math.min(100, 85 + Math.min(10, days / 6) + Math.min(5, Math.log10(1 + row.credit_due))), 'credit_echu')
    reasons.push(`Crédit échu : ${fmtTnd(row.credit_due)}${days ? ` (${days} j de retard)` : ''}`)
  } else if (includeCredit && row.credit_balance > 0) {
    reasons.push(`Crédit en cours : ${fmtTnd(row.credit_balance)}`)
  }
  const regular = row.cadence_days && row.cadence_days <= NOTIFY_MAX_CADENCE_DAYS
  if (regular && row.days_since_last_purchase >= row.late_threshold_days && row.days_since_last_purchase < row.lost_threshold_days) {
    const lateness = row.days_since_last_purchase / row.cadence_days
    const value = Math.min(5, (Number(row.ca_12m) || 0) / 2000)
    raise(Math.min(78, 55 + (lateness - LATE_RATIO) * 20 + value), 'retard')
    reasons.push(`En retard : ${row.days_since_last_purchase} j sans achat (habituellement tous les ${Math.round(row.cadence_days)} j)`)
  }
  if (row.created_on && row.status === 'nouveau') {
    raise(row.last_purchase ? 48 : 54, 'nouveau')
    reasons.push(row.last_purchase
      ? `Nouveau client (créé le ${fmtDate(row.created_on)}) : suivi`
      : `Nouveau client (créé le ${fmtDate(row.created_on)}) : première commande à prendre`)
  }
  if (score <= 0) return reasons.length ? { score: 0, status: row.status, reasons } : null
  return { score: Math.round(score * 10) / 10, status: kind, reasons }
}

// Projette une ligne du portefeuille au jour de la tournee : un client a l'heure aujourd'hui
// peut etre en retard dans 5 jours. fromDate = jour a partir duquel on sait qu'aucun achat
// n'a encore eu lieu (aujourd'hui) ; l'appelant ne doit pas y inclure les jours absents de la
// base. Seuls l'anciennete du dernier achat et le retard du credit avancent ; le statut est
// recalcule en consequence.
function projectPortfolioRowToDate(row, targetDate, fromDate) {
  if (!row || !targetDate || !fromDate || targetDate <= fromDate) return row
  const shift = daysBetween(fromDate, targetDate)
  const daysSince = row.days_since_last_purchase == null ? null : row.days_since_last_purchase + shift
  const creditDays = row.credit_days_past_due == null ? null : row.credit_days_past_due + shift
  const creditDue = row.credit_due > 0 || !(row.credit_balance > 0) || !row.credit_due_date || row.credit_due_date > targetDate
    ? row.credit_due
    : row.credit_balance
  const projected = { ...row, days_since_last_purchase: daysSince, credit_days_past_due: creditDays, credit_due: creditDue }
  projected.status = resolveClientStatus({
    createdOn: row.created_on,
    rhythm: { last_purchase: row.last_purchase, cadence_days: row.cadence_days, days_since_last_purchase: daysSince, late_threshold_days: row.late_threshold_days, lost_threshold_days: row.lost_threshold_days },
    credit: { due_amount: creditDue },
    referenceDate: targetDate
  })
  return projected
}

function registerClientPortfolioRoutes(app, { query }) {
  if (typeof query !== 'function') throw new Error('registerClientPortfolioRoutes requires a query function.')
  // Fonction stable : cle du cache du debut de l'historique des paiements (recouvrement).
  const recoveryQueryRows = (sql, params) => query(sql, params)
  let portfolioCache = null
  let portfolioPending = null
  let tablesReady = null
  let lastNotificationRefresh = 0

  async function referenceDate() {
    const rows = await query(`
      SELECT DATE_FORMAT(GREATEST(
        COALESCE((SELECT MAX(effective_doc_date) FROM entetecommercials WHERE effective_doc_date <= CURDATE()), '2000-01-01'),
        COALESCE((SELECT MAX(date_visite) FROM visites WHERE date_visite <= CURDATE()), '2000-01-01')
      ), '%Y-%m-%d') AS latest
    `)
    const latest = rows?.[0]?.latest
    return latest && latest !== '2000-01-01' ? latest : new Date().toISOString().slice(0, 10)
  }

  async function computePortfolio() {
    const reference = await referenceDate()
    const [clients, purchaseRows, users] = await Promise.all([
      query(`
        SELECT c.id, TRIM(c.code) AS code, c.nom, c.prenom, NULLIF(TRIM(c.user_code), '') AS home_commercial,
               NULLIF(TRIM(c.routing_code), '') AS route, c.delegation,
               DATE_FORMAT(c.created_at, '%Y-%m-%d') AS created_on
        FROM clients c
        WHERE c.deleted_at IS NULL AND c.isactif = '1'
      `),
      query(`
        SELECT e.client_code_trimmed AS code, DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d') AS day,
               SUM(e.net_a_payer) AS ca, MAX(${docCommercialExpr('e')}) AS commercial
        FROM entetecommercials e
        WHERE ${salesDocCondition('e')} AND e.effective_doc_date <= ?
        GROUP BY e.client_code_trimmed, e.effective_doc_date
        ORDER BY e.client_code_trimmed, e.effective_doc_date
      `, [reference]),
      query("SELECT code, TRIM(CONCAT(COALESCE(nom, ''), ' ', COALESCE(prenom, ''))) AS name FROM users WHERE deleted_at IS NULL")
    ])
    const profiles = await loadRecoveryProfiles({
      clientIds: clients.map(client => client.id),
      referenceDate: reference,
      queryRows: recoveryQueryRows,
      logger: { log() {}, info() {}, warn() {}, error: console.error }
    })
    const creditByCode = new Map(profiles
      .filter(profile => Number(profile.credit?.total_balance) > 0)
      .map(profile => [String(profile.client_code).trim(), {
        total_balance: profile.credit.total_balance,
        due_amount: profile.credit.due_amount,
        days_past_due: profile.credit.days_past_due,
        oldest_credit_date: profile.credit.oldest_credit_date,
        last_credit_date: profile.credit.last_credit_date,
        due_date: profile.legacy?.earliest_due_date || null
      }]))
    const commercialNames = new Map(users.map(user => [String(user.code).trim(), trimOrNull(user.name) || String(user.code).trim()]))
    const rows = buildClientPortfolio({ clients, purchaseRows, creditByCode, referenceDate: reference, commercialNames })
    return { reference, rows, historyStart: profiles.find(profile => profile.diagnostics?.payment_history_start)?.diagnostics.payment_history_start || null }
  }

  // ~3 300 clients + tout l'historique : resultat garde 5 min, un seul calcul a la fois.
  async function getPortfolio({ fresh = false } = {}) {
    if (!fresh && portfolioCache && Date.now() - portfolioCache.at < PORTFOLIO_TTL_MS) return portfolioCache.value
    if (!portfolioPending) {
      portfolioPending = computePortfolio()
        .then(value => { portfolioCache = { value, at: Date.now() }; return value })
        .finally(() => { portfolioPending = null })
    }
    return portfolioPending
  }

  function ensureNotificationTables() {
    if (!tablesReady) {
      tablesReady = (async () => {
        await query(`
          CREATE TABLE IF NOT EXISTS nomadis_notifications (
            id INT AUTO_INCREMENT PRIMARY KEY,
            dedupe_key VARCHAR(191) NOT NULL,
            type VARCHAR(32) NOT NULL,
            client_code VARCHAR(64) NOT NULL,
            commercial_code VARCHAR(64) NULL,
            title VARCHAR(255) NOT NULL,
            message VARCHAR(500) NOT NULL,
            event_date DATE NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_nomadis_notifications_dedupe (dedupe_key),
            KEY idx_nomadis_notifications_commercial (commercial_code, created_at)
          )
        `)
        await query(`
          CREATE TABLE IF NOT EXISTS nomadis_notification_reads (
            notification_id INT NOT NULL,
            user_code VARCHAR(64) NOT NULL,
            read_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (notification_id, user_code)
          )
        `)
      })().catch(error => { tablesReady = null; throw error })
    }
    return tablesReady
  }

  async function refreshNotifications() {
    if (Date.now() - lastNotificationRefresh < NOTIFICATION_REFRESH_MS) return
    lastNotificationRefresh = Date.now()
    try {
      const portfolio = await getPortfolio()
      const planned = planPortfolioNotifications(portfolio.rows, portfolio.reference)
      for (let index = 0; index < planned.length; index += 200) {
        const batch = planned.slice(index, index + 200)
        await query(`
          INSERT IGNORE INTO nomadis_notifications (dedupe_key, type, client_code, commercial_code, title, message, event_date)
          VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
        `, batch.flatMap(item => [item.dedupe_key, item.type, item.client_code, item.commercial_code, item.title, item.message, item.event_date]))
      }
    } catch (error) {
      lastNotificationRefresh = 0
      throw error
    }
  }

  function userKey(req) {
    return String(req.user?.code || req.user?.commercial_code || 'inconnu').trim()
  }

  app.get('/api/insights/portfolio', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const portfolio = await getPortfolio({ fresh: req.query?.fresh === '1' })
      const route = trimOrNull(req.query?.route)
      const search = String(req.query?.q || '').trim().toLowerCase()
      const minCredit = Number(req.query?.min_credit) || 0
      const minDaysSince = Number(req.query?.min_days_since) || 0
      const status = trimOrNull(req.query?.status)

      const scoped = portfolio.rows.filter(row =>
        (!scope.code || row.commercial === scope.code) &&
        (!route || row.route === route) &&
        (!search || row.code.toLowerCase().includes(search) || row.nom.toLowerCase().includes(search)) &&
        (!minCredit || row.credit_balance >= minCredit) &&
        (!minDaysSince || (row.days_since_last_purchase ?? Infinity) >= minDaysSince))
      const counts = Object.fromEntries(STATUS_ORDER.map(key => [key, 0]))
      scoped.forEach(row => { counts[row.status] = (counts[row.status] || 0) + 1 })
      const rows = (status ? scoped.filter(row => row.status === status) : scoped)
        .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
          (b.credit_due - a.credit_due) || ((b.days_late ?? -1) - (a.days_late ?? -1)) || a.nom.localeCompare(b.nom))

      return res.json({
        status: 'success',
        reference_date: portfolio.reference,
        payment_history_start: portfolio.historyStart,
        rules: { late_ratio: LATE_RATIO, lost_ratio: LOST_RATIO, lost_after_days: ABSOLUTE_LOST_DAYS, new_client_days: NEW_CLIENT_DAYS },
        scope: { commercial_code: scope.code, forced: scope.forced },
        totals: {
          clients: scoped.length,
          credit_total: roundMoney(scoped.reduce((sum, row) => sum + row.credit_balance, 0)),
          ca_12m: roundMoney(scoped.reduce((sum, row) => sum + row.ca_12m, 0))
        },
        counts,
        status_labels: STATUS_LABELS,
        routes: [...new Set(portfolio.rows.map(row => row.route).filter(Boolean))].sort(),
        commercials: [...new Map(portfolio.rows.filter(row => row.commercial).map(row => [row.commercial, row.commercial_name])).entries()]
          .map(([code, name]) => ({ code, name })).sort((a, b) => a.code.localeCompare(b.code)),
        rows
      })
    } catch (error) {
      console.error('[PORTFOLIO]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant le calcul du portefeuille clients.' })
    }
  })

  app.get('/api/insights/notifications', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      await ensureNotificationTables()
      await refreshNotifications()
      const scope = resolveCommercialScope(req)
      const user = userKey(req)
      const limit = Math.min(100, Math.max(1, Number(req.query?.limit) || 30))
      const scopeSql = scope.code ? 'WHERE n.commercial_code = ?' : ''
      const scopeParams = scope.code ? [scope.code] : []
      const [items, [unread]] = await Promise.all([
        query(`
          SELECT n.id, n.type, n.client_code, n.title, n.message,
                 DATE_FORMAT(n.event_date, '%Y-%m-%d') AS event_date,
                 DATE_FORMAT(n.created_at, '%Y-%m-%d %H:%i') AS created_at,
                 (r.notification_id IS NOT NULL) AS is_read
          FROM nomadis_notifications n
          LEFT JOIN nomadis_notification_reads r ON r.notification_id = n.id AND r.user_code = ?
          ${scopeSql}
          ORDER BY (r.notification_id IS NOT NULL), n.event_date DESC, n.id DESC
          LIMIT ${limit}
        `, [user, ...scopeParams]),
        query(`
          SELECT COUNT(*) AS unread
          FROM nomadis_notifications n
          LEFT JOIN nomadis_notification_reads r ON r.notification_id = n.id AND r.user_code = ?
          WHERE r.notification_id IS NULL ${scope.code ? 'AND n.commercial_code = ?' : ''}
        `, [user, ...scopeParams])
      ])
      return res.json({
        status: 'success',
        unread_count: Number(unread?.unread) || 0,
        items: items.map(item => ({ ...item, is_read: Boolean(Number(item.is_read)) }))
      })
    } catch (error) {
      console.error('[NOTIFICATIONS]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la lecture des notifications.' })
    }
  })

  app.post('/api/insights/notifications/read', async (req, res) => {
    try {
      await ensureNotificationTables()
      const scope = resolveCommercialScope(req)
      const user = userKey(req)
      const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(id => Number.isInteger(id) && id > 0).slice(0, 500)
      const all = req.body?.all === true
      if (!ids.length && !all) return res.status(400).json({ status: 'error', message: 'Aucune notification indiquee.' })
      const conditions = []
      const params = [user]
      if (!all) { conditions.push(`n.id IN (${ids.map(() => '?').join(', ')})`); params.push(...ids) }
      if (scope.code) { conditions.push('n.commercial_code = ?'); params.push(scope.code) }
      await query(`
        INSERT IGNORE INTO nomadis_notification_reads (notification_id, user_code)
        SELECT n.id, ? FROM nomadis_notifications n
        ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      `, params)
      return res.json({ status: 'success' })
    } catch (error) {
      console.error('[NOTIFICATIONS_READ]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la mise a jour des notifications.' })
    }
  })

  // Pour la tournee du jour (server.js) : meme portefeuille, meme cache.
  return { getPortfolio }
}

module.exports = {
  registerClientPortfolioRoutes,
  buildClientPortfolio,
  describePurchaseRhythm,
  planPortfolioNotifications,
  computeVisitUrgency,
  projectPortfolioRowToDate,
  resolveClientStatus,
  STATUS_LABELS
}
