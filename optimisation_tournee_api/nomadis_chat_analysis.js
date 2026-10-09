'use strict'

const { historicalSalesReport } = require('./historical_sales_service')
const { isStrictIsoDate } = require('./dashboardDateGuard')

const round = value => Math.round(value * 1000) / 1000
const normalize = text => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
const shift = (date, days) => { const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10) }

function analysisRequest(messages, today) {
  const original = messages.at(-1).content
  const text = normalize(original)
  const analytical = /analys|analyz|7allel|7alel|حلل|baisse|declin|drop|n9as|na9s|نقص|priorit|\bvisit\b|visiter|nzour|نزور|ventes|sales|\bca\b|مبيعات|chiffre d.affaires/.test(text)
  if (!analytical || /comment utiliser|how to use|kifech nesta[3a]mel/.test(text)) return null
  if (/produit|product|stock|panier|basket|\bregion\b|\broute\b/.test(text)) return { kind: 'clarify', message: 'unsupported' }
  if (/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/.test(text)) return { kind: 'clarify', message: 'period' }
  let from = shift(today, -7), to = shift(today, -1)
  const explicit = original.match(/\d{4}-\d{2}-\d{2}/g) || []
  const daysMatch = text.match(/(?:last|derniers?|a5er|ekher)\s*(\d+)\s*(?:days?|jours?|nhar|nharat)/) || text.match(/(\d+)\s+derniers?\s+jours/)
  if (explicit.length) { from = explicit[0]; to = explicit[1] || from }
  else if (/aujourd|today|lyoum|اليوم/.test(text)) from = to = today
  else if (/yesterday|hier|elberah|البارح/.test(text)) from = to = shift(today, -1)
  else if (/semaine derniere|last week/.test(text)) {
    const monday = shift(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7))
    from = shift(monday, -7); to = shift(monday, -1)
  }
  else if (/cette semaine|this week/.test(text)) { from = shift(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7)); to = today }
  else if (/ce mois|this month|mois actuel|الشهر هذا/.test(text)) { from = today.slice(0, 7) + '-01'; to = today }
  else if (/mois dernier|last month/.test(text)) { to = shift(today.slice(0, 7) + '-01', -1); from = to.slice(0, 7) + '-01' }
  else if (daysMatch) {
    const days = Number(daysMatch[1])
    if (days < 1 || days > 31) return { kind: 'clarify', message: 'period' }
    from = shift(today, -days); to = shift(today, -1)
  }
  if (!isStrictIsoDate(from) || !isStrictIsoDate(to) || to < from || (Date.parse(to) - Date.parse(from)) / 86400000 > 30) {
    return { kind: 'clarify', message: 'period' }
  }
  const engine = /recovery|recouvrement/.test(text) ? 'recovery-coverage' : /next.best|v2/.test(text) ? 'next-best-visits' : /dashboard/.test(text) ? 'dashboard' : 'sales'
  const tour = original.match(/(?:tournee|tournée|tour|تورن[ةه])\s+(?:(?:de\s+)?(?:vente|sales|recouvrement|recovery|v2)\s+)?(?:code\s+)?["']?([A-Za-z0-9][A-Za-z0-9_-]*)/i)
  if (/tournee|tournée|\btour\b|تورن/.test(text) && !/visiter|nzour|نزور/.test(text)) {
    return tour && !['de', 'du', 'des', 'ma', 'mon', 'mes', 'les', 'la', 'demain', 'today', 'tomorrow'].includes(normalize(tour[1])) ? { kind: 'tour', code: tour[1], engine } : { kind: 'clarify', message: 'tour' }
  }
  if (engine === 'recovery-coverage') return { kind: 'clarify', message: 'tour' }
  const commercial = original.match(/(?:commercial|comm)\s+(?:code\s+)?["']?([A-Za-z0-9][A-Za-z0-9_-]*)/i)?.[1]
  const priority = /priorit|\bvisit\b|visiter|nzour|نزور|reactiv|relancer/.test(text)
  const client = original.match(/\bclient\s+(?:code\s+)?(?:["']([^"']+)["']|([A-Za-z0-9][A-Za-z0-9_-]*))/i)
  return { kind: priority ? 'priorities' : client ? 'client' : 'sales', from, to,
    commercial, search: client?.[1] || client?.[2] }
}

function salesComparison(current, previous) {
  const currentClients = new Map(current.clients.map(client => [client.client_code, client]))
  const previousClients = new Map(previous.clients.map(client => [client.client_code, client]))
  const clients = [...new Set([...currentClients.keys(), ...previousClients.keys()])].map(code => {
    const now = currentClients.get(code), before = previousClients.get(code)
    const actual = Number(now?.actual_ca) || 0, prior = Number(before?.actual_ca) || 0
    return { client_code: code, current_ca: round(actual), previous_ca: round(prior), delta: round(actual - prior),
      current_documents: now?.documents_count || 0, previous_documents: before?.documents_count || 0,
      status: !now && before ? 'inactive_in_period' : now && !before ? 'new_in_period' : 'active' }
  })
  const amount = Number(current.actual_ca_total) || 0, prior = Number(previous.actual_ca_total) || 0
  const delta = round(amount - prior)
  const currentDocs = current.clients.reduce((sum, client) => sum + client.documents_count, 0)
  const previousDocs = previous.clients.reduce((sum, client) => sum + client.documents_count, 0)
  return {
    current: { from: current.date_from, to: current.date_to, ca: round(amount), clients: current.clients.length, documents: currentDocs, quantity: current.actual_quantity_total },
    previous: { from: previous.date_from, to: previous.date_to, ca: round(prior), clients: previous.clients.length, documents: previousDocs, quantity: previous.actual_quantity_total },
    delta, change_pct: prior === 0 ? null : round(delta / prior * 100),
    current_average_document: currentDocs ? round(amount / currentDocs) : null,
    previous_average_document: previousDocs ? round(prior / previousDocs) : null,
    document_volume_effect: currentDocs && previousDocs ? round((currentDocs - previousDocs) * prior / previousDocs) : null,
    document_value_effect: currentDocs && previousDocs ? round(amount - currentDocs * prior / previousDocs) : null,
    declining_clients: clients.filter(client => client.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 5),
    growing_clients: clients.filter(client => client.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 5),
    inactive_clients: clients.filter(client => client.status === 'inactive_in_period').sort((a, b) => b.previous_ca - a.previous_ca).slice(0, 5),
    inactive_count: clients.filter(client => client.status === 'inactive_in_period').length,
    all_clients_count: clients.length
  }
}

function tourAnalysis(tour, mode = 'sales') {
  if (mode === 'recovery') {
    const converted = { ...tour, stops: (tour.stops || []).map(stop => ({ ...stop,
      execution_status: stop.removed_from_tour ? 'removed' : !stop.visit_outcome || stop.visit_outcome === 'OUTCOME_NOT_RECORDED' ? 'pending' : 'recorded',
      actual_ca: stop.amount_paid, predicted_ca: stop.planned_collection ?? stop.expected_collection_amount })) }
    return { ...tourAnalysis(converted), mode: 'recovery' }
  }
  const stops = tour.stops || []
  const known = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
  const paired = stops.filter(stop => stop.execution_status !== 'pending' && known(stop.actual_ca) && known(stop.predicted_ca))
  const observed = stops.filter(stop => stop.execution_status !== 'pending' && known(stop.actual_ca))
  return { code: tour.tournee_code, date: tour.date, clients: stops.length,
    pending: stops.filter(stop => stop.execution_status === 'pending').length,
    observed_clients: observed.length, comparable_clients: paired.length,
    actual_ca: round(observed.reduce((sum, stop) => sum + Number(stop.actual_ca), 0)),
    comparable_actual_ca: round(paired.reduce((sum, stop) => sum + Number(stop.actual_ca), 0)),
    comparable_predicted_ca: round(paired.reduce((sum, stop) => sum + Number(stop.predicted_ca), 0)),
    deviations: paired.map(stop => ({ client_code: stop.client_code, predicted: Number(stop.predicted_ca), actual: Number(stop.actual_ca), delta: round(Number(stop.actual_ca) - Number(stop.predicted_ca)) }))
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 5) }
}

function languageFor(messages, language) {
  if (language !== 'auto') return language
  const text = normalize(messages.at(-1).content)
  if (/\p{Script=Arabic}|chnowa|3lech|aalech|chbih|n9as|na9s|7allel|7alel|nzour|lyoum|ghodwa|nheb/iu.test(text)) return 'tn'
  if (/\b(analyze|analysis|sales|why|which|client performance|visit|tour performance)\b/.test(text)) return 'en'
  return 'fr'
}

const messages = {
  fr: { period: 'Précisez une date ou une période de 31 jours maximum (YYYY-MM-DD).', tour: 'Donnez le code exact de la tournée à analyser, et son moteur si vous le connaissez.', client: 'Aucun client actif correspondant dans votre périmètre. Donnez son code exact.', ambiguous: 'Plusieurs clients correspondent. Précisez le code exact.', unavailable: 'Impossible de lire les données nécessaires à l’analyse. Réessayez lorsque la source est disponible.' },
  en: { period: 'Specify a date or a period of up to 31 days (YYYY-MM-DD).', tour: 'Give the exact tour code to analyze, and its engine if known.', client: 'No matching active client in your scope. Please give the exact code.', ambiguous: 'Several clients match. Please give the exact code.', unavailable: 'The data needed for analysis is unavailable. Retry when the source is available.' },
  tn: { period: 'Aatini date wala periode max 31 nhar (YYYY-MM-DD).', tour: 'Aatini code exact mtaa tournee bch n7allelha, w moteur ken taarefou.', client: 'Ma l9itech client actif fil perimetre mteek. Aatini code exact.', ambiguous: 'Famma akther men client. Aatini code exact.', unavailable: 'Ma najamtech na9ra donnees elli nest7a9hom lel analyse. Jarreb ki ترجع source tekhdem.' }
}

function analysisUnavailable(language) { return messages[language].unavailable }

messages.fr.unsupported = 'Cette analyse couvre les ventes par période, client ou commercial et les résultats de tournée. Le filtre produit, stock, région ou route demandé ne sera pas appliqué. Précisez une analyse parmi ces sources.'
messages.en.unsupported = 'This analysis supports sales by period, client or sales representative, and tour results. The requested product, stock, region or route filter is not supported. Please choose one of the supported analyses.'
messages.tn.unsupported = 'N7allel ventes par periode, client wala commercial, w resultats tournee. Filtre produit, stock, region wala route mazelt ma yettaba9ch fil analyse hedhi. Aatini souel 3la source men hedhom.'

function renderAnalysis(data, kind, language) {
  const number = value => Number(value).toLocaleString(language === 'en' ? 'en-US' : 'fr-FR', { maximumFractionDigits: 3 })
  if (kind === 'tour') {
    const gap = round(data.comparable_actual_ca - data.comparable_predicted_ca)
    const lines = language === 'en' ? [
      `Tour ${data.code} · ${data.date}: ${data.clients} clients, ${data.pending} pending outcomes.`,
      `${data.mode === 'recovery' ? 'Recorded payments' : 'Recorded CA'}: ${number(data.actual_ca)} across ${data.observed_clients} clients with known results.`,
      `Comparable results (${data.comparable_clients} clients): actual ${number(data.comparable_actual_ca)}, ${data.mode === 'recovery' ? 'target' : 'predicted'} ${number(data.comparable_predicted_ca)}, difference ${number(gap)}.`
    ] : language === 'tn' ? [
      `Tournee ${data.code} · ${data.date}: ${data.clients} clients, ${data.pending} mazelt resultat mteehom pending.`,
      `${data.mode === 'recovery' ? 'Montant paye enregistre' : 'CA enregistre'}: ${number(data.actual_ca)} men ${data.observed_clients} clients aandhom resultat ma3rouf.`,
      `Comparaison 3la ${data.comparable_clients} clients: reel ${number(data.comparable_actual_ca)}, ${data.mode === 'recovery' ? 'objectif' : 'predit'} ${number(data.comparable_predicted_ca)}, ecart ${number(gap)}.`
    ] : [
      `Tournée ${data.code} · ${data.date} : ${data.clients} clients, ${data.pending} résultats en attente.`,
      `${data.mode === 'recovery' ? 'Paiements enregistrés' : 'CA enregistré'} : ${number(data.actual_ca)} sur ${data.observed_clients} clients avec résultat connu.`,
      `Comparaison sur ${data.comparable_clients} clients : réel ${number(data.comparable_actual_ca)}, ${data.mode === 'recovery' ? 'objectif' : 'prédit'} ${number(data.comparable_predicted_ca)}, écart ${number(gap)}.`
    ]
    lines.push(...data.deviations.map(item => `${item.client_code}: ${number(item.actual)} / ${number(item.predicted)} → ${number(item.delta)}`))
    lines.push(language === 'en' ? 'Pending or unknown results are excluded from the comparison.' : language === 'tn' ? 'Resultats pending wala inconnus ma 7sebt’homch zero fil comparaison.' : 'Les résultats en attente ou inconnus sont exclus de la comparaison.')
    if (data.mode === 'recovery') lines.push(language === 'en' ? 'Payments are visit records, not a reconciliation with accounting payments.' : language === 'tn' ? 'Montants payes hedhom saisie visites, moch rapprochement comptable.' : 'Les paiements correspondent aux résultats de visite saisis, sans rapprochement comptable.')
    return lines.join('\n\n')
  }
  const c = data.current, p = data.previous
  const change = `${number(data.delta)}${data.change_pct === null ? '' : ` (${number(data.change_pct)}%)`}`
  const lines = language === 'en' ? [
    `Sales analysis · ${c.from} → ${c.to}\nComparison: ${p.from} → ${p.to} (same number of days).`,
    `CA: ${number(c.ca)} vs ${number(p.ca)}; change ${change}.`,
    `Purchasing clients: ${c.clients} vs ${p.clients}. Documents: ${c.documents} vs ${p.documents}.`,
    `Average per document: ${c.documents ? number(data.current_average_document) : 'not available'} vs ${p.documents ? number(data.previous_average_document) : 'not available'}.`
  ] : language === 'tn' ? [
    `Analyse ventes · ${c.from} → ${c.to}\nComparaison: ${p.from} → ${p.to} (nafs nombre mtaa nharat).`,
    `CA: ${number(c.ca)} contre ${number(p.ca)}; changement ${change}.`,
    `Clients chrew: ${c.clients} contre ${p.clients}. Documents: ${c.documents} contre ${p.documents}.`,
    `Moyenne par document: ${c.documents ? number(data.current_average_document) : 'ma famech'} contre ${p.documents ? number(data.previous_average_document) : 'ma famech'}.`
  ] : [
    `Analyse ventes · ${c.from} → ${c.to}\nComparaison : ${p.from} → ${p.to} (même durée).`,
    `CA : ${number(c.ca)} contre ${number(p.ca)} ; variation ${change}.`,
    `Clients acheteurs : ${c.clients} contre ${p.clients}. Documents : ${c.documents} contre ${p.documents}.`,
    `Moyenne par document : ${c.documents ? number(data.current_average_document) : 'non disponible'} contre ${p.documents ? number(data.previous_average_document) : 'non disponible'}.`
  ]
  lines.splice(2, 0, language === 'en' ? `Overall CA ${data.delta > 0 ? 'increased' : data.delta < 0 ? 'decreased' : 'is unchanged'} on these periods; individual declines do not prove an overall drop.` : language === 'tn' ? `CA global ${data.delta > 0 ? 'tla3' : data.delta < 0 ? 'na9es' : 'ma tbaddelch'} fil periodes hedhom; baisse mtaa client wa7dou ma ta3nich baisse globale.` : `Le CA global ${data.delta > 0 ? 'augmente' : data.delta < 0 ? 'diminue' : 'est stable'} sur ces périodes ; une baisse par client ne prouve pas une baisse globale.`)
  if (data.document_volume_effect !== null) lines.push(language === 'en' ? `Arithmetic decomposition: document volume ${number(data.document_volume_effect)}, average value ${number(data.document_value_effect)}.` : language === 'tn' ? `Decomposition arithmetique: nombre documents ${number(data.document_volume_effect)}, moyenne document ${number(data.document_value_effect)}.` : `Décomposition arithmétique : nombre de documents ${number(data.document_volume_effect)}, montant moyen ${number(data.document_value_effect)}.`)
  const candidates = kind === 'priorities' ? data.inactive_clients : data.declining_clients
  lines.push(language === 'en' ? `${kind === 'priorities' ? 'Clients to check for reactivation' : 'Largest declining contributions'}:` : language === 'tn' ? `${kind === 'priorities' ? 'Clients tثبت m3ahom reactivation' : 'Akther clients saهموا fil baisse'}:` : `${kind === 'priorities' ? 'Clients à vérifier pour réactivation' : 'Principales contributions à la baisse'} :`)
  if (!candidates.length) lines.push(language === 'en' ? 'None identified in this comparison.' : language === 'tn' ? 'Ma famech fil comparaison hedhi.' : 'Aucun identifié dans cette comparaison.')
  lines.push(...candidates.map(client => `${client.client_code}: ${number(client.current_ca)} vs ${number(client.previous_ca)} → ${number(client.delta)}`))
  if (data.growing_clients.length && kind !== 'priorities') {
    lines.push(language === 'en' ? 'Growth offsetting the declines:' : language === 'tn' ? 'Clients elli ventes mteehom tla3et:' : 'Hausses qui compensent les baisses :')
    lines.push(...data.growing_clients.slice(0, 3).map(client => `${client.client_code}: +${number(client.delta)}`))
  }
  lines.push(language === 'en' ? `${data.inactive_count} previously purchasing clients have no documents in the current period. Check contact, availability and visit outcomes; these figures show contributions, not proven causes. Visit suggestions are not an optimized tour.` : language === 'tn' ? `${data.inactive_count} clients chrew 9bal ama ma aandhomch documents fil periode hedhi. Thabet fil contact, disponibilite w resultats visites: chiffres ywarriw contributions, ma yثبتوش sabab. Hethi suggestions, moch tournee optimisee.` : `${data.inactive_count} anciens clients acheteurs sans document sur la période. Vérifier contact, disponibilité et résultats des visites : les chiffres montrent des contributions, pas des causes prouvées. Les suggestions ne constituent pas une tournée optimisée.`)
  lines.push(language === 'en' ? 'Source: recorded BL/BLF/invoice documents, not accounting-deduplicated revenue.' : language === 'tn' ? 'Source: documents BL/BLF/factures enregistres, moch CA comptable deduplique.' : 'Source : documents BL/BLF/factures enregistrés, sans déduplication comptable.')
  return lines.join('\n\n')
}

async function executeAnalysis(request, { query, user, getTour, language }) {
  if (!['manager', 'commercial'].includes(user?.role)) { const error = new Error('Acces refuse.'); error.statusCode = 403; throw error }
  const commercial = user.role === 'commercial' ? user.commercial_code : request.commercial
  if (user.role === 'commercial' && !commercial) { const error = new Error('Perimetre commercial manquant.'); error.statusCode = 403; throw error }
  if (request.kind === 'clarify') return { reply: messages[language][request.message], kind: 'clarification', sources: [] }
  if (request.kind === 'tour') {
    let source
    try { source = await getTour({ tool: 'tour_detail', args: { tournee_code: request.code, engine: request.engine } }) }
    catch (error) {
      if (error.response?.status === 404 || error.statusCode === 404) return { reply: messages[language].tour, kind: 'clarification', sources: [] }
      throw error
    }
    const data = tourAnalysis(source.data.tour, request.engine === 'recovery-coverage' ? 'recovery' : 'sales')
    return { reply: renderAnalysis(data, 'tour', language), analysis: data, kind: 'analysis', sources: [{ label: 'Tournee validee', path: source.path }] }
  }
  let client
  if (request.kind === 'client') {
    const params = [request.search, request.search]
    if (commercial) params.push(commercial)
    const clients = await query(`SELECT code AS client_code, nom FROM clients WHERE deleted_at IS NULL AND isactif = '1'
      AND (code = ? OR nom = ?) ${commercial ? 'AND TRIM(user_code) = ?' : ''} ORDER BY code LIMIT 2`, params)
    if (clients.length !== 1) return { reply: messages[language][clients.length ? 'ambiguous' : 'client'], kind: 'clarification', sources: [] }
    client = clients[0]
  }
  const days = (Date.parse(request.to) - Date.parse(request.from)) / 86400000 + 1
  const previousFrom = shift(request.from, -days), previousTo = shift(request.from, -1)
  const reports = await Promise.all([
    historicalSalesReport(query, { dateFrom: request.from, dateTo: request.to, commercialCode: commercial }),
    historicalSalesReport(query, { dateFrom: previousFrom, dateTo: previousTo, commercialCode: commercial })
  ])
  if (client) for (const report of reports) {
    report.clients = report.clients.filter(row => row.client_code === client.client_code)
    report.actual_ca_total = report.clients.reduce((sum, row) => sum + row.actual_ca, 0)
    report.actual_quantity_total = report.clients.reduce((sum, row) => sum + row.actual_quantity, 0)
  }
  const data = salesComparison(...reports)
  const title = client ? `${client.nom} (${client.client_code})\n\n` : ''
  const scope = commercial || (language === 'en' ? 'all sales representatives' : language === 'tn' ? 'commerciaux lkol' : 'tous les commerciaux')
  const scopeLabel = language === 'en' ? 'Scope' : language === 'tn' ? 'Perimetre' : 'Périmètre'
  return { reply: `${scopeLabel}: ${scope}\n\n` + title + renderAnalysis(data, request.kind, language), analysis: data, kind: 'analysis', sources: [{ label: 'Ventes historiques comparees', path: '/api/tournees/history/sales' }] }
}

module.exports = { analysisRequest, salesComparison, tourAnalysis, executeAnalysis, languageFor, renderAnalysis, analysisUnavailable }
