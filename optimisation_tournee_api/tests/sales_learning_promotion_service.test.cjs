const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  DEFAULT_PROMOTION_MIN_EVAL_OBSERVATIONS,
  getSalesLearningStatus,
  promoteSalesLearningCandidate,
  rollbackSalesLearningModel,
  runScheduledFullRetrainIfDue,
  __testables
} = require('../sales_learning_candidate_service')

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}

function createArtifactsDir() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sales-learning-promote-artifacts-'))
  for (const fileName of [
    ...__testables.MODEL_ARTIFACT_FILES,
    ...__testables.FEATURE_ARTIFACT_FILES
  ]) {
    const targetPath = path.join(baseDir, fileName)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, `artifact:${fileName}:base`, 'utf8')
  }
  return baseDir
}

function createFeatureIdentity(seed = 'base') {
  return {
    state_key: 'active',
    status: 'ready',
    feature_schema_version: 'sha1:test-feature-schema-v1',
    feature_state_version: `sha1:test-feature-state-${seed}`,
    source_data_watermark: `sha1:test-watermark-${seed}`,
    source_max_date: '2026-08-11',
    features_version: `sha1:test-features-version-${seed}`
  }
}

const DEFAULT_FEATURE_IDENTITY = createFeatureIdentity()

function createCandidateArtifacts(baseDir, candidateVersion, overrides = {}) {
  const artifactDir = path.join(baseDir, 'candidate_models', candidateVersion)
  fs.mkdirSync(artifactDir, { recursive: true })
  const targets = {
    purchase_probability: overrides.purchase_probability ?? 'candidate:purchase',
    ca_if_buy: overrides.ca_if_buy ?? 'candidate:ca',
    quantity_if_buy: overrides.quantity_if_buy ?? 'candidate:quantity'
  }

  const fileMap = {
    purchase_probability: 'modele_nomadis_achat_candidate.pkl',
    ca_if_buy: 'modele_nomadis_ca_candidate.pkl',
    quantity_if_buy: 'modele_nomadis_qte_candidate.pkl'
  }

  const files = {}
  for (const [targetName, fileName] of Object.entries(fileMap)) {
    const targetPath = path.join(artifactDir, fileName)
    fs.writeFileSync(targetPath, String(targets[targetName]), 'utf8')
    files[targetName] = targetPath
  }

  const metadataPath = path.join(artifactDir, 'candidate_metadata.json')
  fs.writeFileSync(metadataPath, JSON.stringify({
    candidate_version: candidateVersion
  }, null, 2), 'utf8')
  files.metadata = metadataPath

  return {
    artifacts_dir: artifactDir,
    files
  }
}

function createCandidateRow({
  baseCurrentModelVersion,
  candidateVersion,
  featureSchemaVersion,
  status = 'candidate',
  comparisonStatus = 'success',
  recommendation = 'candidate_better',
  artifactManifest,
  purchaseComparableCount = 18,
  purchaseCurrent = { auc: 0.6, logloss: 0.52, bias: 0.01 },
  purchaseCandidate = { auc: 0.66, logloss: 0.41, bias: -0.01 },
  caComparableCount = 14,
  caCurrent = { mae: 18, rmse: 24, bias: 2.5, mape: 12.1 },
  caCandidate = { mae: 14, rmse: 20, bias: 1.4, mape: 9.3 },
  quantityComparableCount = 12,
  quantityCurrent = { mae: 3.2, rmse: 4.4, bias: 0.8, mape: 15.5 },
  quantityCandidate = { mae: 2.4, rmse: 3.5, bias: 0.4, mape: 11.2 },
  createdAt = '2026-08-10 12:00:00',
  updatedAt = '2026-08-10 12:00:00'
} = {}) {
  return {
    id: 1,
    candidate_version: candidateVersion,
    status,
    base_current_model_version: baseCurrentModelVersion,
    feature_schema_version: featureSchemaVersion,
    trained_at: '2026-08-10 11:00:00',
    training_data_cutoff: '2026-08-09',
    holdout_start_date: '2026-08-08',
    holdout_end_date: '2026-08-10',
    feedback_rows_available: 30,
    feedback_rows_used: 24,
    feedback_rows_holdout: 6,
    targets_retrained_json: JSON.stringify([
      'purchase_probability',
      'ca_if_buy',
      'quantity_if_buy'
    ]),
    metrics_json: JSON.stringify({
      current_model: {
        purchase_probability: {
          comparable_count: purchaseComparableCount,
          positive_count: 8,
          negative_count: 10,
          ...purchaseCurrent
        },
        ca_if_buy: {
          comparable_count: caComparableCount,
          mape_valid_count: caComparableCount,
          ...caCurrent
        },
        quantity_if_buy: {
          comparable_count: quantityComparableCount,
          ...quantityCurrent
        }
      },
      candidate_model: {
        purchase_probability: {
          comparable_count: purchaseComparableCount,
          positive_count: 8,
          negative_count: 10,
          ...purchaseCandidate
        },
        ca_if_buy: {
          comparable_count: caComparableCount,
          mape_valid_count: caComparableCount,
          ...caCandidate
        },
        quantity_if_buy: {
          comparable_count: quantityComparableCount,
          ...quantityCandidate
        }
      },
      delta: {}
    }),
    comparison_json: JSON.stringify({
      status: comparisonStatus,
      recommendation
    }),
    artifact_manifest_json: JSON.stringify(artifactManifest || null),
    error_message: null,
    created_at: createdAt,
    updated_at: updatedAt
  }
}

