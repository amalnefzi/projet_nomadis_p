import { useEffect, useRef, useState } from 'react'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'
import { BarList, ColumnChart } from './InsightsCharts'
import { apiErrorMessage, fmtDate, fmtMonth, fmtNumber, fmtPct, fmtTnd } from './insightsFormat'
import './Insights.css'
import { TileIcon } from './KpiIcon'

const STATUS = {
  regulier: { label: 'Client régulier', tone: 'good', hint: 'Achète à son rythme habituel.' },
  a_risque: { label: 'À relancer', tone: 'warning', hint: 'Plus de 1,5 × son intervalle habituel sans achat.' },
  perdu: { label: 'En perte', tone: 'critical', hint: 'Plus de 3 × son intervalle habituel sans achat.' },
  inactif: { label: 'Sans achat sur 12 mois', tone: 'muted', hint: 'Aucun achat enregistré sur les 12 derniers mois.' }
}
const STATUS_ICON = { good: '✓', warning: '!', critical: '×', muted: '–' }
const OUTCOME_LABEL = { vente: 'Vente', sans_vente: 'Sans vente', avoir: 'Avoir', commande: 'Commande' }

function ClientSearch({ onPick, autoFocus }) {
  const [term, setTerm] = useState('')
  const [results, setResults] = useState([])
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const requestRef = useRef(0)

  useEffect(() => {
    const value = term.trim()
    if (value.length < 2) {
      setResults([])
      return undefined
    }
    const id = setTimeout(async () => {
      const ticket = ++requestRef.current
      setLoading(true)
      try {
        const response = await apiClient.get(`${API_URL}/api/insights/clients`, { params: { q: value }, timeout: 15000 })
        if (ticket === requestRef.current) setResults(response.data?.clients || [])
      } catch {
        if (ticket === requestRef.current) setResults([])
      } finally {
        if (ticket === requestRef.current) setLoading(false)
      }
    }, 250)
    return () => clearTimeout(id)
  }, [term])

  const pick = client => {
    setTerm('')
    setResults([])
    setOpen(false)
    onPick(client.code)
  }

  return <div className="ins-search" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}>
    <label className="ins-search-field">
      <span className="ins-sr">Rechercher un client</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5-2 4 4" /></svg>
      <input type="search" value={term} autoFocus={autoFocus} placeholder="Code ou nom du client (ex. 2079, Zeineb…)" role="combobox" aria-expanded={open && results.length > 0} aria-controls="ins-search-results"
        onChange={event => { setTerm(event.target.value); setOpen(true) }} onFocus={() => setOpen(true)}
        onKeyDown={event => { if (event.key === 'Enter' && results[0]) { event.preventDefault(); pick(results[0]) } }} />
      {loading && <span className="ins-search-spinner" aria-hidden="true" />}
    </label>
    {open && results.length > 0 && <ul id="ins-search-results" className="ins-search-results" role="listbox">
      {results.map(client => <li key={client.code} role="option" aria-selected="false">
        <button type="button" onClick={() => pick(client)}><strong>{client.nom}</strong><small>{client.code} · {client.delegation || client.region || '—'} · {client.commercial || 'sans commercial'}</small></button>
      </li>)}
    </ul>}
    {open && term.trim().length >= 2 && !loading && results.length === 0 && <div className="ins-search-results ins-search-empty">Aucun client trouvé.</div>}
  </div>
}

function Fact({ label, children }) {
  return <div className="ins-fact"><dt>{label}</dt><dd>{children ?? '—'}</dd></div>
}

