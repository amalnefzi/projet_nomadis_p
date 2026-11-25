import { useEffect, useMemo, useState } from 'react'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'
import { useAuth } from '../useAuth.js'
import { apiErrorMessage, fmtDate, fmtNumber, fmtTnd } from './insightsFormat'
import './Insights.css'
import { FilterTile, KpiIcon, TileIcon } from './KpiIcon'

const PAGE_SIZE = 50
// Ordre des statuts ; chaque statut a une couleur et un pictogramme, repris sur sa carte-filtre et sur son badge.
const PORTFOLIO_STATUSES = [
  { key: 'credit_echu', label: 'Crédit échu', color: '#e5345b', icon: 'wallet' },
  { key: 'retard', label: 'En retard', color: '#f59e0b', icon: 'clock' },
  { key: 'nouveau', label: 'Nouveau', color: '#2563eb', icon: 'plus' },
  { key: 'perdu', label: 'Perdu', color: '#475569', icon: 'block' },
  { key: 'historique_court', label: 'Historique court', color: '#8b3fd9', icon: 'calendar' },
  { key: 'sans_achat', label: 'Jamais acheté', color: '#94a3b8', icon: 'cart' },
  { key: 'regulier', label: 'Régulier', color: '#16a34a', icon: 'check' }
]
const STATUS_BY_KEY = Object.fromEntries(PORTFOLIO_STATUSES.map(status => [status.key, status]))

function PortfolioStatusBadge({ status }) {
  const meta = STATUS_BY_KEY[status] || { label: status, color: '#94a3b8', icon: 'info' }
  return <span className="pf-status" style={{ '--st-color': meta.color }}><b aria-hidden="true"><KpiIcon name={meta.icon} /></b>{meta.label}</span>
}

function sinceLabel(days) {
  if (days == null) return ''
  if (days === 0) return "aujourd'hui"
  return `il y a ${fmtNumber(days)} j`
}

