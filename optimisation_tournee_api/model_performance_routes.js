const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { requireManager } = require('./auth_service')

const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null
const string = value => typeof value === 'string' ? value : null
const boolean = value => typeof value === 'boolean' ? value : null
const metrics = value => Object.fromEntries(['auc', 'accuracy', 'brier', 'mae', 'r2'].map(key => [key, number(value?.[key])]))

function performanceSnapshot(strategy, revision) {
  if (!strategy || Array.isArray(strategy) || typeof strategy !== 'object' ||
      !['purchase', 'targets', 'final_model', 'reference'].some(key => strategy[key] && typeof strategy[key] === 'object')) {
    throw new Error('Invalid strategy document')
  }
  return {
    revision,
    generated_at: string(strategy.generated_at),
    purchase: {
      metrics: metrics(strategy.purchase?.metrics),
      expected_to_actual_buyers_ratio: number(strategy.purchase?.calibration?.expected_to_actual_buyers_ratio)
    },
    targets: Object.fromEntries(['ca_if_buy', 'qte_if_buy', 'price_if_buy'].map(key => {
      const target = strategy.targets?.[key]
      return [key, {
        selected: ['model', 'baseline', 'constant'].includes(target?.selected) ? target.selected : null,
        reason: string(target?.reason),
        constant_value: number(target?.constant_value),
        model_metrics: metrics(target?.model_metrics),
        baseline_metrics: metrics(target?.baseline_metrics)
      }]
    })),
    final_model: {
      data_cutoff: string(strategy.final_model?.data_cutoff),
      validation_data_cutoff: string(strategy.final_model?.validation_data_cutoff),
      rows: number(strategy.final_model?.rows),
      refit_on_full_data: boolean(strategy.final_model?.refit_on_full_data),
      consistency_passed: boolean(strategy.final_model?.consistency?.passed),
      rank_correlation: number(strategy.final_model?.consistency?.checks?.rank_correlation?.value)
    },
    reference: {
      computed_on: string(strategy.reference?.computed_on),
      rows: number(strategy.reference?.rows),
      purchase_probability_pct: number(strategy.reference?.purchase_probability_pct),
      actual_purchase_rate_pct: number(strategy.reference?.actual_purchase_rate_pct),
      avg_ca_if_buy: number(strategy.reference?.avg_ca_if_buy)
    }
  }
}

function registerModelPerformanceRoutes(app, { strategyPath = path.join(__dirname, 'model_strategy.json') } = {}) {
  // Registered after the application's JWT middleware. Reads the recorded evaluation,
  // without retraining, database access or claiming that Flask loaded this revision.
  app.get('/api/ia/performance', requireManager, async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const raw = await fs.readFile(strategyPath, 'utf8')
      const revision = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12)
      return res.json(performanceSnapshot(JSON.parse(raw), revision))
    } catch (error) {
      return res.status(503).json({
        message: error.code === 'ENOENT'
          ? 'Aucune évaluation enregistrée. Le fichier de résultats est absent.'
          : 'Évaluation indisponible ou illisible. Réessayez après la mise à jour des résultats.'
      })
    }
  })
}

module.exports = { registerModelPerformanceRoutes, performanceSnapshot }
