import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'
import { apiErrorMessage, fmtDate, fmtNumber, fmtPct, fmtTnd } from './insightsFormat'
import './Insights.css'
import { TileIcon } from './KpiIcon'

const REFRESH_MS = 60000
const OUTCOME_STYLE = {
  vente: { color: '#4c44e6', label: 'Vente' },
  sans_vente: { color: '#d18a1c', label: 'Sans vente' },
  autre: { color: '#7b8092', label: 'Avoir / autre' }
}
const outcomeKey = outcome => (outcome === 'vente' || outcome === 'sans_vente' ? outcome : 'autre')

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
}

function LiveMap({ commercials, selectedCode, onSelectCommercial }) {
  const containerRef = useRef(null)
  const mapRef = useRef(null)
  const layerRef = useRef(null)
  const fittedKeyRef = useRef(null)

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return undefined
    mapRef.current = L.map(containerRef.current, { zoomControl: true, attributionControl: false }).setView([35.6, 10.6], 8)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(mapRef.current)
    layerRef.current = L.layerGroup().addTo(mapRef.current)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => mapRef.current?.invalidateSize({ pan: false }))
    observer?.observe(containerRef.current)
    return () => {
      observer?.disconnect()
      mapRef.current?.remove()
      mapRef.current = null
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    const layer = layerRef.current
    if (!map || !layer) return
    layer.clearLayers()
    const bounds = []
    const visible = selectedCode ? commercials.filter(team => team.code === selectedCode) : commercials

    visible.forEach(team => {
      const located = team.visits.filter(visit => visit.gps)
      const latlngs = located.map(visit => [visit.gps.lat, visit.gps.lng])
      if (latlngs.length > 1) {
        L.polyline(latlngs, { color: selectedCode ? '#4c44e6' : '#64748b', weight: selectedCode ? 2.5 : 2, opacity: selectedCode ? 0.75 : 0.45, dashArray: selectedCode ? null : '4 6' }).addTo(layer)
      }
      latlngs.forEach(point => bounds.push(point))

      if (selectedCode) {
        located.forEach(visit => {
          const index = team.visits.indexOf(visit) + 1
          const style = OUTCOME_STYLE[outcomeKey(visit.outcome)]
          L.marker([visit.gps.lat, visit.gps.lng], {
            icon: L.divIcon({ className: 'ins-map-pin-wrap', html: `<span class="ins-map-pin" style="background:${style.color}">${index}</span>`, iconSize: [24, 24], iconAnchor: [12, 12] })
          }).bindPopup(
            `<strong>${index}. ${escapeHtml(visit.client_nom)}</strong><br/>${escapeHtml(visit.heure_debut || '')} · ${escapeHtml(style.label)}` +
            (visit.cause ? ` (${escapeHtml(visit.cause)})` : '') +
            (visit.ca ? `<br/>CA : ${escapeHtml(fmtTnd(visit.ca))}` : '') +
            (visit.encaisse ? `<br/>Encaissé : ${escapeHtml(fmtTnd(visit.encaisse))}` : '')
          ).addTo(layer)
        })
      } else if (team.last_position) {
        L.marker([team.last_position.lat, team.last_position.lng], {
          icon: L.divIcon({ className: 'ins-map-pin-wrap', html: `<span class="ins-map-agent">${escapeHtml(team.code)}</span>`, iconSize: [34, 34], iconAnchor: [17, 17] })
        }).bindTooltip(`${escapeHtml(team.name)} · ${team.stats.visites} visites · dernière à ${escapeHtml(team.stats.derniere_visite || '—')}`)
          .on('click', () => onSelectCommercial(team.code))
          .addTo(layer)
      }
    })

    // Recadrage seulement quand la selection change (pas a chaque rafraichissement auto).
    const fitKey = `${selectedCode || 'all'}|${commercials.length}`
    if (bounds.length && fittedKeyRef.current !== fitKey) {
      map.fitBounds(L.latLngBounds(bounds), { padding: [36, 36], maxZoom: 14 })
      fittedKeyRef.current = fitKey
    }
  }, [commercials, selectedCode, onSelectCommercial])

  return <div className="ins-map" ref={containerRef} role="region" aria-label="Carte des visites" />
}

