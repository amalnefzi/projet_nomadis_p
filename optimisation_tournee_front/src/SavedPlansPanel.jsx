import { useState } from 'react'
import apiClient from './apiClient'
import { API_URL } from './apiConfig'
import TourConsultationDateFields from './TourConsultationDateFields.jsx'
import TourPaginationControls from './TourPaginationControls.jsx'
import { buildConsultationDateParams } from './tourConsultationDates.js'
import { savedPlanRows, draftRowModel } from './planDraftRows.js'

const styles = {
  field: { display: 'grid', gap: 5 },
  input: { padding: 8, border: '1px solid #cbd5e1', borderRadius: 8 },
  card: { background: '#fff', border: '1px solid #e6eaf2', borderRadius: 14, padding: 20, display: 'grid', gap: 16, boxShadow: '0 4px 16px rgba(31, 42, 68, .07)' },
  cell: { padding: 10, textAlign: 'left', borderBottom: '1px solid #e2e8f0' },
  help: { margin: '-8px 0 0', fontSize: 12, color: '#66708a' },
  action: { justifySelf: 'start' }
}
const dateLabel = value => String(value || '').slice(0, 10)

function SavedPlanSearch({ mode, commerciaux, historical = false, onOpenSalesDraft }) {
  const [filters, setFilters] = useState({ dateMode: 'date', date: '', dateFrom: '', dateTo: '', commercialCode: '' })
  const [state, setState] = useState({ loading: false, error: null, items: [], report: null, searched: false })
  const [pagination, setPagination] = useState({ page: 1, has_more: false, params: null })
  const [detail, setDetail] = useState(null)
  const [detailError, setDetailError] = useState(null)
  const onChange = (field, value) => setFilters(current => ({ ...current, [field]: value }))
  async function search(page = 1, savedParams = null) {
    setState(current => ({ ...current, loading: true, error: null, searched: true }))
    setDetail(null)
    setDetailError(null)
    try {
      const params = savedParams || {
        ...buildConsultationDateParams(filters), mode,
        ...(filters.commercialCode ? { commercial_code: filters.commercialCode } : {})
      }
      const endpoint = historical ? 'history/sales' : 'drafts'
      const { data } = await apiClient.get(`${API_URL}/api/tournees/${endpoint}`, { params: { ...params, page, page_size: 50 } })
      setState({ loading: false, error: null, items: data.drafts || [], report: historical ? data : null, searched: true })
      setPagination({ ...(data.pagination || { page: 1, has_more: false }), params })
    } catch (error) {
      setState({ loading: false, error: error.response?.data?.message || error.message, items: [], report: null, searched: true })
    }
  }
  async function open(code) {
    setDetail(null)
    setDetailError(null)
    try {
      const { data } = await apiClient.get(`${API_URL}/api/tournees/drafts/${encodeURIComponent(code)}`)
      setDetail(data.draft)
    } catch (error) { setDetailError(error.response?.data?.message || error.message) }
  }
  const rows = detail ? savedPlanRows(detail.snapshot).map(draftRowModel) : []
  return <section style={styles.card}>
    <h2 className="dash-list-title">{historical ? 'Ventes réelles' : 'Brouillons de plans'}</h2>
    <p style={styles.help}>{historical ? 'Ventes reelles enregistrees sur la date ou la periode choisie.' : 'Plans sauvegardes automatiquement apres generation. Le brouillon conserve les clients, l ordre et les previsions de ce calcul.'}</p>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
      <TourConsultationDateFields filters={filters} onChange={onChange} styles={styles} />
      <label style={styles.field}>Commercial
        <select style={styles.input} value={filters.commercialCode} onChange={event => onChange('commercialCode', event.target.value)}>
          <option value="">Tous</option>
          {commerciaux.map(option => <option key={option.value} value={option.value}>{option.label || option.value}</option>)}
        </select>
      </label>
    </div>
    <button type="button" className="nm-btn nm-btn-primary" style={styles.action} onClick={() => search()} disabled={state.loading}>{state.loading ? 'Recherche...' : 'Rechercher'}</button>
    {state.error ? <p role="alert">{state.error}</p> : null}
    {!historical && state.searched && !state.loading && !state.error && !state.items.length ? <p>Aucun brouillon enregistre pour ces filtres.</p> : null}
    {state.items.map(draft => <button type="button" className="nm-btn nm-btn-secondary" style={styles.action} key={draft.draft_code} onClick={() => open(draft.draft_code)}>
      Brouillon : {dateLabel(draft.date_from)} au {dateLabel(draft.date_to)} — {draft.draft_code}
    </button>)}
    {!historical && state.searched && !state.error ? <TourPaginationControls pagination={pagination} loading={state.loading} onPage={page => search(page, pagination.params)} /> : null}
    {detailError ? <p role="alert">{detailError}</p> : null}
    {detail ? <>
      <h3>Brouillon du {dateLabel(detail.created_at)} — {rows.length} visites</h3>
      {detail.source_engine === 'sales_v2' && onOpenSalesDraft ? <button type="button" className="nm-btn nm-btn-primary" style={styles.action} onClick={() => onOpenSalesDraft(detail)}>Ouvrir pour ajuster et valider</button> : null}
      {(detail.snapshot?.manual_adjustments || []).map((edit, index) => <p key={index}>
        {edit.client_code} : {edit.from_commercial} → {edit.to_commercial} le {edit.date} — {edit.reason} ({edit.actor})
      </p>)}
      <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['Ordre', 'Date', 'Commercial', 'Client', mode === 'vente' ? 'CA prevu (TND)' : 'Collecte prevue (TND)', 'Quantite'].map(label => <th style={styles.cell} key={label}>{label}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={`${row.client}-${index}`}>
          <td style={styles.cell}>{row.rank}</td><td style={styles.cell}>{dateLabel(row.date)}</td><td style={styles.cell}>{row.commercial || '—'}</td>
          <td style={styles.cell}>{row.client} {row.name}</td><td style={styles.cell}>{row.amount == null ? 'Non disponible' : row.amount.toLocaleString('fr-FR')}</td><td style={styles.cell}>{row.quantity ?? '—'}</td>
        </tr>)}</tbody>
      </table></div>
    </> : null}
    {state.report ? <>
      <p>CA reel : {state.report.actual_ca_total.toLocaleString('fr-FR')} TND — Quantite reelle : {state.report.actual_quantity_total.toLocaleString('fr-FR')}</p>
      <table style={{ width: '100%' }}><thead><tr><th style={styles.cell}>Client</th><th style={styles.cell}>CA reel (TND)</th><th style={styles.cell}>Quantite reelle</th></tr></thead>
        <tbody>{state.report.clients.map(client => <tr key={client.client_code}><td style={styles.cell}>{client.client_code}</td><td style={styles.cell}>{client.actual_ca}</td><td style={styles.cell}>{client.actual_quantity}</td></tr>)}</tbody>
      </table>
    </> : null}
  </section>
}

export default function SavedPlansPanel({ mode, commerciaux = [], children, onOpenSalesDraft }) {
  const [view, setView] = useState('validated')
  return <div style={{ display: 'grid', gap: 16 }}>
    <div className="nomadis-segmented">
      <button type="button" className={view === 'validated' ? 'active' : ''} onClick={() => setView('validated')}>Tournees validees</button>
      <button type="button" className={view === 'drafts' ? 'active' : ''} onClick={() => setView('drafts')}>Brouillons</button>
      {mode === 'vente' ? <button type="button" className={view === 'history' ? 'active' : ''} onClick={() => setView('history')}>Ventes reelles</button> : null}
    </div>
    {view === 'validated' ? children : <SavedPlanSearch key={view} mode={mode} commerciaux={commerciaux} historical={view === 'history'} onOpenSalesDraft={onOpenSalesDraft} />}
  </div>
}