function createLearningQueryAsyncMock({ feedbackRows = [], candidateRows = [], promotionRows = [], dashboardRows = [], featureIdentity = createFeatureIdentity() } = {}) {
  const dashboardOutcomeRows = dashboardRows.map(clone)
  const feedbackState = feedbackRows.map(clone)
  const candidateState = candidateRows.map(clone)
  const promotionState = promotionRows.map(clone)
  const queries = []

  async function queryAsync(sql, params = []) {
    const normalizedSql = String(sql).replace(/\s+/g, ' ').trim()
    queries.push({ sql: normalizedSql, params: clone(params) })

    if (
      normalizedSql.startsWith('CREATE TABLE IF NOT EXISTS sales_v2_learning_candidates') ||
      normalizedSql.startsWith('CREATE TABLE IF NOT EXISTS sales_v2_learning_promotions') ||
      normalizedSql.startsWith('CREATE TABLE IF NOT EXISTS sales_v2_learning_cycle_state')
    ) {
      return []
    }

    if (normalizedSql.startsWith('SELECT state_key, status, active_feature_schema_version')) {
      return [{
        state_key: featureIdentity.state_key,
        status: featureIdentity.status,
        active_feature_schema_version: featureIdentity.feature_schema_version,
        active_feature_state_version: featureIdentity.feature_state_version,
        active_source_data_watermark: featureIdentity.source_data_watermark,
        active_source_max_date: featureIdentity.source_max_date
      }]
    }

    if (normalizedSql.startsWith('SELECT planned_visit_id') && normalizedSql.includes('FROM sales_v2_visit_feedback')) {
      return feedbackState.map(clone)
    }

    if (normalizedSql.startsWith('SELECT candidate_version') && normalizedSql.includes('WHERE candidate_version = ?')) {
      const row = candidateState.find(item => String(item.candidate_version) === String(params[0] || ''))
      return row ? [clone(row)] : []
    }

    if (normalizedSql.startsWith('SELECT tournee_code, client_code') && normalizedSql.includes('FROM dashboard_sales_visit_outcome')) {
      return dashboardOutcomeRows.map(clone)
    }
    if (normalizedSql.startsWith('SELECT MAX(created_at) AS latest_attempt_at FROM sales_v2_learning_candidates')) {
      const prefix = String(params[0] || '').replace(/%$/, '')
      const attempts = candidateState.filter(row => String(row.candidate_version || '').startsWith(prefix))
        .map(row => String(row.created_at || ''))
        .sort()
      return [{ latest_attempt_at: attempts.length ? attempts[attempts.length - 1] : null }]
    }
    if (normalizedSql.startsWith('SELECT candidate_version') && normalizedSql.includes('FROM sales_v2_learning_candidates')) {
      if (!candidateState.length) return []
      const latest = [...candidateState].sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))[0]
      return [clone(latest)]
    }

    if (normalizedSql.startsWith('UPDATE sales_v2_learning_candidates SET status = \'archived\'')) {
      for (const row of candidateState) {
        if (row.status === 'candidate') {
          row.status = 'archived'
        }
      }
      return []
    }

    if (normalizedSql.startsWith('UPDATE sales_v2_learning_candidates SET status = ?')) {
      const nextStatus = String(params[0] || '')
      const candidateVersion = String(params[1] || '')
      const row = candidateState.find(item => String(item.candidate_version) === candidateVersion)
      if (row) {
        row.status = nextStatus
        row.updated_at = '2026-08-10 13:00:00'
      }
      return []
    }

    if (normalizedSql.startsWith('DELETE FROM sales_v2_learning_candidates WHERE candidate_version = ?')) {
      const candidateVersion = String(params[0] || '')
      const remaining = candidateState.filter(row => String(row.candidate_version) !== candidateVersion)
      candidateState.length = 0
      candidateState.push(...remaining)
      return []
    }

    if (normalizedSql.startsWith('INSERT INTO sales_v2_learning_candidates')) {
      candidateState.push({
        id: candidateState.length + 1,
        candidate_version: params[0],
        status: params[1],
        base_current_model_version: params[2],
        feature_schema_version: params[3],
        trained_at: params[4],
        training_data_cutoff: params[5],
        holdout_start_date: params[6],
        holdout_end_date: params[7],
        feedback_rows_available: params[8],
        feedback_rows_used: params[9],
        feedback_rows_holdout: params[10],
        targets_retrained_json: params[11],
        metrics_json: params[12],
        comparison_json: params[13],
        artifact_manifest_json: params[14],
        error_message: params[15],
        created_at: '2026-08-10 12:30:00',
        updated_at: '2026-08-10 12:30:00'
      })
      return { insertId: candidateState.length }
    }

    if (normalizedSql.startsWith('INSERT INTO sales_v2_learning_promotions')) {
      promotionState.push({
        id: promotionState.length + 1,
        action_type: params[0],
        status: params[1],
        candidate_version: params[2],
        previous_model_version: params[3],
        resulting_model_version: params[4],
        rollback_target_version: params[5],
        feature_schema_version: params[6],
        policy_json: params[7],
        evaluation_json: params[8],
        artifact_manifest_json: params[9],
        decision_reason: params[10],
        error_message: params[11],
        created_at: `2026-08-10 14:00:0${promotionState.length + 1}`,
        updated_at: `2026-08-10 14:00:0${promotionState.length + 1}`
      })
      return { insertId: promotionState.length }
    }

    if (normalizedSql.startsWith('SELECT action_type') && normalizedSql.includes('FROM sales_v2_learning_promotions')) {
      if (!promotionState.length) return []
      const latest = [...promotionState].sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))[0]
      return [clone(latest)]
    }

    if (normalizedSql.startsWith('SELECT state_key') && normalizedSql.includes('FROM sales_v2_learning_cycle_state')) {
      return []
    }

    throw new Error(`Unhandled SQL in promotion test mock: ${normalizedSql}`)
  }

  return {
    queryAsync,
    queries,
    feedbackState,
    candidateState,
    promotionState
  }
}

