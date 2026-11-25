import TourPaginationControls from './TourPaginationControls.jsx'
import TourConsultationDateFields from './TourConsultationDateFields.jsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import apiClient from './apiClient'
import { API_URL } from './apiConfig'
import TourRouteMap from './TourRouteMap.jsx'
import useOptimizedTourRoute from './useOptimizedTourRoute'
import { formatDistanceMeters, formatDurationSeconds, buildGoogleMapsUrl } from './tourRouteUtils.js'
import {
  buildValidatedToursSearchParams,
  buildValidatedTourHeaderModel,
  buildValidatedTourRouteStops,
  buildValidatedTourRows,
  normalizeValidatedTourSummaries
} from './salesValidatedTours.js'
import { buildSalesVisitFeedbackPayload } from './salesCoverageDetails.js'
import { useAuth } from './useAuth.js'
import {
  addBasketDraftLine,
  buildActualProductsPayload,
  buildInitialBasketDraft,
  removeBasketDraftLine,
  updateBasketDraftLine
} from './productBasketDraft'

const REQUEST_TIMEOUT_MS = 20000
const NEW_PRODUCT_OPTION = '__nouveau_produit__'

const PURCHASE_OUTCOME_LABELS = {
  pending: 'En attente',
  not_visited: 'Non visite',
  predicted_and_realized: 'Achat predit et realise',
  predicted_not_realized: 'Achat predit, non realise',
  not_predicted_but_realized: 'Achat non predit, mais realise',
  not_predicted_and_not_realized: 'Achat non predit, non realise',
  unknown: 'Non comparable'
}

const EXECUTION_STATUS_OPTIONS = [
  { value: 'visited', label: 'Visite effectuee' },
  { value: 'not_visited', label: 'Non visite' }
]

// Meme grille visuelle que DashboardSalesValidatedToursPanel.jsx : les deux consultations
// (Dashboard actuel / Plan de tournees ventes) doivent presenter la meme experience,
// meme si les moteurs de prediction restent separes.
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

function fmtNumber(value) {
  return value == null ? 'Non disponible' : `${Number(value).toLocaleString('fr-FR', { maximumFractionDigits: 2 })}`
}

function statusTone(status) {
  if (status === 'completed') return 'ok'
  if (status === 'in_progress') return 'info'
  return 'warn'
}

function newDraft() {
  return {
    executionStatus: '', purchaseMade: '', actualCa: '', actualQuantity: '',
    noPurchaseReason: '', nonVisitReason: '', note: '', basketLines: null
  }
}

function validateOutcomeDraft(draft = {}) {
  const errors = []
  if (!draft.executionStatus) {
    errors.push('Selectionne un statut de visite.')
    return { valid: false, errors }
  }
  if (draft.executionStatus === 'visited') {
    if (draft.purchaseMade !== 'true' && draft.purchaseMade !== 'false') {
      errors.push('Precise si un achat a ete realise.')
    } else if (draft.purchaseMade === 'true') {
      const amount = Number(draft.actualCa)
      if (draft.actualCa === '' || !Number.isFinite(amount) || amount < 0) {
        errors.push('Le CA reel doit etre un montant positif ou nul.')
      }
    }
  }
  return { valid: errors.length === 0, errors }
}

