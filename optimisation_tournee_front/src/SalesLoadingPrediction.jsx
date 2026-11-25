import { formatSalesClientValue } from './salesCoverageDetails.js'

function resolveProductTitle(product = {}) {
  return product.productLabel || product.productCode || 'Produit non disponible'
}

export default function SalesLoadingPrediction({ loadingPrediction = null }) {
  const products = Array.isArray(loadingPrediction?.products) ? loadingPrediction.products : []
  const coverage = loadingPrediction?.coverage || {}
  const quantityOf = product => Number(product.recommendedLoadQuantity ?? product.estimatedNeed ?? 0) || 0
  const maxQuantity = Math.max(...products.map(quantityOf), 1)
  const totalQuantity = products.reduce((sum, product) => sum + quantityOf(product), 0)
  // Mention d'honnetete conservee en infobulle : aucun coefficient de securite n'est ajoute.
  const honestyNote = 'Aucun coefficient de securite arbitraire n est ajoute.'
  const coverageLabel = loadingPrediction
    ? `${loadingPrediction.planningDate || 'Date non disponible'} - ${loadingPrediction.commercialCode || 'Commercial non disponible'} - Couverture panier : ${coverage.visitsWithBasketPrediction ?? 0}/${coverage.plannedVisits ?? 0}${coverage.basketPredictionCoveragePct != null ? ` (${coverage.basketPredictionCoveragePct} %)` : ''}`
    : undefined

  return (
    <section className="ai-load-card" aria-label="Chargement estime">
      <header className="ai-load-header">
        <div className="ai-load-heading">
          <span className="ai-load-badge">IA</span>
          <div className="ai-load-heading-text">
            <h3 className="ai-load-title">Prediction Chargement IA</h3>
            <p className="ai-load-subtitle" title={[coverageLabel, honestyNote].filter(Boolean).join(' - ')}>Chargement suggere par l'IA, detaille par produit</p>
          </div>
        </div>
        <div className="ai-load-summary">
          <span className="ai-load-chip"><strong>{products.length}</strong> produits</span>
          <span className="ai-load-chip ai-load-chip-accent">
            <strong>{totalQuantity.toLocaleString(undefined, { maximumFractionDigits: 1 })}</strong> unites
          </span>
        </div>
      </header>

      <div className="ai-load-list">
        {products.length ? products.map((product, index) => {
          const quantity = quantityOf(product)
          const ratio = Math.max(3, Math.min(100, (quantity / maxQuantity) * 100))
          return (
            <div key={`${product.productCode || product.productLabel || product.productId || 'product'}`} className="ai-load-row">
              <span className="ai-load-rank">{index + 1}</span>
              <div className="ai-load-info">
                <div className="ai-load-name" title={resolveProductTitle(product)}>{resolveProductTitle(product)}</div>
                <div className="ai-load-bar"><span style={{ width: `${ratio}%` }} /></div>
              </div>
              <span className="ai-load-qty">{formatSalesClientValue(product.recommendedLoadQuantity ?? product.estimatedNeed)}</span>
            </div>
          )
        }) : (
          <div className="ai-load-empty">Non disponible</div>
        )}
      </div>
    </section>
  )
}