test('better candidate promotes safely and preserves rollback archive', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const candidateVersion = 'candidate_better_one'
  const artifactManifest = createCandidateArtifacts(baseDir, candidateVersion)
  const { queryAsync, candidateState, promotionState } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest
      })
    ]
  })

  const reloadCalls = []
  const invalidationCalls = []
  const result = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    reloadPredictionService: async payload => {
      reloadCalls.push(clone(payload))
      return { status: 'success', ...payload }
    },
    fetchPredictionServiceStatus: async () => ({
      status: 'success',
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    }),
    invalidateModelDependentCaches: async payload => {
      invalidationCalls.push(clone(payload))
      return { status: 'cleared', ...payload }
    }
  })

  const promotedModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const archiveDirectory = __testables.buildModelArchiveDirectory(baseDir, currentModel.model_version)

  assert.equal(result.status, 'successful')
  assert.notEqual(promotedModel.model_version, currentModel.model_version)
  assert.equal(candidateState[0].status, 'promoted')
  assert.equal(promotionState.at(-1).status, 'successful')
  assert.equal(reloadCalls.length, 1)
  assert.equal(invalidationCalls.length, 1)
  assert.equal(invalidationCalls[0].action, 'promote')
  assert.ok(fs.existsSync(path.join(archiveDirectory, 'modele_nomadis_achat.pkl')))

  const status = await getSalesLearningStatus(queryAsync, { baseDir })
  assert.equal(status.latest_promotion.status, 'successful')
  assert.equal(status.latest_promotion.candidate_version, candidateVersion)
})

