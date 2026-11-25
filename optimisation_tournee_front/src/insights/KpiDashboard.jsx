import { useCallback, useEffect, useState } from 'react'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'
import { useAuth } from '../useAuth.js'
import { ArcGauge, BarList, Donut, Sparkline, TrendChart } from './InsightsCharts'
import { KpiIcon } from './KpiIcon'
import { addDays, apiErrorMessage, delta, fmtDate, fmtNumber, fmtPct, fmtShortDate, fmtTnd } from './insightsFormat'
import './Insights.css'
import './KpiDashboard.css'

const PRESETS = [
  { days: 7, label: '7 j' },
  { days: 30, label: '30 j' },
  { days: 90, label: '90 j' }
]

const CA_SERIES = [{ key: 'ca', label: "Chiffre d'affaires", color: '#2563eb' }]
const PAYMENT_SERIES = [{ key: 'encaissements', label: 'Encaissements', color: '#16a34a' }]
// Couleurs des parts (anneaux) : une teinte par motif, dans l'ordre du classement.
const PALETTE = ['#2563eb', '#f59e0b', '#16a34a', '#8b3fd9', '#e5345b', '#0e9fb0', '#64748b', '#a16207']

function Delta({ current, previous, invert = false }) {
  const change = delta(current, previous)
  if (change == null) return <span className="ins-delta">— vs période préc.</span>
  const good = invert ? change < 0 : change > 0
  const tone = Math.abs(change) < 0.5 ? 'flat' : good ? 'up' : 'down'
  const arrow = change > 0 ? '▲' : change < 0 ? '▼' : '■'
  return <span className={'ins-delta ins-delta-' + tone}>{arrow} {fmtPct(Math.abs(change))} <small>vs période préc.</small></span>
}

// Sans serie journaliere pour l'indicateur : comparaison periode / periode precedente en barres.
function PeriodBars({ current, previous, format }) {
  const max = Math.max(Number(current) || 0, Number(previous) || 0, 1)
  return <div className="kpi-period-bars" aria-hidden="true">
    {[['Période', current], ['Préc.', previous]].map(([label, value]) => <div key={label}>
      <span>{label}</span><i><b style={{ width: `${((Number(value) || 0) / max) * 100}%` }} /></i><em>{format(value)}</em>
    </div>)}
  </div>
}

function KpiCard({ icon, color, label, value, current, previous, spark, sparkLabel, format }) {
  return <article className="kpi-card" style={{ '--kpi-color': color }}>
    <div className="kpi-card-top">
      <span className="kpi-card-icon"><KpiIcon name={icon} /></span>
      <div className="kpi-card-text">
        <span className="kpi-card-label">{label}</span>
        <strong>{value}</strong>
      </div>
    </div>
    <div className="kpi-card-trend">{spark ? <Sparkline values={spark} color={color} ariaLabel={sparkLabel} /> : <PeriodBars current={current} previous={previous} format={format} />}</div>
    {previous !== undefined && <Delta current={current} previous={previous} />}
  </article>
}

function Panel({ title, note, span, className = '', children }) {
  return <section className={`kpi-panel kpi-span-${span} ${className}`.trim()}>
    <header className="kpi-panel-head"><h2>{title}</h2>{note && <p>{note}</p>}</header>
    {children}
  </section>
}

// Phrases de synthese : reformulent des chiffres deja affiches sur la page, sans nouveau calcul.
function keyInsights(data, totals, previous) {
  const items = []
  const change = delta(totals.ca, previous?.ca)
  if (change != null) items.push({ icon: 'trend', color: change >= 0 ? '#16a34a' : '#dc2626', text: <>Le chiffre d’affaires est {change >= 0 ? 'en hausse' : 'en baisse'} de <b>{fmtPct(Math.abs(change))}</b> par rapport à la période précédente.</> })
  const best = data.by_commercial[0]
  if (best && data.by_commercial.length > 1) items.push({ icon: 'users', color: '#2563eb', text: <><b>{best.name}</b> est le premier commercial de la période avec {fmtTnd(best.ca)}.</> })
  const client = data.top_clients[0]
  if (client) items.push({ icon: 'cart', color: '#f59e0b', text: <><b>{client.nom}</b> est le premier client ({fmtTnd(client.ca)}).</> })
  const cause = data.non_sale_causes[0]
  if (cause) items.push({ icon: 'alert', color: '#8b3fd9', text: <>Première cause de non-vente : <b>{cause.cause}</b> ({fmtNumber(cause.total)} visites).</> })
  return items
}

