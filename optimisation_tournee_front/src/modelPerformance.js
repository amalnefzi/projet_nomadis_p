export function metric(value, decimals = 2, suffix = '') {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Non renseigné'
  return `${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: decimals }).format(value)}${suffix}`
}

export function calibrationExplanation(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0) return 'Ratio non renseigné.'
  const difference = (ratio - 1) * 100
  if (Math.abs(difference) < 0.05) return 'Le nombre attendu de cas d’achat est proche du nombre observé sur cette évaluation.'
  return `La somme des probabilités estime ${metric(Math.abs(difference), 1, ' %')} de cas d’achat ${difference > 0 ? 'en plus' : 'en moins'} que le nombre observé sur cette évaluation.`
}

export function referenceExplanation(scope) {
  if (scope === 'recent_split_final_model') return 'Modèle final sur la période récente, incluse dans son réentraînement. Ces références ne constituent pas un test indépendant.'
  if (scope === 'test_split') return 'Références calculées sur le segment de test déclaré par l’entraînement.'
  return 'Périmètre de calcul non renseigné ou non reconnu ; ces valeurs ne prouvent pas une performance sur de nouvelles données.'
}

export function strategyExplanation(target) {
  if (!target?.selected) return 'Stratégie non renseignée.'
  if (target.selected === 'constant') {
    if (target.model_metrics?.r2 < 0 && target.baseline_metrics?.r2 < 0) {
      return 'Modèle et historique : R² négatifs. Le garde-fou retient une constante ; il ne garantit pas la meilleure MAE.'
    }
    return 'Constante retenue par la stratégie enregistrée. Ce choix ne garantit pas la meilleure MAE.'
  }
  if (target.selected === 'baseline') return 'Référence historique retenue par la stratégie enregistrée.'
  const model = target.model_metrics?.mae
  const baseline = target.baseline_metrics?.mae
  if (typeof model === 'number' && typeof baseline === 'number' && model <= baseline) return 'Erreur MAE du modèle inférieure ou égale à celle de la référence historique.'
  return 'Modèle retenu par la stratégie enregistrée. Consulter les erreurs disponibles.'
}

export function comparisonSeries(target, measure = 'mae') {
  const key = measure === 'r2' ? 'r2' : 'mae'
  const items = [
    { label: 'Modèle', tone: 'model', value: target?.model_metrics?.[key] },
    { label: 'Historique', tone: 'baseline', value: target?.baseline_metrics?.[key] }
  ].map(item => ({ ...item, value: typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null }))
  const values = items.filter(item => item.value !== null).map(item => item.value)
  const minimum = Math.min(0, ...values)
  const maximum = Math.max(key === 'r2' ? 1 : 0, ...values)
  const span = maximum - minimum || 1
  const zero = -minimum / span * 100
  return { minimum, maximum, zero, items: items.map(item => ({ ...item,
    start: item.value === null ? zero : (Math.min(0, item.value) - minimum) / span * 100,
    width: item.value === null ? 0 : Math.abs(item.value) / span * 100
  })) }
}

export function maeReduction(target) {
  const model = target?.model_metrics?.mae
  const baseline = target?.baseline_metrics?.mae
  if (![model, baseline].every(value => typeof value === 'number' && Number.isFinite(value)) || model < 0 || baseline <= 0) return null
  return (baseline - model) / baseline * 100
}