export default function ClientProfile({ clientCode, onClientChange }) {
  // Resultat indexe par code : "en chargement" = le code affiche n'est pas encore celui demande.
  const [result, setResult] = useState({ code: '', error: null, data: null })

  useEffect(() => {
    if (!clientCode) return undefined
    let cancelled = false
    apiClient.get(`${API_URL}/api/insights/clients/${encodeURIComponent(clientCode)}`, { timeout: 30000 })
      .then(response => { if (!cancelled) setResult({ code: clientCode, error: null, data: response.data }) })
      .catch(error => { if (!cancelled) setResult({ code: clientCode, error: apiErrorMessage(error, 'Impossible de charger la fiche client.'), data: null }) })
    return () => { cancelled = true }
  }, [clientCode])

  const current = result.code === clientCode
  const state = { loading: Boolean(clientCode) && !current, error: current ? result.error : null }
  const data = current ? result.data : null
  const client = data?.client
  const sales = data?.sales
  const status = sales ? STATUS[sales.statut] || STATUS.regulier : null
  const preferredIndex = sales ? sales.weekdays.reduce((best, day, index, days) => (day.days > days[best].days ? index : best), 0) : null

  return <div className="ins-page">
    <ClientSearch onPick={onClientChange} autoFocus={!clientCode} />
    {!clientCode && <div className="ins-panel ins-hero-empty">
      <h2>Fiche client 360°</h2>
      <p>Recherchez un client pour voir en une page son historique d’achats, ses produits habituels, son solde et ses retards de paiement, ses dernières visites et la prédiction de l’IA.</p>
      <p className="ins-muted">Astuce : la fiche s’ouvre aussi en cliquant sur un client dans le tableau de bord ou le suivi en direct.</p>
    </div>}
    {state.loading && <div className="ins-skeleton" aria-hidden="true"><span /><span /><span /></div>}
    {state.error && <div className="ins-error" role="alert">{state.error}</div>}

    {client && <>
      <section className="ins-panel ins-client-head">
        <div className="ins-client-id">
          <span className="ins-client-avatar" aria-hidden="true">{client.nom.slice(0, 2).toUpperCase()}</span>
          <div>
            <h2>{client.nom}</h2>
            <p>{client.code} · {[client.localite, client.delegation, client.region].filter(Boolean).join(', ') || 'Localisation non renseignée'}</p>
            <div className="ins-badges">
              {status && <span className={'ins-status ins-status-' + status.tone} title={status.hint}><b aria-hidden="true">{STATUS_ICON[status.tone]}</b>{status.label}</span>}
              {!client.actif && <span className="ins-status ins-status-muted"><b aria-hidden="true">–</b>Inactif</span>}
              {client.bloque && <span className="ins-status ins-status-critical"><b aria-hidden="true">×</b>Bloqué</span>}
              {!client.gps && <span className="ins-status ins-status-warning"><b aria-hidden="true">!</b>GPS manquant</span>}
            </div>
          </div>
        </div>
        <dl className="ins-facts">
          <Fact label="Commercial">{client.commercial_name}{client.commercial ? ` (${client.commercial})` : ''}</Fact>
          <Fact label="Route">{client.routing_code}</Fact>
          <Fact label="Téléphone">{client.telephone}</Fact>
          <Fact label="Paiement">{client.mode_paiement}{client.delai_paiement ? ` · ${client.delai_paiement} j` : ''}</Fact>
          <Fact label="Adresse">{client.adresse}</Fact>
          <Fact label="Position">{client.gps ? <a href={`https://www.google.com/maps?q=${client.gps.lat},${client.gps.lng}`} target="_blank" rel="noreferrer">Ouvrir dans Maps</a> : 'Non renseignée'}</Fact>
        </dl>
      </section>

      <section className="ins-tiles" aria-label="Chiffres clés du client">
        <article className="ins-tile"><TileIcon name="money" color="#2563eb" /><span className="ins-tile-label">CA 12 mois</span><strong>{fmtTnd(sales.ca_12m)}</strong><span className="ins-delta">{fmtNumber(sales.docs_12m)} documents</span></article>
        <article className="ins-tile"><TileIcon name="cart" color="#f59e0b" /><span className="ins-tile-label">Panier médian</span><strong>{fmtTnd(sales.panier_median)}</strong><span className="ins-delta">moyenne {fmtTnd(sales.panier_moyen)}</span></article>
        <article className="ins-tile"><TileIcon name="calendar" color="#8b3fd9" /><span className="ins-tile-label">Dernier achat</span><strong>{sales.dernier_achat ? fmtDate(sales.dernier_achat) : '—'}</strong><span className="ins-delta">{sales.jours_depuis_dernier_achat != null ? `il y a ${sales.jours_depuis_dernier_achat} j` : 'jamais sur 12 mois'}</span></article>
        <article className="ins-tile"><TileIcon name="clock" color="#0e9fb0" /><span className="ins-tile-label">Rythme d’achat</span><strong>{sales.intervalle_median_jours ? `tous les ${sales.intervalle_median_jours} j` : '—'}</strong><span className="ins-delta">{sales.jour_prefere ? `surtout le ${sales.jour_prefere.toLowerCase()}` : 'pas de jour habituel'}</span></article>
        <article className="ins-tile"><TileIcon name="wallet" color="#e5345b" /><span className="ins-tile-label">Solde dû</span><strong className={data.balance?.due_amount > 0 ? 'ins-text-alert' : ''}>{data.balance ? fmtTnd(data.balance.total_balance) : '—'}</strong>
          <span className="ins-delta">{data.balance?.days_past_due ? `plus ancien : ${data.balance.days_past_due} j de retard` : data.balance?.client_credit_balance > 0 ? `avoir client ${fmtTnd(data.balance.client_credit_balance)}` : 'aucun retard'}</span></article>
        <article className="ins-tile"><TileIcon name="pin" color="#16a34a" /><span className="ins-tile-label">Visites (90 j)</span><strong>{fmtNumber(data.visits.visites_90j)}</strong><span className="ins-delta">{fmtPct(data.visits.taux_conversion)} avec vente</span></article>
      </section>

      <div className="ins-grid">
        <section className="ins-panel ins-span-8">
          <header className="ins-panel-head"><div><h2>Chiffre d’affaires mensuel</h2><p>12 derniers mois, en TND</p></div></header>
          <ColumnChart items={sales.months.map(month => ({ label: fmtMonth(month.month), title: fmtMonth(month.month), value: month.ca, note: `${month.docs} documents` }))} ariaLabel="Chiffre d'affaires mensuel du client sur 12 mois" />
        </section>
        <section className="ins-panel ins-span-4">
          <header className="ins-panel-head"><div><h2>Prédiction IA</h2><p>{data.prediction ? `Dernier calcul pour le ${fmtDate(data.prediction.target_date)}` : 'Aucune prédiction enregistrée'}</p></div></header>
          {data.prediction ? <div className="ins-prediction">
            <div className="ins-gauge" style={{ '--value': Math.min(100, data.prediction.prob_achat || 0) }} role="img" aria-label={`Probabilité d'achat ${fmtPct(data.prediction.prob_achat)}`}>
              <strong>{fmtPct(data.prediction.prob_achat, 0)}</strong><small>proba. d’achat</small>
            </div>
            <dl>
              <Fact label="CA si achat">{fmtTnd(data.prediction.predicted_ca_if_buy, 1)}</Fact>
              <Fact label="CA espéré">{fmtTnd(data.prediction.predicted_ca, 1)}</Fact>
              <Fact label="Score de priorité">{data.prediction.score != null ? `${fmtNumber(data.prediction.score, 1)} / 100` : '—'}</Fact>
              <Fact label="Commercial conseillé">{data.prediction.best_commercial}</Fact>
            </dl>
            <p className="ins-muted">CA espéré = probabilité × CA si achat.</p>
          </div> : <div className="ins-empty">Le client n’a pas encore été proposé dans un plan IA.</div>}
        </section>

        <section className="ins-panel ins-span-4">
          <header className="ins-panel-head"><div><h2>Produits achetés</h2><p>Par sous-famille, 12 mois</p></div></header>
          <BarList items={sales.families.map(row => ({ label: row.famille, value: row.ca }))} color="#6d67e8" />
        </section>
        <section className="ins-panel ins-span-4">
          <header className="ins-panel-head"><div><h2>Jours d’achat</h2><p>Nombre de jours avec achat, par jour de semaine</p></div></header>
          <ColumnChart items={sales.weekdays.map(day => ({ label: day.label.slice(0, 3), title: day.label, value: day.days, note: day.share != null ? `${fmtPct(day.share, 0)} des achats` : '' }))}
            formatValue={value => `${fmtNumber(value)} jours`} highlightIndex={sales.weekdays[preferredIndex]?.days > 0 ? preferredIndex : null} height={170} ariaLabel="Répartition des achats par jour de semaine" />
        </section>
        <section className="ins-panel ins-span-4">
          <header className="ins-panel-head"><div><h2>Créances</h2><p>Montants restant dus par ancienneté</p></div></header>
          {data.balance ? <>
            <BarList items={[
              { label: '0 – 30 jours', value: data.balance.age_buckets['0_30'] },
              { label: '31 – 60 jours', value: data.balance.age_buckets['31_60'] },
              { label: '61 – 90 jours', value: data.balance.age_buckets['61_90'] },
              { label: '+ 90 jours', value: data.balance.age_buckets['90_plus'] }
            ]} color="#b45309" />
            {data.balance.payment_history_start && data.balance.excluded_before_history_amount > 0 &&
              <p className="ins-muted">⚠️ {fmtTnd(data.balance.excluded_before_history_amount)} de BL antérieurs au {fmtDate(data.balance.payment_history_start)} ignorés : aucun paiement n’est enregistré en base avant cette date.</p>}
            <p className="ins-muted">Paiement habituel : {fmtTnd(data.balance.usual_payment_amount)}{data.balance.payment_cadence_days ? ` tous les ${data.balance.payment_cadence_days} j` : ''} · dernier le {fmtDate(data.balance.last_payment_date)} · {fmtTnd(data.payments.total_12m)} encaissés sur 12 mois.</p>
          </> : <div className="ins-empty">Solde non calculable pour ce client.</div>}
        </section>

        <section className="ins-panel ins-span-6">
          <header className="ins-panel-head"><div><h2>Derniers documents</h2><p>BL et factures</p></div></header>
          <div className="ins-table-wrap"><table className="ins-table">
            <thead><tr><th>Date</th><th>Document</th><th>Commercial</th><th className="num">Montant</th></tr></thead>
            <tbody>{sales.recent_docs.map(doc => <tr key={doc.code}><td>{fmtDate(doc.date)}</td><td>{doc.code}<small>{doc.type.toUpperCase()}</small></td><td>{doc.commercial_name}</td><td className="num">{fmtTnd(doc.montant, 1)}</td></tr>)}</tbody>
          </table></div>
          {!sales.recent_docs.length && <div className="ins-empty">Aucun document.</div>}
        </section>
        <section className="ins-panel ins-span-6">
          <header className="ins-panel-head"><div><h2>Dernières visites</h2><p>{data.visits.causes.length ? 'Motifs sans vente (90 j) : ' + data.visits.causes.map(row => `${row.cause} (${row.total})`).join(', ') : 'Résultat de chaque passage'}</p></div></header>
          <div className="ins-table-wrap"><table className="ins-table">
            <thead><tr><th>Date</th><th>Résultat</th><th>Commercial</th></tr></thead>
            <tbody>{data.visits.recent.map((visit, index) => <tr key={`${visit.date}-${visit.heure}-${index}`}>
              <td>{fmtDate(visit.date)}<small>{visit.heure}</small></td>
              <td><span className="ins-chip"><i style={{ background: visit.outcome === 'vente' ? '#4c44e6' : visit.outcome === 'sans_vente' ? '#d18a1c' : '#7b8092' }} />{OUTCOME_LABEL[visit.outcome] || visit.outcome}{visit.cause ? ` · ${visit.cause}` : ''}</span></td>
              <td>{visit.commercial_name}</td>
            </tr>)}</tbody>
          </table></div>
          {!data.visits.recent.length && <div className="ins-empty">Aucune visite enregistrée.</div>}
        </section>
      </div>
      <p className="ins-context"><i />Chiffres calculés sur les données réelles jusqu’au {fmtDate(data.reference_date)}.</p>
    </>}
  </div>
}