test('worse candidate keeps the current model and never reloads production', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const candidateVersion = 'candidate_worse_one'
  const artifactManifest = createCandidateArtifacts(baseDir, candidateVersion)
  const { queryAsync, promotionState } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest,
        purchaseCurrent: { auc: 0.7, logloss: 0.35, bias: 0.01 },
        purchaseCandidate: { auc: 0.62, logloss: 0.48, bias: 0.03 }
      })
    ]
  })

  let reloadCalled = false
  const result = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    reloadPredictionService: async () => {
      reloadCalled = true
      return { status: 'success' }
    },
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    })
  })

  assert.equal(result.status, 'current_retained')
  assert.equal(reloadCalled, false)
  assert.equal(__testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY).model_version, currentModel.model_version)
  assert.equal(promotionState.at(-1).status, 'current_retained')
})

test('insufficient evidence and incompatible schema both block promotion', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const candidateVersionA = 'candidate_low_evidence'
  const candidateVersionB = 'candidate_bad_schema'
  const artifactManifestA = createCandidateArtifacts(baseDir, candidateVersionA)
  const artifactManifestB = createCandidateArtifacts(baseDir, candidateVersionB, {
    purchase_probability: 'candidate:purchase:b'
  })
  const { queryAsync } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion: candidateVersionA,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest: artifactManifestA,
        purchaseComparableCount: DEFAULT_PROMOTION_MIN_EVAL_OBSERVATIONS - 1
      }),
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion: candidateVersionB,
        featureSchemaVersion: 'sha1:other-schema',
        artifactManifest: artifactManifestB,
        createdAt: '2026-08-10 13:00:00',
        updatedAt: '2026-08-10 13:00:00'
      })
    ]
  })

  const lowEvidence = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    candidateVersion: candidateVersionA,
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    })
  })
  const badSchema = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    candidateVersion: candidateVersionB,
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    })
  })

  assert.equal(lowEvidence.status, 'insufficient_evidence')
  assert.equal(badSchema.status, 'current_retained')
  assert.equal(__testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY).model_version, currentModel.model_version)
})

test('missing candidate artifact or failed reload never leaves production promoted', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const missingArtifactVersion = 'candidate_missing_artifact'
  const reloadFailVersion = 'candidate_reload_fails'
  const missingArtifactManifest = createCandidateArtifacts(baseDir, missingArtifactVersion)
  fs.rmSync(missingArtifactManifest.files.quantity_if_buy, { force: true })
  const reloadFailManifest = createCandidateArtifacts(baseDir, reloadFailVersion, {
    purchase_probability: 'candidate:reload-fail-purchase'
  })
  const { queryAsync, promotionState } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion: missingArtifactVersion,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest: missingArtifactManifest,
        createdAt: '2026-08-10 12:00:00',
        updatedAt: '2026-08-10 12:00:00'
      }),
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion: reloadFailVersion,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest: reloadFailManifest,
        createdAt: '2026-08-10 13:00:00',
        updatedAt: '2026-08-10 13:00:00'
      })
    ]
  })

  const missingResult = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    candidateVersion: missingArtifactVersion,
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    })
  })

  let reloadAttempt = 0
  const reloadFailureResult = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    candidateVersion: reloadFailVersion,
    reloadPredictionService: async () => {
      reloadAttempt += 1
      if (reloadAttempt === 1) {
        throw new Error('reload failed')
      }
      return { status: 'success' }
    },
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    })
  })

  assert.equal(missingResult.status, 'failed')
  assert.equal(reloadFailureResult.status, 'failed')
  assert.equal(reloadAttempt, 2)
  assert.equal(__testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY).model_version, currentModel.model_version)
  assert.equal(promotionState.at(-1).status, 'failed')
})

