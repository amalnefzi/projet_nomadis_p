// Traduit GET /api/tournees/next-best-visits/learning/status en une ligne lisible pour
// le Dashboard. Remplace l'ancien texte fixe "Mise a jour automatique quotidienne activee"
// qui ne refletait aucun etat reel.

const LAST_DECISION_LABELS = {
  successful: 'nouveau modele mis en production',
  current_retained: 'modele actuel conserve (le nouveau n etait pas meilleur)',
  insufficient_evidence: 'modele actuel conserve (pas assez de donnees pour comparer)',
  failed: 'echec, modele actuel conserve'
}

function formatDay(value) {
  if (!value) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return date.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

export function describeModelLearningStatus(status) {
  if (!status || typeof status !== 'object') {
    return { tone: 'unknown', text: 'Etat de l apprentissage indisponible' }
  }

  const fullRetrain = status.full_retrain || {}
  const parts = []

  if (fullRetrain.running) {
    parts.push('Reentrainement en cours')
  } else if (fullRetrain.interval_days) {
    const nextDue = formatDay(fullRetrain.next_due_at)
    parts.push(
      `Reentrainement auto tous les ${fullRetrain.interval_days} j` +
      (nextDue ? ` · prochain le ${nextDue}` : '')
    )
  }

  const latestPromotion = status.latest_promotion
  if (latestPromotion?.status && latestPromotion.action_type !== 'rollback') {
    const label = LAST_DECISION_LABELS[latestPromotion.status] || latestPromotion.status
    const day = formatDay(latestPromotion.created_at)
    parts.push(`dernier essai${day ? ` le ${day}` : ''} : ${label}`)
  } else if (latestPromotion?.action_type === 'rollback') {
    const day = formatDay(latestPromotion.created_at)
    parts.push(`retour au modele precedent${day ? ` le ${day}` : ''}`)
  }

  const tone = latestPromotion?.status === 'failed' ? 'warning' : 'ok'
  return {
    tone,
    text: parts.length ? parts.join(' · ') : 'Apprentissage actif'
  }
}
