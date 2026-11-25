import { useEffect, useRef, useState } from 'react'
import apiClient from './apiClient'
import { metric, calibrationExplanation, referenceExplanation, strategyExplanation, comparisonSeries, maeReduction } from './modelPerformance'
import './ModelPerformance.css'

const TARGETS = [
  { key: 'ca_if_buy', title: 'CA si achat', unit: 'TND' },
  { key: 'qte_if_buy', title: 'Quantité', unit: 'unités' },
  { key: 'price_if_buy', title: 'Prix unitaire', unit: 'TND / unité' }
]
const CHOICES = { model: 'Modèle', baseline: 'Historique', constant: 'Constante' }
const VIEWS = [
  { key: 'overview', title: 'Vue d’ensemble', icon: 'layers' },
  { key: 'purchase', title: 'Achat', icon: 'target' },
  { key: 'estimates', title: 'Estimations', icon: 'chart' },
  { key: 'training', title: 'Entraînement', icon: 'calendar' }
]
function Icon({ name, className = '' }) {
  const paths = {
    refresh: 'M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.5-2L20 8M4 16l2.4 3A7 7 0 0 0 18 17',
    chart: 'M4 4v16h16M8 15l4-5 4 2 4-7',
    target: 'M21 3l-9 9M21 3v5M21 3h-5M16 4a9 9 0 1 0 4 4M14 8a4.5 4.5 0 1 0 2 2',
    wallet: 'M4 7V5h14v4M4 7h15a1 1 0 0 1 1 1v11H4V7Zm11 5h5v4h-5v-4',
    box: 'M3 7l9-4 9 4v10l-9 4-9-4V7Zm0 0 9 4 9-4M12 11v10M7.5 5l9 4',
    tag: 'M3 3h8l10 10-8 8L3 11V3Zm4 4h.01',
    info: 'M12 11v6M12 7h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
    shield: 'M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Zm-4 9 3 3 5-6',
    arrow: 'M5 12h14M13 6l6 6-6 6',
    calendar: 'M4 6h16v15H4V6Zm0 5h16M8 3v5M16 3v5',
    layers: 'M3 7l9-4 9 4-9 4-9-4Zm0 5 9 4 9-4M3 17l9 4 9-4'
  }
  return <svg className={'ia-icon ' + className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name] || paths.info} /></svg>
}

function recordedDate(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  return match ? match[3] + '/' + match[2] + '/' + match[1] : 'Non renseignée'
}


function HelpDialog({ information, onClose }) {
  const dialog = useRef(null)
  useEffect(() => {
    if (information && !dialog.current.open) dialog.current.showModal()
    if (!information && dialog.current.open) dialog.current.close()
  }, [information])
  return <dialog ref={dialog} className="pd-dialog" aria-labelledby="pd-help-title" onClose={onClose} onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="pd-dialog-header"><span className="pd-eyebrow">COMPRENDRE LES RÉSULTATS</span><button type="button" onClick={onClose} aria-label="Fermer l’explication">×</button></div>
    <h2 id="pd-help-title">{information?.title}</h2><div className="pd-help-content">{information?.content}</div><button type="button" className="pd-primary" onClick={onClose}>J’ai compris</button>
  </dialog>
}

function PanelTitle({ title, subtitle, onHelp }) {
  return <header className="pd-panel-title"><div><h2>{title}</h2><p>{subtitle}</p></div><button type="button" className="pd-info" onClick={onHelp} aria-label={'Comprendre : ' + title}><Icon name="info" /></button></header>
}

