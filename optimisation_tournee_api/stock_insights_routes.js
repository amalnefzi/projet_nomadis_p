// Ecran "Stock & produits" : ce qui reste au depot et dans chaque camion, ce qui se vend,
// et pour combien de jours de vente le stock suffit. Lecture seule, chiffres 100 % base :
// stock_depots (depot central), stocks (photo du stock camion), lignes de BL/factures.
const {
  salesDocCondition,
  docCommercialExpr,
  trimOrNull,
  addDays,
  daysBetween,
  isIsoDate,
  resolveCommercialScope
} = require('./insights_routes')

const ALLOWED_WINDOWS = [7, 30, 90, 180, 365]
const DEFAULT_WINDOW = 30
const CRITICAL_COVERAGE_DAYS = 3
const WATCH_COVERAGE_DAYS = 7
const CACHE_TTL_MS = 2 * 60 * 1000
// "Derniere vente par produit" parcourt tout l'historique des lignes (~4 s) : resultat garde
// 10 min, puis servi tel quel pendant qu'il se recalcule en arriere-plan.
const LAST_SALE_TTL_MS = 10 * 60 * 1000

const round = (value, digits = 2) => {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return 0
  const factor = 10 ** digits
  return Math.round(numeric * factor) / factor
}

// Statut d'un produit a partir du stock disponible et du rythme de vente reel. Sans stock ni
// vente sur la periode : on distingue un produit deja vendu un jour d'un produit jamais vendu.
// Un stock negatif est physiquement impossible : c'est une erreur de saisie ERP, signalee en
// priorite plutot que masquee, car le stock reel de ce produit n'est alors pas connu.
function resolveStockStatus({ stock, soldQty, coverageDays, lastSaleDate = null, negative = false }) {
  if (negative) return 'anomalie'
  if (soldQty > 0 && stock <= 0) return 'rupture'
  if (soldQty > 0 && coverageDays != null && coverageDays < CRITICAL_COVERAGE_DAYS) return 'critique'
  if (soldQty > 0 && coverageDays != null && coverageDays < WATCH_COVERAGE_DAYS) return 'a_surveiller'
  if (soldQty > 0) return 'ok'
  if (stock > 0) return 'dormant'
  return lastSaleDate ? 'plus_vendu' : 'jamais_vendu'
}

