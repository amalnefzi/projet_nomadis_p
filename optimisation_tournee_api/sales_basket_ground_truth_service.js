'use strict'

// Comparaison du panier PREDIT vs REEL, partagee entre "Dashboard actuel"
// (dashboard_sales_tour_lifecycle_service.js) et "Plan de tournees ventes"
// (sales_visit_feedback_service.js). Les deux moteurs de prediction restent separes ;
// seule cette logique de comparaison est commune, sur un schema produit unique :
//   { product_id, product_code, product_label, quantity }
//
// Le panier "Dashboard actuel" (row.produits = [{ nom, quantite }]) n'a pas de code
// produit : le matching retombe alors sur le libelle normalise (accents/casse ignores).

function normalizeText(value) {
  if (value == null) return null
  const normalized = String(value).trim()
  return normalized || null
}

function normalizeQuantity(value) {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Number(parsed.toFixed(3)) : null
}

function normalizeLabelKey(label) {
  return String(label || '')
    .toUpperCase()
    .trim()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
}

function matchKey(product = {}) {
  const code = normalizeText(product.product_code)
  if (code) return `code:${code.toUpperCase()}`
  const labelKey = normalizeLabelKey(product.product_label)
  return labelKey ? `label:${labelKey}` : null
}

// Accepte indifferemment le format V2 (product_code/product_label/estimated_quantity)
// et le format legacy (nom/quantite).
function normalizeProductBasket(products = []) {
  return (Array.isArray(products) ? products : [])
    .map(item => {
      const productCode = normalizeText(item?.product_code)
      const productLabel = normalizeText(item?.product_label ?? item?.nom)
      if (!productCode && !productLabel) return null
      return {
        product_id: normalizeText(item?.product_id),
        product_code: productCode,
        product_label: productLabel,
        quantity: normalizeQuantity(item?.quantity ?? item?.estimated_quantity ?? item?.quantite)
      }
    })
    .filter(Boolean)
}

// Compare un panier predit a un panier reel pour UNE visite :
//  - matched_products   : predits ET achetes (avec ecart de quantite)
//  - missed_products    : predits mais PAS achetes
//  - unexpected_products: achetes mais PAS predits (l'IA ne les a pas vus venir)
//  - basket_matches     : true seulement si le reel ne contient QUE des produits predits
//                         et qu'au moins un produit predit a ete achete
function compareProductBaskets(predictedProducts = [], actualProducts = []) {
  const predicted = normalizeProductBasket(predictedProducts)
  const actual = normalizeProductBasket(actualProducts)

  const predictedByKey = new Map()
  predicted.forEach(item => {
    const key = matchKey(item)
    if (key) predictedByKey.set(key, item)
  })
  const actualByKey = new Map()
  actual.forEach(item => {
    const key = matchKey(item)
    if (key) actualByKey.set(key, item)
  })

  const matchedProducts = []
  const missedProducts = []
  const unexpectedProducts = []

  for (const [key, predictedItem] of predictedByKey.entries()) {
    const actualItem = actualByKey.get(key)
    if (!actualItem) {
      missedProducts.push({
        product_code: predictedItem.product_code,
        product_label: predictedItem.product_label,
        predicted_quantity: predictedItem.quantity ?? 0,
        actual_quantity: 0,
        quantity_error: -(predictedItem.quantity ?? 0)
      })
    } else {
      const predictedQty = predictedItem.quantity ?? 0
      const actualQty = actualItem.quantity ?? 0
      matchedProducts.push({
        product_code: predictedItem.product_code,
        product_label: predictedItem.product_label || actualItem.product_label,
        predicted_quantity: predictedQty,
        actual_quantity: actualQty,
        quantity_error: Number((actualQty - predictedQty).toFixed(3))
      })
    }
  }

  for (const [key, actualItem] of actualByKey.entries()) {
    if (predictedByKey.has(key)) continue
    unexpectedProducts.push({
      product_code: actualItem.product_code,
      product_label: actualItem.product_label,
      predicted_quantity: 0,
      actual_quantity: actualItem.quantity ?? 0,
      quantity_error: actualItem.quantity ?? 0
    })
  }

  return {
    matched_products: matchedProducts,
    missed_products: missedProducts,
    unexpected_products: unexpectedProducts,
    basket_matches: unexpectedProducts.length === 0 && matchedProducts.length > 0,
    has_predicted_basket: predicted.length > 0,
    has_actual_basket: actual.length > 0
  }
}

// Agrege plusieurs comparaisons (une tournee, ou plusieurs) : taux de panier correct,
// produits les plus souvent manques / les plus souvent achetes "par surprise".
function summarizeProductBasketComparisons(comparisons = []) {
  const withBaskets = (Array.isArray(comparisons) ? comparisons : [])
    .filter(comparison => comparison && comparison.has_predicted_basket && comparison.has_actual_basket)

  const missedCounts = new Map()
  const unexpectedCounts = new Map()
  let basketMatchesCount = 0

  withBaskets.forEach(comparison => {
    if (comparison.basket_matches) basketMatchesCount += 1
    comparison.missed_products.forEach(product => {
      const label = product.product_label || product.product_code || 'Produit inconnu'
      missedCounts.set(label, (missedCounts.get(label) || 0) + 1)
    })
    comparison.unexpected_products.forEach(product => {
      const label = product.product_label || product.product_code || 'Produit inconnu'
      unexpectedCounts.set(label, (unexpectedCounts.get(label) || 0) + 1)
    })
  })

  const topEntries = (map, limit = 5) => [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([label, count]) => ({ product_label: label, count }))

  return {
    comparable_visits: withBaskets.length,
    basket_match_rate: withBaskets.length ? Number((basketMatchesCount / withBaskets.length).toFixed(3)) : null,
    top_missed_products: topEntries(missedCounts),
    top_unexpected_products: topEntries(unexpectedCounts)
  }
}

module.exports = {
  normalizeProductBasket,
  compareProductBaskets,
  summarizeProductBasketComparisons
}