function BarChart({ target, measure, unit }) {
  const { items, minimum, maximum } = comparisonSeries(target, measure)
  const min = minimum < 0 ? minimum * 1.25 : 0
  const max = maximum > 0 ? maximum * (measure === 'r2' ? 1 : 1.22) : 1
  const height = 162
  const y = value => 18 + (max - value) / (max - min) * height
  const ticks = Array.from({ length: 5 }, (_, index) => min + (max - min) * index / 4)
  return <svg className="pd-bar-svg" viewBox="0 0 480 224" role="img" aria-label={items.map(item => item.label + ' : ' + metric(item.value, 4) + (measure === 'mae' ? ' ' + unit : '')).join('. ')}>
    {ticks.map((tick, index) => <g key={index}><line x1="52" x2="458" y1={y(tick)} y2={y(tick)} className="pd-gridline" /><text x="43" y={y(tick) + 4} textAnchor="end" className="pd-axis-label">{metric(tick, measure === 'r2' ? 2 : 0)}</text></g>)}
    <line x1="52" x2="458" y1={y(0)} y2={y(0)} className="pd-zero" />
    {items.map((item, index) => {
      const x = 110 + index * 188
      const negative = item.value !== null && item.value < 0
      const top = item.value === null ? y(0) : Math.min(y(0), y(item.value))
      const size = item.value === null ? 0 : Math.abs(y(item.value) - y(0))
      return <g key={item.label}>
        {item.value !== null && <rect x={x} y={top} width="72" height={size} rx="4" className={'pd-vertical-bar pd-bar-' + index}><title>{item.label + ' : ' + metric(item.value, 4)}</title></rect>}
        <text x={x + 36} y={negative ? top + size + 17 : top - 9} textAnchor="middle" className="pd-bar-value">{metric(item.value, measure === 'r2' ? 4 : 2)}</text>
        <text x={x + 36} y="213" textAnchor="middle" className="pd-bar-name">{item.label}</text>
      </g>
    })}
  </svg>
}

function StrategyDonut({ targets }) {
  const groups = [
    { key: 'model', label: 'Modèle', color: '#2563eb' },
    { key: 'constant', label: 'Constante', color: '#f59e0b' },
    { key: 'baseline', label: 'Historique', color: '#8b3fd9' },
    { key: 'unknown', label: 'Non renseigné', color: '#c6c9d5' }
  ].map(group => ({ ...group, count: TARGETS.filter(target => (CHOICES[targets?.[target.key]?.selected] ? targets[target.key].selected : 'unknown') === group.key).length }))
  let offset = 0
  return <div className="pd-donut-layout"><div className="pd-donut-wrap"><svg viewBox="0 0 180 180" role="img" aria-label={groups.map(group => group.label + ' : ' + group.count).join(', ')}>
    <circle cx="90" cy="90" r="65" fill="none" stroke="#f0f1f6" strokeWidth="19" />
    {groups.map(group => {
      const length = group.count / TARGETS.length * 100
      const start = offset
      offset += length
      return group.count > 0 && <circle key={group.key} cx="90" cy="90" r="65" fill="none" stroke={group.color} strokeWidth="19" pathLength="100" strokeDasharray={length + ' ' + (100 - length)} strokeDashoffset={-start} transform="rotate(-90 90 90)"><title>{group.label + ' : ' + group.count}</title></circle>
    })}
    <text x="90" y="89" textAnchor="middle" className="pd-donut-total">{TARGETS.length}</text><text x="90" y="109" textAnchor="middle" className="pd-donut-label">cibles</text>
  </svg></div><div className="pd-donut-legend">{groups.filter(group => group.key !== 'unknown' || group.count).map(group => <div key={group.key}><i style={{ background: group.color }} /><span>{group.label}</span><b>{group.count}</b></div>)}</div></div>
}

function AucGauge({ value }) {
  const valid = typeof value === 'number' && Number.isFinite(value)
  return <svg className="pd-gauge" viewBox="0 0 240 148" role="img" aria-label={'AUC : ' + metric(value, 4) + '. Échelle de 0 à 1.'}>
    <path d="M30 112 A90 90 0 0 1 210 112" fill="none" stroke="#eeedf5" strokeWidth="14" strokeLinecap="round" />
    {valid && <path d="M30 112 A90 90 0 0 1 210 112" pathLength="100" fill="none" stroke="#16a34a" strokeWidth="14" strokeLinecap="round" strokeDasharray={Math.min(1, Math.max(0, value)) * 100 + ' 100'} />}
    <line x1="120" x2="120" y1="13" y2="31" stroke="#b0aecb" strokeWidth="2" />
    <text x="120" y="84" textAnchor="middle" className="pd-gauge-value">{metric(value, 4)}</text>
    <text x="120" y="106" textAnchor="middle" className="pd-gauge-label">SCORE AUC</text>
    <text x="25" y="138" textAnchor="middle" className="pd-axis-label">0</text><text x="120" y="138" textAnchor="middle" className="pd-axis-label">0,5 : aléatoire</text><text x="215" y="138" textAnchor="middle" className="pd-axis-label">1</text>
  </svg>
}

