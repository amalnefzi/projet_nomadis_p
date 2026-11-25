import { useEffect, useMemo, useState } from 'react'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'
import { useAuth } from '../useAuth.js'
import { apiErrorMessage, fmtDate, fmtNumber } from './insightsFormat'
import './Insights.css'

const PAGE_SIZE = 50
// Periode de ventes : 'all' = tout l'historique enregistre dans la base.
const WINDOWS = [
  { value: 7, label: '7 derniers jours' },
  { value: 30, label: '30 derniers jours' },
  { value: 90, label: '90 derniers jours' },
  { value: 180, label: '6 derniers mois' },
  { value: 365, label: '12 derniers mois' },
  { value: 'all', label: 'Tout l’historique' }
]
// "Les plus vendus" : filtre a part (pas un statut de stock), les N premiers du classement des ventes.
const TOP_SELLERS = 10
// Statut de disponibilite (etat, jamais une couleur de serie). Ordre = gravite.
const STOCK_STATUSES = [
  { key: 'anomalie', label: 'Stock négatif (erreur ERP)', tone: 'critical', icon: '⚠' },
  { key: 'rupture', label: 'Rupture de stock', tone: 'critical', icon: '!' },
  { key: 'critique', label: 'Risque rupture', tone: 'critical', icon: '▲' },
  { key: 'a_surveiller', label: 'Stock faible', tone: 'warning', icon: '⏱' },
  { key: 'ok', label: 'Stock suffisant', tone: 'good', icon: '✓' },
  { key: 'dormant', label: 'En stock, sans vente', tone: 'lost', icon: 'z' },
  { key: 'plus_vendu', label: 'Ne se vend plus', tone: 'warning', icon: '↘' },
  { key: 'jamais_vendu', label: 'Jamais vendu', tone: 'muted', icon: '–' }
]
// Sans stock et sans vente sur la periode : caches de "Tous", visibles via leur filtre.
const HIDDEN_BY_DEFAULT = ['plus_vendu', 'jamais_vendu']
const STATUS_BY_KEY = Object.fromEntries(STOCK_STATUSES.map(status => [status.key, status]))

function StockStatusBadge({ status }) {
  const meta = STATUS_BY_KEY[status] || { label: status, tone: 'muted', icon: '–' }
  return <span className={'ins-status ins-status-' + meta.tone}><b aria-hidden="true">{meta.icon}</b>{meta.label}</span>
}

// Quantites : decimale seulement pour les ventes au detail (ex. 0,5).
const fmtQty = value => fmtNumber(value, Number.isInteger(Number(value)) ? 0 : 1)

// Tri par defaut : les plus vendus d'abord, puis le plus gros stock, puis la vente la plus recente.
const byBestSeller = (a, b) => b.qte_vendue - a.qte_vendue || b.stock_total - a.stock_total
  || (b.derniere_vente || '').localeCompare(a.derniere_vente || '') || a.libelle.localeCompare(b.libelle)

const codeIssue = row => (row.anomalies || []).find(item => item.type === 'code_espace')

function daysSince(iso, reference) {
  if (!iso || !reference) return null
  return Math.round((Date.parse(reference + 'T00:00:00Z') - Date.parse(iso + 'T00:00:00Z')) / 86400000)
}

function LastSale({ row, reference }) {
  if (!row.derniere_vente) return <span className="ins-text-muted">Jamais</span>
  const days = daysSince(row.derniere_vente, reference)
  return <>{fmtDate(row.derniere_vente)}
    <small>{days > 0 ? `il y a ${fmtNumber(days)} j` : "aujourd'hui"}{row.statut === 'plus_vendu' && row.qte_vendue_historique ? ` · ${fmtQty(row.qte_vendue_historique)} vendus au total` : ''}</small></>
}

