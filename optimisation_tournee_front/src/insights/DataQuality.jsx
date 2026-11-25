import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiErrorMessage, fmtDate, fmtNumber } from './insightsFormat'
import { fetchDataQuality, SEVERITY_META } from './dataQuality.js'
import { FilterTile, KpiIcon } from './KpiIcon'
import './Insights.css'

const PAGE_SIZE = 50
const SEVERITIES = ['critical', 'warning', 'info']
// Une couleur et un pictogramme par gravite, repris sur les cartes chiffres et sur chaque controle.
const SEVERITY_STYLE = {
  critical: { icon: 'block', color: '#e5345b' },
  warning: { icon: 'wrench', color: '#f59e0b' },
  info: { icon: 'info', color: '#64748b' }
}

function SeverityBadge({ severity }) {
  const meta = SEVERITY_META[severity] || SEVERITY_META.info
  return <span className={'ins-status ins-status-' + meta.tone}><b aria-hidden="true">{meta.icon}</b>{meta.label}</span>
}

function CheckItems({ check, onOpenClient }) {
  const [page, setPage] = useState(1)
  const pageCount = Math.max(1, Math.ceil(check.items.length / PAGE_SIZE))
  const visible = check.items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  const withCommercial = check.items.some(item => item.commercial_code)
  return <>
    <div className="ins-table-wrap">
      <table className="ins-table">
        <thead><tr>
          <th>Référence</th>
          <th>Élément</th>
          <th>Ce qui ne va pas</th>
          {withCommercial && <th>Commercial</th>}
        </tr></thead>
        <tbody>{visible.map((item, index) => <tr key={`${item.ref}-${index}`}>
          <td>{item.client_code && item.client_code === item.ref && onOpenClient
            ? <button type="button" className="ins-link" onClick={() => onOpenClient(item.client_code)}>{item.ref}</button>
            : item.ref}</td>
          <td><bdi>{item.label}</bdi></td>
          <td>{item.detail}</td>
          {withCommercial && <td>{item.commercial_code || '—'}</td>}
        </tr>)}</tbody>
      </table>
    </div>
    {check.count > check.items.length && <p className="ins-muted">Affichage des {fmtNumber(check.items.length)} premières lignes sur {fmtNumber(check.count)}.</p>}
    {pageCount > 1 && <div className="ins-pager">
      <button type="button" className="ins-link" disabled={page <= 1} onClick={() => setPage(value => value - 1)}>← Précédent</button>
      <span>Page {page} / {pageCount}</span>
      <button type="button" className="ins-link" disabled={page >= pageCount} onClick={() => setPage(value => value + 1)}>Suivant →</button>
    </div>}
  </>
}

function CheckPanel({ check, open, onToggle, onOpenClient }) {
  const style = SEVERITY_STYLE[check.severity] || SEVERITY_STYLE.info
  return <section className={'ins-panel dq-check dq-check-' + check.severity} style={{ '--sev-color': style.color }}>
    <button type="button" className="dq-check-head" aria-expanded={open} onClick={onToggle}>
      <span className="dq-check-icon"><KpiIcon name={style.icon} /></span>
      <span className="dq-check-title"><strong>{check.title}</strong><small>{check.domain} · table {check.source}</small></span>
      <SeverityBadge severity={check.severity} />
      <span className="dq-check-count">{fmtNumber(check.count)}</span>
      <span className="dq-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
    </button>
    {open && <div className="dq-check-body">
      <dl className="dq-facts">
        <div><dt>Le problème</dt><dd>{check.description}</dd></div>
        <div><dt>Impact sur la plateforme</dt><dd>{check.impact}</dd></div>
        <div><dt>Correction à faire</dt><dd>{check.fix}</dd></div>
      </dl>
      <CheckItems check={check} onOpenClient={onOpenClient} />
    </div>}
  </section>
}