test('rollback restores the previous archived current version', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const candidateVersion = 'candidate_rollback_target'
  const artifactManifest = createCandidateArtifacts(baseDir, candidateVersion, {
    purchase_probability: 'candidate:rollback-purchase'
  })
  const { queryAsync } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest
      })
    ]
  })

  await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    reloadPredictionService: async payload => ({ status: 'success', ...payload }),
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    }),
    invalidateModelDependentCaches: async () => ({ status: 'cleared' })
  })

  const promotedModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  assert.notEqual(promotedModel.model_version, currentModel.model_version)

  const rollbackResult = await rollbackSalesLearningModel({
    queryAsync,
    baseDir,
    rollbackTargetVersion: currentModel.model_version,
    reloadPredictionService: async payload => ({ status: 'success', ...payload }),
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: currentModel.feature_schema_version
    }),
    invalidateModelDependentCaches: async () => ({ status: 'cleared' })
  })

  assert.equal(rollbackResult.status, 'successful')
  assert.equal(__testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY).model_version, currentModel.model_version)

  const status = await getSalesLearningStatus(queryAsync, { baseDir })
  assert.equal(status.latest_promotion.action_type, 'rollback')
  assert.equal(status.latest_promotion.status, 'successful')
})

// ---------------------------------------------------------------------------
// Retrain complet (train_auto.py) : meme porte de promotion que les candidats feedback.
// ---------------------------------------------------------------------------

function readArtifact(baseDir, fileName) {
  return fs.readFileSync(path.join(baseDir, fileName), 'utf8')
}

function writeStrategy(targetDir, marker, calibrationApplied = true) {
  fs.writeFileSync(path.join(targetDir, 'model_strategy.json'), JSON.stringify({
    strategy_version: 1,
    marker,
    purchase: { calibration: { applied: calibrationApplied, method: 'isotonic' } }
  }), 'utf8')
}

function buildFullRetrainMetrics({ candidateBetter = true } = {}) {
  const current = {
    purchase_probability: { comparable_count: 500, positive_count: 100, negative_count: 400, auc: 0.85, logloss: 0.4, bias: 0.01 },
    ca_if_buy: { comparable_count: 100, mae: 90, rmse: 140, bias: 5 },
    quantity_if_buy: { comparable_count: 100, mae: 20, rmse: 30, bias: 1 }
  }
  const candidate = candidateBetter
    ? {
        purchase_probability: { ...current.purchase_probability, auc: 0.87, logloss: 0.37 },
        ca_if_buy: { ...current.ca_if_buy, mae: 84, rmse: 131 },
        quantity_if_buy: { ...current.quantity_if_buy, mae: 18, rmse: 28 }
      }
    : {
        purchase_probability: { ...current.purchase_probability, auc: 0.8, logloss: 0.46 },
        ca_if_buy: { ...current.ca_if_buy, mae: 99, rmse: 150 },
        quantity_if_buy: { ...current.quantity_if_buy, mae: 23, rmse: 33 }
      }
  return { current, candidate }
}

function createFullRetrainRunner({ metrics = buildFullRetrainMetrics(), fail = false, calls = [] } = {}) {
  return async ({ baseDir, outputDir }) => {
    calls.push({ baseDir, outputDir })
    if (fail) {
      throw new Error('train_auto crashed')
    }
    fs.mkdirSync(outputDir, { recursive: true })
    for (const fileName of __testables.MODEL_ARTIFACT_FILES) {
      fs.writeFileSync(path.join(outputDir, fileName), `artifact:${fileName}:full-candidate`, 'utf8')
    }
    writeStrategy(outputDir, 'full-candidate')
    return {
      status: 'success',
      trained_at: '2026-09-25T10:00:00Z',
      training_data_cutoff: '2026-08-31',
      holdout_window: { start_date: '2026-09-01', end_date: '2026-09-24' },
      train_rows: 4000,
      test_rows: 1000,
      current_model: metrics.current,
      candidate_model: metrics.candidate
    }
  }
}

function flaskServingDisk(baseDir, currentModel) {
  return async () => ({
    ready: true,
    loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
    feature_schema_version: currentModel.feature_schema_version
  })
}

