// Ecran "Controle des donnees" : erreurs de saisie et donnees manquantes trouvees dans la base.
// Lecture seule : rien n'est corrige ici. Chaque anomalie est recalculee depuis la base et
// disparait d'elle-meme quand le responsable corrige la donnee dans l'ERP.
const {
  salesDocCondition,
  docCommercialExpr,
  trimOrNull,
  resolveCommercialScope
} = require('./insights_routes')

// Les controles parcourent tout l'historique des ventes (plusieurs secondes) : ils sont calcules
// en arriere-plan au demarrage puis rafraichis, et l'ecran lit toujours le dernier resultat.
const CACHE_TTL_MS = 10 * 60 * 1000
const WARMUP_DELAY_MS = 5000
const MAX_ITEMS = 500
// Tolerance d'arrondi entre le total d'un document et la somme de ses lignes (en TND).
const DOC_TOTAL_TOLERANCE = 0.5
// Un instantane de stock plus vieux que la derniere vente de plus de N jours n'est plus a jour.
const STALE_SNAPSHOT_DAYS = 2
const SEVERITY_ORDER = ['critical', 'warning', 'info']

const num = value => {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.round(numeric * 1000) / 1000 : 0
}

const daysBetween = (from, to) => (from && to
  ? Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000)
  : null)

