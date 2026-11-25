const test = require('node:test')
const assert = require('node:assert/strict')

const { buildStockOverview, resolveStockStatus } = require('../stock_insights_routes')

const products = [
  { code: 'A', libelle: 'Harissa 170g', prix_ttc: 2.7, actif: 1, famille: 'Conserves' },
  { code: 'B', libelle: 'Sucre glace', prix_ttc: 56.7, actif: 1, famille: null },
  { code: 'C', libelle: 'Olive', prix_ttc: 10, actif: 1, famille: null },
  { code: 'D', libelle: 'Ancien produit', prix_ttc: 5, actif: 0, famille: null }
]
const depotStock = [
  { produit_code: 'A', quantite: 100, reservation: 10 },
  { produit_code: 'B', quantite: 0, reservation: 0 },
  { produit_code: 'C', quantite: 40, reservation: 0 }
]
const truckStock = [
  { depot_code: 'C1', produit_code: 'A', quantite: 20 },
  { depot_code: 'C2', produit_code: 'A', quantite: 30 },
  { depot_code: 'C1', produit_code: 'B', quantite: 2 }
]
const sales = [
  { produit_code: 'A', qte: 300, ca: 810, clients: 40 },
  { produit_code: 'B', qte: 50, ca: 2835, clients: 12 }
]

test('status follows coverage in selling days', () => {
  assert.equal(resolveStockStatus({ stock: 0, soldQty: 5, coverageDays: 0 }), 'rupture')
  assert.equal(resolveStockStatus({ stock: 2, soldQty: 5, coverageDays: 2 }), 'critique')
  assert.equal(resolveStockStatus({ stock: 10, soldQty: 5, coverageDays: 5 }), 'a_surveiller')
  assert.equal(resolveStockStatus({ stock: 50, soldQty: 5, coverageDays: 20 }), 'ok')
  assert.equal(resolveStockStatus({ stock: 50, soldQty: 0, coverageDays: null }), 'dormant')
  assert.equal(resolveStockStatus({ stock: 0, soldQty: 0, coverageDays: null }), 'jamais_vendu')
  assert.equal(resolveStockStatus({ stock: 0, soldQty: 0, coverageDays: null, lastSaleDate: '2026-05-15' }), 'plus_vendu')
})

test('company view adds depot and every truck', () => {
  const overview = buildStockOverview({ products, depotStock, truckStock, sales, sellingDays: 25 })
  const a = overview.rows.find(row => row.code === 'A')
  assert.equal(a.stock_depot, 100)
  assert.equal(a.stock_camions, 50)
  assert.equal(a.stock_total, 150)
  assert.deepEqual(a.stock_par_camion, { C1: 20, C2: 30 })
  assert.equal(a.vente_jour_moy, 12)
  assert.equal(a.couverture_jours, 12.5)
  assert.equal(a.statut, 'ok')
  assert.equal(a.rang_vente, 1)

  const b = overview.rows.find(row => row.code === 'B')
  assert.equal(b.couverture_jours, 1)
  assert.equal(b.statut, 'critique')
  assert.equal(b.rang_vente, 2)

  assert.equal(overview.rows.find(row => row.code === 'C').statut, 'dormant')
  assert.equal(overview.rows.find(row => row.code === 'D').statut, 'jamais_vendu')
  assert.equal(overview.totals.stock_depot, 140)
  assert.equal(overview.totals.stock_camions, 52)
  assert.equal(overview.totals.produits_vendus, 2)
})

test('truck view ignores the central depot and other trucks', () => {
  const overview = buildStockOverview({ products, depotStock, truckStock, sales, sellingDays: 25, truckCode: 'C1' })
  const a = overview.rows.find(row => row.code === 'A')
  assert.equal(a.stock_depot, 0)
  assert.equal(a.stock_total, 20)
  assert.deepEqual(a.stock_par_camion, { C1: 20 })
  assert.equal(overview.rows.find(row => row.code === 'C').statut, 'jamais_vendu')
})

