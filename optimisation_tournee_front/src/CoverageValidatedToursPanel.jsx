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
  buildRecoveryValidatedToursParams,
  buildRecoveryValidatedTourHeaderModel,
  buildRecoveryValidatedTourRows,
  buildRecoveryValidatedTourRouteStops,
  normalizeRecoveryValidatedTourSummaries
} from './coverageValidatedRecoveryTours'
import {
  RECOVERY_TOUR_STATUS_LABELS,
  RECOVERY_VISIT_OUTCOME_OPTIONS,
  buildRecoveryConsultationRows,
  buildRecoveryOutcomePayload,
  canCompleteRecoveryTour,
  recoveryOutcomeOption,
  summarizeRecoveryTourProgress,
  validateRecoveryOutcomeDraft
} from './recoveryVisitOutcomes'

const REQUEST_TIMEOUT_MS = 20000
const LIST_ENDPOINT = `${API_URL}/api/tournees/recovery-coverage/validated-tours`

const S = {
  card: { background: '#ffffff', border: '1px solid #e6eaf2', borderRadius: 14, padding: 20, display: 'grid', gap: 16, boxShadow: '0 4px 16px rgba(31, 42, 68, .07)' },
  title: { margin: 0, fontSize: 12.5, fontWeight: 750, color: '#26324d', textTransform: 'uppercase', letterSpacing: '.05em' },
  help: { margin: 0, fontSize: 12, color: '#66708a' },
  filtersGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 },
  field: { display: 'grid', gap: 4, fontSize: 12, color: '#516579' },
  input: { padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 12 },
  primaryBtn: { border: 'none', borderRadius: 10, padding: '9px 14px', background: 'var(--clediss-gradient-flat)', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
  ghostBtn: { border: '1px solid #cbd5e1', borderRadius: 10, padding: '8px 12px', background: '#fff', color: '#334155', fontWeight: 600, cursor: 'pointer', fontSize: 12 },
  dangerBtn: { border: '1px solid #fecaca', borderRadius: 10, padding: '8px 12px', background: '#fef2f2', color: '#b91c1c', fontWeight: 600, cursor: 'pointer', fontSize: 12 },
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
  editorGrid: { display: 'grid', gap: 6, minWidth: 220 }
}

function fmtAmount(value) {
  return value == null ? '—' : `${Number(value).toLocaleString('fr-FR', { maximumFractionDigits: 3 })} TND`
}

function statusTone(status) {
  if (status === 'COMPLETED') return 'ok'
  if (status === 'IN_PROGRESS') return 'info'
  return 'warn'
}

function newDraft() {
  return { outcome: '', amountCollected: '', promisedDate: '', nextFollowUpDate: '', note: '' }
}

