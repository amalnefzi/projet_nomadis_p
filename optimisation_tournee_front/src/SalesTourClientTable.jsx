import { useState } from 'react'
import {
  formatNullableCurrency
} from './coveragePlannerUtils.js'
import {
  formatSalesClientValue,
  formatSalesConfidencePercent
} from './salesCoverageDetails.js'

export default function SalesTourClientTable({ rows = [] }) {
  // Un clic sur la quantite estimee deplie la liste des produits du client sous sa ligne.
  const [openKey, setOpenKey] = useState(null)

  return (
    <div className="sales-coverage-table-shell">
      <table className="sales-coverage-table">
        <thead>
          <tr>
            <th>#</th>
            <th>ORDRE DE PASSAGE</th>
            <th>CLIENT</th>
            <th>PORTEFEUILLE</th>
            <th>DATE PLANIFIEE</th>
            <th>COMMERCIAL</th>
            <th>PRIORITE IA</th>
            <th>VIP</th>
            <th>QUANTITE ESTIMEE</th>
            <th>VALEUR DE VISITE</th>
          </tr>
        </thead>
        <tbody>
          {rows.length ? rows.map(row => [
            <tr key={row.key} className={openKey === row.key ? 'sales-row-open' : undefined}>
              <td>{row.priorityRank}</td>
              <td>{row.visitOrder ?? 'Non disponible'}</td>
              <td>
                <div className="sales-client-ident">
                  <strong>{row.clientName}</strong>
                  <span>{row.clientCode}</span>
                  {!row.gpsAvailable ? (
                    <span className="sales-inline-badge sales-inline-badge-warn">GPS indisponible</span>
                  ) : null}
                </div>
              </td>
              <td>
                <div className="sales-client-ident">
                  <strong>{row.portfolioStatusLabel}</strong>
                  {row.mainReasonLabels.map(reason => (
                    <span key={`${row.key}-${reason}`}>{reason}</span>
                  ))}
                </div>
              </td>
              <td>
                <div className="sales-client-ident">
                  <strong>{row.plannedDate || 'Non disponible'}</strong>
                  <span>{row.dateSourceLabel}</span>
                  <span>Confiance date : {formatSalesConfidencePercent(row.dateConfidence)}</span>
                  {row.shiftedWithinRecommendedWindow ? (
                    <span>Date ajustee dans la fenetre recommandee.</span>
                  ) : null}
                </div>
              </td>
              <td>
                <div className="sales-client-ident">
                  <strong>{row.commercialLabel || 'Non disponible'}</strong>
                  <span>{row.commercialCode || 'Non disponible'}</span>
                  <span>{row.zoneLabel}</span>
                </div>
              </td>
              <td>{formatSalesClientValue(row.priorityScore)}</td>
              <td>{formatSalesClientValue(row.vipScore)}</td>
              <td>
                <button
                  type="button"
                  className="sales-quantity-toggle"
                  aria-expanded={openKey === row.key}
                  aria-controls={`sales-basket-${row.key}`}
                  title="Afficher les produits estimes de ce client"
                  onClick={() => setOpenKey(current => (current === row.key ? null : row.key))}
                >
                  <strong>{formatSalesClientValue(row.estimatedQuantity)}</strong>
                  <span aria-hidden="true" className="sales-quantity-caret">{openKey === row.key ? '▴' : '▾'}</span>
                </button>
              </td>
              <td>
                <div className="sales-client-ident">
                  <strong>{formatNullableCurrency(row.expectedVisitValue)}</strong>
                </div>
              </td>
            </tr>,
            openKey === row.key ? (
              <tr key={`${row.key}-basket`} className="sales-basket-row">
                <td colSpan={10} id={`sales-basket-${row.key}`}>
                  <div className="sales-inline-basket">
                    <div className="sales-inline-basket-title">
                      Produits estimes — {row.clientName} <span>{row.clientCode}</span>
                    </div>
                    {Array.isArray(row.predictedProducts) && row.predictedProducts.length ? (
                      <table className="sales-inline-basket-table">
                        <thead>
                          <tr><th>Produit</th><th>Code</th><th>Quantite estimee</th></tr>
                        </thead>
                        <tbody>
                          {row.predictedProducts.map(product => (
                            <tr key={`${row.key}-${product.productCode || product.productLabel || product.productId || 'product'}`}>
                              <td>{product.productLabel || product.productCode || 'Produit non disponible'}</td>
                              <td>{product.productCode || '-'}</td>
                              <td><strong>{formatSalesClientValue(product.estimatedQuantity)}</strong></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <div className="sales-loading-empty">Panier : Non disponible</div>
                    )}
                  </div>
                </td>
              </tr>
            ) : null
          ]) : (
            <tr>
              <td colSpan={10} className="sales-empty-table-cell">Aucun client affecte a cette tournee.</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