// Definition des controles. sql -> lignes brutes ; item -> ligne affichee (ref, label, detail,
// commercial_code quand l'anomalie appartient a un commercial). modes : plans concernes par la
// pre-verification avant generation. byCommercial : filtrable par commercial.
const CHECKS = [
  {
    id: 'stock_depot_negatif',
    domain: 'Stock',
    severity: 'critical',
    title: 'Stock dépôt négatif',
    description: 'Le stock du dépôt central est inférieur à zéro, ce qui est physiquement impossible.',
    impact: 'Le stock réel de ces produits est inconnu : pas de couverture ni de statut de vente fiable.',
    fix: 'Saisir le chargement, le retour ou l’inventaire manquant dans l’ERP.',
    source: 'stock_depots',
    modes: ['vente'],
    byCommercial: false,
    sql: `
      SELECT TRIM(d.produit_code) AS code, p.libelle, d.quantite, DATE_FORMAT(d.updated_at, '%Y-%m-%d') AS maj
      FROM stock_depots d
      LEFT JOIN produits p ON p.code = TRIM(d.produit_code)
      WHERE d.quantite < 0
      ORDER BY d.quantite
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.libelle) || row.code, detail: `${num(row.quantite)} au dépôt`, value: num(row.quantite), date: row.maj })
  },
  {
    id: 'stock_camion_negatif',
    domain: 'Stock',
    severity: 'critical',
    title: 'Stock camion négatif',
    description: 'Le stock d’un camion est inférieur à zéro.',
    impact: 'Le chargement de ce camion ne peut pas être vérifié.',
    fix: 'Saisir le chargement ou le retour manquant pour ce camion.',
    source: 'stocks',
    modes: ['vente'],
    byCommercial: true,
    sql: `
      SELECT TRIM(s.depot_code) AS camion, TRIM(s.commercial_code) AS commercial_code, TRIM(s.produit_code) AS code,
             p.libelle, s.quantite
      FROM stocks s
      LEFT JOIN produits p ON p.code = TRIM(s.produit_code)
      WHERE s.deleted_at IS NULL AND s.quantite < 0
      ORDER BY s.quantite
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.libelle) || row.code, detail: `${num(row.quantite)} dans le camion ${row.camion}`, value: num(row.quantite), commercial_code: row.commercial_code })
  },
  {
    id: 'vente_total_incoherent',
    domain: 'Ventes',
    severity: 'critical',
    title: 'Total du document différent de ses lignes',
    description: 'Le montant TTC d’un BL ou d’une facture ne correspond pas à la somme de ses lignes produits (timbre fiscal exclu).',
    impact: 'Le chiffre d’affaires et le crédit client de ces documents ne sont pas fiables.',
    fix: 'Corriger les lignes ou le total du document dans l’ERP.',
    source: 'entetecommercials / lignecommercials',
    modes: ['recouvrement'],
    byCommercial: true,
    sql: `
      SELECT e.code, e.type_norm, DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d') AS date, e.client_code_trimmed AS client,
             ${docCommercialExpr('e')} AS commercial_code,
             COALESCE(e.montant_total_ttc, e.net_a_payer - COALESCE(e.timbre, 0)) AS total_doc, SUM(l.total_net) AS total_lignes
      FROM entetecommercials e
      JOIN lignecommercials l ON l.entetecommercial_code = e.code AND l.deleted_at IS NULL
      WHERE ${salesDocCondition('e')}
      GROUP BY e.code, e.type_norm, e.effective_doc_date, e.client_code_trimmed, e.commercial_code, e.user_code,
               e.montant_total_ttc, e.net_a_payer, e.timbre
      HAVING ABS(total_doc - total_lignes) > ${DOC_TOTAL_TOLERANCE}
      ORDER BY e.effective_doc_date DESC
    `,
    item: row => ({
      ref: row.code,
      label: `${String(row.type_norm || '').toUpperCase()} du ${row.date} · client ${row.client}`,
      detail: `document ${num(row.total_doc)} TND · lignes ${num(row.total_lignes)} TND (écart ${num(row.total_doc - row.total_lignes)})`,
      value: num(row.total_doc - row.total_lignes),
      date: row.date,
      client_code: row.client,
      commercial_code: row.commercial_code
    })
  },
  {
    id: 'vente_client_inconnu',
    domain: 'Ventes',
    severity: 'critical',
    title: 'Vente sur un client inexistant',
    description: 'Le code client du document n’existe pas dans la table des clients.',
    impact: 'Ces ventes ne sont rattachées à aucune fiche client ni à aucun crédit.',
    fix: 'Créer le client ou corriger le code client du document.',
    source: 'entetecommercials / clients',
    modes: ['recouvrement'],
    byCommercial: true,
    sql: `
      SELECT e.code, e.type_norm, DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d') AS date, e.client_code_trimmed AS client,
             ${docCommercialExpr('e')} AS commercial_code, e.net_a_payer
      FROM entetecommercials e
      LEFT JOIN clients c ON c.code = e.client_code_trimmed
      WHERE ${salesDocCondition('e')} AND c.code IS NULL
      ORDER BY e.effective_doc_date DESC
    `,
    item: row => ({
      ref: row.code,
      label: `${String(row.type_norm || '').toUpperCase()} du ${row.date}`,
      detail: `client « ${row.client || 'vide'} » introuvable · ${num(row.net_a_payer)} TND`,
      value: num(row.net_a_payer),
      date: row.date,
      commercial_code: row.commercial_code
    })
  },
  {
    id: 'code_article_espace',
    domain: 'Ventes',
    severity: 'warning',
    title: 'Code article saisi avec des espaces',
    description: 'Le même produit apparaît dans des lignes de vente avec et sans espace dans son code.',
    impact: 'La plateforme regroupe ces ventes correctement, mais d’autres outils peuvent les compter à part.',
    fix: 'Corriger le code article des lignes concernées dans l’ERP.',
    source: 'lignecommercials',
    modes: [],
    byCommercial: false,
    sql: `
      SELECT TRIM(l.produit_code) AS code, p.libelle, COUNT(*) AS lignes
      FROM lignecommercials l
      LEFT JOIN produits p ON p.code = TRIM(l.produit_code)
      WHERE l.deleted_at IS NULL AND LENGTH(l.produit_code) <> LENGTH(TRIM(l.produit_code))
      GROUP BY TRIM(l.produit_code), p.libelle
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.libelle) || row.code, detail: `${num(row.lignes)} lignes de vente avec un espace en trop`, value: num(row.lignes) })
  },
  {
    id: 'client_sans_zone',
    domain: 'Clients',
    severity: 'warning',
    title: 'Client sans zone',
    description: 'La zone du client n’est pas renseignée.',
    impact: 'Ces clients ne peuvent pas être regroupés ni analysés par zone.',
    fix: 'Renseigner la zone sur la fiche client.',
    source: 'clients',
    modes: ['vente', 'recouvrement'],
    byCommercial: true,
    sql: `
      SELECT code, TRIM(CONCAT(COALESCE(nom, ''), ' ', COALESCE(prenom, ''))) AS nom, TRIM(user_code) AS commercial_code, TRIM(routing_code) AS route
      FROM clients
      WHERE deleted_at IS NULL AND (zone IS NULL OR TRIM(zone) = '')
      ORDER BY code
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.nom) || row.code, detail: row.route ? `route ${row.route}` : 'sans route', client_code: row.code, commercial_code: row.commercial_code })
  },
  {
    id: 'client_sans_gps',
    domain: 'Clients',
    severity: 'warning',
    title: 'Client sans position GPS',
    description: 'La latitude ou la longitude du client est vide ou à zéro.',
    impact: 'Ces clients ne peuvent pas être placés sur la carte ni dans l’ordre de tournée.',
    fix: 'Relever la position GPS du client.',
    source: 'clients',
    modes: ['vente', 'recouvrement'],
    byCommercial: true,
    sql: `
      SELECT code, TRIM(CONCAT(COALESCE(nom, ''), ' ', COALESCE(prenom, ''))) AS nom, TRIM(user_code) AS commercial_code
      FROM clients
      WHERE deleted_at IS NULL
        AND (latitude IS NULL OR TRIM(latitude) IN ('', '0') OR longitude IS NULL OR TRIM(longitude) IN ('', '0'))
      ORDER BY code
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.nom) || row.code, detail: 'position GPS manquante', client_code: row.code, commercial_code: row.commercial_code })
  },
  {
    id: 'produit_sans_poids',
    domain: 'Produits',
    severity: 'warning',
    title: 'Produit sans poids',
    description: 'Le poids du produit est vide ou à zéro.',
    impact: 'Impossible de calculer la charge d’un camion en kilos.',
    fix: 'Renseigner le poids sur la fiche produit.',
    source: 'produits',
    modes: [],
    byCommercial: false,
    sql: `
      SELECT code, libelle FROM produits
      WHERE deleted_at IS NULL AND (poids IS NULL OR poids = 0)
      ORDER BY libelle
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.libelle) || row.code, detail: 'poids = 0' })
  },
  {
    id: 'compteur_stock_produit',
    domain: 'Stock',
    severity: 'info',
    title: 'Compteur de stock de la fiche produit faux',
    description: 'La colonne produits.qte_stock ne correspond pas au stock réel (dépôt + camions).',
    impact: 'Aucun : la plateforme ne l’utilise pas et lit le stock réel. À ne pas utiliser dans d’autres rapports.',
    fix: 'Recalculer ou ignorer ce compteur dans l’ERP.',
    source: 'produits',
    modes: [],
    byCommercial: false,
    sql: `
      SELECT p.code, p.libelle, p.qte_stock,
             COALESCE(d.qte, 0) + COALESCE(s.qte, 0) AS stock_reel
      FROM produits p
      LEFT JOIN (SELECT TRIM(produit_code) AS code, SUM(quantite) AS qte FROM stock_depots GROUP BY TRIM(produit_code)) d ON d.code = p.code
      LEFT JOIN (SELECT TRIM(produit_code) AS code, SUM(quantite) AS qte FROM stocks WHERE deleted_at IS NULL GROUP BY TRIM(produit_code)) s ON s.code = p.code
      WHERE p.deleted_at IS NULL
        AND ABS(COALESCE(p.qte_stock, 0) - (COALESCE(d.qte, 0) + COALESCE(s.qte, 0))) > 0.5
      ORDER BY ABS(COALESCE(p.qte_stock, 0) - (COALESCE(d.qte, 0) + COALESCE(s.qte, 0))) DESC
    `,
    item: row => ({ ref: row.code, label: trimOrNull(row.libelle) || row.code, detail: `fiche produit ${num(row.qte_stock)} · stock réel ${num(row.stock_reel)}` })
  },
  {
    id: 'vente_sans_lignes',
    domain: 'Ventes',
    severity: 'info',
    title: 'Document de vente sans lignes produits',
    description: 'Le BL ou la facture a un montant mais aucune ligne produit.',
    impact: 'Ces ventes comptent dans le chiffre d’affaires mais pas dans les ventes par produit.',
    fix: 'Historique ancien : à vérifier si l’import des lignes a été fait.',
    source: 'entetecommercials / lignecommercials',
    modes: [],
    byCommercial: true,
    sql: `
      SELECT e.code, e.type_norm, DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d') AS date, e.client_code_trimmed AS client,
             ${docCommercialExpr('e')} AS commercial_code, e.net_a_payer
      FROM entetecommercials e
      WHERE ${salesDocCondition('e')}
        AND NOT EXISTS (SELECT 1 FROM lignecommercials l WHERE l.entetecommercial_code = e.code AND l.deleted_at IS NULL)
      ORDER BY e.effective_doc_date DESC
    `,
    item: row => ({
      ref: row.code,
      label: `${String(row.type_norm || '').toUpperCase()} du ${row.date} · client ${row.client}`,
      detail: `${num(row.net_a_payer)} TND sans détail produit`,
      value: num(row.net_a_payer),
      date: row.date,
      commercial_code: row.commercial_code
    })
  }
]