export default function CoverageValidatedToursPanel({ commerciaux = [] }) {
  const auth = useAuth()
  const [filters, setFilters] = useState({ dateMode: 'date', date: '', dateFrom: '', dateTo: '', commercialCode: '', tourneeCode: '' })
  const [searchState, setSearchState] = useState({ loading: false, error: null, hasSearched: false })
  const [tours, setTours] = useState([])
  const [pagination, setPagination] = useState({ page: 1, has_more: false, params: null })
  const [selectedTourneeCode, setSelectedTourneeCode] = useState(null)
  const [detailState, setDetailState] = useState({ loading: false, error: null, tour: null })
  const [drafts, setDrafts] = useState({})
  const [actionState, setActionState] = useState({ busy: false, error: null, message: null })

  const handleFilterChange = useCallback((field, value) => {
    setFilters(current => ({ ...current, [field]: value }))
  }, [])

  const runSearch = useCallback(async (page = 1, submittedParams = null) => {
    setSearchState({ loading: true, error: null, hasSearched: true })
    setSelectedTourneeCode(null)
    setDetailState({ loading: false, error: null, tour: null })
    try {
      const params = submittedParams || buildRecoveryValidatedToursParams(filters)
      const response = await apiClient.get(LIST_ENDPOINT, {
        timeout: REQUEST_TIMEOUT_MS,
        params: { ...params, page, page_size: 50 }
      })
      setTours(normalizeRecoveryValidatedTourSummaries(response.data?.tours, commerciaux))
      setPagination({ ...(response.data?.pagination || { page, has_more: false }), params })
      setSearchState({ loading: false, error: null, hasSearched: true })
    } catch (error) {
      setTours([])
      setSearchState({
        loading: false,
        hasSearched: true,
        error: error?.response?.data?.message || error?.message || 'Impossible de charger les tournees de recouvrement validees.'
      })
    }
  }, [commerciaux, filters])

  useEffect(() => {
    runSearch()
    // Chargement initial, puis uniquement sur clic "Rechercher".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const applyTourPayload = useCallback((tour) => {
    setDetailState({ loading: false, error: null, tour: tour || null })
    setDrafts({})
  }, [])

  const openTour = useCallback(async (tourneeCode, { silent = false } = {}) => {
    setSelectedTourneeCode(tourneeCode)
    if (!silent) {
      setDetailState({ loading: true, error: null, tour: null })
      setActionState({ busy: false, error: null, message: null })
    }
    try {
      const response = await apiClient.get(`${LIST_ENDPOINT}/${encodeURIComponent(tourneeCode)}`, { timeout: REQUEST_TIMEOUT_MS })
      if (silent) {
        setDetailState({ loading: false, error: null, tour: response.data?.tour || null })
      } else {
        applyTourPayload(response.data?.tour || null)
      }
    } catch (error) {
      if (!silent) {
        setDetailState({
          loading: false,
          tour: null,
          error: error?.response?.data?.message || error?.message || 'Impossible de charger le detail de cette tournee.'
        })
      }
    }
  }, [applyTourPayload])

  const header = useMemo(
    () => (detailState.tour ? buildRecoveryValidatedTourHeaderModel(detailState.tour, commerciaux) : null),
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
    () => (detailState.tour ? buildRecoveryValidatedTourRows(detailState.tour) : []),
    [detailState.tour]
  )
  const consultationRows = useMemo(
    () => (detailState.tour ? buildRecoveryConsultationRows(detailState.tour) : []),
    [detailState.tour]
  )
  const progress = useMemo(() => summarizeRecoveryTourProgress(consultationRows), [consultationRows])
  const lifecycleStatus = header?.lifecycleStatus || 'PLANNED'
  const isPlanned = lifecycleStatus === 'PLANNED'
  const isCompleted = lifecycleStatus === 'COMPLETED'
  const canEditOutcomes = Boolean(header) && !isCompleted
  // Saisie terrain reservee au commercial : le responsable ne fait que le suivi (lecture),
  // il ne remplit jamais lui-meme le resultat d'une visite.
  const canRecordOutcome = canEditOutcomes && auth.role === 'commercial'
  const completeReady = canCompleteRecoveryTour(consultationRows)

  const routeStops = useMemo(() => buildRecoveryValidatedTourRouteStops(rows), [rows])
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
    if (force && !window.confirm('Terminer la tournee avec des clients sans resultat ? Ces clients resteront « resultat non enregistre » et NE seront PAS consideres comme recouvres.')) {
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

  const handleRemoveClient = useCallback((clientCode) => {
    if (!selectedTourneeCode) return
    if (!window.confirm(`Supprimer le client ${clientCode} de cette tournee ? Il ne sera pas visite aujourd'hui mais reste eligible a un plan de recouvrement futur.`)) {
      return
    }
    runAction(
      () => apiClient.post(
        `${LIST_ENDPOINT}/${encodeURIComponent(selectedTourneeCode)}/clients/${encodeURIComponent(clientCode)}/remove`,
        { commercial_code: commercialCode },
        { timeout: REQUEST_TIMEOUT_MS }
      ),
      `Client ${clientCode} retire de la tournee.`
    )
  }, [selectedTourneeCode, commercialCode, runAction])

  const setDraft = useCallback((clientCode, patch) => {
    setDrafts(current => ({
      ...current,
      [clientCode]: { ...newDraft(), ...(current[clientCode] || {}), ...patch }
    }))
  }, [])

  const handleSubmitOutcome = useCallback((row) => {
    const draft = drafts[row.clientCode] || newDraft()
    const validation = validateRecoveryOutcomeDraft(draft, row)
    if (!validation.valid) {
      setActionState({ busy: false, error: validation.errors.join(' '), message: null })
      return
    }
    const payload = buildRecoveryOutcomePayload(draft, { commercialCode })
    runAction(
      () => apiClient.put(
        `${LIST_ENDPOINT}/${encodeURIComponent(selectedTourneeCode)}/clients/${encodeURIComponent(row.clientCode)}/outcome`,
        payload,
        { timeout: REQUEST_TIMEOUT_MS }
      ),
      `Resultat enregistre pour ${row.clientCode}.`
    )
  }, [drafts, commercialCode, selectedTourneeCode, runAction])

  return (
    <section style={S.card}>
      <div style={{ display: 'grid', gap: 4 }}>
        <h2 style={S.title}>Tournees de recouvrement — consultation & execution</h2>
        <p style={S.help}>
          Cycle : <strong>Planifiee</strong> → <strong>En cours</strong> → <strong>Terminee</strong>.
          Valider le plan n&apos;enregistre aucun paiement. Le statut de paiement ne change
          que sur un resultat de visite reel enregistre ci-dessous.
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
        <div style={S.note}>Aucun plan de recouvrement enregistre pour cette date ou periode et ces filtres.</div>
      ) : null}

      {tours.length > 0 ? (
        <div style={S.layout}>
          <div style={S.sidebar}>
            {tours.map(tour => (
              <button key={tour.tourneeCode} type="button" style={S.sideItem(selectedTourneeCode === tour.tourneeCode)} onClick={() => openTour(tour.tourneeCode)}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ color: '#26324d' }}>{tour.date || 'Date inconnue'}</strong>
                  <span style={S.badge(statusTone(tour.status))}>{RECOVERY_TOUR_STATUS_LABELS[tour.status] || 'Planifiee'}</span>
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
                    <span style={S.badge(statusTone(lifecycleStatus))}>Statut : {RECOVERY_TOUR_STATUS_LABELS[lifecycleStatus] || lifecycleStatus}</span>
                    {header.minRelaxed ? <span style={S.badge('warn')}>Minimum relaxe{header.minRelaxedReason ? ` (${header.minRelaxedReason})` : ''}</span> : null}
                  </div>

                  <div style={S.note}>
                    {progress.recorded}/{progress.total} resultat(s) enregistre(s) · encaisse declare : {fmtAmount(progress.amountCollected)} ·
                    {' '}{progress.stillActiveInRecovery} client(s) restent actifs en recouvrement
                    {progress.removed > 0 ? ` · ${progress.removed} supprime(s) de la tournee` : ''}
                    {header.completedWithMissingOutcomes ? ' · terminee avec des clients sans resultat (non recouvres)' : ''}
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
                          style={{ ...S.primaryBtn, ...((actionState.busy || !completeReady || !canFinalizeTour) ? S.disabledBtn : {}) }}
                          onClick={() => handleComplete(false)}
                          disabled={actionState.busy || !completeReady || !canFinalizeTour}
                          title={
                            !canFinalizeTour
                              ? 'Reserve au responsable ou au commercial de cette tournee.'
                              : (completeReady ? '' : 'Chaque client garde doit avoir un resultat de visite enregistre.')
                          }
                        >
                          Terminer la tournee
                        </button>
                        {!completeReady ? (
                          <button
                            type="button"
                            style={S.ghostBtn}
                            onClick={() => handleComplete(true)}
                            disabled={actionState.busy || !canFinalizeTour}
                            title={canFinalizeTour ? '' : 'Reserve au responsable ou au commercial de cette tournee.'}
                          >
                            Terminer quand meme ({progress.pending} sans resultat)
                          </button>
                        ) : null}
                      </>
                    ) : null}
                  </div>

                  {actionState.error ? <div style={S.errorNote}>{actionState.error}</div> : null}
                  {actionState.message ? <div style={S.okNote}>{actionState.message}</div> : null}
                  {!header.frozenSnapshotAvailable ? (
                    <div style={S.muted}>Instantane financier fige non disponible (tournee validee avant activation du gel).</div>
                  ) : null}
                </div>

                <div style={S.tableWrap}>
                  <table style={S.table}>
                    <thead>
                      <tr>
                        <th style={S.th}>Ordre</th>
                        <th style={S.th}>Client</th>
                        <th style={S.th}>Credit total (fige)</th>
                        <th style={S.th}>A encaisser aujourd&apos;hui (fige)</th>
                        <th style={S.th}>Paye reel</th>
                        <th style={S.th}>Solde restant</th>
                        <th style={S.th}>Resultat visite</th>
                        <th style={S.th}>Prochaine visite</th>
                        <th style={S.th}>Retour au prochain plan ?</th>
                        {canEditOutcomes ? <th style={S.th}>Saisie du resultat</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {consultationRows.map(row => {
                        const draft = drafts[row.clientCode] || newDraft()
                        const option = recoveryOutcomeOption(draft.outcome)
                        return (
                          <tr key={row.key} style={row.removedFromTour ? { opacity: 0.5 } : undefined}>
                            <td style={S.td}>{row.rang}</td>
                            <td style={S.td}>
                              <strong>{row.clientName}</strong>
                              <div style={S.muted}>{row.clientCode}</div>
                              <div style={S.muted}>{row.address}</div>
                              {row.removedFromTour ? <div style={S.badge('warn')}>Supprime de la tournee</div> : null}
                            </td>
                            <td style={S.td}>{fmtAmount(row.frozenTotalBalance)}</td>
                            <td style={S.td}>
                              {row.plannedCollection == null ? 'Non estimable' : fmtAmount(row.plannedCollection)}
                              <div style={S.muted}>estimation, pas un paiement garanti</div>
                            </td>
                            <td style={S.td}>{fmtAmount(row.amountPaid)}</td>
                            <td style={S.td}>{fmtAmount(row.remainingBalance)}</td>
                            <td style={S.td}>
                              <strong>{row.visitOutcomeLabel}</strong>
                              {row.outcomeRecorded && row.returnReasonLabel ? <div style={S.muted}>{row.returnReasonLabel}</div> : null}
                              {row.promisedDate ? <div style={S.muted}>Promis le {row.promisedDate}</div> : null}
                            </td>
                            <td style={S.td}>{row.nextFollowUpDate || (row.outcomeRecorded ? '—' : 'A definir')}</td>
                            <td style={S.td}>
                              {row.willReturnToNextPlan ? <span style={S.badge('warn')}>Oui</span> : <span style={S.badge('ok')}>Non</span>}
                            </td>
                            {canEditOutcomes ? (
                              <td style={S.td}>
                                {row.removedFromTour ? (
                                  <span style={S.muted}>Client supprime</span>
                                ) : !canRecordOutcome ? (
                                  <span style={S.muted}>Reserve au commercial de cette tournee (suivi seul ici).</span>
                                ) : (
                                  <div style={S.editorGrid}>
                                    <select style={S.input} value={draft.outcome} onChange={e => setDraft(row.clientCode, { outcome: e.target.value })}>
                                      <option value="">-- Resultat de la visite --</option>
                                      {RECOVERY_VISIT_OUTCOME_OPTIONS.map(opt => (
                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                      ))}
                                    </select>
                                    {option?.requiresAmount ? (
                                      <input
                                        style={S.input}
                                        type="number"
                                        min="0"
                                        step="0.001"
                                        placeholder="Montant reellement encaisse (TND)"
                                        value={draft.amountCollected}
                                        onChange={e => setDraft(row.clientCode, { amountCollected: e.target.value })}
                                      />
                                    ) : null}
                                    {option && option.value !== 'PAID_FULLY' ? (
                                      <label style={S.field}>
                                        <span>Date de prochaine visite (« je repasse le… »)</span>
                                        <input
                                          style={S.input}
                                          type="date"
                                          value={draft.nextFollowUpDate}
                                          onChange={e => setDraft(row.clientCode, { nextFollowUpDate: e.target.value })}
                                        />
                                      </label>
                                    ) : null}
                                    <input
                                      style={S.input}
                                      type="text"
                                      placeholder="Note (optionnel)"
                                      value={draft.note}
                                      onChange={e => setDraft(row.clientCode, { note: e.target.value })}
                                    />
                                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                      <button
                                        type="button"
                                        style={{ ...S.primaryBtn, ...((actionState.busy || !draft.outcome) ? S.disabledBtn : {}) }}
                                        onClick={() => handleSubmitOutcome(row)}
                                        disabled={actionState.busy || !draft.outcome}
                                      >
                                        Enregistrer
                                      </button>
                                      {!row.outcomeRecorded ? (
                                        <button
                                          type="button"
                                          style={S.dangerBtn}
                                          onClick={() => handleRemoveClient(row.clientCode)}
                                          disabled={actionState.busy || !canFinalizeTour}
                                          title={canFinalizeTour ? '' : 'Reserve au responsable ou au commercial de cette tournee.'}
                                        >
                                          Supprimer ce client
                                        </button>
                                      ) : null}
                                    </div>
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
                  <div style={S.tableWrap}>
                    {routePlan.orderedStops?.length ? (
                      <ol style={{ margin: 0, padding: '10px 10px 10px 28px', fontSize: 12 }}>
                        {routePlan.orderedStops.map(stop => (
                          <li key={`${stop.client_id || stop.id}-${stop.step}`} style={{ marginBottom: 6 }}>
                            <strong>{stop.step}. {stop.nom}</strong> <span style={S.muted}>{stop.adresse}</span>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <div style={{ ...S.note, padding: 10 }}>Aucun ordre de visite detaille disponible.</div>
                    )}
                  </div>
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