// truckCode : null = vue societe (depot central + tous les camions) ; sinon un seul camion,
// et le stock disponible est alors celui de ce camion uniquement.
// lastSales : derniere vente de tout l'historique par produit (meme perimetre camion).
// codeIssues : codes article saisis avec des espaces en trop dans les lignes de vente.
function buildStockOverview({ products, depotStock, truckStock, sales, sellingDays, truckCode = null, lastSales = [], codeIssues = [] }) {
  const lastSaleByProduct = new Map(lastSales.map(row => [String(row.produit_code).trim(), row]))
  const codeIssueByProduct = new Map(codeIssues.map(row => [String(row.produit_code).trim(), Number(row.lignes) || 0]))
  const depotByProduct = new Map(depotStock.map(row => [String(row.produit_code).trim(), row]))
  const trucksByProduct = new Map()
  truckStock.forEach(row => {
    const code = String(row.produit_code).trim()
    const depot = String(row.depot_code).trim()
    if (!trucksByProduct.has(code)) trucksByProduct.set(code, {})
    const entry = trucksByProduct.get(code)
    entry[depot] = round((entry[depot] || 0) + (Number(row.quantite) || 0))
  })
  const salesByProduct = new Map(sales.map(row => [String(row.produit_code).trim(), row]))

  const rows = products.map(product => {
    const code = String(product.code).trim()
    const depot = depotByProduct.get(code)
    const byTruck = trucksByProduct.get(code) || {}
    const sale = salesByProduct.get(code)
    // Valeurs exactes de la base, sans correction : un stock negatif reste negatif et devient
    // une anomalie a corriger par le responsable.
    const depotQty = truckCode ? 0 : round(depot?.quantite)
    const truckEntries = Object.entries(byTruck).filter(([depotCode]) => !truckCode || depotCode === truckCode)
    const trucksQty = round(truckEntries.reduce((sum, [, qty]) => sum + qty, 0))
    const stock = round(depotQty + trucksQty)
    const anomalies = []
    if (depotQty < 0) anomalies.push({ type: 'stock_negatif', lieu: 'depot', quantite: depotQty })
    truckEntries.filter(([, qty]) => qty < 0)
      .forEach(([depotCode, qty]) => anomalies.push({ type: 'stock_negatif', lieu: `camion ${depotCode}`, quantite: qty }))
    if (codeIssueByProduct.has(code)) anomalies.push({ type: 'code_espace', lignes: codeIssueByProduct.get(code) })
    const negative = anomalies.some(item => item.type === 'stock_negatif')
    const soldQty = round(sale?.qte)
    const dailyQty = sellingDays > 0 && soldQty > 0 ? soldQty / sellingDays : 0
    // Pas de couverture calculee sur un stock faux.
    const coverageDays = dailyQty > 0 && !negative ? round(stock / dailyQty, 1) : null
    const lastSale = lastSaleByProduct.get(code)
    const lastSaleDate = lastSale?.last_sale || null
    return {
      code,
      libelle: trimOrNull(product.libelle) || code,
      famille: trimOrNull(product.famille),
      prix_ttc: round(product.prix_ttc, 3),
      actif: Number(product.actif) === 1,
      stock_depot: depotQty,
      stock_negatif: negative,
      anomalies,
      stock_depot_reserve: truckCode ? 0 : round(depot?.reservation),
      stock_camions: trucksQty,
      stock_par_camion: truckCode ? { [truckCode]: byTruck[truckCode] || 0 } : byTruck,
      stock_total: stock,
      valeur_stock: negative ? 0 : round(stock * (Number(product.prix_ttc) || 0)),
      qte_vendue: soldQty,
      ca: round(sale?.ca),
      clients: Number(sale?.clients) || 0,
      vente_jour_moy: round(dailyQty, 2),
      couverture_jours: coverageDays,
      derniere_vente: lastSaleDate,
      qte_vendue_historique: round(lastSale?.qte_total),
      statut: resolveStockStatus({ stock, soldQty, coverageDays, lastSaleDate, negative })
    }
  })

  // Rang des ventes (1 = produit le plus vendu en quantite sur la periode).
  rows.filter(row => row.qte_vendue > 0)
    .sort((a, b) => b.qte_vendue - a.qte_vendue)
    .forEach((row, index) => { row.rang_vente = index + 1 })

  const counts = {}
  rows.forEach(row => { counts[row.statut] = (counts[row.statut] || 0) + 1 })
  const sum = field => round(rows.reduce((total, row) => total + (Number(row[field]) || 0), 0))
  return {
    rows,
    counts,
    totals: {
      produits: rows.length,
      produits_vendus: rows.filter(row => row.qte_vendue > 0).length,
      stock_depot: sum('stock_depot'),
      produits_stock_negatif: rows.filter(row => row.stock_negatif).length,
      produits_code_espace: rows.filter(row => row.anomalies.some(item => item.type === 'code_espace')).length,
      stock_camions: sum('stock_camions'),
      valeur_stock: sum('valeur_stock'),
      qte_vendue: sum('qte_vendue'),
      ca: sum('ca')
    }
  }
}