// Fraicheur : calculee a part, a partir des dates des instantanes de stock.
const FRESHNESS_CHECK = {
  id: 'stock_pas_a_jour',
  domain: 'Fraîcheur',
  severity: 'warning',
  title: 'Stock pas à jour',
  description: `Le stock enregistré date de plus de ${STALE_SNAPSHOT_DAYS} jours avant la dernière vente.`,
  impact: 'Le stock affiché ne reflète plus ce qui reste réellement.',
  fix: 'Lancer la synchronisation ou l’inventaire du stock.',
  source: 'stock_depots / stocks',
  modes: ['vente'],
  byCommercial: false
}

function buildFreshnessItems({ depotUpdated, trucksDate, latestSale }) {
  return [
    { ref: 'depot', label: 'Stock du dépôt central', date: depotUpdated },
    { ref: 'camions', label: 'Stock des camions', date: trucksDate }
  ]
    .map(entry => ({ ...entry, lag: daysBetween(entry.date, latestSale) }))
    .filter(entry => !entry.date || entry.lag > STALE_SNAPSHOT_DAYS)
    .map(entry => ({
      ref: entry.ref,
      label: entry.label,
      detail: entry.date ? `mis à jour le ${entry.date}, ${entry.lag} jours avant la dernière vente (${latestSale})` : 'aucune date de mise à jour',
      date: entry.date
    }))
}