// Toutes les erreurs de saisie et donnees manquantes du site, recalculees depuis la base.
// Rien n'est corrige ici : une anomalie disparait quand la donnee est corrigee dans l'ERP.
export default function DataQuality({ onOpenClient }) {
  const [state, setState] = useState({ loading: true, error: null, data: null })
  const [filter, setFilter] = useState({ severity: '', domain: '' })
  const [openId, setOpenId] = useState(null)

  const load = useCallback((fresh = false) => {
    setState(current => ({ ...current, loading: true, error: null }))
    fetchDataQuality(fresh ? { fresh: '1' } : {})
      .then(data => setState({ loading: false, error: null, data }))
      .catch(error => setState(current => ({ ...current, loading: false, error: apiErrorMessage(error, 'Impossible de lancer le contrôle des données.') })))
  }, [])
  useEffect(() => {
    const first = setTimeout(() => load(), 0)
    return () => clearTimeout(first)
  }, [load])

  const data = state.data
  const failed = useMemo(() => (data?.checks || []).filter(check => check.count > 0), [data])
  const passed = useMemo(() => (data?.checks || []).filter(check => check.count === 0), [data])
  const domains = useMemo(() => [...new Set(failed.map(check => check.domain))], [failed])
  const shown = failed.filter(check => (!filter.severity || check.severity === filter.severity) && (!filter.domain || check.domain === filter.domain))

  return <div className="ins-page">
    <div className="ins-toolbar">
      <label>Domaine
        <select value={filter.domain} onChange={event => setFilter(current => ({ ...current, domain: event.target.value }))}>
          <option value="">Tous les domaines</option>
          {domains.map(domain => <option key={domain} value={domain}>{domain}</option>)}
        </select>
      </label>
      <span className="dq-toolbar-spacer" />
      <button type="button" className="ins-primary" disabled={state.loading} onClick={() => load(true)}>{state.loading ? 'Contrôle en cours…' : 'Relancer le contrôle'}</button>
    </div>

    {data && <section className="ins-tiles dq-tiles" role="group" aria-label="Filtrer par gravité">
      <FilterTile active={!filter.severity} icon="shield" color="#34476b" label="Anomalies" value={fmtNumber(failed.length)}
        note={`contrôles sur ${fmtNumber(data.checks.length)}`} onClick={() => setFilter(current => ({ ...current, severity: '' }))} />
      {SEVERITIES.map(severity => {
        const count = failed.filter(check => check.severity === severity).length
        return <FilterTile key={severity} active={filter.severity === severity} icon={SEVERITY_STYLE[severity].icon} color={SEVERITY_STYLE[severity].color}
          label={SEVERITY_META[severity].label} value={fmtNumber(count)} note={count > 1 ? 'contrôles' : 'contrôle'}
          onClick={() => setFilter(current => ({ ...current, severity: current.severity === severity ? '' : severity }))} />
      })}
    </section>}

    {data && <p className="ins-context"><i />
      {`${fmtNumber(data.checks.length)} contrôles sur la base · ${fmtNumber(failed.length)} avec anomalies, ${fmtNumber(passed.length)} sans anomalie`}
      {` · contrôle du ${new Date(data.generated_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}`}
      {data.snapshot?.depot_updated && ` · stock dépôt au ${fmtDate(data.snapshot.depot_updated)}`}
      {data.scope?.forced && ` · uniquement vos anomalies (${data.scope.commercial_code})`}
    </p>}
    {state.error && <div className="ins-error" role="alert">{state.error}</div>}
    {state.loading && !data && <div className="ins-skeleton" aria-hidden="true"><span /></div>}

    {shown.map(check => <CheckPanel key={check.id} check={check} open={openId === check.id}
      onToggle={() => setOpenId(current => (current === check.id ? null : check.id))} onOpenClient={onOpenClient} />)}
    {data && !shown.length && <div className="ins-panel ins-empty">Aucune anomalie pour ce filtre.</div>}

    {passed.length > 0 && <section className="ins-panel dq-passed">
      <header className="ins-panel-head"><div><h2>Contrôles sans anomalie</h2><p>{fmtNumber(passed.length)} contrôle{passed.length > 1 ? 's' : ''} conforme{passed.length > 1 ? 's' : ''}</p></div></header>
      <ul>{passed.map(check => <li key={check.id}><span className="dq-passed-icon"><KpiIcon name="check" /></span> {check.title} <small>({check.source})</small></li>)}</ul>
    </section>}
  </div>
}
