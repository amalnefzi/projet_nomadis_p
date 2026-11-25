import { useEffect, useRef } from 'react'
import { fmtNumber } from './insightsFormat'
import { SEVERITY_META } from './dataQuality.js'
import './Insights.css'

function Dialog({ labelledBy, onClose, children }) {
  const ref = useRef(null)
  useEffect(() => {
    ref.current?.querySelector('button')?.focus()
    const escape = event => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [onClose])
  return <div className="dq-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="dq-dialog" role="dialog" aria-modal="true" aria-labelledby={labelledBy} ref={ref}>{children}</div>
  </div>
}

function CheckLines({ checks, withExamples = false }) {
  return <ul className="dq-dialog-list">
    {checks.map(check => {
      const meta = SEVERITY_META[check.severity] || SEVERITY_META.info
      return <li key={check.id}>
        <span className={'ins-status ins-status-' + meta.tone}><b aria-hidden="true">{meta.icon}</b>{meta.label}</span>
        <div>
          <strong>{fmtNumber(check.count)} · {check.title}</strong>
          {check.impact && <small>{check.impact}</small>}
          {withExamples && check.examples?.length > 0 && <small className="dq-examples">
            {check.examples.map(item => <span key={item.ref}><bdi>{item.label}</bdi> — {item.detail}</span>)}
            {check.count > check.examples.length && <span>… et {fmtNumber(check.count - check.examples.length)} autre(s)</span>}
          </small>}
        </div>
      </li>
    })}
  </ul>
}

// Avant la generation d'un plan : ce qui, dans les donnees, touche ce plan-la.
export function DataQualityGateDialog({ dialog, onContinue, onCancel, onOpen }) {
  const label = dialog.mode === 'recouvrement' ? 'de recouvrement' : 'de vente'
  return <Dialog labelledBy="dq-gate-title" onClose={onCancel}>
    <h2 id="dq-gate-title">Avant de générer ce plan {label}</h2>
    <p>Des erreurs de saisie dans la base touchent ce plan. Vous pouvez continuer, mais le résultat en tiendra compte tel quel.</p>
    <CheckLines checks={dialog.checks} withExamples />
    <div className="dq-dialog-actions">
      <button type="button" className="dq-btn dq-btn-primary" onClick={onContinue}>Continuer quand même</button>
      <button type="button" className="dq-btn" onClick={onOpen}>Voir les anomalies</button>
      <button type="button" className="dq-btn" onClick={onCancel}>Annuler</button>
    </div>
  </Dialog>
}