// Assemble un controle a partir de ses lignes, en gardant le total exact et au plus MAX_ITEMS lignes.
function buildCheck(definition, items) {
  const { sql: _sql, item: _item, ...meta } = definition
  return { ...meta, count: items.length, items: items.slice(0, MAX_ITEMS) }
}

// Vue d'un commercial : seulement les anomalies qui le concernent.
function scopeChecks(checks, commercialCodes) {
  if (!commercialCodes?.length) return checks
  const wanted = new Set(commercialCodes.map(code => String(code).trim()))
  return checks
    .filter(check => check.byCommercial)
    .map(check => {
      const items = check.allItems.filter(item => wanted.has(String(item.commercial_code || '').trim()))
      return { ...check, count: items.length, items: items.slice(0, MAX_ITEMS), allItems: items }
    })
}

function summarize(checks) {
  const summary = { critical: 0, warning: 0, info: 0, anomalies: 0, checks_failed: 0, checks_ok: 0 }
  checks.forEach(check => {
    if (check.count > 0) {
      summary[check.severity] += check.count
      summary.anomalies += check.count
      summary.checks_failed += 1
    } else {
      summary.checks_ok += 1
    }
  })
  return summary
}

const publicCheck = ({ allItems: _allItems, ...check }) => check
const sortChecks = checks => [...checks].sort((a, b) =>
  SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || (b.count > 0) - (a.count > 0) || b.count - a.count)

// Pre-verification avant generation d'un plan : anomalies bloquantes ou a corriger qui touchent
// ce type de plan et ces commerciaux. Les anomalies globales (depot) s'appliquent a tous.
function buildPrecheck(checks, { mode, commercialCodes = [] }) {
  const wanted = new Set(commercialCodes.map(code => String(code).trim()).filter(Boolean))
  return checks
    .filter(check => check.severity !== 'info' && check.modes.includes(mode))
    .map(check => {
      const items = check.byCommercial && wanted.size
        ? check.allItems.filter(item => wanted.has(String(item.commercial_code || '').trim()))
        : check.allItems
      return { id: check.id, domain: check.domain, severity: check.severity, title: check.title, impact: check.impact, count: items.length, examples: items.slice(0, 5) }
    })
    .filter(check => check.count > 0)
}

