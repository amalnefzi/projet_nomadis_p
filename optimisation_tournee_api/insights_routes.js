// Ecrans "Pilotage" : tableau de bord KPI, suivi terrain en direct et fiche client 360.
// Module autonome (lecture seule, aucune ecriture en base) : le retirer = supprimer ce
// fichier et sa ligne d'enregistrement dans server.js.
const { loadRecoveryProfiles } = require('./coverage_recovery_profiles')

const SALES_DOC_TYPES = ['bl', 'blf', 'facture']
const DAY_MS = 86400000
const MAX_PERIOD_DAYS = 400
const LATEST_DATE_TTL_MS = 5 * 60 * 1000
const WEEKDAY_LABELS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi']

const round = (value, digits = 2) => {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return 0
  const factor = 10 ** digits
  return Math.round(numeric * factor) / factor
}
const ratio = (part, total) => (Number(total) > 0 ? round((Number(part) / Number(total)) * 100, 1) : null)
const isIsoDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'))
const addDays = (isoDate, days) => new Date(Date.parse(isoDate + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10)
const daysBetween = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / DAY_MS)
// L'ERP stocke parfois la chaine 'null' au lieu de NULL.
const trimOrNull = value => {
  const text = value == null ? '' : String(value).trim()
  return text && text.toLowerCase() !== 'null' ? text : null
}

// Coordonnees exploitables : -1/-1, 0/0 et vides sont des "GPS absents" dans l'ERP.
function validGps(latitude, longitude) {
  const lat = Number(latitude)
  const lng = Number(longitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (lat === 0 || lng === 0 || lat === -1 || lng === -1) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng }
}

function haversineKm(a, b) {
  const rad = deg => (deg * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(h))
}

function salesDocCondition(alias = 'e') {
  return [
    `${alias}.deleted_at IS NULL`,
    `(${alias}.annule IS NULL OR TRIM(CAST(${alias}.annule AS CHAR)) IN ('', '0'))`,
    `${alias}.type_norm IN (${SALES_DOC_TYPES.map(type => `'${type}'`).join(', ')})`,
    `${alias}.net_a_payer > 0`
  ].join(' AND ')
}

function docCommercialExpr(alias = 'e') {
  return `COALESCE(NULLIF(TRIM(${alias}.commercial_code), ''), NULLIF(TRIM(${alias}.user_code), ''), 'Inconnu')`
}

function paymentCondition(alias = 'p') {
  return [
    `${alias}.deleted_at IS NULL`,
    `(${alias}.codeAnnulation IS NULL OR TRIM(${alias}.codeAnnulation) = '')`,
    `CAST(COALESCE(${alias}.montant, '0') AS DECIMAL(15,3)) > 0`
  ].join(' AND ')
}

// Un commercial ne voit que ses propres chiffres ; le responsable choisit (ou voit tout).
function resolveCommercialScope(req) {
  const user = req.user || {}
  if (user.role === 'commercial') {
    return { forced: true, code: trimOrNull(user.commercial_code) || trimOrNull(user.code) }
  }
  return { forced: false, code: trimOrNull(req.query?.commercial_code) }
}