test('full retrain better than production replaces the whole bundle including model_strategy.json', async () => {
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production')
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync, candidateState, promotionState } = createLearningQueryAsyncMock()
  const runnerCalls = []
  const reloadCalls = []

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    trigger: 'manual',
    fullRetrainRunner: createFullRetrainRunner({ calls: runnerCalls }),
    reloadPredictionService: async payload => {
      reloadCalls.push(clone(payload))
      return { status: 'success' }
    },
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel),
    invalidateModelDependentCaches: async () => ({ status: 'cleared' })
  })

  assert.equal(result.status, 'successful')
  assert.equal(result.trigger, 'manual')
  assert.equal(reloadCalls.length, 1)
  // train_auto n'ecrit jamais directement en production.
  assert.notEqual(path.resolve(runnerCalls[0].outputDir), path.resolve(baseDir))
  assert.equal(readArtifact(baseDir, 'modele_nomadis_price.pkl'), 'artifact:modele_nomadis_price.pkl:full-candidate')
  assert.equal(readArtifact(baseDir, 'colonnes_ia.pkl'), 'artifact:colonnes_ia.pkl:full-candidate')
  assert.equal(JSON.parse(readArtifact(baseDir, 'model_strategy.json')).marker, 'full-candidate')
  // L'ancien bundle (strategie comprise) est archive pour le rollback.
  const archiveDirectory = __testables.buildModelArchiveDirectory(baseDir, currentModel.model_version)
  assert.equal(JSON.parse(readArtifact(archiveDirectory, 'model_strategy.json')).marker, 'production')
  assert.equal(fs.existsSync(runnerCalls[0].outputDir), false)
  assert.ok(candidateState.at(-1).candidate_version.startsWith('full:'))
  assert.equal(candidateState.at(-1).status, 'promoted')
  assert.equal(promotionState.at(-1).status, 'successful')
})

test('full retrain that moves the feature store to a new schema while training is still promoted', async () => {
  // Cas reel 2026-09-27 : store en schema v4 au debut (ecrit par un ancien Flask),
  // train_auto le passe en v5 pendant l'entrainement -> avant : feature_schema_mismatch.
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production')
  const featureIdentity = createFeatureIdentity('v4')
  featureIdentity.feature_schema_version = 'sha1:schema-v4'
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, featureIdentity)
  const { queryAsync, candidateState, promotionState } = createLearningQueryAsyncMock({ featureIdentity })
  const baseRunner = createFullRetrainRunner()

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: async params => {
      const raw = await baseRunner(params)
      featureIdentity.feature_schema_version = 'sha1:schema-v5'
      return { ...raw, feature_schema_version: 'sha1:schema-v5' }
    },
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: __testables.buildLoadedArtifactsSignature(baseDir),
      feature_schema_version: 'sha1:schema-v5'
    })
  })

  assert.equal(result.status, 'successful', JSON.stringify(result.evaluation || result.error))
  assert.equal(candidateState.at(-1).feature_schema_version, 'sha1:schema-v5')
  assert.equal(promotionState.at(-1).status, 'successful')
  assert.equal(readArtifact(baseDir, 'modele_nomadis_achat.pkl'), 'artifact:modele_nomadis_achat.pkl:full-candidate')
  assert.notEqual(currentModel.feature_schema_version, 'sha1:schema-v5')
})

test('full retrain on par with production (noise < 2%) is promoted: its gain is the fresher data', async () => {
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production')
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync, promotionState } = createLearningQueryAsyncMock()
  const current = buildFullRetrainMetrics().current
  const nearTie = {
    purchase_probability: { ...current.purchase_probability, auc: 0.848, logloss: 0.404 },
    ca_if_buy: { ...current.ca_if_buy, mae: 91, rmse: 141 },
    quantity_if_buy: { ...current.quantity_if_buy, mae: 20.2, rmse: 30.3 }
  }

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: createFullRetrainRunner({ metrics: { current, candidate: nearTie } }),
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  })

  assert.equal(result.status, 'successful', JSON.stringify(result.evaluation))
  assert.equal(promotionState.at(-1).status, 'successful')

  // La meme egalite serait refusee par la politique stricte des candidats feedback.
  const strict = __testables.evaluateCandidatePromotionEligibility({
    candidate: {
      status: 'candidate',
      comparison_status: 'success',
      base_current_model_version: 'v',
      feature_schema_version: 's',
      targets_retrained: ['purchase_probability', 'ca_if_buy', 'quantity_if_buy'],
      current_model: current,
      candidate_model: nearTie
    },
    currentModel: { model_version: 'v', feature_schema_version: 's' },
    policy: __testables.resolvePromotionPolicy()
  })
  assert.equal(strict.promotion_status, 'current_retained')
})

