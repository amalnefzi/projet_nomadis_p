const { normalizeConsultationDates } = require('./tourConsultationDates')

// A historical sales report contains observed documents only. Predictions and
// recommended baskets belong to saved plan snapshots, never to this calculation.
function aggregateHistoricalSales(rows) {
  const clients = new Map()
  for (const row of rows) {
    const code = String(row.client_code || '').trim()
    if (!code) continue
    if (!clients.has(code)) clients.set(code, { client_code: code, actual_ca: 0, actual_quantity: 0, documents: new Set(), products: new Map() })
    const client = clients.get(code)
    if (!client.documents.has(row.doc_code)) {
      client.actual_ca += Number(row.net_a_payer) || 0
      client.documents.add(row.doc_code)
    }
    const quantity = Number(row.quantity) || 0
    client.actual_quantity += quantity
    if (row.product_code) client.products.set(row.product_code, (client.products.get(row.product_code) || 0) + quantity)
  }
  return [...clients.values()].map(client => ({
    client_code: client.client_code,
    actual_ca: Math.round(client.actual_ca * 1000) / 1000,
    actual_quantity: client.actual_quantity,
    documents_count: client.documents.size,
    products: [...client.products].map(([product_code, quantity]) => ({ product_code, quantity }))
  })).sort((a, b) => a.client_code.localeCompare(b.client_code))
}

async function historicalSalesReport(query, filters) {
  const dates = normalizeConsultationDates(filters)
  const from = dates.date || dates.dateFrom
  const to = dates.date || dates.dateTo
  if (!from) { const error = new Error('Selectionnez une date ou une periode pour le rapport historique.'); error.statusCode = 400; throw error }
  const params = [from, to]
  let commercialCondition = ''
  if (filters.commercialCode) {
    commercialCondition = "AND COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) = ?"
    params.push(filters.commercialCode)
  }
  const rows = await query(`SELECT e.client_code, e.code AS doc_code,
      e.net_a_payer, l.produit_code AS product_code, SUM(l.quantite) AS quantity
    FROM entetecommercials e
    LEFT JOIN lignecommercials l ON l.entetecommercial_code = e.code
    WHERE DATE(e.date) BETWEEN ? AND ?
      AND e.type IN ('bl', 'blf', 'facture')
      AND (e.deleted_at IS NULL OR DATE(e.deleted_at) > ?)
      ${commercialCondition}
    GROUP BY e.client_code, e.code, e.net_a_payer, l.produit_code`,
  // Keep dates before the optional commercial parameter in SQL order.
  [from, to, to, ...params.slice(2)])
  const clients = aggregateHistoricalSales(rows)
  return {
    status: 'success', kind: 'historical_actuals', date_from: from, date_to: to,
    clients, actual_ca_total: Math.round(clients.reduce((sum, client) => sum + client.actual_ca, 0) * 1000) / 1000,
    actual_quantity_total: clients.reduce((sum, client) => sum + client.actual_quantity, 0)
  }
}

module.exports = { aggregateHistoricalSales, historicalSalesReport }
