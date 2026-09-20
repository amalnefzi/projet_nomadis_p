// Helpers purs pour l'editeur de panier reel (repetable, une ligne par produit),
// partages entre DashboardSalesValidatedToursPanel.jsx (Dashboard actuel) et
// SalesValidatedToursPanel.jsx (Plan de tournees ventes / V2). Le panier PREDIT vient
// de deux formats differents (row.produits legacy vs recommended_products V2) : les
// deux panneaux normalisent avant d'appeler ces helpers, donc l'entree ici est deja
// { product_code, product_label, quantity }.

let draftKeySequence = 0

function nextDraftKey() {
  draftKeySequence += 1
  return `basket-line-${draftKeySequence}`
}

function normalizeText(value) {
  const normalized = String(value ?? '').trim()
  return normalized || null
}

// Construit les lignes initiales de l'editeur a partir du panier predit : une ligne par
// produit predit, quantite reelle vide (le commercial doit confirmer, jamais deduite).
export function buildInitialBasketDraft(predictedProducts = []) {
  return (Array.isArray(predictedProducts) ? predictedProducts : [])
    .map(product => ({
      key: nextDraftKey(),
      productCode: normalizeText(product?.product_code),
      productLabel: normalizeText(product?.product_label ?? product?.nom) || 'Produit',
      predictedQuantity: product?.quantity ?? product?.estimated_quantity ?? product?.quantite ?? null,
      actualQuantity: ''
    }))
}

export function addBasketDraftLine(lines = []) {
  return [
    ...lines,
    {
      key: nextDraftKey(),
      productCode: null,
      productLabel: '',
      predictedQuantity: null,
      actualQuantity: '',
      isCustom: true
    }
  ]
}

export function updateBasketDraftLine(lines = [], key, patch = {}) {
  return lines.map(line => (line.key === key ? { ...line, ...patch } : line))
}

export function removeBasketDraftLine(lines = [], key) {
  return lines.filter(line => line.key !== key)
}

// Serialise les lignes vers le payload attendu par l'API (actual_products) : seules les
// lignes avec une quantite reelle saisie et positive comptent comme "reellement achete".
export function buildActualProductsPayload(lines = []) {
  return (Array.isArray(lines) ? lines : [])
    .map(line => {
      const quantity = Number(line.actualQuantity)
      const label = normalizeText(line.productLabel)
      if (!Number.isFinite(quantity) || quantity <= 0) return null
      if (!label && !line.productCode) return null
      return {
        product_code: line.productCode || null,
        product_label: label,
        quantity: Number(quantity.toFixed(3))
      }
    })
    .filter(Boolean)
}