export default function LiveTracking({ onOpenClient }) {
  const [date, setDate] = useState('')
  const [selectedCode, setSelectedCode] = useState('')
  const [state, setState] = useState({ loading: true, error: null, data: null, refreshedAt: null })

  const load = useCallback(async (targetDate, { silent = false } = {}) => {
    if (!silent) setState(current => ({ ...current, loading: true, error: null }))
    try {
      const response = await apiClient.get(`${API_URL}/api/insights/live`, { params: targetDate ? { date: targetDate } : {}, timeout: 30000 })
      setState({ loading: false, error: null, data: response.data, refreshedAt: new Date() })
      setDate(response.data.date)
    } catch (error) {
      setState(current => ({ ...current, loading: false, error: apiErrorMessage(error, 'Impossible de charger le suivi terrain.') }))
    }
  }, [])

  useEffect(() => { load('') }, [load])

  const data = state.data
  // Rafraichissement automatique uniquement pour la journee en cours.
  useEffect(() => {
    if (!data?.is_today) return undefined
    const id = setInterval(() => load(data.date, { silent: true }), REFRESH_MS)
    return () => clearInterval(id)
  }, [data?.is_today, data?.date, load])

  const commercials = useMemo(() => data?.commercials || [], [data])
  const selected = commercials.find(team => team.code === selectedCode) || null
  const selectCommercial = useCallback(code => setSelectedCode(current => (current === code ? '' : code)), [])

  return <div className="ins-page">
    <div className="ins-toolbar">
      <label>Journée<input type="date" value={date} max={data?.latest_data_date || undefined} onChange={event => { setDate(event.target.value); setSelectedCode(''); load(event.target.value) }} /></label>
      <div className="ins-presets" role="group" aria-label="Derniers jours avec activité">
        {(data?.recent_days || []).slice(0, 5).map(day => <button key={day.date} type="button" aria-pressed={day.date === data?.date}
          onClick={() => { setSelectedCode(''); load(day.date) }} title={`${day.visites} visites`}>{fmtDate(day.date).slice(0, 5)}</button>)}
      </div>
      <button type="button" className="ins-primary" onClick={() => load(date)} disabled={state.loading}>{state.loading ? 'Chargement…' : 'Actualiser'}</button>
      {data && <span className={'ins-live-badge' + (data.is_today ? ' is-live' : '')}>
        {data.is_today ? <><i />En direct · actualisé à {state.refreshedAt?.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</> : <>Journée passée · {fmtDate(data.date)}</>}
      </span>}
    </div>
    {data && !data.is_today && data.date === data.latest_data_date && <p className="ins-context"><i />Aucune activité saisie aujourd’hui : affichage de la dernière journée renseignée ({fmtDate(data.latest_data_date)}).</p>}
    {state.error && <div className="ins-error" role="alert">{state.error}</div>}

    {data && <>
      <section className="ins-tiles ins-tiles-5" aria-label="Totaux de la journée">
        <article className="ins-tile"><TileIcon name="users" color="#8b3fd9" /><span className="ins-tile-label">Commerciaux actifs</span><strong>{fmtNumber(data.totals.commerciaux)}</strong></article>
        <article className="ins-tile"><TileIcon name="pin" color="#0e9fb0" /><span className="ins-tile-label">Visites</span><strong>{fmtNumber(data.totals.visites)}</strong></article>
        <article className="ins-tile"><TileIcon name="cart" color="#f59e0b" /><span className="ins-tile-label">Ventes</span><strong>{fmtNumber(data.totals.ventes)}</strong><span className="ins-delta">{fmtPct(data.totals.visites ? (data.totals.ventes / data.totals.visites) * 100 : null)} de conversion</span></article>
        <article className="ins-tile"><TileIcon name="money" color="#2563eb" /><span className="ins-tile-label">Chiffre d'affaires</span><strong>{fmtTnd(data.totals.ca)}</strong></article>
        <article className="ins-tile"><TileIcon name="wallet" color="#16a34a" /><span className="ins-tile-label">Encaissé</span><strong>{fmtTnd(data.totals.encaisse)}</strong></article>
      </section>

      <div className="ins-live-layout">
        <section className="ins-panel ins-live-list" aria-label="Commerciaux">
          <header className="ins-panel-head"><div><h2>Équipe terrain</h2><p>Cliquer sur un commercial pour voir son parcours</p></div>
            {selectedCode && <button type="button" className="ins-link" onClick={() => setSelectedCode('')}>Voir tout</button>}</header>
          {!commercials.length && <div className="ins-empty">Aucune visite saisie ce jour-là.</div>}
          <ul>
            {commercials.map(team => {
              const progress = team.stats.visites ? (team.stats.ventes / team.stats.visites) * 100 : 0
              return <li key={team.code}>
                <button type="button" className={'ins-agent' + (team.code === selectedCode ? ' is-active' : '')} aria-pressed={team.code === selectedCode} onClick={() => selectCommercial(team.code)}>
                  <span className="ins-agent-avatar">{team.code}</span>
                  <span className="ins-agent-body">
                    <strong>{team.name}</strong>
                    <small>{team.stats.premiere_visite || '—'} → {team.stats.derniere_visite || '—'} · {fmtNumber(team.stats.km_estimes, 1)} km{team.last_client ? ` · dernier : ${team.last_client}` : ''}</small>
                    <span className="ins-agent-bar" aria-hidden="true"><span style={{ width: `${progress}%` }} /></span>
                    <span className="ins-agent-stats"><span>{team.stats.visites} visites</span><span>{team.stats.ventes} ventes</span><span>{fmtTnd(team.stats.ca)}</span></span>
                  </span>
                </button>
              </li>
            })}
          </ul>
        </section>

        <section className="ins-panel ins-live-map">
          <header className="ins-panel-head"><div><h2>{selected ? `Parcours de ${selected.name}` : 'Dernière position connue'}</h2>
            <p>{selected ? 'Visites numérotées dans l’ordre de passage' : 'Position GPS de la dernière visite de chaque commercial'}</p></div>
            {selected && <div className="ins-legend">{Object.values(OUTCOME_STYLE).map(style => <span key={style.label}><i style={{ background: style.color }} />{style.label}</span>)}</div>}
          </header>
          <LiveMap commercials={commercials} selectedCode={selectedCode} onSelectCommercial={selectCommercial} />
          {selected && selected.stats.sans_gps > 0 && <p className="ins-muted">{selected.stats.sans_gps} visite(s) sans position GPS exploitable, absentes de la carte.</p>}
        </section>
      </div>

      {selected && <section className="ins-panel">
        <header className="ins-panel-head"><div><h2>Chronologie des visites · {selected.name}</h2><p>{selected.stats.visites} visites · {fmtPct(selected.stats.taux_conversion)} de conversion · {fmtTnd(selected.stats.encaisse)} encaissés</p></div></header>
        <div className="ins-table-wrap">
          <table className="ins-table">
            <thead><tr><th>#</th><th>Heure</th><th>Client</th><th>Résultat</th><th className="num">Durée</th><th className="num">CA</th><th className="num">Encaissé</th></tr></thead>
            <tbody>{selected.visits.map((visit, index) => {
              const style = OUTCOME_STYLE[outcomeKey(visit.outcome)]
              return <tr key={visit.visite_code || index}>
                <td>{index + 1}</td>
                <td>{visit.heure_debut || '—'}</td>
                <td>{onOpenClient ? <button type="button" className="ins-link" onClick={() => onOpenClient(visit.client_code)}>{visit.client_nom}</button> : visit.client_nom}<small>{visit.client_code}{visit.gps ? '' : ' · GPS manquant'}</small></td>
                <td><span className="ins-chip"><i style={{ background: style.color }} />{style.label}{visit.cause ? ` · ${visit.cause}` : ''}</span></td>
                <td className="num">{visit.duree_min != null ? `${visit.duree_min} min` : '—'}</td>
                <td className="num">{visit.ca ? fmtTnd(visit.ca) : '—'}</td>
                <td className="num">{visit.encaisse ? fmtTnd(visit.encaisse) : '—'}</td>
              </tr>
            })}</tbody>
          </table>
        </div>
      </section>}

      {data.planned_tours.length > 0 && <section className="ins-panel">
        <header className="ins-panel-head"><div><h2>Tournées IA planifiées ce jour</h2><p>Avancement des saisies terrain</p></div></header>
        <div className="ins-table-wrap"><table className="ins-table">
          <thead><tr><th>Tournée</th><th>Commercial</th><th>Statut</th><th>Avancement</th><th className="num">Achats</th></tr></thead>
          <tbody>{data.planned_tours.map(tour => <tr key={tour.tournee_code}>
            <td>{tour.tournee_code}</td><td>{tour.commercial_name}</td><td>{tour.status === 'COMPLETED' ? 'Terminée' : tour.status === 'IN_PROGRESS' ? 'En cours' : 'Planifiée'}</td>
            <td><div className="ins-progress"><span className="ins-progress-track"><span style={{ width: `${tour.planned ? (tour.executed / tour.planned) * 100 : 0}%` }} /></span><small>{tour.executed} / {tour.planned} clients</small></div></td>
            <td className="num">{tour.purchases}</td>
          </tr>)}</tbody>
        </table></div>
      </section>}
    </>}
  </div>
}