test('negative ERP stock keeps its real value and is reported as an anomaly', () => {
  const overview = buildStockOverview({
    products: [products[0]],
    depotStock: [{ produit_code: 'A', quantite: -6, reservation: 0 }],
    truckStock: [{ depot_code: 'C1', produit_code: 'A', quantite: 24 }, { depot_code: 'C2', produit_code: 'A', quantite: -2 }],
    sales: [{ produit_code: 'A', qte: 120, ca: 300, clients: 9 }],
    sellingDays: 20
  })
  const a = overview.rows[0]
  assert.equal(a.stock_depot, -6)
  assert.equal(a.stock_camions, 22)
  assert.equal(a.stock_total, 16)
  assert.equal(a.stock_negatif, true)
  assert.equal(a.statut, 'anomalie')
  assert.equal(a.couverture_jours, null)
  assert.equal(a.valeur_stock, 0)
  assert.deepEqual(a.anomalies, [
    { type: 'stock_negatif', lieu: 'depot', quantite: -6 },
    { type: 'stock_negatif', lieu: 'camion C2', quantite: -2 }
  ])
  assert.equal(overview.totals.stock_depot, -6)
  assert.equal(overview.totals.produits_stock_negatif, 1)
  assert.equal(overview.counts.anomalie, 1)

  // Vue du camion C1 : son propre stock est juste, aucune anomalie a lui imputer.
  const truck = buildStockOverview({
    products: [products[0]],
    depotStock: [{ produit_code: 'A', quantite: -6, reservation: 0 }],
    truckStock: [{ depot_code: 'C1', produit_code: 'A', quantite: 24 }],
    sales: [{ produit_code: 'A', qte: 120, ca: 300, clients: 9 }],
    sellingDays: 20,
    truckCode: 'C1'
  }).rows[0]
  assert.equal(truck.statut, 'a_surveiller')
  assert.equal(truck.couverture_jours, 4)
  assert.deepEqual(truck.anomalies, [])
})

test('product codes typed with extra spaces are reported without changing the figures', () => {
  const overview = buildStockOverview({
    products: [products[0]],
    depotStock: [{ produit_code: 'A', quantite: 100, reservation: 0 }],
    truckStock: [],
    sales: [{ produit_code: 'A ', qte: 10, ca: 27, clients: 2 }],
    sellingDays: 10,
    codeIssues: [{ produit_code: 'A ', lignes: 250 }]
  })
  const a = overview.rows[0]
  assert.equal(a.qte_vendue, 10)
  assert.equal(a.statut, 'ok')
  assert.deepEqual(a.anomalies, [{ type: 'code_espace', lignes: 250 }])
  assert.equal(overview.totals.produits_code_espace, 1)
})

test('no coverage when nothing was sold', () => {
  const overview = buildStockOverview({ products, depotStock, truckStock, sales: [], sellingDays: 0 })
  assert.ok(overview.rows.every(row => row.couverture_jours === null && row.rang_vente === undefined))
})

test('products out of stock and not sold in the period keep their last sale date', () => {
  const overview = buildStockOverview({
    products,
    depotStock: [],
    truckStock: [],
    sales: [],
    sellingDays: 25,
    lastSales: [{ produit_code: 'C', last_sale: '2026-05-15', qte_total: 619 }]
  })
  const c = overview.rows.find(row => row.code === 'C')
  assert.equal(c.statut, 'plus_vendu')
  assert.equal(c.derniere_vente, '2026-05-15')
  assert.equal(c.qte_vendue_historique, 619)
  const d = overview.rows.find(row => row.code === 'D')
  assert.equal(d.statut, 'jamais_vendu')
  assert.equal(d.derniere_vente, null)
  assert.equal(overview.counts.plus_vendu, 1)
  assert.equal(overview.counts.jamais_vendu, 3)
})