function registerDataQualityRoutes(app, { query }) {
  if (typeof query !== 'function') {
    throw new Error('registerDataQualityRoutes requires a query function.')
  }

  let cache = null
  let running = null

  async function runChecks() {
    const [rowsByCheck, [dates]] = await Promise.all([
      Promise.all(CHECKS.map(check => query(check.sql))),
      query(`
        SELECT (SELECT DATE_FORMAT(MAX(updated_at), '%Y-%m-%d') FROM stock_depots) AS depot_updated,
               (SELECT DATE_FORMAT(MAX(date), '%Y-%m-%d') FROM stocks WHERE deleted_at IS NULL) AS trucks_date,
               (SELECT DATE_FORMAT(MAX(effective_doc_date), '%Y-%m-%d') FROM entetecommercials
                WHERE ${salesDocCondition('entetecommercials')} AND effective_doc_date <= CURDATE()) AS latest_sale
      `)
    ])
    const checks = CHECKS.map((definition, index) => {
      const items = (rowsByCheck[index] || []).map(definition.item)
      return { ...buildCheck(definition, items), allItems: items }
    })
    const freshnessItems = buildFreshnessItems({ depotUpdated: dates?.depot_updated, trucksDate: dates?.trucks_date, latestSale: dates?.latest_sale })
    checks.push({ ...buildCheck(FRESHNESS_CHECK, freshnessItems), allItems: freshnessItems })
    const value = { checks, dates: dates || {}, generatedAt: new Date().toISOString() }
    cache = { value, at: Date.now() }
    return value
  }

  function refresh() {
    if (!running) running = runChecks().finally(() => { running = null })
    return running
  }

  // Resultat deja calcule tout de suite ; s'il est ancien, recalcul en arriere-plan.
  // Sans resultat (premier appel) ou avec fresh=1, on attend le calcul.
  async function computeChecks({ fresh = false } = {}) {
    if (fresh || !cache) return refresh()
    if (Date.now() - cache.at >= CACHE_TTL_MS) refresh().catch(error => console.error('[DATA_QUALITY]', error.message))
    return cache.value
  }

  const warmup = setTimeout(() => refresh().catch(error => console.error('[DATA_QUALITY]', error.message)), WARMUP_DELAY_MS)
  warmup.unref?.()

  app.get('/api/insights/data-quality', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const result = await computeChecks({ fresh: req.query?.fresh === '1' })
      const checks = sortChecks(scope.forced ? scopeChecks(result.checks, [scope.code]) : result.checks)
      return res.json({
        status: 'success',
        generated_at: result.generatedAt,
        scope: { commercial_code: scope.forced ? scope.code : null, forced: scope.forced },
        snapshot: result.dates,
        rules: { doc_total_tolerance: DOC_TOTAL_TOLERANCE, stale_snapshot_days: STALE_SNAPSHOT_DAYS, max_items: MAX_ITEMS },
        summary: summarize(checks),
        checks: checks.map(publicCheck)
      })
    } catch (error) {
      console.error('[DATA_QUALITY]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant le contrôle des données.' })
    }
  })

  app.get('/api/insights/data-quality/precheck', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const mode = req.query?.mode === 'recouvrement' ? 'recouvrement' : 'vente'
      const requested = String(req.query?.commercials || '').split(',').map(code => code.trim()).filter(Boolean)
      const commercialCodes = scope.forced ? [scope.code] : requested
      const result = await computeChecks()
      return res.json({ status: 'success', mode, commercials: commercialCodes, checks: buildPrecheck(result.checks, { mode, commercialCodes }) })
    } catch (error) {
      console.error('[DATA_QUALITY_PRECHECK]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la vérification des données.' })
    }
  })
}

module.exports = {
  registerDataQualityRoutes,
  buildFreshnessItems,
  buildPrecheck,
  scopeChecks,
  summarize,
  CHECKS,
  STALE_SNAPSHOT_DAYS
}