// Les erreurs de saisie ERP (stock negatif, code mal saisi) sont signalees sur chaque ligne et
// filtrables par statut ; le detail complet est dans l'ecran "Controle des donnees".
export default function StockProducts() {
  const auth = useAuth()
  const [filters, setFilters] = useState({ q: '', truck: '', days: 30, status: '' })
  const [state, setState] = useState({ loading: true, error: null, data: null })
  const [page, setPage] = useState(1)

  useEffect(() => {
    let cancelled = false
    const params = { days: filters.days }
    if (filters.truck) params.truck = filters.truck
    apiClient.get(`${API_URL}/api/insights/stock`, { params, timeout: 60000 })
      .then(response => { if (!cancelled) setState({ loading: false, error: null, data: response.data }) })
      .catch(error => { if (!cancelled) setState(current => ({ ...current, loading: false, error: apiErrorMessage(error, 'Impossible de charger le stock.') })) })
    return () => { cancelled = true }
  }, [filters.days, filters.truck])

  const data = state.data
  const truckView = Boolean(data?.scope?.truck)
  const rows = useMemo(() => {
    const text = filters.q.trim().toLowerCase()
    return (data?.rows || [])
      .filter(row => !filters.status || (filters.status === 'top' ? row.rang_vente > 0 && row.rang_vente <= TOP_SELLERS : row.statut === filters.status))
      .filter(row => filters.status || !HIDDEN_BY_DEFAULT.includes(row.statut) || !!text)
      .filter(row => !text || row.libelle.toLowerCase().includes(text) || row.code.toLowerCase().includes(text))
      .sort(byBestSeller)
  }, [data, filters.q, filters.status])
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const visible = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  const setFilter = (field, value) => { setFilters(current => ({ ...current, [field]: value })); setPage(1) }
  const stockHeader = truckView ? `Stock camion ${data.scope.truck}` : 'Stock disponible'

  return <div className="ins-page">
    <div className="ins-toolbar">
      <label style={{ flex: '1 1 220px' }}>Rechercher<input type="search" value={filters.q} placeholder="Produit ou code article" onChange={event => setFilter('q', event.target.value)} /></label>
      {auth.isManager && <label>Stock de
        <select value={filters.truck} onChange={event => setFilter('truck', event.target.value)}>
          <option value="">Société (dépôt + camions)</option>
          {(data?.trucks || []).map(truck => <option key={truck.code} value={truck.code}>Camion {truck.code}{truck.commercial_name ? ` · ${truck.commercial_name}` : ''}</option>)}
        </select>
      </label>}
      <label>Ventes sur
        <select value={filters.days} onChange={event => setFilter('days', event.target.value === 'all' ? 'all' : Number(event.target.value))}>
          {WINDOWS.map(window => <option key={window.value} value={window.value}>{window.label}</option>)}
        </select>
      </label>
    </div>

    <div className="ins-chips" role="group" aria-label="Filtrer par disponibilité">
      <button type="button" aria-pressed={!filters.status} onClick={() => setFilter('status', '')}>Tous <span>{fmtNumber((data?.rows?.length || 0) - HIDDEN_BY_DEFAULT.reduce((sum, key) => sum + (data?.counts?.[key] || 0), 0))}</span></button>
      <button type="button" aria-pressed={filters.status === 'top'} title={`Les ${TOP_SELLERS} produits les plus vendus en quantité sur la période`}
        onClick={() => setFilter('status', filters.status === 'top' ? '' : 'top')}>
        Les plus vendus <span>{fmtNumber(Math.min(TOP_SELLERS, (data?.rows || []).filter(row => row.rang_vente > 0).length))}</span>
      </button>
      {STOCK_STATUSES.map(status => <button key={status.key} type="button" aria-pressed={filters.status === status.key}
        onClick={() => setFilter('status', filters.status === status.key ? '' : status.key)}>
        {status.label} <span>{fmtNumber(data?.counts?.[status.key] || 0)}</span>
      </button>)}
    </div>

    {data && <p className="ins-context"><i />
      {truckView ? `Stock du camion ${data.scope.truck} au ${fmtDate(data.snapshot.trucks_date)}` : `Stock dépôt au ${fmtDate(data.snapshot.depot_updated)}, camions au ${fmtDate(data.snapshot.trucks_date)}`}
      {` · produits classés du plus vendu au moins vendu, ventes du ${fmtDate(data.period.from)} au ${fmtDate(data.period.to)}`}
      {` · risque de rupture si le stock couvre moins de ${fmtNumber(data.rules.critical_days)} jours de vente, stock faible sous ${fmtNumber(data.rules.watch_days)} jours`}
    </p>}
    {state.error && <div className="ins-error" role="alert">{state.error}</div>}

    <section className="ins-panel">
      <div className="ins-table-wrap">
        <table className="ins-table">
          <thead><tr>
            <th className="num">Rang</th>
            <th>Code article</th>
            <th>Désignation produit</th>
            <th className="num">Vendu ({!data ? 'période' : data.period.all_history ? 'tout l’historique' : `${data.period.days} derniers j`})</th>
            <th className="num">{stockHeader}</th>
            <th>Dernière vente</th>
            <th>Statut disponibilité</th>
          </tr></thead>
          <tbody>
            {visible.map(row => <tr key={row.code}>
              <td className="num">{row.rang_vente ? `#${row.rang_vente}` : '—'}</td>
              <td>{row.code}{codeIssue(row) && <small className="ins-text-danger" title="Code saisi avec un espace en trop dans des lignes de vente">⚠ code mal saisi ({fmtNumber(codeIssue(row).lignes)} lignes)</small>}</td>
              <td><strong>{row.libelle}</strong>{row.famille && <small>{row.famille}</small>}</td>
              <td className="num">{row.qte_vendue ? fmtQty(row.qte_vendue) : '—'}</td>
              <td className="num"><span className={row.stock_negatif ? 'ins-text-danger' : undefined}>{fmtQty(row.stock_total)}</span>
                {!truckView && <small>dépôt <span className={row.stock_depot < 0 ? 'ins-text-danger' : undefined}>{fmtQty(row.stock_depot)}</span> · camions {fmtQty(row.stock_camions)}</small>}
                {row.stock_negatif && <small className="ins-text-danger">⚠ stock négatif dans l’ERP</small>}</td>
              <td><LastSale row={row} reference={data.period.to} /></td>
              <td><StockStatusBadge status={row.statut} /></td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {state.loading && !data && <div className="ins-skeleton" aria-hidden="true"><span /></div>}
      {data && !rows.length && <div className="ins-empty">Aucun produit ne correspond à ces filtres.</div>}
      {rows.length > PAGE_SIZE && <div className="ins-pager">
        <button type="button" className="ins-link" disabled={page <= 1} onClick={() => setPage(value => value - 1)}>← Précédent</button>
        <span>Page {page} / {pageCount}</span>
        <button type="button" className="ins-link" disabled={page >= pageCount} onClick={() => setPage(value => value + 1)}>Suivant →</button>
      </div>}
    </section>
  </div>
}