test('full retrain with too few new sales since the production cutoff keeps production', async () => {
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production')
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync, candidateState, promotionState } = createLearningQueryAsyncMock()
  const baseRunner = createFullRetrainRunner()
  let reloadCalled = false
  let outputDir = null

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: async params => {
      outputDir = params.outputDir
      const raw = await baseRunner(params)
      return {
        ...raw,
        current_model: null,
        candidate_model: null,
        comparison: {
          mode: 'after_production_cutoff',
          status: 'insufficient_data',
          production_data_cutoff: '2026-09-28',
          window_purchases: 12,
          min_purchases: 50
        }
      }
    },
    reloadPredictionService: async () => {
      reloadCalled = true
      return { status: 'success' }
    },
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  })

  assert.equal(result.status, 'insufficient_evidence')
  assert.match(result.message, /12 achats, minimum 50/)
  assert.equal(reloadCalled, false)
  assert.equal(readArtifact(baseDir, 'modele_nomadis_achat.pkl'), 'artifact:modele_nomadis_achat.pkl:base')
  assert.equal(candidateState.at(-1).status, 'rejected')
  assert.equal(promotionState.at(-1).decision_reason, 'not_enough_new_sales_since_production_cutoff')
  assert.equal(fs.existsSync(outputDir), false)
})

test('full retrain worse than production never touches production and records the decision', async () => {
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production')
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync, candidateState, promotionState } = createLearningQueryAsyncMock()
  const runnerCalls = []
  let reloadCalled = false

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: createFullRetrainRunner({
      metrics: buildFullRetrainMetrics({ candidateBetter: false }),
      calls: runnerCalls
    }),
    reloadPredictionService: async () => {
      reloadCalled = true
      return { status: 'success' }
    },
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  })

  assert.equal(result.status, 'current_retained')
  assert.equal(reloadCalled, false)
  assert.equal(readArtifact(baseDir, 'modele_nomadis_achat.pkl'), 'artifact:modele_nomadis_achat.pkl:base')
  assert.equal(JSON.parse(readArtifact(baseDir, 'model_strategy.json')).marker, 'production')
  assert.equal(__testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY).model_version, currentModel.model_version)
  assert.equal(fs.existsSync(runnerCalls[0].outputDir), false)
  assert.equal(candidateState.at(-1).status, 'rejected')
  assert.equal(promotionState.at(-1).status, 'current_retained')
  assert.equal(promotionState.at(-1).decision_reason, 'one_or_more_targets_not_improved')
})

test('full retrain crash keeps production and records a failed candidate', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync, candidateState } = createLearningQueryAsyncMock()

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: createFullRetrainRunner({ fail: true }),
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  })

  assert.equal(result.status, 'failed')
  assert.match(result.error, /train_auto crashed/)
  assert.equal(candidateState.at(-1).status, 'failed')
  assert.equal(__testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY).model_version, currentModel.model_version)
})

test('a huge training error (multi-MB SQL in the traceback) is stored truncated and the candidate dir is removed', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync, candidateState } = createLearningQueryAsyncMock()
  let outputDir = null
  const hugeError = `Traceback...\n[SQL: INSERT INTO nomadis_client_feature_store ${'x'.repeat(2 * 1024 * 1024)}]\nIntegrityError: Duplicate entry`

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: async params => {
      outputDir = params.outputDir
      fs.mkdirSync(outputDir, { recursive: true })
      fs.writeFileSync(path.join(outputDir, 'modele_nomadis_achat.pkl'), 'partial', 'utf8')
      throw new Error(hugeError)
    },
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  })

  const storedError = candidateState.at(-1).error_message
  assert.equal(result.status, 'failed')
  assert.equal(candidateState.at(-1).status, 'failed')
  assert.ok(storedError.length < 8200, `stored error length ${storedError.length}`)
  assert.match(storedError, /IntegrityError: Duplicate entry$/)
  assert.equal(fs.existsSync(outputDir), false)
})

test('promotion fails and restores production when Flask still serves the previous artifacts', async () => {
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production')
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const staleSignature = __testables.buildLoadedArtifactsSignature(baseDir)
  const { queryAsync, promotionState } = createLearningQueryAsyncMock()

  const result = await __testables.retrainAndPromoteFullModel({
    queryAsync,
    baseDir,
    fullRetrainRunner: createFullRetrainRunner(),
    reloadPredictionService: async () => ({ status: 'success' }),
    // Reload "reussi" mais Flask n'a pas recharge les nouveaux fichiers.
    fetchPredictionServiceStatus: async () => ({
      ready: true,
      loaded_artifacts_signature: staleSignature,
      feature_schema_version: currentModel.feature_schema_version
    })
  })

  assert.equal(result.status, 'failed')
  assert.match(result.error, /loaded artifacts/)
  assert.equal(readArtifact(baseDir, 'modele_nomadis_achat.pkl'), 'artifact:modele_nomadis_achat.pkl:base')
  assert.equal(JSON.parse(readArtifact(baseDir, 'model_strategy.json')).marker, 'production')
  assert.equal(promotionState.at(-1).status, 'failed')
})