function registerStockInsightsRoutes(app, { query }) {
  if (typeof query !== 'function') {
    throw new Error('registerStockInsightsRoutes requires a query function.')
  }

  let cache = null
  const lastSaleCache = new Map()

  function lastSalesUntil(to, commercialCode) {
    const key = `${to}|${commercialCode || ''}`
    const entry = lastSaleCache.get(key)
    if (entry?.value && Date.now() - entry.at < LAST_SALE_TTL_MS) return Promise.resolve(entry.value)
    if (!entry?.pending) {
      const commercialFilter = commercialCode ? ` AND ${docCommercialExpr('e')} = ?` : ''
      const pending = query(`
        SELECT l.produit_code, DATE_FORMAT(MAX(e.effective_doc_date), '%Y-%m-%d') AS last_sale, SUM(l.quantite) AS qte_total
        FROM lignecommercials l
        JOIN entetecommercials e ON e.code = l.entetecommercial_code
        WHERE ${salesDocCondition('e')} AND l.deleted_at IS NULL
          AND e.effective_doc_date <= ?${commercialFilter}
        GROUP BY l.produit_code
      `, commercialCode ? [to, commercialCode] : [to])
        .then(value => { lastSaleCache.set(key, { value, at: Date.now(), pending: null }); return value })
      // Un recalcul en arriere-plan qui echoue garde l'ancienne valeur et sera retente.
      pending.catch(() => { const current = lastSaleCache.get(key); if (current) current.pending = null })
      lastSaleCache.set(key, { ...entry, pending })
    }
    return entry?.value ? Promise.resolve(entry.value) : lastSaleCache.get(key).pending
  }

  async function loadBase() {
    if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value
    const [products, depotStock, truckStock, latestRows, names, codeIssues] = await Promise.all([
      query(`
        SELECT p.code, p.libelle, p.prix_ttc, p.actif, NULLIF(TRIM(sf.libelle), '') AS famille
        FROM produits p
        LEFT JOIN sousfamilles sf ON sf.code = p.sousfamille_code
        WHERE p.deleted_at IS NULL
      `),
      query('SELECT produit_code, quantite, reservation FROM stock_depots'),
      query(`
        SELECT TRIM(depot_code) AS depot_code, TRIM(commercial_code) AS commercial_code, produit_code, quantite,
               DATE_FORMAT(date, '%Y-%m-%d') AS date
        FROM stocks
        WHERE deleted_at IS NULL
      `),
      query(`
        SELECT DATE_FORMAT(MAX(effective_doc_date), '%Y-%m-%d') AS latest,
               (SELECT DATE_FORMAT(MAX(updated_at), '%Y-%m-%d') FROM stock_depots) AS depot_updated,
               (SELECT DATE_FORMAT(MIN(e.effective_doc_date), '%Y-%m-%d') FROM entetecommercials e WHERE ${salesDocCondition('e')}) AS earliest
        FROM entetecommercials WHERE effective_doc_date <= CURDATE()
      `),
      query(`
        SELECT code, TRIM(CONCAT(COALESCE(nom, ''), ' ', COALESCE(prenom, ''))) AS name
        FROM users WHERE deleted_at IS NULL
      `),
      // Codes article saisis avec des espaces en trop : regroupes au calcul, signales a l'ecran.
      query(`
        SELECT TRIM(produit_code) AS produit_code, COUNT(*) AS lignes
        FROM lignecommercials
        WHERE deleted_at IS NULL AND LENGTH(produit_code) <> LENGTH(TRIM(produit_code))
        GROUP BY TRIM(produit_code)
      `)
    ])
    const nameByCode = new Map(names.map(row => [String(row.code).trim(), trimOrNull(row.name) || String(row.code).trim()]))
    const trucks = new Map()
    truckStock.forEach(row => {
      if (!row.depot_code) return
      const entry = trucks.get(row.depot_code) || { code: row.depot_code, commercial_code: null, commercial_name: null, date: null }
      if (row.commercial_code && !entry.commercial_code) {
        entry.commercial_code = row.commercial_code
        entry.commercial_name = nameByCode.get(row.commercial_code) || row.commercial_code
      }
      if (row.date && (!entry.date || row.date > entry.date)) entry.date = row.date
      trucks.set(row.depot_code, entry)
    })
    const value = {
      products,
      depotStock,
      truckStock,
      codeIssues,
      trucks: [...trucks.values()].sort((a, b) => a.code.localeCompare(b.code)),
      latest: latestRows?.[0]?.latest || new Date().toISOString().slice(0, 10),
      earliest: latestRows?.[0]?.earliest || null,
      depotUpdated: latestRows?.[0]?.depot_updated || null
    }
    cache = { value, at: Date.now() }
    return value
  }

  app.get('/api/insights/stock', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const base = await loadBase()
      // days=all : tout l'historique, depuis la premiere vente enregistree dans la base.
      const allHistory = req.query?.days === 'all' && isIsoDate(base.earliest)
      const windowDays = ALLOWED_WINDOWS.includes(Number(req.query?.days)) ? Number(req.query.days) : DEFAULT_WINDOW
      const to = isIsoDate(req.query?.date_to) && req.query.date_to <= base.latest ? req.query.date_to : base.latest
      const from = allHistory && base.earliest < to ? base.earliest : addDays(to, -(windowDays - 1))
      const days = daysBetween(from, to) + 1

      // Un commercial ne voit que son camion ; le responsable peut choisir un camion.
      let truck = null
      if (scope.forced) {
        truck = base.trucks.find(item => item.commercial_code === scope.code) || null
        if (!truck) {
          return res.status(404).json({ status: 'error', message: 'Aucun camion rattache a votre compte dans la table de stock.' })
        }
      } else if (trimOrNull(req.query?.truck)) {
        truck = base.trucks.find(item => item.code === String(req.query.truck).trim()) || null
        if (!truck) return res.status(400).json({ status: 'error', message: `Camion ${req.query.truck} inconnu.` })
      }

      const commercialFilter = truck?.commercial_code ? ` AND ${docCommercialExpr('e')} = ?` : ''
      const params = truck?.commercial_code ? [from, to, truck.commercial_code] : [from, to]
      const [sales, sellingDayRows, lastSales] = await Promise.all([
        query(`
          SELECT l.produit_code, SUM(l.quantite) AS qte, SUM(l.total_net) AS ca,
                 COUNT(DISTINCT e.client_code_trimmed) AS clients
          FROM lignecommercials l
          JOIN entetecommercials e ON e.code = l.entetecommercial_code
          WHERE ${salesDocCondition('e')} AND l.deleted_at IS NULL
            AND e.effective_doc_date BETWEEN ? AND ?${commercialFilter}
          GROUP BY l.produit_code
        `, params),
        query(`
          SELECT COUNT(DISTINCT e.effective_doc_date) AS days
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.effective_doc_date BETWEEN ? AND ?${commercialFilter}
        `, params),
        lastSalesUntil(to, truck?.commercial_code || null)
      ])
      const sellingDays = Number(sellingDayRows?.[0]?.days) || 0
      const overview = buildStockOverview({
        products: base.products,
        depotStock: base.depotStock,
        truckStock: base.truckStock,
        sales,
        sellingDays,
        truckCode: truck?.code || null,
        lastSales,
        codeIssues: base.codeIssues
      })

      return res.json({
        status: 'success',
        period: { from, to, days, all_history: allHistory, selling_days: sellingDays, latest_data_date: base.latest },
        scope: { truck: truck?.code || null, commercial_code: truck?.commercial_code || null, forced: scope.forced },
        snapshot: {
          depot_updated: base.depotUpdated,
          trucks_date: base.trucks.reduce((latest, item) => (item.date && (!latest || item.date > latest) ? item.date : latest), null)
        },
        rules: { critical_days: CRITICAL_COVERAGE_DAYS, watch_days: WATCH_COVERAGE_DAYS },
        trucks: scope.forced ? [truck] : base.trucks,
        counts: overview.counts,
        totals: overview.totals,
        rows: overview.rows
      })
    } catch (error) {
      console.error('[INSIGHTS_STOCK]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la lecture du stock.' })
    }
  })

  return {
    // Appele au demarrage du serveur : la premiere ouverture de l'ecran n'attend pas le calcul.
    prewarm() {
      return loadBase().then(base => lastSalesUntil(base.latest, null)).catch(error => {
        console.error('[INSIGHTS_STOCK] prechauffage', error.message)
      })
    }
  }
}

module.exports = {
  registerStockInsightsRoutes,
  buildStockOverview,
  resolveStockStatus,
  CRITICAL_COVERAGE_DAYS,
  WATCH_COVERAGE_DAYS
}