export default function SalesValidatedToursPanel({ commerciaux = [], produits = [] }) {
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
      const response = await apiClient.get(
        `${API_URL}/api/tournees/sales/validated-tours/${encodeURIComponent(tourneeCode)}`,
        { timeout: REQUEST_TIMEOUT_MS }
      )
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

  const runSearch = useCallback(async (page = 1, submittedParams = null) => {
    setSearchState({ loading: true, error: null, hasSearched: true })
    setSelectedTourneeCode(null)
    setDetailState({ loading: false, error: null, tour: null })
    try {
      const params = submittedParams || buildValidatedToursSearchParams(filters)
      const response = await apiClient.get(`${API_URL}/api/tournees/sales/validated-tours`, {
        timeout: REQUEST_TIMEOUT_MS,
        params: { ...params, page, page_size: 50 }
      })
      setTours(normalizeValidatedTourSummaries(response.data?.tours, commerciaux))
      setPagination({ ...(response.data?.pagination || { page, has_more: false }), params })
      setSearchState({ loading: false, error: null, hasSearched: true })
    } catch (error) {
      setTours([])
      setSearchState({
        loading: false,
        hasSearched: true,
        error: error?.response?.data?.message || error?.message || 'Impossible de charger les tournees validees.'
      })
    }
  }, [commerciaux, filters])

  useEffect(() => {
    runSearch()
    // Chargement initial, puis uniquement sur clic "Rechercher".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const header = useMemo(
    () => (detailState.tour ? buildValidatedTourHeaderModel(detailState.tour, commerciaux) : null),
    [detailState.tour, commerciaux]
  )
  const canFinalizeTour = Boolean(
    auth.isManager ||
    (auth.role === 'commercial' && auth.commercialCode && header?.commercialCode === auth.commercialCode)
  )
  // Saisie terrain reservee au commercial : le responsable ne fait que le suivi (lecture),
  // il ne remplit jamais lui-meme le resultat d'une visite.
  const canRecordOutcome = Boolean(header) && !header.isCompleted && auth.role === 'commercial'

  // Suivi temps reel cote responsable : tant que la tournee ouverte est en cours
  // d'execution, on re-interroge le detail toutes les 30s pour voir les saisies du
  // commercial arriver sans avoir a re-cliquer "Rechercher". Refresh silencieux (ne
  // touche pas aux brouillons de saisie) et desactive pour le commercial (qui, lui, est
  // en train de saisir - un refresh effacerait son brouillon en cours).
  useEffect(() => {
    if (!auth.isManager || !selectedTourneeCode || header?.status !== 'in_progress') {
      return undefined
    }
    const intervalId = setInterval(() => {
      openTour(selectedTourneeCode, { silent: true })
    }, 30000)
    return () => clearInterval(intervalId)
  }, [auth.isManager, selectedTourneeCode, header?.status, openTour])

  const rows = useMemo(
    () => (detailState.tour ? buildValidatedTourRows(detailState.tour) : []),
    [detailState.tour]
  )
  const routeStops = useMemo(() => buildValidatedTourRouteStops(rows), [rows])
  const routePlan = useOptimizedTourRoute({
    selected: Boolean(detailState.tour) && routeStops.length > 0,
    commercialCode: header?.commercialCode || '',
    date: header?.date || '',
    stops: routeStops,
    origin: detailState.tour?.depot_origin || null,
    preserveOrder: true
  })
  const routeUrl = buildGoogleMapsUrl(routePlan.origin, routePlan.orderedStops)

  const completeTour = useCallback(async (force = false) => {
    if (!selectedTourneeCode) return
    const confirmMessage = force
      ? 'Terminer cette tournee avec des clients sans resultat ? Ces clients resteront "en attente".'
      : 'Terminer cette tournee ? Cette action cloture son execution.'
    if (!window.confirm(confirmMessage)) {
      return
    }
    setActionState({ busy: true, error: null, message: null })
    try {
      const response = await apiClient.post(
        `${API_URL}/api/tournees/sales/validated-tours/${encodeURIComponent(selectedTourneeCode)}/complete${force ? '?force=1' : ''}`,
        {},
        { timeout: REQUEST_TIMEOUT_MS }
      )
      setActionState({ busy: false, error: null, message: response.data?.message || 'Tournee terminee.' })
      await openTour(selectedTourneeCode)
    } catch (error) {
      setActionState({
        busy: false,
        message: null,
        error: error?.response?.data?.message || error?.message || 'Impossible de terminer cette tournee.'
      })
    }
  }, [openTour, selectedTourneeCode])

  const loadComparison = useCallback(async () => {
    if (!selectedTourneeCode) return
    setComparisonState({ loading: true, error: null, data: null })
    try {
      const response = await apiClient.get(
        `${API_URL}/api/tournees/sales/validated-tours/${encodeURIComponent(selectedTourneeCode)}/comparison`,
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

  const setDraft = useCallback((plannedVisitId, patch) => {
    setDrafts(current => ({
      ...current,
      [plannedVisitId]: { ...newDraft(), ...(current[plannedVisitId] || {}), ...patch }
    }))
  }, [])

  const handlePurchaseMadeChange = useCallback((row, value) => {
    const current = drafts[row.plannedVisitId] || newDraft()
    const basketLines = value === 'true' && !current.basketLines
      ? buildInitialBasketDraft(row.predictionSnapshot?.recommended_products)
      : current.basketLines
    setDraft(row.plannedVisitId, { purchaseMade: value, basketLines })
  }, [drafts, setDraft])

  const handleBasketLineChange = useCallback((plannedVisitId, lineKey, patch) => {
    setDrafts(current => {
      const draft = current[plannedVisitId] || newDraft()
      return { ...current, [plannedVisitId]: { ...draft, basketLines: updateBasketDraftLine(draft.basketLines || [], lineKey, patch) } }
    })
  }, [])

  // Selection dans le catalogue produits (evite de retaper le nom a la main) ; l'option
  // "Autre / nouveau produit" bascule la ligne en saisie libre pour un produit non catalogue.
  const handleBasketProductSelect = useCallback((plannedVisitId, lineKey, selectedCode) => {
    if (selectedCode === NEW_PRODUCT_OPTION) {
      handleBasketLineChange(plannedVisitId, lineKey, { manualEntry: true, productCode: null, productLabel: '' })
      return
    }
    const produit = produits.find(p => p.code === selectedCode)
    handleBasketLineChange(plannedVisitId, lineKey, {
      manualEntry: false,
      productCode: selectedCode || null,
      productLabel: produit?.label || ''
    })
  }, [handleBasketLineChange, produits])

  const handleAddBasketLine = useCallback((plannedVisitId) => {
    setDrafts(current => {
      const draft = current[plannedVisitId] || newDraft()
      return { ...current, [plannedVisitId]: { ...draft, basketLines: addBasketDraftLine(draft.basketLines || []) } }
    })
  }, [])

  const handleRemoveBasketLine = useCallback((plannedVisitId, lineKey) => {
    setDrafts(current => {
      const draft = current[plannedVisitId] || newDraft()
      return { ...current, [plannedVisitId]: { ...draft, basketLines: removeBasketDraftLine(draft.basketLines || [], lineKey) } }
    })
  }, [])

  const handleSubmitOutcome = useCallback(async (row) => {
    const draft = drafts[row.plannedVisitId] || newDraft()
    const validation = validateOutcomeDraft(draft)
    if (!validation.valid) {
      setActionState({ busy: false, error: validation.errors.join(' '), message: null })
      return
    }
    const draftWithBasket = { ...draft, actualProducts: buildActualProductsPayload(draft.basketLines || []) }
    const payload = buildSalesVisitFeedbackPayload(row, draftWithBasket)

    setActionState({ busy: true, error: null, message: null })
    try {
      await apiClient.put(
        `${API_URL}/api/tournees/sales/validated-tours/${encodeURIComponent(selectedTourneeCode)}/clients/${encodeURIComponent(row.clientCode)}/outcome`,
        payload,
        { timeout: REQUEST_TIMEOUT_MS }
      )
      setActionState({ busy: false, error: null, message: `Resultat enregistre pour ${row.clientCode}.` })
      // Rafraichissement silencieux : met a jour les colonnes en lecture seule (Statut
      // visite, Achat reel, CA reel) sans vider le formulaire de saisie ni le message de
      // succes qu'on vient d'afficher (openTour non-silencieux remettait tout a zero).
      await openTour(selectedTourneeCode, { silent: true })
    } catch (error) {
      setActionState({
        busy: false,
        message: null,
        error: error?.response?.data?.message || error?.message || 'Impossible d enregistrer le resultat de visite.'
      })
    }
  }, [drafts, openTour, selectedTourneeCode])

  return (
    <section style={S.card}>
      <div style={{ display: 'grid', gap: 4 }}>
        <h2 style={S.title}>Tournees ventes — consultation & resultat reel</h2>
        <p style={S.help}>
          Retrouve ici les tournees deja validees pour un commercial itinerant : clients, itineraire et
          saisie du resultat reel de chaque visite.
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
        <TourPaginationControls pagination={pagination} loading={searchState.loading} onPage={page => runSearch(page, pagination.params)} />
      ) : null}
      {searchState.hasSearched && !searchState.loading && !searchState.error && tours.length === 0 ? (
        <div style={S.note}>Aucun plan de vente enregistre pour cette date ou periode et ces filtres.</div>
      ) : null}

      {tours.length > 0 ? (
        <div style={S.layout}>
          <div style={S.sidebar}>
            {tours.map(tour => (
              <button key={tour.tourneeCode} type="button" style={S.sideItem(selectedTourneeCode === tour.tourneeCode)} onClick={() => openTour(tour.tourneeCode)}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ color: '#26324d' }}>{tour.date || 'Date inconnue'}</strong>
                  <span style={S.badge(statusTone(tour.status))}>{tour.statusLabel}</span>
                </div>
                <span style={{ fontSize: 12, color: '#475569' }}>{tour.commercialLabel}</span>
                <span style={S.muted}>{tour.clientsCount} client(s) · {tour.tourneeCode}</span>
              </button>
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
                    <span style={S.badge(statusTone(header.status))}>Statut : {header.statusLabel}</span>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button
                      type="button"
                      style={{ ...S.primaryBtn, ...((actionState.busy || !header.canComplete || !canFinalizeTour) ? S.disabledBtn : {}) }}
                      onClick={() => completeTour(false)}
                      disabled={actionState.busy || !header.canComplete || !canFinalizeTour}
                      title={
                        !canFinalizeTour
                          ? 'Reserve au responsable ou au commercial de cette tournee.'
                          : (header.canComplete ? '' : 'Chaque client doit avoir un resultat de visite enregistre.')
                      }
                    >
                      {actionState.busy ? 'Cloture en cours...' : header.isCompleted ? 'Tournee terminee' : 'Terminer la tournee (validation finale)'}
                    </button>
                    {!header.isCompleted && !header.canComplete ? (
                      <button
                        type="button"
                        style={{ ...S.ghostBtn, ...((actionState.busy || !canFinalizeTour) ? S.disabledBtn : {}) }}
                        onClick={() => completeTour(true)}
                        disabled={actionState.busy || !canFinalizeTour}
                        title={canFinalizeTour ? '' : 'Reserve au responsable ou au commercial de cette tournee.'}
                      >
                        Terminer quand meme ({header.clientsPendingOutcome.length} sans resultat)
                      </button>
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
                        {!header.isCompleted ? <th style={S.th}>Saisie du resultat</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(row => {
                        const draft = drafts[row.plannedVisitId] || newDraft()
                        return (
                          <tr key={row.key}>
                            <td style={S.td}>{row.rang}</td>
                            <td style={S.td}>
                              <strong>{row.clientName}</strong>
                              <div style={S.muted}>{row.clientCode}</div>
                              <div style={S.muted}>{row.address}</div>
                              {!row.gpsAvailable ? <div style={S.badge('warn')}>GPS indisponible</div> : null}
                            </td>
                            <td style={S.td}>{fmtAmount(row.predictedCaIfBuy ?? row.predictedCa)}</td>
                            <td style={S.td}>{fmtNumber(row.predictedQuantityIfBuy ?? row.recommendedQuantity)}</td>
                            <td style={S.td}>{row.purchaseProbability == null ? 'Non disponible' : `${fmtNumber(row.purchaseProbability)} %`}</td>
                            <td style={S.td}>
                              <strong>
                                {row.executionStatus === 'visited' ? 'Visite effectuee' : row.executionStatus === 'not_visited' ? 'Non visite' : 'En attente'}
                              </strong>
                            </td>
                            <td style={S.td}>{row.purchaseMade == null ? '—' : (row.purchaseMade ? 'Oui' : 'Non')}</td>
                            <td style={S.td}>{fmtAmount(row.actualCa)}</td>
                            {!header.isCompleted ? (
                              <td style={S.td}>
                                {!canRecordOutcome ? (
                                  <span style={S.muted}>Reserve au commercial de cette tournee (suivi seul ici).</span>
                                ) : (
                                <div style={S.editorGrid}>
                                  <select style={S.input} value={draft.executionStatus} onChange={e => setDraft(row.plannedVisitId, { executionStatus: e.target.value })}>
                                    <option value="">-- Resultat de la visite --</option>
                                    {EXECUTION_STATUS_OPTIONS.map(opt => (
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
                                        onChange={e => setDraft(row.plannedVisitId, { actualCa: e.target.value })}
                                      />
                                      <input
                                        style={S.input}
                                        type="number"
                                        min="0"
                                        step="0.001"
                                        placeholder="Quantite reelle"
                                        value={draft.actualQuantity}
                                        onChange={e => setDraft(row.plannedVisitId, { actualQuantity: e.target.value })}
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
                                                  onChange={e => handleBasketLineChange(row.plannedVisitId, line.key, { productLabel: e.target.value })}
                                                />
                                              ) : (
                                                <select
                                                  style={S.input}
                                                  value={line.productCode || ''}
                                                  onChange={e => handleBasketProductSelect(row.plannedVisitId, line.key, e.target.value)}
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
                                              onChange={e => handleBasketLineChange(row.plannedVisitId, line.key, { actualQuantity: e.target.value })}
                                            />
                                            <button type="button" style={S.dangerBtn} onClick={() => handleRemoveBasketLine(row.plannedVisitId, line.key)}>
                                              Retirer
                                            </button>
                                          </div>
                                        ))}
                                        <button type="button" style={S.ghostBtn} onClick={() => handleAddBasketLine(row.plannedVisitId)}>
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
                                      onChange={e => setDraft(row.plannedVisitId, { noPurchaseReason: e.target.value })}
                                    />
                                  ) : null}
                                  {draft.executionStatus === 'not_visited' ? (
                                    <input
                                      style={S.input}
                                      type="text"
                                      placeholder="Motif de non visite (optionnel)"
                                      value={draft.nonVisitReason}
                                      onChange={e => setDraft(row.plannedVisitId, { nonVisitReason: e.target.value })}
                                    />
                                  ) : null}
                                  <input
                                    style={S.input}
                                    type="text"
                                    placeholder="Note (optionnel)"
                                    value={draft.note}
                                    onChange={e => setDraft(row.plannedVisitId, { note: e.target.value })}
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
                          <strong>{fmtAmount(comparisonState.data.summary?.ca_expected?.mae)}</strong>
                        </div>
                        <div style={S.metric}>
                          <span style={S.muted}>Biais CA</span>
                          <strong>{fmtAmount(comparisonState.data.summary?.ca_expected?.bias)}</strong>
                        </div>
                        <div style={S.metric}>
                          <span style={S.muted}>Ecart moyen quantite (MAE)</span>
                          <strong>{fmtNumber(comparisonState.data.summary?.quantity?.mae)}</strong>
                        </div>
                        <div style={S.metric}>
                          <span style={S.muted}>Taux de conversion reel</span>
                          <strong>
                            {comparisonState.data.summary?.purchase?.conversion_rate == null
                              ? 'Non disponible'
                              : `${fmtNumber(comparisonState.data.summary.purchase.conversion_rate * 100)} %`}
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