export default function ClientPortfolio({ onOpenClient }) {
  const auth = useAuth()
  const [filters, setFilters] = useState({ q: '', commercial: '', route: '', minCredit: '', status: '' })
  const [query, setQuery] = useState(filters)
  const [state, setState] = useState({ loading: true, error: null, data: null })
  const [page, setPage] = useState(1)

  // La recherche texte part apres une courte pause de frappe ; les listes deroulantes tout de suite.
  useEffect(() => {
    const id = setTimeout(() => { setQuery(filters); setPage(1) }, filters.q !== query.q ? 300 : 0)
    return () => clearTimeout(id)
  }, [filters, query.q])

  useEffect(() => {
    let cancelled = false
    const params = {}
    if (query.q.trim()) params.q = query.q.trim()
    if (query.commercial) params.commercial_code = query.commercial
    if (query.route) params.route = query.route
    if (Number(query.minCredit) > 0) params.min_credit = Number(query.minCredit)
    if (query.status) params.status = query.status
    apiClient.get(`${API_URL}/api/insights/portfolio`, { params, timeout: 60000 })
      .then(response => { if (!cancelled) setState({ loading: false, error: null, data: response.data }) })
      .catch(error => { if (!cancelled) setState(current => ({ ...current, loading: false, error: apiErrorMessage(error, 'Impossible de charger le portefeuille clients.') })) })
    return () => { cancelled = true }
  }, [query])

  const data = state.data
  const rows = useMemo(() => data?.rows || [], [data])
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const visible = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  const allCount = data ? Object.values(data.counts || {}).reduce((sum, value) => sum + value, 0) : 0
  const setFilter = (field, value) => setFilters(current => ({ ...current, [field]: value }))

  return <div className="ins-page">
    <div className="ins-toolbar">
      <label style={{ flex: '1 1 220px' }}>Rechercher<input type="search" value={filters.q} placeholder="Nom ou code client" onChange={event => setFilter('q', event.target.value)} /></label>
      {auth.isManager && <label>Commercial
        <select value={filters.commercial} onChange={event => setFilter('commercial', event.target.value)}>
          <option value="">Tous</option>
          {(data?.commercials || []).map(item => <option key={item.code} value={item.code}>{item.name} ({item.code})</option>)}
        </select>
      </label>}
      <label>Route
        <select value={filters.route} onChange={event => setFilter('route', event.target.value)}>
          <option value="">Toutes</option>
          {(data?.routes || []).map(route => <option key={route} value={route}>{route}</option>)}
        </select>
      </label>
      <label>Crédit minimum (TND)<input type="number" min="0" value={filters.minCredit} placeholder="0" onChange={event => setFilter('minCredit', event.target.value)} /></label>
    </div>

    <section className="ins-tiles pf-status-tiles" role="group" aria-label="Filtrer par statut">
      <FilterTile compact active={!filters.status} icon="users" color="#34476b" label="Tous" value={fmtNumber(allCount)} onClick={() => setFilter('status', '')} />
      {PORTFOLIO_STATUSES.map(status => <FilterTile compact key={status.key} active={filters.status === status.key} icon={status.icon} color={status.color}
        label={status.label} value={fmtNumber(data?.counts?.[status.key] || 0)} onClick={() => setFilter('status', filters.status === status.key ? '' : status.key)} />)}
    </section>

    {data && <p className="ins-context"><i />Situation au {fmtDate(data.reference_date)} · en retard à {fmtNumber(data.rules.late_ratio, 1)} × le rythme habituel du client, perdu après {fmtNumber(data.rules.lost_ratio)} × ou {fmtNumber(data.rules.lost_after_days)} j sans achat
      {data.payment_history_start ? ` · crédits calculés depuis le ${fmtDate(data.payment_history_start)}` : ''}</p>}
    {state.error && <div className="ins-error" role="alert">{state.error}</div>}

    {data && <section className="ins-tiles ins-tiles-3" aria-label="Totaux">
      <article className="ins-tile"><TileIcon name="users" color="#2563eb" /><span className="ins-tile-label">Clients</span><strong>{fmtNumber(data.totals.clients)}</strong><span className="ins-delta">{fmtNumber(rows.length)} affichés</span></article>
      <article className="ins-tile"><TileIcon name="money" color="#16a34a" /><span className="ins-tile-label">CA 12 mois</span><strong>{fmtTnd(data.totals.ca_12m)}</strong></article>
      <article className="ins-tile"><TileIcon name="wallet" color="#e5345b" /><span className="ins-tile-label">Crédit restant</span><strong className={data.totals.credit_total > 0 ? 'ins-text-alert' : ''}>{fmtTnd(data.totals.credit_total)}</strong></article>
    </section>}

    <section className="ins-panel">
      <div className="ins-table-wrap">
        <table className="ins-table ins-table-click">
          <thead><tr><th>Client</th><th>Dernier achat</th><th>Rythme habituel</th><th className="num">Retard</th><th className="num">CA 12 mois</th><th className="num">Crédit</th><th>Statut</th></tr></thead>
          <tbody>
            {visible.map(row => <tr key={row.code} tabIndex={0} onClick={() => onOpenClient?.(row.code)}
              onKeyDown={event => { if (event.key === 'Enter') onOpenClient?.(row.code) }} title="Ouvrir la fiche client">
              <td><strong>{row.nom}</strong><small>{row.code} · {row.commercial_name || 'sans commercial'}{row.route ? ` · ${row.route}` : ''}</small></td>
              <td>{row.last_purchase ? fmtDate(row.last_purchase) : 'Jamais'}<small>{row.last_purchase ? `${sinceLabel(row.days_since_last_purchase)}${row.last_purchase_amount ? ` · ${fmtTnd(row.last_purchase_amount)}` : ''}` : (row.created_on ? `créé le ${fmtDate(row.created_on)}` : '')}</small></td>
              <td>{row.cadence_days ? `tous les ${fmtNumber(row.cadence_days)} j` : '—'}<small>{row.expected_next_purchase && row.status !== 'perdu' ? `prochain attendu ${fmtDate(row.expected_next_purchase)}` : ''}</small></td>
              <td className="num">{row.days_late > 0 && ['retard', 'perdu'].includes(row.status) ? <span className="ins-text-warn">+{fmtNumber(row.days_late)} j</span> : '—'}</td>
              <td className="num">{row.ca_12m ? fmtTnd(row.ca_12m) : '—'}<small>{row.purchases_12m ? `${row.purchases_12m} achats` : ''}</small></td>
              <td className="num">{row.credit_balance > 0 ? <span className="ins-text-alert">{fmtTnd(row.credit_balance)}</span> : '—'}<small>{row.credit_days_past_due ? `${row.credit_days_past_due} j de retard` : ''}</small></td>
              <td><PortfolioStatusBadge status={row.status} /></td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {state.loading && !data && <div className="ins-skeleton" aria-hidden="true"><span /></div>}
      {data && !rows.length && <div className="ins-empty">Aucun client ne correspond à ces filtres.</div>}
      {rows.length > PAGE_SIZE && <div className="ins-pager">
        <button type="button" className="ins-link" disabled={page <= 1} onClick={() => setPage(value => value - 1)}>← Précédent</button>
        <span>Page {page} / {pageCount}</span>
        <button type="button" className="ins-link" disabled={page >= pageCount} onClick={() => setPage(value => value + 1)}>Suivant →</button>
      </div>}
    </section>
  </div>
}