function registerInsightsRoutes(app, { query }) {
  if (typeof query !== 'function') {
    throw new Error('registerInsightsRoutes requires a query function.')
  }

  // Fonction stable : sert de cle au cache du debut de l'historique des paiements.
  const recoveryQueryRows = (sql, params) => query(sql, params)
  let latestDateCache = null
  // Les donnees de dist_demo s'arretent avant aujourd'hui : on cale les periodes par defaut
  // sur le dernier jour reellement renseigne, sinon tous les ecrans s'ouvriraient a vide.
  async function latestDataDate() {
    if (latestDateCache && Date.now() - latestDateCache.at < LATEST_DATE_TTL_MS) return latestDateCache.value
    const rows = await query(`
      SELECT DATE_FORMAT(GREATEST(
        COALESCE((SELECT MAX(effective_doc_date) FROM entetecommercials WHERE effective_doc_date <= CURDATE()), '2000-01-01'),
        COALESCE((SELECT MAX(date_visite) FROM visites WHERE date_visite <= CURDATE()), '2000-01-01')
      ), '%Y-%m-%d') AS latest
    `)
    const value = rows?.[0]?.latest && rows[0].latest !== '2000-01-01'
      ? rows[0].latest
      : new Date().toISOString().slice(0, 10)
    latestDateCache = { value, at: Date.now() }
    return value
  }

  async function commercialNames() {
    const rows = await query(`
      SELECT code, TRIM(CONCAT(COALESCE(nom, ''), ' ', COALESCE(prenom, ''))) AS name
      FROM users WHERE deleted_at IS NULL
    `)
    return new Map(rows.map(row => [String(row.code).trim(), trimOrNull(row.name) || String(row.code).trim()]))
  }

  async function periodTotals(from, to, commercialCode) {
    const salesParams = [from, to]
    const paymentParams = [from, to]
    const visitParams = [from, to]
    let salesFilter = ''
    let paymentFilter = ''
    let visitFilter = ''
    if (commercialCode) {
      salesFilter = ` AND ${docCommercialExpr('e')} = ?`
      paymentFilter = ' AND TRIM(p.commercial_code) = ?'
      visitFilter = ' AND TRIM(v.user_code) = ?'
      salesParams.push(commercialCode)
      paymentParams.push(commercialCode)
      visitParams.push(commercialCode)
    }
    const [[sales], [payments], [visits]] = await Promise.all([
      query(`
        SELECT COALESCE(SUM(e.net_a_payer), 0) AS ca, COUNT(*) AS docs,
               COUNT(DISTINCT e.client_code_trimmed) AS clients
        FROM entetecommercials e
        WHERE ${salesDocCondition('e')} AND e.effective_doc_date BETWEEN ? AND ?${salesFilter}
      `, salesParams),
      query(`
        SELECT COALESCE(SUM(p.montant), 0) AS encaisse, COUNT(*) AS paiements
        FROM paiements p
        WHERE ${paymentCondition('p')} AND p.date BETWEEN ? AND ?${paymentFilter}
      `, paymentParams),
      query(`
        SELECT COUNT(*) AS visites, SUM(v.type = 'bl') AS visites_vente
        FROM visites v
        WHERE v.deleted_at IS NULL AND v.date_visite BETWEEN ? AND ?${visitFilter}
      `, visitParams)
    ])
    const ca = Number(sales?.ca) || 0
    const docs = Number(sales?.docs) || 0
    const visites = Number(visits?.visites) || 0
    const visitesVente = Number(visits?.visites_vente) || 0
    return {
      ca: round(ca),
      docs,
      clients_actifs: Number(sales?.clients) || 0,
      panier_moyen: docs > 0 ? round(ca / docs) : 0,
      encaissements: round(payments?.encaisse),
      paiements: Number(payments?.paiements) || 0,
      visites,
      visites_vente: visitesVente,
      taux_conversion: ratio(visitesVente, visites)
    }
  }

  // ---------------------------------------------------------------- KPI
  app.get('/api/insights/kpis', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const latest = await latestDataDate()
      const to = isIsoDate(req.query?.date_to) ? req.query.date_to : latest
      const from = isIsoDate(req.query?.date_from) ? req.query.date_from : addDays(to, -29)
      if (from > to) return res.status(400).json({ status: 'error', message: 'La date de debut doit preceder la date de fin.' })
      const spanDays = daysBetween(from, to) + 1
      if (spanDays > MAX_PERIOD_DAYS) return res.status(400).json({ status: 'error', message: `Periode limitee a ${MAX_PERIOD_DAYS} jours.` })
      const previousTo = addDays(from, -1)
      const previousFrom = addDays(previousTo, -(spanDays - 1))
      const code = scope.code

      const granularity = spanDays > 62 ? 'week' : 'day'
      const bucketSales = granularity === 'week'
        ? "DATE_FORMAT(DATE_SUB(e.effective_doc_date, INTERVAL WEEKDAY(e.effective_doc_date) DAY), '%Y-%m-%d')"
        : "DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d')"
      const bucketPayments = granularity === 'week'
        ? "DATE_FORMAT(DATE_SUB(p.date, INTERVAL WEEKDAY(p.date) DAY), '%Y-%m-%d')"
        : "DATE_FORMAT(p.date, '%Y-%m-%d')"
      const salesScope = code ? ` AND ${docCommercialExpr('e')} = ?` : ''
      const paymentScope = code ? ' AND TRIM(p.commercial_code) = ?' : ''
      const visitScope = code ? ' AND TRIM(v.user_code) = ?' : ''
      const scoped = params => (code ? [...params, code] : params)

      const [current, previous, names, salesSeries, paymentSeries, byCommercialSales, byCommercialVisits,
        byCommercialPayments, topClients, causes, objectives] = await Promise.all([
        periodTotals(from, to, code),
        periodTotals(previousFrom, previousTo, code),
        commercialNames(),
        query(`
          SELECT ${bucketSales} AS bucket, SUM(e.net_a_payer) AS ca, COUNT(*) AS docs
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.effective_doc_date BETWEEN ? AND ?${salesScope}
          GROUP BY bucket ORDER BY bucket
        `, scoped([from, to])),
        query(`
          SELECT ${bucketPayments} AS bucket, SUM(p.montant) AS encaisse
          FROM paiements p
          WHERE ${paymentCondition('p')} AND p.date BETWEEN ? AND ?${paymentScope}
          GROUP BY bucket ORDER BY bucket
        `, scoped([from, to])),
        query(`
          SELECT ${docCommercialExpr('e')} AS commercial, SUM(e.net_a_payer) AS ca, COUNT(*) AS docs,
                 COUNT(DISTINCT e.client_code_trimmed) AS clients
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.effective_doc_date BETWEEN ? AND ?${salesScope}
          GROUP BY commercial
        `, scoped([from, to])),
        query(`
          SELECT TRIM(v.user_code) AS commercial, COUNT(*) AS visites, SUM(v.type = 'bl') AS ventes
          FROM visites v
          WHERE v.deleted_at IS NULL AND v.date_visite BETWEEN ? AND ?${visitScope}
          GROUP BY commercial
        `, scoped([from, to])),
        query(`
          SELECT TRIM(p.commercial_code) AS commercial, SUM(p.montant) AS encaisse
          FROM paiements p
          WHERE ${paymentCondition('p')} AND p.date BETWEEN ? AND ?${paymentScope}
          GROUP BY commercial
        `, scoped([from, to])),
        query(`
          SELECT e.client_code_trimmed AS client_code, MAX(c.nom) AS nom, SUM(e.net_a_payer) AS ca, COUNT(*) AS docs
          FROM entetecommercials e
          LEFT JOIN clients c ON c.code = e.client_code_trimmed
          WHERE ${salesDocCondition('e')} AND e.effective_doc_date BETWEEN ? AND ?${salesScope}
          GROUP BY e.client_code_trimmed ORDER BY ca DESC LIMIT 10
        `, scoped([from, to])),
        query(`
          SELECT COALESCE(NULLIF(TRIM(v.cause), ''), 'Non precisee') AS cause, COUNT(*) AS total
          FROM visites v
          WHERE v.deleted_at IS NULL AND v.type = 'visite' AND v.date_visite BETWEEN ? AND ?${visitScope}
          GROUP BY cause ORDER BY total DESC LIMIT 8
        `, scoped([from, to])),
        query(`
          SELECT TRIM(o.user_code) AS commercial, o.chiffre,
                 DATE_FORMAT(o.date_debut, '%Y-%m-%d') AS date_debut, DATE_FORMAT(o.date_fin, '%Y-%m-%d') AS date_fin
          FROM objectifs o
          WHERE o.type = 'chiffre' AND o.chiffre > 0 AND o.client_code IS NULL
            AND o.date_debut <= ? AND o.date_fin >= ?${code ? ' AND TRIM(o.user_code) = ?' : ''}
        `, scoped([to, from]))
      ])

      // Objectif mensuel ramene a la periode affichee (prorata des jours en commun).
      const objectiveByCommercial = new Map()
      objectives.forEach(row => {
        if (!isIsoDate(row.date_debut) || !isIsoDate(row.date_fin)) return
        const overlapStart = row.date_debut > from ? row.date_debut : from
        const overlapEnd = row.date_fin < to ? row.date_fin : to
        const overlap = daysBetween(overlapStart, overlapEnd) + 1
        const length = daysBetween(row.date_debut, row.date_fin) + 1
        if (overlap <= 0 || length <= 0) return
        objectiveByCommercial.set(row.commercial, (objectiveByCommercial.get(row.commercial) || 0) + (Number(row.chiffre) * overlap) / length)
      })

      const commercials = new Map()
      const ensure = key => {
        if (!commercials.has(key)) {
          commercials.set(key, { code: key, name: names.get(key) || key, ca: 0, docs: 0, clients: 0, visites: 0, ventes: 0, encaissements: 0 })
        }
        return commercials.get(key)
      }
      byCommercialSales.forEach(row => Object.assign(ensure(row.commercial), { ca: round(row.ca), docs: Number(row.docs) || 0, clients: Number(row.clients) || 0 }))
      byCommercialVisits.forEach(row => Object.assign(ensure(row.commercial), { visites: Number(row.visites) || 0, ventes: Number(row.ventes) || 0 }))
      byCommercialPayments.forEach(row => { ensure(row.commercial).encaissements = round(row.encaisse) })
      objectiveByCommercial.forEach((_, key) => ensure(key))
      const byCommercial = [...commercials.values()]
        .filter(row => row.code && row.code !== 'Inconnu')
        .map(row => {
          const objective = objectiveByCommercial.has(row.code) ? round(objectiveByCommercial.get(row.code)) : null
          return {
            ...row,
            taux_conversion: ratio(row.ventes, row.visites),
            panier_moyen: row.docs > 0 ? round(row.ca / row.docs) : 0,
            objectif: objective,
            atteinte_objectif: objective ? ratio(row.ca, objective) : null
          }
        })
        .sort((a, b) => b.ca - a.ca)

      const seriesMap = new Map()
      salesSeries.forEach(row => seriesMap.set(row.bucket, { bucket: row.bucket, ca: round(row.ca), docs: Number(row.docs) || 0, encaissements: 0 }))
      paymentSeries.forEach(row => {
        const entry = seriesMap.get(row.bucket) || { bucket: row.bucket, ca: 0, docs: 0, encaissements: 0 }
        entry.encaissements = round(row.encaisse)
        seriesMap.set(row.bucket, entry)
      })

      // Suivi des tournees IA validees (previsions vs saisies terrain), si la table existe.
      let iaTours = null
      try {
        const [row] = await query(`
          SELECT COUNT(*) AS planned, SUM(o.execution_status <> 'pending') AS executed,
                 SUM(o.purchase_made = 1) AS purchases,
                 COALESCE(SUM(o.predicted_ca), 0) AS predicted_ca,
                 COALESCE(SUM(CASE WHEN o.execution_status <> 'pending' THEN o.predicted_ca ELSE 0 END), 0) AS predicted_ca_executed,
                 COALESCE(SUM(o.actual_ca), 0) AS actual_ca,
                 COUNT(DISTINCT o.tournee_code) AS tours
          FROM dashboard_sales_visit_outcome o
          WHERE o.planned_date BETWEEN ? AND ?${code ? ' AND TRIM(o.commercial_code) = ?' : ''}
        `, scoped([from, to]))
        if (Number(row?.planned) > 0) {
          iaTours = {
            tours: Number(row.tours) || 0,
            planned: Number(row.planned) || 0,
            executed: Number(row.executed) || 0,
            purchases: Number(row.purchases) || 0,
            predicted_ca: round(row.predicted_ca),
            predicted_ca_executed: round(row.predicted_ca_executed),
            actual_ca: round(row.actual_ca)
          }
        }
      } catch (error) {
        iaTours = null
      }

      return res.json({
        status: 'success',
        period: { from, to, days: spanDays, granularity, latest_data_date: latest },
        previous_period: { from: previousFrom, to: previousTo },
        scope: { commercial_code: code, forced: scope.forced },
        totals: current,
        previous_totals: previous,
        series: [...seriesMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
        by_commercial: byCommercial,
        top_clients: topClients.map(row => ({ client_code: row.client_code, nom: trimOrNull(row.nom) || row.client_code, ca: round(row.ca), docs: Number(row.docs) || 0 })),
        non_sale_causes: causes.map(row => ({ cause: row.cause, total: Number(row.total) || 0 })),
        ia_tours: iaTours,
        commercials: [...names.entries()].map(([value, label]) => ({ code: value, name: label }))
      })
    } catch (error) {
      console.error('[INSIGHTS_KPIS]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant le calcul des indicateurs.' })
    }
  })

  // ---------------------------------------------------------------- Suivi en direct
  app.get('/api/insights/live', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const latest = await latestDataDate()
      const today = new Date().toISOString().slice(0, 10)
      const date = isIsoDate(req.query?.date) ? req.query.date : latest
      const code = scope.code
      const visitScope = code ? ' AND TRIM(v.user_code) = ?' : ''
      const scoped = params => (code ? [...params, code] : params)

      const [names, visits, sales, payments, recentDays] = await Promise.all([
        commercialNames(),
        query(`
          SELECT v.visite_code, TRIM(v.user_code) AS commercial, TRIM(v.client_code) AS client_code, c.nom AS client_nom,
                 v.type, NULLIF(TRIM(v.cause), '') AS cause,
                 TIME_FORMAT(v.heure_debut, '%H:%i') AS heure_debut, TIME_FORMAT(v.heure_fin, '%H:%i') AS heure_fin,
                 TIME_TO_SEC(v.heure_debut) AS start_sec, TIME_TO_SEC(v.heure_fin) AS end_sec,
                 v.latitude, v.longitude, c.latitude AS client_latitude, c.longitude AS client_longitude, v.inTournee
          FROM visites v
          LEFT JOIN clients c ON c.code = TRIM(v.client_code)
          WHERE v.deleted_at IS NULL AND v.date_visite = ?${visitScope}
          ORDER BY commercial, v.heure_debut, v.id
        `, scoped([date])),
        query(`
          SELECT ${docCommercialExpr('e')} AS commercial, e.client_code_trimmed AS client_code, SUM(e.net_a_payer) AS ca
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.effective_doc_date = ?${code ? ` AND ${docCommercialExpr('e')} = ?` : ''}
          GROUP BY commercial, client_code
        `, scoped([date])),
        query(`
          SELECT TRIM(p.commercial_code) AS commercial, TRIM(p.client_code) AS client_code, SUM(p.montant) AS encaisse
          FROM paiements p
          WHERE ${paymentCondition('p')} AND p.date = ?${code ? ' AND TRIM(p.commercial_code) = ?' : ''}
          GROUP BY commercial, client_code
        `, scoped([date])),
        query(`
          SELECT DATE_FORMAT(v.date_visite, '%Y-%m-%d') AS day, COUNT(*) AS visites
          FROM visites v
          WHERE v.deleted_at IS NULL AND v.date_visite <= CURDATE() AND v.date_visite >= DATE_SUB(?, INTERVAL 21 DAY)${visitScope}
          GROUP BY day ORDER BY day DESC
        `, scoped([latest]))
      ])

      const salesByKey = new Map(sales.map(row => [`${row.commercial}|${row.client_code}`, Number(row.ca) || 0]))
      const paymentsByKey = new Map(payments.map(row => [`${row.commercial}|${row.client_code}`, Number(row.encaisse) || 0]))

      const teams = new Map()
      visits.forEach(row => {
        const commercial = row.commercial || 'Inconnu'
        if (!teams.has(commercial)) {
          teams.set(commercial, { code: commercial, name: names.get(commercial) || commercial, visits: [] })
        }
        const key = `${commercial}|${row.client_code}`
        const position = validGps(row.latitude, row.longitude) || validGps(row.client_latitude, row.client_longitude)
        const isSale = row.type === 'bl'
        teams.get(commercial).visits.push({
          visite_code: row.visite_code,
          client_code: row.client_code,
          client_nom: trimOrNull(row.client_nom) || row.client_code,
          type: row.type,
          outcome: isSale ? 'vente' : row.type === 'visite' ? 'sans_vente' : row.type,
          cause: row.cause,
          heure_debut: row.heure_debut,
          heure_fin: row.heure_fin,
          duree_min: Number.isFinite(Number(row.end_sec)) && Number.isFinite(Number(row.start_sec)) && Number(row.end_sec) >= Number(row.start_sec)
            ? round((Number(row.end_sec) - Number(row.start_sec)) / 60, 0)
            : null,
          // CA rattache au premier passage "vente" chez ce client ce jour-la (pas de lien
          // direct visite -> document dans l'ERP).
          ca: isSale && salesByKey.has(key) ? round(salesByKey.get(key)) : 0,
          encaisse: paymentsByKey.has(key) ? round(paymentsByKey.get(key)) : 0,
          gps: position,
          gps_source: validGps(row.latitude, row.longitude) ? 'visite' : position ? 'client' : null,
          in_tour: String(row.inTournee) === '1'
        })
        if (isSale) salesByKey.delete(key)
        paymentsByKey.delete(key)
      })

      const summaries = [...teams.values()].map(team => {
        const located = team.visits.filter(visit => visit.gps)
        let km = 0
        for (let index = 1; index < located.length; index += 1) {
          const step = haversineKm(located[index - 1].gps, located[index].gps)
          if (step < 150) km += step
        }
        const ventes = team.visits.filter(visit => visit.outcome === 'vente').length
        const last = team.visits[team.visits.length - 1] || null
        return {
          ...team,
          stats: {
            visites: team.visits.length,
            ventes,
            sans_vente: team.visits.filter(visit => visit.outcome === 'sans_vente').length,
            taux_conversion: ratio(ventes, team.visits.length),
            ca: round(team.visits.reduce((sum, visit) => sum + visit.ca, 0)),
            encaisse: round(team.visits.reduce((sum, visit) => sum + visit.encaisse, 0)),
            premiere_visite: team.visits[0]?.heure_debut || null,
            derniere_visite: last?.heure_fin || last?.heure_debut || null,
            km_estimes: round(km, 1),
            sans_gps: team.visits.length - located.length
          },
          last_position: [...located].pop()?.gps || null,
          last_client: last ? last.client_nom : null
        }
      }).sort((a, b) => b.stats.visites - a.stats.visites)

      let plannedTours = []
      try {
        plannedTours = await query(`
          SELECT o.tournee_code, TRIM(o.commercial_code) AS commercial, COUNT(*) AS planned,
                 SUM(o.execution_status <> 'pending') AS executed, SUM(o.purchase_made = 1) AS purchases,
                 COALESCE(l.status, 'PLANNED') AS status
          FROM dashboard_sales_visit_outcome o
          LEFT JOIN dashboard_sales_tour_lifecycle l ON l.tournee_code = o.tournee_code
          WHERE o.planned_date = ?${code ? ' AND TRIM(o.commercial_code) = ?' : ''}
          GROUP BY o.tournee_code, commercial, l.status
        `, scoped([date]))
      } catch (error) {
        plannedTours = []
      }

      return res.json({
        status: 'success',
        date,
        latest_data_date: latest,
        is_today: date === today,
        scope: { commercial_code: code, forced: scope.forced },
        totals: {
          commerciaux: summaries.length,
          visites: summaries.reduce((sum, team) => sum + team.stats.visites, 0),
          ventes: summaries.reduce((sum, team) => sum + team.stats.ventes, 0),
          ca: round(summaries.reduce((sum, team) => sum + team.stats.ca, 0)),
          encaisse: round(summaries.reduce((sum, team) => sum + team.stats.encaisse, 0))
        },
        commercials: summaries,
        planned_tours: plannedTours.map(row => ({
          tournee_code: row.tournee_code,
          commercial: row.commercial,
          commercial_name: names.get(row.commercial) || row.commercial,
          planned: Number(row.planned) || 0,
          executed: Number(row.executed) || 0,
          purchases: Number(row.purchases) || 0,
          status: row.status
        })),
        recent_days: recentDays.map(row => ({ date: row.day, visites: Number(row.visites) || 0 }))
      })
    } catch (error) {
      console.error('[INSIGHTS_LIVE]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la lecture du suivi terrain.' })
    }
  })

  // ---------------------------------------------------------------- Fiche client
  app.get('/api/insights/clients', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const term = String(req.query?.q || '').trim()
      if (term.length < 2) return res.json({ status: 'success', clients: [] })
      const like = `%${term.replace(/[\\%_]/g, char => '\\' + char)}%`
      const params = [term, like, like]
      let scopeFilter = ''
      if (scope.forced && scope.code) {
        scopeFilter = ' AND TRIM(c.user_code) = ?'
        params.push(scope.code)
      }
      const rows = await query(`
        SELECT c.code, c.nom, c.region, c.delegation, c.routing_code, TRIM(c.user_code) AS commercial,
               DATE_FORMAT(c.date_dernier_bl, '%Y-%m-%d') AS date_dernier_bl
        FROM clients c
        WHERE c.deleted_at IS NULL AND (c.code = ? OR c.code LIKE ? OR c.nom LIKE ?)${scopeFilter}
        ORDER BY (c.code = ?) DESC, c.nom
        LIMIT 20
      `, [...params, term])
      return res.json({
        status: 'success',
        clients: rows.map(row => ({
          code: String(row.code).trim(),
          nom: trimOrNull(row.nom) || String(row.code).trim(),
          region: trimOrNull(row.region),
          delegation: trimOrNull(row.delegation),
          routing_code: trimOrNull(row.routing_code),
          commercial: row.commercial,
          date_dernier_bl: row.date_dernier_bl
        }))
      })
    } catch (error) {
      console.error('[INSIGHTS_CLIENT_SEARCH]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la recherche client.' })
    }
  })

  app.get('/api/insights/clients/:code', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const scope = resolveCommercialScope(req)
      const clientCode = String(req.params?.code || '').trim()
      if (!clientCode) return res.status(400).json({ status: 'error', message: 'Code client requis.' })
      const [client] = await query(`
        SELECT c.id, c.code, c.nom, c.prenom, c.adresse_facturation, c.adresse_livraison, c.mobile, c.fixe, c.email,
               c.region, c.gouvernorat, c.delegation, c.localite, c.routing_code, TRIM(c.user_code) AS commercial,
               c.latitude, c.longitude, c.potentiel, c.classement, c.categorie, c.isactif, c.bloque,
               c.plafond_credit, c.delai_paiement, c.mode_paiement, c.magasin,
               DATE_FORMAT(c.date_creation, '%Y-%m-%d') AS date_creation,
               DATE_FORMAT(c.date_dernier_bl, '%Y-%m-%d') AS date_dernier_bl,
               DATE_FORMAT(c.date_dernier_visite, '%Y-%m-%d') AS date_dernier_visite
        FROM clients c
        WHERE c.deleted_at IS NULL AND c.code = ?
        LIMIT 1
      `, [clientCode])
      if (!client) return res.status(404).json({ status: 'error', message: `Client ${clientCode} introuvable.` })
      if (scope.forced && scope.code && client.commercial !== scope.code) {
        return res.status(403).json({ status: 'error', message: "Ce client n'est pas rattache a votre secteur." })
      }

      const reference = await latestDataDate()
      const from = addDays(reference, -364)
      const visitsFrom = addDays(reference, -89)
      const names = await commercialNames()

      const [monthly, weekdays, families, recentDocs, payments, paymentTotals, visits, visitTotals, causes, purchaseDays] = await Promise.all([
        query(`
          SELECT DATE_FORMAT(e.effective_doc_date, '%Y-%m') AS month, SUM(e.net_a_payer) AS ca, COUNT(*) AS docs
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.client_code_trimmed = ? AND e.effective_doc_date BETWEEN ? AND ?
          GROUP BY month ORDER BY month
        `, [clientCode, from, reference]),
        query(`
          SELECT DAYOFWEEK(e.effective_doc_date) - 1 AS weekday, COUNT(DISTINCT e.effective_doc_date) AS days
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.client_code_trimmed = ? AND e.effective_doc_date BETWEEN ? AND ?
          GROUP BY weekday
        `, [clientCode, from, reference]),
        query(`
          SELECT COALESCE(NULLIF(TRIM(sf.libelle), ''), 'Autres') AS famille, SUM(l.quantite) AS qte, SUM(l.total_net) AS ca
          FROM lignecommercials l
          JOIN entetecommercials e ON e.code = l.entetecommercial_code
          LEFT JOIN produits p ON p.code = l.produit_code
          LEFT JOIN sousfamilles sf ON sf.code = p.sousfamille_code
          WHERE ${salesDocCondition('e')} AND e.client_code_trimmed = ? AND e.effective_doc_date BETWEEN ? AND ?
          GROUP BY famille ORDER BY ca DESC LIMIT 8
        `, [clientCode, from, reference]),
        query(`
          SELECT e.code, e.type_norm AS type, DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d') AS date,
                 e.net_a_payer, ${docCommercialExpr('e')} AS commercial
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.client_code_trimmed = ?
          ORDER BY e.effective_doc_date DESC, e.id DESC LIMIT 8
        `, [clientCode]),
        query(`
          SELECT DATE_FORMAT(p.date, '%Y-%m-%d') AS date, p.montant, p.espece, p.cheque, p.traite, p.virement,
                 TRIM(p.commercial_code) AS commercial
          FROM paiements p
          WHERE ${paymentCondition('p')} AND p.client_code_trimmed = ?
          ORDER BY p.date DESC, p.id DESC LIMIT 8
        `, [clientCode]),
        query(`
          SELECT COALESCE(SUM(p.montant), 0) AS total, COUNT(*) AS count
          FROM paiements p
          WHERE ${paymentCondition('p')} AND p.client_code_trimmed = ? AND p.date BETWEEN ? AND ?
        `, [clientCode, from, reference]),
        query(`
          SELECT DATE_FORMAT(v.date_visite, '%Y-%m-%d') AS date, TIME_FORMAT(v.heure_debut, '%H:%i') AS heure,
                 v.type, NULLIF(TRIM(v.cause), '') AS cause, TRIM(v.user_code) AS commercial
          FROM visites v
          WHERE v.deleted_at IS NULL AND TRIM(v.client_code) = ?
          ORDER BY v.date_visite DESC, v.heure_debut DESC LIMIT 10
        `, [clientCode]),
        query(`
          SELECT COUNT(*) AS visites, SUM(v.type = 'bl') AS ventes
          FROM visites v
          WHERE v.deleted_at IS NULL AND TRIM(v.client_code) = ? AND v.date_visite BETWEEN ? AND ?
        `, [clientCode, visitsFrom, reference]),
        query(`
          SELECT COALESCE(NULLIF(TRIM(v.cause), ''), 'Non precisee') AS cause, COUNT(*) AS total
          FROM visites v
          WHERE v.deleted_at IS NULL AND v.type = 'visite' AND TRIM(v.client_code) = ? AND v.date_visite BETWEEN ? AND ?
          GROUP BY cause ORDER BY total DESC LIMIT 5
        `, [clientCode, visitsFrom, reference]),
        query(`
          SELECT DATE_FORMAT(e.effective_doc_date, '%Y-%m-%d') AS day, SUM(e.net_a_payer) AS ca
          FROM entetecommercials e
          WHERE ${salesDocCondition('e')} AND e.client_code_trimmed = ? AND e.effective_doc_date BETWEEN ? AND ?
          GROUP BY day ORDER BY day
        `, [clientCode, from, reference])
      ])

      const totalCa = monthly.reduce((sum, row) => sum + (Number(row.ca) || 0), 0)
      const totalDocs = monthly.reduce((sum, row) => sum + (Number(row.docs) || 0), 0)
      const days = purchaseDays.map(row => row.day)
      const gaps = days.slice(1).map((day, index) => daysBetween(days[index], day)).filter(gap => gap > 0)
      const sortedGaps = [...gaps].sort((a, b) => a - b)
      const medianGap = sortedGaps.length ? sortedGaps[Math.floor(sortedGaps.length / 2)] : null
      const lastPurchase = days[days.length - 1] || null
      const daysSinceLast = lastPurchase ? daysBetween(lastPurchase, reference) : null
      const dayAmounts = purchaseDays.map(row => Number(row.ca) || 0).sort((a, b) => a - b)
      const weekdayTotal = weekdays.reduce((sum, row) => sum + (Number(row.days) || 0), 0)
      const weekdayDistribution = WEEKDAY_LABELS.map((label, index) => {
        const match = weekdays.find(row => Number(row.weekday) === index)
        const count = match ? Number(match.days) || 0 : 0
        return { weekday: index, label, days: count, share: ratio(count, weekdayTotal) }
      })
      const preferred = [...weekdayDistribution].sort((a, b) => b.days - a.days)[0]

      // Mois sans achat inclus (barre a 0) pour une courbe lisible sur 12 mois.
      const monthMap = new Map(monthly.map(row => [row.month, row]))
      const months = []
      for (let offset = 11; offset >= 0; offset -= 1) {
        const anchor = new Date(Date.parse(reference.slice(0, 7) + '-01T00:00:00Z'))
        anchor.setUTCMonth(anchor.getUTCMonth() - offset)
        const key = anchor.toISOString().slice(0, 7)
        const row = monthMap.get(key)
        months.push({ month: key, ca: round(row?.ca), docs: Number(row?.docs) || 0 })
      }

      // Cadence en retard : plus de 1,5 x l'intervalle habituel sans achat.
      let status = 'regulier'
      if (!lastPurchase) status = 'inactif'
      else if (medianGap && daysSinceLast > Math.max(21, medianGap * 3)) status = 'perdu'
      else if (medianGap && daysSinceLast > medianGap * 1.5) status = 'a_risque'

      let balance = null
      try {
        const [profile] = await loadRecoveryProfiles({
          clientIds: [client.id],
          referenceDate: reference,
          queryRows: recoveryQueryRows,
          logger: { log() {}, info() {}, warn() {}, error() {} }
        })
        if (profile) {
          balance = {
            total_balance: profile.credit?.total_balance ?? 0,
            due_amount: profile.credit?.due_amount ?? 0,
            days_past_due: profile.credit?.days_past_due ?? null,
            oldest_credit_date: profile.credit?.oldest_credit_date ?? null,
            client_credit_balance: profile.credit?.client_credit_balance ?? 0,
            age_buckets: {
              '0_30': profile.credit?.age_bucket_0_30 ?? 0,
              '31_60': profile.credit?.age_bucket_31_60 ?? 0,
              '61_90': profile.credit?.age_bucket_61_90 ?? 0,
              '90_plus': profile.credit?.age_bucket_90_plus ?? 0
            },
            usual_payment_amount: profile.payment_behavior?.usual_payment_amount ?? null,
            payment_cadence_days: profile.payment_behavior?.payment_cadence_days ?? null,
            last_payment_date: profile.payment_behavior?.last_payment_date ?? null,
            payment_history_start: profile.diagnostics?.payment_history_start ?? null,
            excluded_before_history_amount: profile.diagnostics?.excluded_before_history_amount ?? 0
          }
        }
      } catch (error) {
        balance = null
      }

      let prediction = null
      try {
        const [row] = await query(`
          SELECT i.prob_achat, i.predicted_ca, i.predicted_ca_if_buy, i.predicted_qte, i.vip_score, i.predicted_score,
                 i.best_commercial_code, DATE_FORMAT(r.request_date, '%Y-%m-%d') AS target_date,
                 DATE_FORMAT(i.created_at, '%Y-%m-%d %H:%i') AS created_at
          FROM ia_prediction_items i
          LEFT JOIN ia_prediction_runs r ON r.run_code = i.run_code
          WHERE TRIM(i.client_code) = ?
          ORDER BY i.created_at DESC, i.id DESC LIMIT 1
        `, [clientCode])
        if (row) {
          prediction = {
            prob_achat: row.prob_achat == null ? null : round(row.prob_achat, 1),
            predicted_ca: row.predicted_ca == null ? null : round(row.predicted_ca),
            predicted_ca_if_buy: row.predicted_ca_if_buy == null ? null : round(row.predicted_ca_if_buy),
            predicted_qte: row.predicted_qte == null ? null : Number(row.predicted_qte),
            score: row.predicted_score == null ? null : round(row.predicted_score, 1),
            best_commercial: row.best_commercial_code || null,
            target_date: row.target_date || null,
            created_at: row.created_at
          }
        }
      } catch (error) {
        prediction = null
      }

      const visitCount = Number(visitTotals?.[0]?.visites) || 0
      const saleVisits = Number(visitTotals?.[0]?.ventes) || 0
      return res.json({
        status: 'success',
        reference_date: reference,
        client: {
          id: client.id,
          code: String(client.code).trim(),
          nom: trimOrNull(
            [trimOrNull(client.nom), trimOrNull(client.prenom)]
              .filter((part, index, parts) => part && parts.indexOf(part) === index)
              .join(' ')
          ) || String(client.code).trim(),
          adresse: trimOrNull(client.adresse_livraison) || trimOrNull(client.adresse_facturation),
          telephone: trimOrNull(client.mobile) || trimOrNull(client.fixe),
          email: trimOrNull(client.email),
          region: trimOrNull(client.region),
          gouvernorat: trimOrNull(client.gouvernorat),
          delegation: trimOrNull(client.delegation),
          localite: trimOrNull(client.localite),
          routing_code: trimOrNull(client.routing_code),
          commercial: client.commercial,
          commercial_name: names.get(client.commercial) || client.commercial,
          gps: validGps(client.latitude, client.longitude),
          potentiel: client.potentiel == null ? null : Number(client.potentiel),
          classement: trimOrNull(client.classement),
          categorie: trimOrNull(client.categorie),
          magasin: trimOrNull(client.magasin),
          actif: String(client.isactif) === '1',
          bloque: String(client.bloque) === '1',
          plafond_credit: Number(client.plafond_credit) || 0,
          delai_paiement: Number(client.delai_paiement) || 0,
          mode_paiement: trimOrNull(client.mode_paiement),
          date_creation: client.date_creation,
          date_dernier_bl: client.date_dernier_bl,
          date_dernier_visite: client.date_dernier_visite
        },
        sales: {
          period: { from, to: reference },
          ca_12m: round(totalCa),
          docs_12m: totalDocs,
          panier_moyen: totalDocs > 0 ? round(totalCa / totalDocs) : 0,
          panier_median: dayAmounts.length ? round(dayAmounts[Math.floor(dayAmounts.length / 2)]) : 0,
          jours_achat: days.length,
          dernier_achat: lastPurchase,
          jours_depuis_dernier_achat: daysSinceLast,
          intervalle_median_jours: medianGap,
          statut: status,
          jour_prefere: preferred && preferred.days > 0 ? preferred.label : null,
          months,
          weekdays: weekdayDistribution,
          families: families.map(row => ({ famille: row.famille, qte: round(row.qte, 0), ca: round(row.ca) })),
          recent_docs: recentDocs.map(row => ({
            code: row.code,
            type: row.type,
            date: row.date,
            montant: round(row.net_a_payer),
            commercial: row.commercial,
            commercial_name: names.get(row.commercial) || row.commercial
          }))
        },
        payments: {
          total_12m: round(paymentTotals?.[0]?.total),
          count_12m: Number(paymentTotals?.[0]?.count) || 0,
          recent: payments.map(row => ({
            date: row.date,
            montant: round(row.montant),
            mode: Number(row.cheque) > 0 ? 'Cheque' : Number(row.traite) > 0 ? 'Traite' : Number(row.virement) > 0 ? 'Virement' : 'Especes',
            commercial: row.commercial
          }))
        },
        balance,
        visits: {
          period_days: 90,
          visites_90j: visitCount,
          ventes_90j: saleVisits,
          taux_conversion: ratio(saleVisits, visitCount),
          causes: causes.map(row => ({ cause: row.cause, total: Number(row.total) || 0 })),
          recent: visits.map(row => ({
            date: row.date,
            heure: row.heure,
            type: row.type,
            outcome: row.type === 'bl' ? 'vente' : row.type === 'visite' ? 'sans_vente' : row.type,
            cause: row.cause,
            commercial: row.commercial,
            commercial_name: names.get(row.commercial) || row.commercial
          }))
        },
        prediction
      })
    } catch (error) {
      console.error('[INSIGHTS_CLIENT]', error.message)
      return res.status(500).json({ status: 'error', message: error.message || 'Erreur pendant la lecture de la fiche client.' })
    }
  })
}

module.exports = {
  registerInsightsRoutes,
  validGps,
  haversineKm,
  salesDocCondition,
  docCommercialExpr,
  trimOrNull,
  addDays,
  daysBetween,
  isIsoDate,
  resolveCommercialScope
}