export default function KpiDashboard({ onOpenClient }) {
  const auth = useAuth()
  const [filters, setFilters] = useState({ dateFrom: '', dateTo: '', commercialCode: '' })
  const [state, setState] = useState({ loading: true, error: null, data: null })
  // Liste figee au premier chargement non filtre : filtrer sur un commercial ne doit pas
  // faire disparaitre les autres du menu.
  const [commercialOptions, setCommercialOptions] = useState([])

  const load = useCallback(async (next = filters) => {
    setState(current => ({ ...current, loading: true, error: null }))
    try {
      const params = {}
      if (next.dateFrom) params.date_from = next.dateFrom
      if (next.dateTo) params.date_to = next.dateTo
      if (next.commercialCode) params.commercial_code = next.commercialCode
      const response = await apiClient.get(`${API_URL}/api/insights/kpis`, { params, timeout: 30000 })
      const data = response.data
      setState({ loading: false, error: null, data })
      if (!next.commercialCode) setCommercialOptions(data.by_commercial.map(row => ({ code: row.code, name: row.name })))
      setFilters(current => ({ ...current, dateFrom: data.period.from, dateTo: data.period.to }))
    } catch (error) {
      setState(current => ({ ...current, loading: false, error: apiErrorMessage(error, 'Impossible de charger les indicateurs.') }))
    }
  }, [filters])

  useEffect(() => {
    load({ dateFrom: '', dateTo: '', commercialCode: '' })
    // Premier chargement : periode par defaut calculee par le serveur.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const data = state.data
  const totals = data?.totals
  const previous = data?.previous_totals
  const latest = data?.period?.latest_data_date
  const applyPreset = days => {
    const to = latest || filters.dateTo
    if (!to) return
    const next = { ...filters, dateFrom: addDays(to, -(days - 1)), dateTo: to }
    setFilters(next)
    load(next)
  }
  const formatBucket = (bucket, long) => (data?.period?.granularity === 'week'
    ? (long ? 'Semaine du ' + fmtDate(bucket) : fmtShortDate(bucket))
    : (long ? fmtDate(bucket) : fmtShortDate(bucket)))

  const ia = data?.ia_tours
  const iaRate = ia && ia.predicted_ca_executed > 0 ? (ia.actual_ca / ia.predicted_ca_executed) * 100 : null
  const series = data?.series || []
  const insights = totals ? keyInsights(data, totals, previous) : []
  const bucketNote = data?.period?.granularity === 'week' ? 'Par semaine, en TND' : 'Par jour, en TND'

  return <div className="ins-page kpi-page">
    <form className="kpi-hero" onSubmit={event => { event.preventDefault(); load() }}>
      <div className="kpi-hero-title">
        <span className="kpi-hero-icon"><KpiIcon name="briefcase" /></span>
        <div>
          <h2>Période analysée</h2>
          <p>{latest ? <>Du {fmtDate(data.period.from)} au {fmtDate(data.period.to)} · {data.period.days} jours{data.scope?.commercial_code ? ` · commercial ${data.scope.commercial_code}` : ''}</> : 'Ventes, encaissements et visites'}</p>
        </div>
      </div>
      <div className="kpi-hero-controls">
        <div className="kpi-presets" role="group" aria-label="Période rapide">
          {PRESETS.map(preset => <button key={preset.days} type="button" onClick={() => applyPreset(preset.days)}
            aria-pressed={data?.period?.days === preset.days && data?.period?.to === latest}>{preset.label}</button>)}
        </div>
        <label>Du<input type="date" value={filters.dateFrom} max={filters.dateTo || undefined} onChange={event => setFilters(current => ({ ...current, dateFrom: event.target.value }))} /></label>
        <label>Au<input type="date" value={filters.dateTo} min={filters.dateFrom || undefined} onChange={event => setFilters(current => ({ ...current, dateTo: event.target.value }))} /></label>
        {auth.isManager && <label>Commercial
          <select value={filters.commercialCode} onChange={event => setFilters(current => ({ ...current, commercialCode: event.target.value }))}>
            <option value="">Tous</option>
            {commercialOptions.map(row => <option key={row.code} value={row.code}>{row.name} ({row.code})</option>)}
          </select>
        </label>}
        <button type="submit" className="kpi-refresh" disabled={state.loading}><KpiIcon name="refresh" /><span>{state.loading ? 'Chargement…' : 'Actualiser'}</span></button>
        {latest && <div className="kpi-hero-updated"><span>Données à jour au</span><strong>{fmtDate(latest)}</strong></div>}
      </div>
    </form>
    {state.error && <div className="ins-error" role="alert">{state.error}</div>}

    {totals && <>
      <section className="kpi-cards" aria-label="Indicateurs clés">
        <KpiCard icon="money" color="#2563eb" label="Chiffre d'affaires" value={fmtTnd(totals.ca)} current={totals.ca} previous={previous?.ca}
          spark={series.map(point => point.ca)} sparkLabel="Tendance du chiffre d'affaires" />
        <KpiCard icon="wallet" color="#16a34a" label="Encaissements" value={fmtTnd(totals.encaissements)} current={totals.encaissements} previous={previous?.encaissements}
          spark={series.map(point => point.encaissements)} sparkLabel="Tendance des encaissements" />
        <KpiCard icon="users" color="#8b3fd9" label="Clients actifs" value={fmtNumber(totals.clients_actifs)} current={totals.clients_actifs} previous={previous?.clients_actifs} format={fmtNumber} />
        <KpiCard icon="cart" color="#f59e0b" label="Panier moyen" value={fmtTnd(totals.panier_moyen, 1)} current={totals.panier_moyen} previous={previous?.panier_moyen}
          spark={series.map(point => (point.docs > 0 ? point.ca / point.docs : 0))} sparkLabel="Tendance du panier moyen" />
        <KpiCard icon="pin" color="#0e9fb0" label="Visites" value={fmtNumber(totals.visites)} current={totals.visites} previous={previous?.visites} format={fmtNumber} />
        <KpiCard icon="percent" color="#e5345b" label="Taux de conversion" value={fmtPct(totals.taux_conversion)} current={totals.taux_conversion} previous={previous?.taux_conversion} format={fmtPct} />
      </section>

      <div className="kpi-grid">
        <Panel title="Évolution du chiffre d’affaires" note={bucketNote} span={5}>
          <TrendChart points={series} series={CA_SERIES} formatX={formatBucket} area showLegend={false} height={210} ariaLabel="Courbe du chiffre d'affaires sur la période" />
        </Panel>
        <Panel title="Causes de non-vente" note="Visites sans commande, par motif saisi" span={4}>
          <Donut items={data.non_sale_causes.map((row, index) => ({ label: row.cause, value: row.total, color: PALETTE[index % PALETTE.length] }))}
            centerValue={fmtNumber(data.non_sale_causes.reduce((sum, row) => sum + row.total, 0))} centerLabel="visites"
            formatValue={value => fmtNumber(value)} ariaLabel="Répartition des visites sans commande par motif" />
        </Panel>
        <Panel title="CA par commercial" note="Chiffre d’affaires de la période" span={3}>
          <BarList items={data.by_commercial.map(row => ({ key: row.code, label: row.name, value: row.ca }))} color="#2563eb" />
        </Panel>

        <Panel title="Meilleurs clients" note="Par chiffre d’affaires · cliquer pour la fiche" span={4}>
          <BarList items={data.top_clients.map(row => ({ key: row.client_code, code: row.client_code, label: `${row.nom} (${row.client_code})`, value: row.ca }))}
            color="#16a34a" onSelect={onOpenClient ? item => onOpenClient(item.code) : undefined} />
        </Panel>
        <Panel title="Évolution des encaissements" note={bucketNote} span={5}>
          <TrendChart points={series} series={PAYMENT_SERIES} formatX={formatBucket} area showLegend={false} height={210} ariaLabel="Courbe des encaissements sur la période" />
        </Panel>
        <Panel title="Résultat des visites" note="Visites avec ou sans bon de livraison" span={3}>
          <Donut items={[
            { label: 'Avec vente (BL)', value: totals.visites_vente, color: '#16a34a' },
            { label: 'Autres visites', value: totals.visites - totals.visites_vente, color: '#f59e0b' }
          ]} centerValue={fmtNumber(totals.visites)} centerLabel="visites" formatValue={value => fmtNumber(value)} ariaLabel="Visites avec et sans vente" />
        </Panel>

        {ia ? <>
          <Panel title="Tournées IA : CA réalisé vs prévu" note="Sur les visites saisies par les commerciaux" span={4}>
            <div className="kpi-gauge">
              <div className="kpi-gauge-side is-actual"><strong>{fmtTnd(ia.actual_ca)}</strong><span>CA réalisé</span></div>
              <div className="kpi-gauge-dial">
                <ArcGauge percent={iaRate} ariaLabel={iaRate == null ? 'Pas de prévision' : `${fmtPct(iaRate, 0)} de la prévision`} />
                <strong>{iaRate == null ? '—' : fmtPct(iaRate, 0)}</strong><span>de la prévision</span>
                <div className="kpi-gauge-scale"><small>0 %</small><small>150 %</small></div>
              </div>
              <div className="kpi-gauge-side"><strong>{fmtTnd(ia.predicted_ca_executed)}</strong><span>CA prévu</span></div>
            </div>
          </Panel>
          <Panel title="Suivi des tournées IA" note="Prévisions du modèle comparées aux saisies terrain" span={4}>
            <dl className="kpi-facts">
              <div><dt>Tournées</dt><dd>{fmtNumber(ia.tours)}</dd></div>
              <div><dt>Clients planifiés</dt><dd>{fmtNumber(ia.planned)}</dd></div>
              <div><dt>Visites saisies</dt><dd>{fmtNumber(ia.executed)}<small>{fmtPct((ia.executed / ia.planned) * 100, 0)} du plan</small></dd></div>
              <div><dt>Achats constatés</dt><dd>{fmtNumber(ia.purchases)}</dd></div>
            </dl>
          </Panel>
        </> : <Panel title="Tournées IA : prévu vs réalisé" span={8}>
          <div className="ins-empty">Aucune tournée IA validée avec une date dans cette période. Les résultats apparaîtront ici dès que les commerciaux saisiront leurs visites.</div>
        </Panel>}
        <Panel title="Points clés" span={4}>
          {insights.length ? <ul className="kpi-insights">
            {insights.map((item, index) => <li key={index}><span style={{ '--kpi-color': item.color }}><KpiIcon name={item.icon} /></span><p>{item.text}</p></li>)}
          </ul> : <div className="ins-empty">Pas assez de données sur la période.</div>}
        </Panel>

        <Panel title="Performance par commercial" note="Objectif mensuel ramené à la période (prorata des jours)" span={12}>
          <div className="ins-table-wrap">
            <table className="ins-table">
              <thead><tr><th>Commercial</th><th className="num">CA</th><th>Objectif</th><th className="num">Visites</th><th className="num">Conversion</th><th className="num">Panier moyen</th><th className="num">Encaissé</th></tr></thead>
              <tbody>
                {data.by_commercial.map(row => <tr key={row.code}>
                  <td><strong>{row.name}</strong><small>{row.code} · {fmtNumber(row.clients)} clients</small></td>
                  <td className="num">{fmtTnd(row.ca)}</td>
                  <td>{row.objectif ? <div className="ins-progress" title={`${fmtTnd(row.ca)} sur ${fmtTnd(row.objectif)}`}>
                    <span className="ins-progress-track"><span className={row.atteinte_objectif >= 100 ? 'is-done' : ''} style={{ width: `${Math.min(100, row.atteinte_objectif || 0)}%` }} /></span>
                    <small>{fmtPct(row.atteinte_objectif, 0)} de {fmtTnd(row.objectif)}</small>
                  </div> : <small className="ins-muted">Pas d’objectif</small>}</td>
                  <td className="num">{fmtNumber(row.visites)}</td>
                  <td className="num">{fmtPct(row.taux_conversion)}</td>
                  <td className="num">{fmtTnd(row.panier_moyen, 1)}</td>
                  <td className="num">{fmtTnd(row.encaissements)}</td>
                </tr>)}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
    </>}
    {!totals && state.loading && <div className="ins-skeleton" aria-hidden="true"><span /><span /><span /></div>}
  </div>
}
