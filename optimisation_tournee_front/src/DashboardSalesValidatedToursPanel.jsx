import TourPaginationControls from './TourPaginationControls.jsx'
import TourConsultationDateFields from './TourConsultationDateFields.jsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import apiClient from './apiClient'
import { API_URL } from './apiConfig'
import TourRouteMap from './TourRouteMap'
import useOptimizedTourRoute from './useOptimizedTourRoute'
import { buildGoogleMapsUrl, formatDistanceMeters, formatDurationSeconds } from './tourRouteUtils'
import { useAuth } from './useAuth.js'
import {
  DASHBOARD_SALES_EXECUTION_STATUS_OPTIONS,
  DASHBOARD_SALES_TOUR_STATUS_LABELS,
  buildDashboardSalesOutcomePayload,
  buildDashboardSalesValidatedToursParams,
  buildDashboardSalesValidatedTourHeaderModel,
  buildDashboardSalesValidatedTourRouteStops,
  buildDashboardSalesValidatedTourRows,
  normalizeDashboardSalesValidatedTourSummaries,
  validateDashboardSalesOutcomeDraft
} from './dashboardSalesValidatedTours'
import {
  addBasketDraftLine,
  buildActualProductsPayload,
  buildInitialBasketDraft,
  removeBasketDraftLine,
  updateBasketDraftLine
} from './productBasketDraft'

const REQUEST_TIMEOUT_MS = 20000
const NEW_PRODUCT_OPTION = '__nouveau_produit__'
// Endpoint UNIFIE : liste et pilote les tournees vente validees des DEUX moteurs
// (dashboard + plan de tournee V2). Chaque tournee porte un champ `source_engine`.
const LIST_ENDPOINT = `${API_URL}/api/tournees/sales/validated-tours`

const PURCHASE_OUTCOME_LABELS = {
  pending: 'En attente',
  not_visited: 'Non visite',
  visited_and_bought: 'Visite et achat realise',
  visited_no_purchase: 'Visite sans achat'
}

const S = {
  card: { background: '#ffffff', border: '1px solid #e6eaf2', borderRadius: 14, padding: 20, display: 'grid', gap: 16, boxShadow: '0 4px 16px rgba(31, 42, 68, .07)' },
  title: { margin: 0, fontSize: 12.5, fontWeight: 750, color: '#26324d', textTransform: 'uppercase', letterSpacing: '.05em' },
  help: { margin: 0, fontSize: 12, color: '#66708a' },
  filtersGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 },
  field: { display: 'grid', gap: 4, fontSize: 12, color: '#516579' },
  input: { padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 12 },
  primaryBtn: { border: 'none', borderRadius: 10, padding: '9px 14px', background: 'var(--clediss-gradient-flat)', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
  ghostBtn: { border: '1px solid #cbd5e1', borderRadius: 10, padding: '8px 12px', background: '#fff', color: '#334155', fontWeight: 600, cursor: 'pointer', fontSize: 12 },
  dangerBtn: { border: '1px solid #fecaca', borderRadius: 8, padding: '6px 10px', background: '#fef2f2', color: '#b91c1c', fontWeight: 600, cursor: 'pointer', fontSize: 12 },
  disabledBtn: { background: '#9aa6bd', cursor: 'not-allowed' },
  layout: { display: 'grid', gridTemplateColumns: 'minmax(220px, 280px) 1fr', gap: 16, alignItems: 'start' },
  sidebar: { display: 'grid', gap: 10, maxHeight: 620, overflowY: 'auto' },
  sideItem: (selected) => ({
    textAlign: 'left', border: `1px solid ${selected ? '#34476b' : '#e6eaf2'}`, boxShadow: selected ? '0 0 0 1px #34476b' : '0 2px 8px rgba(31, 42, 68, .05)',
    background: selected ? '#eef1f6' : '#fff', borderRadius: 12, padding: 12, cursor: 'pointer', display: 'grid', gap: 4
  }),
  badge: (tone = 'muted') => ({
    display: 'inline-block', fontSize: 12, fontWeight: 600, borderRadius: 999, padding: '3px 10px',
    background: tone === 'ok' ? '#e3f6ea' : tone === 'warn' ? '#fef3dc' : tone === 'info' ? '#e8f0fe' : '#eef1f6',
    color: tone === 'ok' ? '#15803d' : tone === 'warn' ? '#b45309' : tone === 'info' ? '#1d4ed8' : '#475569'
  }),
  panel: { border: '1px solid #e6eaf2', borderRadius: 14, padding: 16, display: 'grid', gap: 12, background: '#f7f9fc' },
  tableWrap: { overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: 12 },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
  th: { textAlign: 'left', padding: '10px 12px', background: '#f4f6fa', color: '#26324d', fontWeight: 700, fontSize: 11, letterSpacing: '.04em', textTransform: 'uppercase', whiteSpace: 'nowrap', borderBottom: '1px solid #e2e8f0' },
  td: { padding: '10px 12px', borderBottom: '1px solid #eef2f7', verticalAlign: 'top' },
  muted: { fontSize: 12, color: '#64748b' },
  note: { fontSize: 12, color: '#516579' },
  errorNote: { fontSize: 12, color: '#b91c1c', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, padding: 10 },
  okNote: { fontSize: 12, color: '#047857', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: 10, padding: 10 },
  editorGrid: { display: 'grid', gap: 6, minWidth: 220 },
  metricsGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 },
  metric: { border: '1px solid #e2e8f0', borderRadius: 10, padding: '10px 12px', background: '#fff', display: 'grid', gap: 4 },
  basketEditor: { display: 'grid', gap: 6, border: '1px dashed #cbd5e1', borderRadius: 8, padding: 8 },
  basketLineRow: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
  basketLineLabel: { fontSize: 12, color: '#334155', minWidth: 90 }
}

