import {
  formatDecimal,
  formatInteger,
  formatNullableCurrency
} from './coveragePlannerUtils'
import { buildCoverageClientRows } from './coveragePlannerDetails'

function renderPriority(value) {
  if (value === null || value === undefined || value === '') {
    return 'Non disponible'
  }
  return formatDecimal(value, 1)
}

function renderScoreIa(value) {
  if (value === null || value === undefined || value === '') {
    return 'Non disponible'
  }
  return `${formatDecimal(value, 0)}/100`
}

const CONFIDENCE_LABELS = {
  high: 'Confiance elevee',
  medium: 'Confiance moyenne',
  low: 'Confiance faible',
  not_estimable: 'Non estimable'
}

const COLLECTION_REASON_LABELS = {
  insufficient_payment_history: 'Historique de paiement insuffisant',
  usual_payment_amount: 'Base sur le paiement habituel',
  usual_payment_amount_with_catch_up: 'Paiement habituel + rattrapage du retard',
  recent_payment_pattern: 'Base sur les paiements recents',
  stable_cadence_and_amount: 'Cadence et montant stables',
  historical_full_payment_evidence: 'Preuve historique de paiement integral'
}

function renderConfidence(value) {
  return CONFIDENCE_LABELS[value] || 'Non estimable'
}

function renderCollectionReason(value) {
  return COLLECTION_REASON_LABELS[value] || value || 'Non renseignee'
}

export default function CoverageTourClientTable({ block }) {
  const rows = buildCoverageClientRows(block)

  return (
    <div className="coverage-client-table-shell">
      <table className="coverage-client-table">
        <thead>
          <tr>
            <th>Ordre (score)</th>
            <th>Score IA</th>
            <th>Client</th>
            <th>Credit</th>
            <th>Comportement de paiement</th>
            <th>Montant prevu aujourd&apos;hui — estimation</th>
            <th>Zone</th>
            <th>Affectation commercial</th>
            <th>Raisons</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => {
            const notEstimable = row.expectedCollectionToday == null
            return (
              <tr key={row.clientId}>
                <td>
                  <div className="coverage-priority-stack">
                    <strong>{formatInteger(row.order)}</strong>
                    <span className="coverage-inline-badge coverage-inline-badge-muted">
                      Visite {formatInteger(row.routeOrder)}
                    </span>
                  </div>
                </td>
                <td>
                  <strong>{renderScoreIa(row.recoveryPriorityScore)}</strong>
                  <div className="coverage-detail-metric-label">dette + retard + cadence + comportement</div>
                </td>
                <td>
                  <div className="coverage-client-ident">
                    <strong>{row.clientName}</strong>
                    <span>{row.clientCode}</span>
                    {!row.gpsAvailable ? (
                      <span className="coverage-inline-badge coverage-inline-badge-warn">GPS indisponible</span>
                    ) : null}
                  </div>
                </td>
                <td>
                  <div className="coverage-priority-stack">
                    <span>Credit total : {formatNullableCurrency(row.totalBalance)}</span>
                    <span>Credit echu : {formatNullableCurrency(row.dueAmount)}</span>
                    <span>Retard : {row.overdueDays == null ? 'Non disponible' : `${formatInteger(row.overdueDays)} j`}</span>
                    {row.hasImpaye ? (
                      <span className="coverage-inline-badge coverage-inline-badge-warn">Impaye signale</span>
                    ) : null}
                  </div>
                </td>
                <td>
                  <div className="coverage-priority-stack">
                    <span>Paiement habituel : {formatNullableCurrency(row.usualPaymentAmount)}</span>
                    {/* Score de comportement fourni sur 0..1 : affiche sur 100. */}
                    <span>Comportement (0-100) : {renderPriority(row.paymentBehaviorScore == null ? null : Math.round(Number(row.paymentBehaviorScore) * 100))}</span>
                    <span>Echeance facture : {row.invoiceDueDate || 'Non disponible'}</span>
                    {row.paymentCadenceAvailable ? (
                      <>
                        <span>Cadence : {formatDecimal(row.paymentCadenceDays, 1)} j</span>
                        <span>
                          Prochain paiement (cadence) : {row.cadenceExpectedPaymentDate || 'Non disponible'}
                        </span>
                        {Number(row.missedPaymentCycles) >= 1 ? (
                          <span className="coverage-inline-badge coverage-inline-badge-warn">
                            {formatDecimal(row.missedPaymentCycles, 1)} cycle(s) manque(s)
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className="coverage-inline-badge coverage-inline-badge-muted">
                        Cadence non disponible — historique de paiement insuffisant
                      </span>
                    )}
                    <span>Retard vs echeance : {row.daysSinceExpectedPayment == null ? 'Non disponible' : `${formatInteger(row.daysSinceExpectedPayment)} j`}</span>
                  </div>
                </td>
                <td>
                  <div className="coverage-priority-stack">
                    {notEstimable ? (
                      <strong>Non estimable</strong>
                    ) : (
                      <strong>{formatNullableCurrency(row.expectedCollectionToday)}</strong>
                    )}
                    <span className="coverage-inline-badge coverage-inline-badge-muted">
                      Estimation, pas un paiement garanti
                    </span>
                    <span>Niveau de confiance : {renderConfidence(row.expectedCollectionConfidence)}</span>
                    <span>Raison : {renderCollectionReason(row.expectedCollectionReason)}</span>
                    {!notEstimable ? (
                      <span>
                        Reste apres paiement estime : {formatNullableCurrency(row.remainingBalanceAfterExpectedPayment)}
                      </span>
                    ) : null}
                  </div>
                </td>
                <td>{row.zoneLabel || 'Non disponible'}</td>
                <td>
                  <div className="coverage-reason-list" title={row.assignmentReason.reasonLabels.join(' | ')}>
                    <span className="coverage-inline-badge">{row.assignmentReason.primaryLabel}</span>
                    {row.assignmentReason.reasonLabels.slice(1).map(label => (
                      <span key={`${row.clientId}-assign-${label}`} className="coverage-inline-badge coverage-inline-badge-muted">
                        {label}
                      </span>
                    ))}
                  </div>
                </td>
                <td>
                  <div className="coverage-reason-list">
                    {row.reasons.length ? row.reasons.map(reason => (
                      <span key={`${row.clientId}-${reason}`} className="coverage-inline-badge">
                        {reason}
                      </span>
                    )) : (
                      <span className="coverage-inline-badge coverage-inline-badge-muted">Aucune raison detaillee</span>
                    )}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