test('feedback candidate promotion flags the new purchase model as not calibrated', async () => {
  const baseDir = createArtifactsDir()
  writeStrategy(baseDir, 'production', true)
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const candidateVersion = 'candidate_feedback_uncalibrated'
  const artifactManifest = createCandidateArtifacts(baseDir, candidateVersion)
  const { queryAsync } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion,
        featureSchemaVersion: currentModel.feature_schema_version,
        artifactManifest
      })
    ]
  })

  const result = await promoteSalesLearningCandidate({
    queryAsync,
    baseDir,
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  })

  const strategy = JSON.parse(readArtifact(baseDir, 'model_strategy.json'))
  assert.equal(result.status, 'successful')
  assert.equal(strategy.marker, 'production')
  assert.equal(strategy.purchase.calibration.applied, false)
})

test('scheduled full retrain only runs once the interval has elapsed since the last attempt', async () => {
  const baseDir = createArtifactsDir()
  const currentModel = __testables.buildCurrentModelMetadata(baseDir, DEFAULT_FEATURE_IDENTITY)
  const { queryAsync } = createLearningQueryAsyncMock({
    candidateRows: [
      createCandidateRow({
        baseCurrentModelVersion: currentModel.model_version,
        candidateVersion: 'full:previous-attempt',
        featureSchemaVersion: currentModel.feature_schema_version,
        status: 'rejected',
        createdAt: '2026-09-20T10:00:00.000Z',
        updatedAt: '2026-09-20T10:00:00.000Z'
      })
    ]
  })
  const runnerCalls = []
  const hooks = {
    queryAsync,
    baseDir,
    intervalDays: 7,
    fullRetrainRunner: createFullRetrainRunner({ calls: runnerCalls }),
    reloadPredictionService: async () => ({ status: 'success' }),
    fetchPredictionServiceStatus: flaskServingDisk(baseDir, currentModel)
  }

  const early = await runScheduledFullRetrainIfDue({ ...hooks, now: new Date('2026-09-25T10:00:00.000Z') })
  assert.equal(early.status, 'not_due')
  assert.equal(early.schedule.next_due_at, '2026-09-27T10:00:00.000Z')
  assert.equal(runnerCalls.length, 0)

  const due = await runScheduledFullRetrainIfDue({ ...hooks, now: new Date('2026-09-28T10:00:00.000Z') })
  assert.equal(due.status, 'ran')
  assert.equal(due.result.trigger, 'scheduled')
  assert.equal(runnerCalls.length, 1)
})

test('without any full retrain attempt the production artifacts date is the reference (no retrain at first boot)', async () => {
  const baseDir = createArtifactsDir()
  const { queryAsync } = createLearningQueryAsyncMock()
  const schedule = await __testables.resolveFullRetrainSchedule(queryAsync, { baseDir, intervalDays: 7 })
  assert.equal(schedule.last_attempt_at, null)
  assert.equal(schedule.due, false)
})

test('archive pruning keeps the most recent bundles and never removes protected versions', () => {
  const baseDir = createArtifactsDir()
  const archivesRoot = path.join(baseDir, 'model_archives')
  const versions = ['sha1:v1', 'sha1:v2', 'sha1:v3', 'sha1:v4', 'sha1:v5']
  versions.forEach((version, index) => {
    const directory = __testables.buildModelArchiveDirectory(baseDir, version)
    fs.mkdirSync(directory, { recursive: true })
    const time = new Date(Date.UTC(2026, 8, 1 + index))
    fs.utimesSync(directory, time, time)
  })

  const removed = __testables.pruneModelArchives(baseDir, { keep: 2, protectedVersions: ['sha1:v1'] })
  const remaining = fs.readdirSync(archivesRoot).map(name => decodeURIComponent(name)).sort()

  assert.deepEqual(remaining, ['sha1:v1', 'sha1:v4', 'sha1:v5'])
  assert.equal(removed.length, 2)
})