function fmtAmount(value) {
  return value == null ? '—' : `${Number(value).toLocaleString('fr-FR', { maximumFractionDigits: 3 })} TND`
}

function fmtNumber(value, suffix = '') {
  return value == null ? 'Non disponible' : `${Number(value).toLocaleString('fr-FR', { maximumFractionDigits: 2 })}${suffix}`
}

function statusTone(status) {
  if (status === 'COMPLETED') return 'ok'
  if (status === 'IN_PROGRESS') return 'info'
  return 'warn'
}

function newDraft() {
  return {
    executionStatus: '', purchaseMade: '', actualCa: '', actualQuantity: '',
    noPurchaseReason: '', nonVisitReason: '', note: '', basketLines: null
  }
}

export default function DashboardSalesValidatedToursPanel({ commerciaux = [], produits = [], initialTourneeCode = null }) {
  const auth = useAuth()
  const [filters, setFilters] = useState({ dateMode: 'date', date: '', dateFrom: '', dateTo: '', commercialCode: '', tourneeCode: '' })
  const [searchState, setSearchState] = useState({ loading: false, error: null, hasSearched: false })
  const [tours, setTours] = useState([])
  const [pagination, setPagination] = useState({ page: 1, has_more: false, params: null })
  const [selectedTourneeCode, setSelectedTourneeCode] = useState(null)
  const [detailState, setDetailState] = useState({ loading: false, error: null, tour: null })
  const [drafts, setDrafts] = useState({})
  const [actionState, setActionState] = useState({ busy: false, error: null, message: null })
  const [comparisonState, setComparisonState] = useState({ loading: false, error: null, data: null })
  const [deleteState, setDeleteState] = useState({ busyCode: null, error: null })

  const handleFilterChange = useCallback((field, value) => {
    setFilters(current => ({ ...current, [field]: value }))
  }, [])

  const openTour = useCallback(async (tourneeCode, { silent = false } = {}) => {
    setSelectedTourneeCode(tourneeCode)
    if (!silent) {
      setDetailState({ loading: true, error: null, tour: null })
      setActionState({ busy: false, error: null, message: null })
      setComparisonState({ loading: false, error: null, data: null })
    }
    try {
      const response = await apiClient.get(`${LIST_ENDPOINT}/${encodeURIComponent(tourneeCode)}`, { timeout: REQUEST_TIMEOUT_MS })
      setDetailState({ loading: false, error: null, tour: response.data?.tour || null })
      if (!silent) {
        setDrafts({})
      }
    } catch (error) {
      setDetailState({
        loading: false,
        tour: null,
        error: error?.response?.data?.message || error?.message || 'Impossible de charger le detail de cette tournee.'
      })
    }
  }, [])

  const runSearch = useCallback(async (preferredTourneeCode = null, page = 1, submittedParams = null) => {
    setSearchState({ loading: true, error: null, hasSearched: true })
    setSelectedTourneeCode(null)
    setDetailState({ loading: false, error: null, tour: null })
    try {
      const params = submittedParams || buildDashboardSalesValidatedToursParams(filters)
      const response = await apiClient.get(LIST_ENDPOINT, {
        timeout: REQUEST_TIMEOUT_MS,
        params: { ...params, page, page_size: 50 }
      })
      const nextTours = normalizeDashboardSalesValidatedTourSummaries(response.data?.tours, commerciaux)
      setTours(nextTours)
      setPagination({ ...(response.data?.pagination || { page, has_more: false }), params })
      setSearchState({ loading: false, error: null, hasSearched: true })

      const focusCode = preferredTourneeCode && nextTours.some(tour => tour.tourneeCode === preferredTourneeCode)
        ? preferredTourneeCode
        : null
      if (focusCode) {
        openTour(focusCode)
      } else {
        setSelectedTourneeCode(null)
        setDetailState({ loading: false, error: null, tour: null })
      }
    } catch (error) {
      setTours([])
      setSearchState({
        loading: false,
        hasSearched: true,
        error: error?.response?.data?.message || error?.message || 'Impossible de charger les tournees vente validees.'
      })
    }
  }, [commerciaux, filters, openTour])

  useEffect(() => {
    runSearch(initialTourneeCode)
    // Chargement initial (pre-selectionne la tournee qui vient d'etre validee, le cas
    // echeant), puis uniquement sur clic "Rechercher".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const applyTourPayload = useCallback((tour) => {
    setDetailState({ loading: false, error: null, tour: tour || null })
    setDrafts({})
  }, [])

  const header = useMemo(
    () => (detailState.tour ? buildDashboardSalesValidatedTourHeaderModel(detailState.tour, commerciaux) : null),
    [detailState.tour, commerciaux]
  )
  const canFinalizeTour = Boolean(
    auth.isManager ||
    (auth.role === 'commercial' && auth.commercialCode && header?.commercialCode === auth.commercialCode)
  )

  // Suivi temps reel cote responsable : tant que la tournee ouverte est en cours
  // d'execution, on re-interroge le detail toutes les 30s pour voir les saisies du
  // commercial arriver sans avoir a re-cliquer "Rechercher". Refresh silencieux (ne
  // touche pas aux brouillons de saisie) et desactive pour le commercial (qui, lui, est
  // en train de saisir - un refresh effacerait son brouillon en cours).
  useEffect(() => {
    if (!auth.isManager || !selectedTourneeCode || header?.lifecycleStatus !== 'IN_PROGRESS') {
      return undefined
    }
    const intervalId = setInterval(() => {
      openTour(selectedTourneeCode, { silent: true })
    }, 30000)
    return () => clearInterval(intervalId)
  }, [auth.isManager, selectedTourneeCode, header?.lifecycleStatus, openTour])

  const rows = useMemo(
    () => (detailState.tour ? buildDashboardSalesValidatedTourRows(detailState.tour) : []),
    [detailState.tour]
  )
  const lifecycleStatus = header?.lifecycleStatus || 'PLANNED'
  const isPlanned = lifecycleStatus === 'PLANNED'
  const isCompleted = lifecycleStatus === 'COMPLETED'
  const canEditOutcomes = Boolean(header) && !isCompleted
  // Saisie terrain reservee au commercial : le responsable ne fait que le suivi (lecture),
  // il ne remplit jamais lui-meme le resultat d'une visite.
  const canRecordOutcome = canEditOutcomes && auth.role === 'commercial'

  const routeStops = useMemo(() => buildDashboardSalesValidatedTourRouteStops(rows), [rows])
  const routePlan = useOptimizedTourRoute({
    selected: Boolean(detailState.tour) && routeStops.length > 0,
    commercialCode: header?.commercialCode || '',
    date: header?.date || '',
    stops: routeStops,
    origin: detailState.tour?.depot_origin || null,
    preserveOrder: true
  })
  const routeUrl = buildGoogleMapsUrl(routePlan.origin, routePlan.orderedStops)
  const commercialCode = header?.commercialCode || ''

  const runAction = useCallback(async (request, successMessage) => {
    setActionState({ busy: true, error: null, message: null })
    try {
      const response = await request()
      applyTourPayload(response.data?.tour || null)
      setActionState({ busy: false, error: null, message: successMessage || response.data?.message || null })
      return true
    } catch (error) {
      setActionState({
        busy: false,
        message: null,
        error: error?.response?.data?.message || error?.message || 'Action impossible.'
      })
      return false
    }
  }, [applyTourPayload])

  const handleStart = useCallback(() => {
    if (!selectedTourneeCode) return
    runAction(
      () => apiClient.post(`${LIST_ENDPOINT}/${encodeURIComponent(selectedTourneeCode)}/start`, { commercial_code: commercialCode }, { timeout: REQUEST_TIMEOUT_MS }),
      'Tournee demarree (statut : En cours).'
    )
  }, [selectedTourneeCode, commercialCode, runAction])

  const handleComplete = useCallback((force) => {
    if (!selectedTourneeCode) return
    if (force && !window.confirm('Terminer la tournee avec des clients sans resultat ? Ces clients resteront "en attente".')) {
      return
    }
    runAction(
      () => apiClient.post(
        `${LIST_ENDPOINT}/${encodeURIComponent(selectedTourneeCode)}/complete${force ? '?force=1' : ''}`,
        { commercial_code: commercialCode },
        { timeout: REQUEST_TIMEOUT_MS }
      ),
      'Tournee terminee.'
    )
  }, [selectedTourneeCode, commercialCode, runAction])

  const setDraft = useCallback((clientCode, patch) => {
    setDrafts(current => ({
      ...current,
      [clientCode]: { ...newDraft(), ...(current[clientCode] || {}), ...patch }
    }))
  }, [])

  const handlePurchaseMadeChange = useCallback((row, value) => {
    const current = drafts[row.clientCode] || newDraft()
    const basketLines = value === 'true' && !current.basketLines
      ? buildInitialBasketDraft(row.predictedProducts)
      : current.basketLines
    setDraft(row.clientCode, { purchaseMade: value, basketLines })
  }, [drafts, setDraft])

  const handleBasketLineChange = useCallback((clientCode, lineKey, patch) => {
    setDrafts(current => {
      const draft = current[clientCode] || newDraft()
      return {
        ...current,
        [clientCode]: { ...draft, basketLines: updateBasketDraftLine(draft.basketLines || [], lineKey, patch) }
      }
    })
  }, [])

  // Selection dans le catalogue produits (evite de retaper le nom a la main) ; l'option
  // "Autre / nouveau produit" bascule la ligne en saisie libre pour un produit non catalogue.
  const handleBasketProductSelect = useCallback((clientCode, lineKey, selectedCode) => {
    if (selectedCode === NEW_PRODUCT_OPTION) {
      handleBasketLineChange(clientCode, lineKey, { manualEntry: true, productCode: null, productLabel: '' })
      return
    }
    const produit = produits.find(p => p.code === selectedCode)
    handleBasketLineChange(clientCode, lineKey, {
      manualEntry: false,
      productCode: selectedCode || null,
      productLabel: produit?.label || ''
    })
  }, [handleBasketLineChange, produits])

  const handleAddBasketLine = useCallback((clientCode) => {
    setDrafts(current => {
      const draft = current[clientCode] || newDraft()
      return { ...current, [clientCode]: { ...draft, basketLines: addBasketDraftLine(draft.basketLines || []) } }
    })
  }, [])

  const handleRemoveBasketLine = useCallback((clientCode, lineKey) => {
    setDrafts(current => {
      const draft = current[clientCode] || newDraft()
      return { ...current, [clientCode]: { ...draft, basketLines: removeBasketDraftLine(draft.basketLines || [], lineKey) } }
    })
  }, [])

  const handleSubmitOutcome = useCallback((row) => {
    const draft = drafts[row.clientCode] || newDraft()
    const validation = validateDashboardSalesOutcomeDraft(draft)
    if (!validation.valid) {
      setActionState({ busy: false, error: validation.errors.join(' '), message: null })
      return
    }
    const draftWithBasket = { ...draft, actualProducts: buildActualProductsPayload(draft.basketLines || []) }
    const payload = { ...buildDashboardSalesOutcomePayload(draftWithBasket), commercial_code: commercialCode }
    runAction(
      () => apiClient.put(
        `${LIST_ENDPOINT}/${encodeURIComponent(selectedTourneeCode)}/clients/${encodeURIComponent(row.clientCode)}/outcome`,
        payload,
        { timeout: REQUEST_TIMEOUT_MS }
      ),
      `Resultat enregistre pour ${row.clientCode}.`
    )
  }, [drafts, commercialCode, selectedTourneeCode, runAction])

  const loadComparison = useCallback(async () => {
    if (!selectedTourneeCode) return
    setComparisonState({ loading: true, error: null, data: null })
    try {
      const response = await apiClient.get(
        `${LIST_ENDPOINT}/${encodeURIComponent(selectedTourneeCode)}/comparison`,
        { timeout: REQUEST_TIMEOUT_MS }
      )
      setComparisonState({ loading: false, error: null, data: response.data || null })
    } catch (error) {
      setComparisonState({
        loading: false,
        data: null,
        error: error?.response?.data?.message || error?.message || 'Impossible de calculer la comparaison prevision/reel.'
      })
    }
  }, [selectedTourneeCode])

  const handleDeleteTour = useCallback(async (tourneeCode, event) => {
    event.stopPropagation()
    if (!window.confirm(`Supprimer la tournee terminee ${tourneeCode} de la liste ? Cette action ne concerne que l'affichage de consultation.`)) {
      return
    }
    setDeleteState({ busyCode: tourneeCode, error: null })
    try {
      await apiClient.post(`${LIST_ENDPOINT}/${encodeURIComponent(tourneeCode)}/delete`, {}, { timeout: REQUEST_TIMEOUT_MS })
      setDeleteState({ busyCode: null, error: null })
      if (selectedTourneeCode === tourneeCode) {
        setSelectedTourneeCode(null)
        setDetailState({ loading: false, error: null, tour: null })
      }
      runSearch()
    } catch (error) {
      setDeleteState({
        busyCode: null,
        error: error?.response?.data?.message || error?.message || 'Impossible de supprimer cette tournee.'
      })
    }
  }, [selectedTourneeCode, runSearch])

  return (
    <section style={S.card}>
      <div style={{ display: 'grid', gap: 4 }}>
        <h2 style={S.title}>Tournees ventes — consultation & resultat reel</h2>
        <p style={S.help}>
          Cycle : <strong>Planifiee</strong> → <strong>En cours</strong> → <strong>Terminee</strong>.
          Valider le plan ne fige que l&apos;itineraire et les predictions. Le resultat reel
          (visite, achat, CA) doit etre saisi explicitement par client ci-dessous.
        </p>
      </div>

      <div style={S.filtersGrid}>
        <TourConsultationDateFields filters={filters} onChange={handleFilterChange} styles={S} />
        <label style={S.field}>
          <span>Commercial</span>
          <select style={S.input} value={filters.commercialCode} onChange={e => handleFilterChange('commercialCode', e.target.value)}>
            <option value="">-- Tous --</option>
            {commerciaux.map(option => (
              <option key={option.value} value={option.value}>{option.label || option.value}</option>
            ))}
          </select>
        </label>
        <label style={S.field}>
          <span>Code de tournee</span>
          <input style={S.input} type="text" placeholder="Optionnel" value={filters.tourneeCode} onChange={e => handleFilterChange('tourneeCode', e.target.value)} />
        </label>
      </div>

      <div>
        <button type="button" style={{ ...S.primaryBtn, ...(searchState.loading ? S.disabledBtn : {}) }} onClick={() => runSearch()} disabled={searchState.loading}>
          {searchState.loading ? 'Recherche en cours...' : 'Rechercher'}
        </button>
      </div>

      {searchState.error ? <div style={S.errorNote}>{searchState.error}</div> : null}
      {searchState.hasSearched && !searchState.error ? (
        <TourPaginationControls pagination={pagination} loading={searchState.loading} onPage={page => runSearch(null, page, pagination.params)} />
      ) : null}
      {searchState.hasSearched && !searchState.loading && !searchState.error && tours.length === 0 ? (
        <div style={S.note}>Aucun plan de vente enregistre pour cette date ou periode et ces filtres.</div>
      ) : null}

      {deleteState.error ? <div style={S.errorNote}>{deleteState.error}</div> : null}

      {tours.length > 0 ? (
        <div style={S.layout}>
          <div style={S.sidebar}>
            {tours.map(tour => (
              <div
                key={tour.tourneeCode}
                role="button"
                tabIndex={0}
                onClick={() => openTour(tour.tourneeCode)}
                onKeyDown={e => { if (e.key === 'Enter') openTour(tour.tourneeCode) }}
                style={S.sideItem(selectedTourneeCode === tour.tourneeCode)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ color: '#26324d' }}>{tour.date || 'Date inconnue'}</strong>
                  <span style={S.badge(statusTone(tour.status))}>{DASHBOARD_SALES_TOUR_STATUS_LABELS[tour.status] || 'Planifiee'}</span>
                </div>
                <span style={{ fontSize: 12, color: '#475569' }}>{tour.commercialLabel}</span>
                <span style={S.muted}>{tour.clientsCount} client(s) · {tour.tourneeCode}</span>
                {tour.status === 'COMPLETED' ? (
                  <button
                    type="button"
                    style={{ ...S.dangerBtn, justifySelf: 'start', ...((deleteState.busyCode === tour.tourneeCode || !auth.isManager) ? S.disabledBtn : {}) }}
                    onClick={e => handleDeleteTour(tour.tourneeCode, e)}
                    disabled={deleteState.busyCode === tour.tourneeCode || !auth.isManager}
                    title={auth.isManager ? '' : 'Reserve au responsable.'}
                  >
                    {deleteState.busyCode === tour.tourneeCode ? 'Suppression...' : 'Supprimer'}
                  </button>
                ) : null}
              </div>
            ))}
          </div>

          <div style={{ display: 'grid', gap: 16 }}>
            {detailState.loading ? <div style={S.note}>Chargement de la tournee...</div> : null}
            {detailState.error ? <div style={S.errorNote}>{detailState.error}</div> : null}

            {header ? (
              <>
                <div style={S.panel}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                    <strong style={{ color: '#26324d', fontSize: 13 }}>Tournee {header.tourneeCode}</strong>
                    <span style={S.badge('info')}>{header.date}</span>
                    <span style={S.badge('info')}>{header.commercialLabel}</span>
                    <span style={S.badge()}>{header.clientsCount} client(s)</span>
                    <span style={S.badge(statusTone(lifecycleStatus))}>Statut : {DASHBOARD_SALES_TOUR_STATUS_LABELS[lifecycleStatus] || lifecycleStatus}</span>
                  </div>

                  <div style={S.note}>
                    {header.outcomesRecordedCount}/{header.clientsCount} resultat(s) enregistre(s)
                    {header.completedWithMissingOutcomes ? ' · terminee avec des clients sans resultat' : ''}
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {isPlanned ? (
                      <button type="button" style={{ ...S.primaryBtn, ...((actionState.busy || !auth.isManager) ? S.disabledBtn : {}) }} onClick={handleStart} disabled={actionState.busy || !auth.isManager} title={auth.isManager ? '' : 'Reserve au responsable.'}>
                        Demarrer la tournee
                      </button>
                    ) : null}
                    {canEditOutcomes && !isPlanned ? (
                      <>
                        <button
                          type="button"
                          style={{ ...S.primaryBtn, ...((actionState.busy || !header.canComplete || !canFinalizeTour) ? S.disabledBtn : {}) }}
                          onClick={() => handleComplete(false)}
                          disabled={actionState.busy || !header.canComplete || !canFinalizeTour}
                          title={
                            !canFinalizeTour
                              ? 'Reserve au responsable ou au commercial de cette tournee.'
                              : (header.canComplete ? '' : 'Chaque client doit avoir un resultat de visite enregistre.')
                          }
                        >
                          Terminer la tournee (validation finale)
                        </button>
                        {!header.canComplete ? (
                          <button
                            type="button"
                            style={S.ghostBtn}
                            onClick={() => handleComplete(true)}
                            disabled={actionState.busy || !canFinalizeTour}
                            title={canFinalizeTour ? '' : 'Reserve au responsable ou au commercial de cette tournee.'}
                          >
                            Terminer quand meme ({header.clientsPendingOutcome.length} sans resultat)
                          </button>
                        ) : null}
                      </>
                    ) : null}
                  </div>

                  {actionState.error ? <div style={S.errorNote}>{actionState.error}</div> : null}
                  {actionState.message ? <div style={S.okNote}>{actionState.message}</div> : null}
                </div>

                <div style={S.tableWrap}>
                  <table style={S.table}>
                    <thead>
                      <tr>
                        <th style={S.th}>Ordre</th>
                        <th style={S.th}>Client</th>
                        <th style={S.th}>CA prevu</th>
                        <th style={S.th}>Qte prevue</th>
                        <th style={S.th}>Proba. achat</th>
                        <th style={S.th}>Statut visite</th>
                        <th style={S.th}>Achat reel</th>
                        <th style={S.th}>CA reel</th>
                        {canEditOutcomes ? <th style={S.th}>Saisie du resultat</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(row => {
                        const draft = drafts[row.clientCode] || newDraft()
                        return (
                          <tr key={row.key}>
                            <td style={S.td}>{row.rang}</td>
                            <td style={S.td}>
                              <strong>{row.clientName}</strong>
                              <div style={S.muted}>{row.clientCode}</div>
                              <div style={S.muted}>{row.address}</div>
                            </td>
                            <td style={S.td}>{fmtAmount(row.predictedCa)}</td>
                            <td style={S.td}>{fmtNumber(row.predictedQte)}</td>
                            <td style={S.td}>{row.probAchat == null ? 'Non disponible' : `${fmtNumber(row.probAchat)} %`}</td>
                            <td style={S.td}>
                              <strong>
                                {row.executionStatus === 'visited' ? 'Visite effectuee' : row.executionStatus === 'not_visited' ? 'Non visite' : 'En attente'}
                              </strong>
                              {row.nonVisitReason ? <div style={S.muted}>{row.nonVisitReason}</div> : null}
                              {row.noPurchaseReason ? <div style={S.muted}>{row.noPurchaseReason}</div> : null}
                            </td>
                            <td style={S.td}>{row.purchaseMade == null ? '—' : (row.purchaseMade ? 'Oui' : 'Non')}</td>
                            <td style={S.td}>{fmtAmount(row.actualCa)}</td>
                            {canEditOutcomes ? (
                              <td style={S.td}>
                                {!canRecordOutcome ? (
                                  <span style={S.muted}>Reserve au commercial de cette tournee (suivi seul ici).</span>
                                ) : (
                                <div style={S.editorGrid}>
                                  <select style={S.input} value={draft.executionStatus} onChange={e => setDraft(row.clientCode, { executionStatus: e.target.value })}>
                                    <option value="">-- Resultat de la visite --</option>
                                    {DASHBOARD_SALES_EXECUTION_STATUS_OPTIONS.map(opt => (
                                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                                    ))}
                                  </select>
                                  {draft.executionStatus === 'visited' ? (
                                    <select style={S.input} value={draft.purchaseMade} onChange={e => handlePurchaseMadeChange(row, e.target.value)}>
                                      <option value="">Achat realise ?</option>
                                      <option value="true">Oui</option>
                                      <option value="false">Non</option>
                                    </select>
                                  ) : null}
                                  {draft.executionStatus === 'visited' && draft.purchaseMade === 'true' ? (
                                    <>
                                      <input
                                        style={S.input}
                                        type="number"
                                        min="0"
                                        step="0.001"
                                        placeholder="CA reel (TND)"
                                        value={draft.actualCa}
                                        onChange={e => setDraft(row.clientCode, { actualCa: e.target.value })}
                                      />
                                      <input
                                        style={S.input}
                                        type="number"
                                        min="0"
                                        step="0.001"
                                        placeholder="Quantite reelle"
                                        value={draft.actualQuantity}
                                        onChange={e => setDraft(row.clientCode, { actualQuantity: e.target.value })}
                                      />
                                      <div style={S.basketEditor}>
                                        <div style={S.muted}>Panier reellement achete (par produit)</div>
                                        {(draft.basketLines || []).map(line => (
                                          <div key={line.key} style={S.basketLineRow}>
                                            {line.isCustom ? (
                                              line.manualEntry || produits.length === 0 ? (
                                                <input
                                                  style={S.input}
                                                  type="text"
                                                  placeholder="Nom du nouveau produit"
                                                  value={line.productLabel}
                                                  onChange={e => handleBasketLineChange(row.clientCode, line.key, { productLabel: e.target.value })}
                                                />
                                              ) : (
                                                <select
                                                  style={S.input}
                                                  value={line.productCode || ''}
                                                  onChange={e => handleBasketProductSelect(row.clientCode, line.key, e.target.value)}
                                                >
                                                  <option value="">-- Choisir un produit --</option>
                                                  {produits.map(produit => (
                                                    <option key={produit.code} value={produit.code}>{produit.label}</option>
                                                  ))}
                                                  <option value={NEW_PRODUCT_OPTION}>Autre / nouveau produit...</option>
                                                </select>
                                              )
                                            ) : (
                                              <span style={S.basketLineLabel}>
                                                {line.productLabel}
                                                {line.predictedQuantity != null ? <span style={S.muted}> (prevu {line.predictedQuantity})</span> : null}
                                              </span>
                                            )}
                                            <input
                                              style={{ ...S.input, width: 90 }}
                                              type="number"
                                              min="0"
                                              step="0.001"
                                              placeholder="Qte reelle"
                                              value={line.actualQuantity}
                                              onChange={e => handleBasketLineChange(row.clientCode, line.key, { actualQuantity: e.target.value })}
                                            />
                                            <button type="button" style={S.dangerBtn} onClick={() => handleRemoveBasketLine(row.clientCode, line.key)}>
                                              Retirer
                                            </button>
                                          </div>
                                        ))}
                                        <button type="button" style={S.ghostBtn} onClick={() => handleAddBasketLine(row.clientCode)}>
                                          + Ajouter un produit
                                        </button>
                                      </div>
                                    </>
                                  ) : null}
                                  {draft.executionStatus === 'visited' && draft.purchaseMade === 'false' ? (
                                    <input
                                      style={S.input}
                                      type="text"
                                      placeholder="Motif sans achat (optionnel)"
                                      value={draft.noPurchaseReason}
                                      onChange={e => setDraft(row.clientCode, { noPurchaseReason: e.target.value })}
                                    />
                                  ) : null}
                                  {draft.executionStatus === 'not_visited' ? (
                                    <input
                                      style={S.input}
                                      type="text"
                                      placeholder="Motif de non visite (optionnel)"
                                      value={draft.nonVisitReason}
                                      onChange={e => setDraft(row.clientCode, { nonVisitReason: e.target.value })}
                                    />
                                  ) : null}
                                  <input
                                    style={S.input}
                                    type="text"
                                    placeholder="Note (optionnel)"
                                    value={draft.note}
                                    onChange={e => setDraft(row.clientCode, { note: e.target.value })}
                                  />
                                  <button
                                    type="button"
                                    style={{ ...S.primaryBtn, ...((actionState.busy || !draft.executionStatus) ? S.disabledBtn : {}) }}
                                    onClick={() => handleSubmitOutcome(row)}
                                    disabled={actionState.busy || !draft.executionStatus}
                                  >
                                    Enregistrer
                                  </button>
                                </div>
                                )}
                              </td>
                            ) : null}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                <div style={S.panel}>
                  <strong style={{ color: '#26324d' }}>Comparaison prevision / reel</strong>
                  <p style={S.note}>
                    Compare le CA/quantite predits au moment de la validation avec le resultat
                    reellement saisi sur le terrain. Alimente l&apos;apprentissage de l&apos;IA.
                  </p>
                  <div>
                    <button type="button" style={{ ...S.primaryBtn, ...(comparisonState.loading ? S.disabledBtn : {}) }} onClick={loadComparison} disabled={comparisonState.loading}>
                      {comparisonState.loading ? 'Calcul en cours...' : 'Comparer previsions et resultats reels'}
                    </button>
                  </div>
                  {comparisonState.error ? <div style={S.errorNote}>{comparisonState.error}</div> : null}
                  {comparisonState.data ? (
                    <>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {Object.entries(comparisonState.data.outcome_counts || {}).map(([key, count]) => (
                          <span key={key} style={S.badge()}>{PURCHASE_OUTCOME_LABELS[key] || key} : {count}</span>
                        ))}
                      </div>
                      <div style={S.metricsGrid}>
                        <div style={S.metric}>
                          <span style={S.muted}>Ecart moyen CA (MAE)</span>
                          <strong>{fmtAmount(comparisonState.data.summary?.ca?.mae)}</strong>
                        </div>
                        <div style={S.metric}>
                          <span style={S.muted}>Biais CA</span>
                          <strong>{fmtAmount(comparisonState.data.summary?.ca?.bias)}</strong>
                        </div>
                        <div style={S.metric}>
                          <span style={S.muted}>Ecart moyen quantite (MAE)</span>
                          <strong>{fmtNumber(comparisonState.data.summary?.quantity?.mae)}</strong>
                        </div>
                        <div style={S.metric}>
                          <span style={S.muted}>Taux de conversion reel</span>
                          <strong>
                            {comparisonState.data.summary?.conversion_rate == null
                              ? 'Non disponible'
                              : `${fmtNumber(comparisonState.data.summary.conversion_rate * 100)} %`}
                          </strong>
                        </div>
                      </div>

                      {comparisonState.data.basket_comparison?.comparable_visits > 0 ? (
                        <div style={{ display: 'grid', gap: 8 }}>
                          <strong style={{ fontSize: 12, color: '#26324d' }}>Panier predit vs reel (par produit)</strong>
                          <div style={S.metricsGrid}>
                            <div style={S.metric}>
                              <span style={S.muted}>Panier correctement predit</span>
                              <strong>
                                {comparisonState.data.basket_comparison.basket_match_rate == null
                                  ? 'Non disponible'
                                  : `${fmtNumber(comparisonState.data.basket_comparison.basket_match_rate * 100)} %`}
                              </strong>
                              <span style={S.muted}>{comparisonState.data.basket_comparison.comparable_visits} visite(s) comparable(s)</span>
                            </div>
                          </div>
                          {comparisonState.data.basket_comparison.top_missed_products?.length ? (
                            <div>
                              <span style={S.muted}>Produits prevus le plus souvent non achetes : </span>
                              {comparisonState.data.basket_comparison.top_missed_products.map(p => (
                                <span key={p.product_label} style={S.badge('warn')}>{p.product_label} ({p.count})</span>
                              ))}
                            </div>
                          ) : null}
                          {comparisonState.data.basket_comparison.top_unexpected_products?.length ? (
                            <div>
                              <span style={S.muted}>Produits achetes non prevus : </span>
                              {comparisonState.data.basket_comparison.top_unexpected_products.map(p => (
                                <span key={p.product_label} style={S.badge('info')}>{p.product_label} ({p.count})</span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>

                <div style={S.panel}>
                  <strong style={{ color: '#26324d' }}>Itineraire de la tournee</strong>
                  <div>
                    <span style={S.badge('info')}>
                      {routePlan.summary
                        ? `${formatDistanceMeters(routePlan.summary.distance)} - ${formatDurationSeconds(routePlan.summary.duration)}`
                        : 'Trace simplifie'}
                    </span>
                  </div>
                  {(routePlan.depotMissing || routePlan.origin?.isFallbackPosition) ? (
                    <div style={S.note}>⚠️ Position du depot non configuree dans la base : la carte affiche un point par defaut, pas le vrai depot.</div>
                  ) : null}
                  <TourRouteMap routePlan={routePlan} height={320} />
                  {routePlan.loading ? <div style={S.note}>Calcul de l&apos;itineraire en cours...</div> : null}
                  {routePlan.error ? <div style={S.note}>{routePlan.error}</div> : null}
                  {rows.filter(r => r.gpsAvailable).length < 2 ? (
                    <div style={S.note}>GPS insuffisant pour tracer l&apos;itineraire complet.</div>
                  ) : null}
                  <div>
                    <a href={routeUrl} target="_blank" rel="noreferrer" style={{ ...S.ghostBtn, textDecoration: 'none', display: 'inline-block' }}>
                      Ouvrir la navigation
                    </a>
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
}