export default function ModelPerformance({ onTrained }) {
  const [state, setState] = useState({ loading: true, data: null, error: '' })
  const [isTraining, setIsTraining] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState('overview')
  const [selected, setSelected] = useState('ca_if_buy')
  const [measure, setMeasure] = useState('mae')
  const [information, setInformation] = useState(null)
  useEffect(() => {
    const controller = new AbortController()
    apiClient.get('/api/ia/performance', { signal: controller.signal, timeout: 15000 })
      .then(({ data }) => { if (!controller.signal.aborted) setState({ loading: false, data, error: '' }) })
      .catch(error => { if (!controller.signal.aborted) setState({ loading: false, data: null, error: error.response?.data?.message || 'Impossible de joindre le service. Réessayez.' }) })
    return () => controller.abort()
  }, [refresh])
  const { data, loading, error } = state
  const purchase = data?.purchase?.metrics
  const finalModel = data?.final_model
  const reference = data?.reference
  const ratio = data?.purchase?.expected_to_actual_buyers_ratio
  const target = data?.targets?.[selected]
  const config = TARGETS.find(item => item.key === selected)
  const gain = maeReduction(target)
  const rateMax = Math.max(reference?.purchase_probability_pct || 0, reference?.actual_purchase_rate_pct || 0)
  const show = section => view === 'overview' || view === section
  const explain = (title, content) => setInformation({ title, content })
  const reload = () => { setState(previous => ({ ...previous, loading: true, error: '' })); setRefresh(value => value + 1) }
  const retrain = async () => {
    if (!window.confirm("Un nouveau modele va etre entraine sur tout l'historique. Il ne remplacera le modele actuel que s'il est meilleur sur les ventes recentes. Lancer maintenant ?")) return
    setIsTraining(true)
    try {
      const res = await apiClient.post('/api/train-ia')
      alert(res.data.message)
    } catch (err) {
      alert(err?.response?.data?.message || "Le reentrainement manuel a echoue. L'application continue d'utiliser le dernier modele valide.")
    } finally {
      setIsTraining(false)
      reload()
      onTrained?.()
    }
  }
  const help = {
    auc: 'L’AUC mesure la capacité à classer les achats devant les non-achats. Plus elle se rapproche de 1, meilleur est ce classement. 0,5 correspond au hasard. Ce n’est pas un pourcentage de réponses correctes.',
    accuracy: 'Accuracy au seuil de décision 0,5. Les jours sans achat étant très nombreux, ce score peut rester élevé même si des ventes sont manquées. Il ne suffit pas à juger le modèle.',
    brier: 'Le score de Brier mesure l’erreur des probabilités. Plus bas est préférable. Avec des achats rares, un faible score ne prouve pas, à lui seul, une bonne calibration.',
    training: 'Le réentraînement final reprend toutes les données disponibles jusqu’à la date affichée. La corrélation compare le classement avant et après refit sur des lignes apprises par les deux modèles : elle mesure la stabilité, pas la performance future.',
    source: 'Les métriques Achat et les erreurs des candidats proviennent de l’évaluation avant réentraînement final. Les références du modèle final peuvent porter sur des données vues au refit. La page affiche la stratégie enregistrée ; elle ne vérifie pas son chargement en mémoire par le service de prédiction.'
  }
  return <section className="pd-dashboard" aria-label="Résultats de performance IA" aria-busy={loading}>
    <div className="pd-main">
      <div className="pd-page-tools">
        <nav className="pd-view-tabs" aria-label="Vues de la performance IA">{VIEWS.map(item => <button key={item.key} type="button" aria-pressed={view === item.key} onClick={() => setView(item.key)}><Icon name={item.icon} /><span>{item.title}</span></button>)}</nav>
        <div className="pd-tool-actions"><span><Icon name="calendar" />Évaluation du {recordedDate(data?.generated_at)}</span><button type="button" className="pd-retrain" disabled={isTraining} data-busy={isTraining ? 'true' : 'false'} onClick={retrain}><Icon name="refresh" className={isTraining ? 'pd-spin' : ''} />{isTraining ? 'Réentraînement en cours…' : 'Forcer un réentraînement IA'}</button><button type="button" aria-label={loading ? 'Actualisation en cours' : 'Actualiser les résultats'} title="Actualiser les résultats" disabled={loading} onClick={reload}><Icon name="refresh" className={loading ? 'pd-spin' : ''} /></button><button type="button" aria-label="Comprendre ce tableau de bord" onClick={() => explain('À propos des données', help.source)}><Icon name="info" /></button></div>
      </div>
      <div className="pd-workspace">
        <div className="pd-context"><span><i /> Dernière évaluation enregistrée</span><span>Avant refit pour les métriques Achat · Pas de suivi en temps réel</span></div>
        {loading && <span className="pd-sr-only" role="status">Chargement des résultats.</span>}
        {loading && !data && <div className="pd-loading" role="status"><Icon name="refresh" className="pd-spin" /> Chargement du tableau de bord…</div>}
        {error && <div className="pd-error" role="alert">{error}</div>}
        {data && <>
          {(show('purchase')) && <div className="pd-kpis">
            {[
              { title: 'Classement des achats', code: 'AUC', value: metric(purchase?.auc, 4), note: 'Plus proche de 1', icon: 'target', color: 'pink', content: help.auc },
              { title: 'Prédictions correctes', code: 'ACCURACY', value: metric(purchase?.accuracy, 1, ' %'), note: 'À interpréter avec prudence', icon: 'shield', color: 'amber', content: help.accuracy },
              { title: 'Erreur des probabilités', code: 'BRIER', value: metric(purchase?.brier, 4), note: 'Plus faible = meilleur', icon: 'chart', color: 'violet', content: help.brier },
              { title: 'Attendus / observés', code: 'RATIO ACHATS', value: metric(ratio, 4), note: 'Référence d’équilibre : 1', icon: 'layers', color: 'blue', content: calibrationExplanation(ratio) }
            ].map(item => <button type="button" className={'pd-kpi pd-' + item.color} key={item.code} onClick={() => explain(item.title, item.content)} aria-label={item.title + ' : ' + item.value + '. Afficher l’explication.'}><div className="pd-kpi-label"><span>{item.code}</span><Icon name={item.icon} /></div><strong>{item.value}</strong><h2>{item.title}</h2><div className="pd-kpi-note"><span>{item.note}</span><Icon name="info" /></div></button>)}
          </div>}
          <div className={'pd-chart-grid pd-view-' + view}>
            {show('estimates') && <section className="pd-panel pd-comparison">
              <PanelTitle title="Erreur des estimations" subtitle="Modèle vs référence historique · jours d’achat" onHelp={() => explain('Comparer les estimations', <><p>{strategyExplanation(target)}</p><p>MAE : plus bas est préférable. R² : une valeur négative indique une erreur quadratique supérieure à celle de la moyenne de la cible sur l’échantillon.</p><p>Les barres évaluent les candidats modèle et historique. La MAE de la constante retenue n’est pas fournie.</p><p>La quantité finale combine probabilité, montant, quantité et prix. Une constante intermédiaire ne donne pas la même quantité finale à chaque client.</p></>)} />
              <div className="pd-chart-controls"><div className="pd-target-switch" role="group" aria-label="Choisir une estimation">{TARGETS.map(item => <button type="button" key={item.key} aria-pressed={selected === item.key} onClick={() => setSelected(item.key)}>{item.title}</button>)}</div><div className="pd-measure-switch" role="group" aria-label="Indicateur de comparaison"><button type="button" aria-pressed={measure === 'mae'} onClick={() => setMeasure('mae')}>MAE</button><button type="button" aria-pressed={measure === 'r2'} onClick={() => setMeasure('r2')}>R²</button></div></div>
              <div className="pd-chart-unit">{measure === 'mae' ? 'Erreur moyenne · ' + config.unit : 'Coefficient de détermination · R²'}</div>
              <BarChart target={target} measure={measure} unit={config.unit} />
              <div className="pd-chart-bottom"><span className={'pd-pill pd-status-' + (target?.selected || 'unknown')}>{CHOICES[target?.selected] || 'Non renseigné'} retenu{target?.selected === 'constant' ? ' · ' + metric(target.constant_value, 2, ' ' + config.unit) : ''}</span><span>{target?.selected === 'model' && gain !== null && gain > 0 ? metric(gain, 1, ' %') + ' de MAE en moins' : target?.selected === 'constant' ? 'Valeur intermédiaire' : 'Stratégie enregistrée'}</span></div>
            </section>}
            {show('estimates') && <section className="pd-panel pd-strategies">
              <PanelTitle title="Stratégies retenues" subtitle="CA · quantité · prix" onHelp={() => explain('Répartition des stratégies', 'Nombre de cibles pour lesquelles la stratégie enregistrée retient un modèle, une référence historique ou une constante. Ce graphique décrit les choix, pas leur niveau de performance.')} />
              <StrategyDonut targets={data.targets} />
              <div className="pd-strategy-rows">{TARGETS.map(item => <button type="button" key={item.key} onClick={() => { setSelected(item.key); setView('estimates') }}><span>{item.title}</span><span className={'pd-pill pd-status-' + (data.targets?.[item.key]?.selected || 'unknown')}>{CHOICES[data.targets?.[item.key]?.selected] || 'Non renseigné'}</span><span aria-hidden="true">›</span></button>)}</div>
            </section>}
            {show('purchase') && <section className="pd-panel pd-discrimination">
              <PanelTitle title="Capacité de classement" subtitle="AUC · évaluation avant refit" onHelp={() => explain('Lire le score AUC', help.auc)} />
              <AucGauge value={purchase?.auc} />
              <div className="pd-panel-foot">Un classement, pas une garantie d’achat.</div>
            </section>}
            {(show('purchase') || view === 'training') && <section className="pd-panel pd-references">
              <PanelTitle title="Prédit & observé" subtitle="Références du modèle final" onHelp={() => explain('Comprendre ces références', <><p>{referenceExplanation(reference?.computed_on)}</p><p>Le taux prédit est la moyenne des probabilités. Ne pas le rapprocher directement du ratio Achat : il vient d’un autre calcul.</p><p>Le CA historique est la moyenne des montants préparés pour l’entraînement les jours d’achat, pas une prévision individuelle.</p></>)} />
              <div className="pd-rate-bars">{[['Prédit', reference?.purchase_probability_pct, 'pink'], ['Observé', reference?.actual_purchase_rate_pct, 'amber']].map(([label, value, color]) => <div className="pd-rate-row" key={label}><div><span><i className={'pd-dot pd-bg-' + color} />{label}</span><strong>{metric(value, 2, ' %')}</strong></div><div className="pd-rate-track" aria-hidden="true"><i className={'pd-bg-' + color} style={{ width: (rateMax > 0 && typeof value === 'number' ? Math.max(0, value) / rateMax * 100 : 0) + '%' }} /></div></div>)}<div className="pd-rate-axis"><span>0 %</span><span>{metric(rateMax, 2, ' %')}</span></div></div>
              <div className="pd-reference-ca"><span>CA moyen historique si achat</span><strong>{metric(reference?.avg_ca_if_buy, 2)} <small>TND</small></strong></div>
              <div className="pd-panel-foot pd-caution">{reference?.computed_on === 'recent_split_final_model' ? 'Période incluse dans le refit · pas un test indépendant' : reference?.computed_on === 'test_split' ? 'Segment de test déclaré' : 'Périmètre non renseigné'}</div>
            </section>}
            {show('training') && <section className="pd-panel pd-training">
              <PanelTitle title="Entraînement" subtitle="Données et contrôles du modèle final" onHelp={() => explain('Entraînement et cohérence', help.training)} />
              <div className="pd-training-count"><Icon name="layers" /><div><strong>{metric(finalModel?.rows, 0)}</strong><span>lignes d’entraînement</span></div></div>
              <dl><div><dt>Données jusqu’au</dt><dd>{recordedDate(finalModel?.data_cutoff)}</dd></div><div><dt>Refit sur 100 %</dt><dd>{finalModel?.refit_on_full_data === true ? 'Oui' : finalModel?.refit_on_full_data === false ? 'Non' : 'Non renseigné'}</dd></div><div><dt>Contrôles de cohérence</dt><dd className={finalModel?.consistency_passed === true ? 'pd-positive' : ''}>{finalModel?.consistency_passed === true ? 'Réussis' : finalModel?.consistency_passed === false ? 'Non réussis' : 'Non renseignés'}</dd></div></dl>
              <button type="button" className="pd-stability" onClick={() => explain('Stabilité du classement', help.training)}><span>Corrélation avant / après refit</span><strong>{metric(finalModel?.rank_correlation, 4)}</strong></button>
            </section>}
          </div>
          <footer className="pd-footer"><span>Source : évaluation enregistrée · Révision {data.revision}</span><button type="button" onClick={() => explain('Périmètre de l’évaluation', help.source)}>Périmètre & limites <Icon name="arrow" /></button></footer>
        </>}
      </div>
    </div>
    <HelpDialog information={information} onClose={() => setInformation(null)} />
  </section>
}
