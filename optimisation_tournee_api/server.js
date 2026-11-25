const { historicalSalesReport } = require('./historical_sales_service')
const { listTourPage } = require('./tourPagination')
const { createPlanDraftService, persistGeneratedDraft } = require('./plan_draft_service')
const { normalizeConsultationDates } = require('./tourConsultationDates')
const crypto = require('node:crypto')
const path = require('path')
const axios = require('axios')
const express = require('express')
const mysql = require('mysql2')
const cors = require('cors')
const fs = require('fs')
const { RecoveryOptimizerCache, loadRecoverySourceRevision } = require('./recovery_optimizer_cache')
const recoveryOptimizerCache = new RecoveryOptimizerCache()
const {
  computeAdjustedTargetMaxVisits,
  resolveCoverageSlotCapacity
} = require('./coverage_capacity_policy')
const {
  CoverageHistoryCache,
  DEFAULT_COVERAGE_HISTORY_WINDOW_DAYS,
  DEFAULT_DISK_CACHE_TTL_MS,
  buildCoverageHistoryCacheKey,
  computeSourceFingerprint,
  createCoverageHistoryCache,
  createCoverageHistoryCacheMetrics,
  hashCoverageClientIds,
  hashExactStringList,
  parseBooleanEnv,
  parsePositiveIntEnv,
  summarizeCacheDirectory,
  clearCacheDirectory
} = require('./coverage_history_cache')
const {
  buildCoverageNonCancelledDocumentSqlCondition,
  resolveCoveragePredictedCa
} = require('./coverage_predicted_ca')
const {
  buildActiveClientIndexes,
  dedupeClientRowsById,
  normalizeClientId,
  normalizeExactClientCode,
  normalizeHistoricalClientCode,
  resolveHistoricalClientMatch
} = require('./client_identity')
const {
  buildCoverageConstraintsDiagnosticResponse,
  loadCoverageConstraints,
  mergeCoverageCommercialConstraintEntries,
  resolveCoverageClientRestriction
} = require('./coverage_constraints_provider')
const {
  buildRecoveryPlanRowsFromProfiles,
  classifyRecoveryProfilesForPeriod,
  RECOVERY_SCORE_WEIGHTS,
  loadRecoveryProfiles,
  summarizeRecoveryHistoryCoverage
} = require('./coverage_recovery_profiles')
const { computeVisitUrgency, projectPortfolioRowToDate } = require('./client_portfolio_routes')
const {
  ALL_RECOVERY_OUTCOMES,
  OUTCOME_NOT_RECORDED,
  RECOVERY_TOUR_STATUSES,
  RECOVERY_VISIT_OUTCOMES,
  ensureRecoveryLifecycleTables,
  ensureRecoveryTourLifecycleRow,
  seedRecoveryVisitOutcomes,
  loadRecoveryTourLifecycle,
  loadRecoveryVisitOutcomes,
  startRecoveryTour,
  completeRecoveryTour,
  removeRecoveryTourClient,
  recordRecoveryVisitOutcome,
  loadRecoveryOutcomeAdjustments
} = require('./recovery_tour_lifecycle_service')
const {
  buildRecoveryPlanIntegrityReport,
  assertRecoveryTourValidationAllowed
} = require('./coverage_plan_integrity')
const {
  businessTodayIso,
  getPlanDateError
} = require('./dashboardDateGuard')
const {
  loadCoveragePurchasePredictionProfiles
} = require('./coverage_purchase_prediction_profiles')
const {
  buildCanonicalCoverageFunctionalSnapshot,
  computeStableObjectHash,
  computeCoverageFunctionalResultHash
} = require('./coverage_functional_hash')
const nextBestVisitService = require('./next_best_visit_service')
const { buildCadenceProfiles } = require('./client_cadence_intelligence')
const {
  clearNextBestVisitModelDependentCaches,
  generateNextBestVisitPlan,
  getNextBestVisitReadiness,
  ensureNextBestVisitProfilesReady
} = nextBestVisitService
const {
  buildPlannedVisitMetadata,
  buildValidatedTourComparison,
  fetchSalesVisitFeedbackRecords,
  getSalesVisitFeedbackMonitoring,
  getSalesVisitFeedbackMonitoringDetails,
  loadSalesVisitFeedbackRecordsByTourneeCode,
  replacePendingSalesVisitFeedbackForTournee,
  upsertSalesVisitFeedback
} = require('./sales_visit_feedback_service')
const {
  DEFAULT_AUTO_LEARNING_CHECK_INTERVAL_MS,
  DEFAULT_AUTO_LEARNING_STARTUP_DELAY_MS,
  DEFAULT_FULL_RETRAIN_INTERVAL_DAYS,
  ensureSalesLearningTables,
  startAutomaticSalesLearningCycle,
  startFullModelRetrain,
  runScheduledFullRetrainIfDue,
  getSalesLearningStatus,
  promoteSalesLearningCandidate,
  retrainSalesLearningCandidate,
  rollbackSalesLearningModel
} = require('./sales_learning_candidate_service')
const {
  isV2ValidationLabEnabled,
  registerNextBestVisitValidationLabRoutes
} = require('./next_best_visit_validation_lab_routes')
const {
  completeValidatedTour,
  listValidatedTourHeaders,
  loadValidatedTourHeaderByBusinessKey,
  loadValidatedTourHeaderByCode,
  markValidatedTourInProgress,
  replaceOrCreateValidatedTourHeader
} = require('./sales_v2_tour_lifecycle_service')
const {
  ensureDashboardSalesLifecycleTables,
  loadDashboardSalesTourLifecycle,
  ensureDashboardSalesTourLifecycleRow,
  seedDashboardSalesVisitOutcomes,
  loadDashboardSalesVisitOutcomes,
  loadDashboardSalesVisitOutcomeRow,
  startDashboardSalesTour,
  completeDashboardSalesTour,
  recordDashboardSalesVisitOutcome,
  buildDashboardSalesTourComparison
} = require('./dashboard_sales_tour_lifecycle_service')
const {
  computeSalesVisitScore,
  SALES_SCORE_VERSION
} = require('./sales_prediction_core')
const {
  isLikelyExpectedCa,
  isViablePurchaseProbability,
  loadPredictionReference
} = require('./prediction_reference')
const unifiedSalesTours = require('./sales_tour_lifecycle_service')
const {
  authenticateUser,
  signAppToken,
  isAuthorizedForCommercial,
  verifyJwt,
  requireManager
} = require('./auth_service')
require('dotenv').config()

const app = express()
// Express 5 defaults to the 'simple' query parser (Node's querystring), which does not
// understand bracket-array syntax (?foo[]=a&foo[]=b) and silently drops such params.
// axios serializes array params with brackets by default, so array query params
// (e.g. planned_visit_ids[]=...) used across the Sales V2 feedback routes need 'extended'.
app.set('query parser', 'extended')

// CORS allowlist: comma-separated origins in CORS_ORIGIN (e.g. "https://app.example.com,https://admin.example.com").
// Falls back to the local Vite dev server when unset, so `npm run dev` keeps working out of the box.
const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173']
const CORS_ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)
const corsOrigins = CORS_ALLOWED_ORIGINS.length > 0 ? CORS_ALLOWED_ORIGINS : DEFAULT_DEV_ORIGINS
app.use(cors({
  origin(origin, callback) {
    // No Origin header (curl, server-to-server, same-origin) — allow.
    // Disallowed origins get `false`, not an Error: cors() then just omits the
    // Access-Control-Allow-Origin header, which is what makes the browser block the
    // response client-side, instead of surfacing an ugly 500 from a thrown error.
    callback(null, !origin || corsOrigins.includes(origin))
  }
}))
app.use(express.json({ limit: '15mb' }))

// --- Health checks (liveness / readiness) for PM2, systemd, Docker et load balancers ---
const SERVICE_STARTED_AT = Date.now()
const AI_BASE_URL = process.env.AI_API_URL || 'http://127.0.0.1:5001'

app.get(['/health', '/healthz'], (req, res) => {
  res.json({
    status: 'ok',
    service: 'nomadis-api',
    uptime_s: Math.round((Date.now() - SERVICE_STARTED_AT) / 1000),
    pid: process.pid,
    timestamp: new Date().toISOString()
  })
})

app.get(['/health/ready', '/readyz'], async (req, res) => {
  const checks = {}
  let healthy = true

  try {
    await queryAsync('SELECT 1')
    checks.database = { status: 'ok', target: getDbTargetLabel() }
  } catch (error) {
    healthy = false
    checks.database = { status: 'error', target: getDbTargetLabel(), message: formatDbError(error) }
  }

  try {
    const aiResponse = await axios.get(`${AI_BASE_URL}/health`, { timeout: 2000 })
    checks.ai_api = { status: aiResponse.status === 200 ? 'ok' : 'degraded', url: AI_BASE_URL }
  } catch (error) {
    // L'API IA est une dependance souple: on la signale sans faire echouer la readiness.
    checks.ai_api = { status: 'unreachable', url: AI_BASE_URL, message: error.message }
  }

  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'unavailable',
    checks,
    timestamp: new Date().toISOString()
  })
})

// --- Authentification ---
// Route publique, enregistree AVANT le middleware verifyJwt ci-dessous : Express essaie
// les routes dans l'ordre de declaration, donc /api/auth/login n'est jamais intercepte
// par le middleware qui protege le reste de /api (pas besoin d'une liste d'exclusion).
app.post('/api/auth/login', async (req, res) => {
  try {
    const { login, password } = req.body || {}
    const user = await authenticateUser(queryAsync, login, password)
    if (!user) {
      return res.status(401).json({ status: 'error', message: 'Identifiants invalides.' })
    }
    res.json({
      status: 'ok',
      token: signAppToken(user),
      role: user.role,
      code: user.code,
      commercial_code: user.commercial_code
    })
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message })
  }
})

// Toute route /api/* declaree APRES ce middleware exige un JWT valide (req.user rempli).
// /health*, ci-dessus, et /api/auth/login restent ouverts.
app.use('/api', verifyJwt)

// Identite affichee dans l'interface (nom et photo de la fiche users de l'ERP).
app.get('/api/auth/me', async (req, res) => {
  try {
    const rows = await queryAsync(
      'SELECT code, nom, prenom, photo FROM users WHERE TRIM(code) = ? AND deleted_at IS NULL LIMIT 1',
      [String(req.user?.code || '').trim()]
    )
    const row = rows?.[0]
    const name = row ? [row.prenom, row.nom].map(part => String(part || '').trim()).filter(Boolean).join(' ') : ''
    const photo = String(row?.photo || '').trim()
    res.json({
      status: 'ok',
      code: req.user?.code || null,
      role: req.user?.role || null,
      name: name || null,
      photo: /^(https?:|data:image\/)/i.test(photo) ? photo : null
    })
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message })
  }
})

require('./model_performance_routes').registerModelPerformanceRoutes(app)

require('./insights_routes').registerInsightsRoutes(app, {
  query: (sql, params = []) => queryAsync(sql, params)
})

const stockInsights = require('./stock_insights_routes').registerStockInsightsRoutes(app, {
  query: (sql, params = []) => queryAsync(sql, params)
})
require('./data_quality_routes').registerDataQualityRoutes(app, {
  query: (sql, params = []) => queryAsync(sql, params)
})

const clientPortfolioService = require('./client_portfolio_routes').registerClientPortfolioRoutes(app, {
  query: (sql, params = []) => queryAsync(sql, params)
})

require('./nomadis_chat_routes').registerNomadisChatRoutes(app, {
  axios, aiBaseUrl: AI_BASE_URL, query: (...args) => queryAsync(...args)
})

const apiDir = __dirname
const SALES_V2_AUTO_LEARNING_ENABLED = parseBooleanEnv(
  process.env.SALES_V2_LEARNING_AUTO_ENABLED,
  true
)
const SALES_V2_AUTO_LEARNING_CHECK_INTERVAL_MS = parsePositiveIntEnv(
  process.env.SALES_V2_LEARNING_AUTO_CHECK_INTERVAL_MS,
  DEFAULT_AUTO_LEARNING_CHECK_INTERVAL_MS
)
const SALES_V2_AUTO_LEARNING_STARTUP_DELAY_MS = parsePositiveIntEnv(
  process.env.SALES_V2_LEARNING_AUTO_STARTUP_DELAY_MS,
  DEFAULT_AUTO_LEARNING_STARTUP_DELAY_MS
)
// Retrain complet periodique (train_auto.py -> candidat -> promotion si meilleur).
// Verifie a chaque tick du scheduler d'apprentissage, lance tous les N jours.
const SALES_FULL_RETRAIN_AUTO_ENABLED = parseBooleanEnv(
  process.env.SALES_FULL_RETRAIN_AUTO_ENABLED,
  true
)
// Mode "outillage" (scripts de backtest / diagnostics qui font `require('./server')`) :
// on cree bien les tables support mais on NE demarre PAS les schedulers en arriere-plan
// (setInterval d'apprentissage, rebuild de profils NBV) qui gardent l'event-loop vivant
// et empechent le script de se terminer.
const SERVER_TOOLS_MODE = parseBooleanEnv(process.env.SERVER_TOOLS_MODE, false)
const NEXT_BEST_VISIT_DISABLE_STARTUP_BACKGROUND_WORK = parseBooleanEnv(
  process.env.NEXT_BEST_VISIT_DISABLE_STARTUP_BACKGROUND_WORK,
  false
) || SERVER_TOOLS_MODE
const SHARED_DEPOT_ORIGIN = {
  latitude: Number(process.env.DEPOT_LATITUDE || 36.8065),
  longitude: Number(process.env.DEPOT_LONGITUDE || 10.1815),
  nom: process.env.DEPOT_NAME || 'Depot principal',
  adresse: process.env.DEPOT_ADDRESS || 'Point de depart commun'
}
const DEPOT_COORDS_BY_CODE = (() => {
  try {
    return JSON.parse(process.env.DEPOT_COORDS_BY_CODE || '{}')
  } catch (error) {
    console.warn('DEPOT_COORDS_BY_CODE invalide, fallback sur depot partage.')
    return {}
  }
})()

const parsedDbPort = Number.parseInt(process.env.DB_PORT || '3306', 10)
const parsedDbConnectionLimit = Number.parseInt(process.env.DB_CONNECTION_LIMIT || '10', 10)
const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: Number.isFinite(parsedDbPort) && parsedDbPort > 0 ? parsedDbPort : 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'dist_utic'
}
const DB_POOL_CONFIG = {
  ...DB_CONFIG,
  waitForConnections: true,
  connectionLimit: Number.isFinite(parsedDbConnectionLimit) && parsedDbConnectionLimit > 0 ? parsedDbConnectionLimit : 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
}

const dbPool = mysql.createPool(DB_POOL_CONFIG)
let dbBootstrapStarted = false
let dbBootstrapPromise = null
let salesLearningAutoSchedulerStarted = false
let dbConnectionAnnounced = false

function getDbTargetLabel() {
  return `${DB_CONFIG.host}:${DB_CONFIG.port}/${DB_CONFIG.database}`
}

function formatDbError(error) {
  if (!error) {
    return `Erreur SQL inconnue (${getDbTargetLabel()})`
  }

  if (error.code === 'ECONNREFUSED') {
    return `Connexion MySQL refusee vers ${getDbTargetLabel()}. Demarrez MySQL ou corrigez DB_HOST/DB_PORT.`
  }

  if (error.code === 'ER_ACCESS_DENIED_ERROR') {
    return `Acces MySQL refuse pour ${DB_CONFIG.user}@${DB_CONFIG.host}:${DB_CONFIG.port}. Verifiez DB_USER/DB_PASS.`
  }

  if (error.code === 'ER_BAD_DB_ERROR') {
    return `Base MySQL introuvable (${DB_CONFIG.database}) sur ${DB_CONFIG.host}:${DB_CONFIG.port}. Verifiez DB_NAME.`
  }

  return error.message || String(error)
}

function toDbError(error) {
  const dbError = error instanceof Error ? error : new Error(String(error || 'Erreur SQL inconnue'))
  dbError.message = formatDbError(error)
  if (error?.code) {
    dbError.code = error.code
  }
  return dbError
}

function announceDbConnection() {
  if (dbConnectionAnnounced) {
    return
  }

  dbConnectionAnnounced = true
  console.log(`Connecte a la base de donnees ${DB_CONFIG.database} (${DB_CONFIG.host}:${DB_CONFIG.port}) !`)
  console.log('Le reentrainement automatique est desactive dans server.js. Utilisez le scheduler systeme.')
}

function attachDbErrorHandler(connection) {
  if (!connection || connection.__nomadisErrorHandlerAttached) {
    return
  }

  connection.__nomadisErrorHandlerAttached = true
  connection.on('error', error => {
    console.error('Erreur SQL runtime:', formatDbError(error))
  })
}

function getPoolConnection() {
  return new Promise((resolve, reject) => {
    dbPool.getConnection((err, connection) => {
      if (err) {
        reject(toDbError(err))
        return
      }

      attachDbErrorHandler(connection)
      announceDbConnection()
      resolve(connection)
    })
  })
}

function triggerDbBootstrap() {
  announceDbConnection()

  if (dbBootstrapStarted || dbBootstrapPromise) {
    return
  }

  dbBootstrapStarted = true
  dbBootstrapPromise = Promise.all([
    ensureMovementSupportTables(),
    ensureCoverageSupportTables(),
    ensurePredictionLoggingTables(),
    ensurePredictionFeedbackTables(),
    ensureSalesLearningTables(queryAsync)
  ])
    .catch(error => {
      console.error('Initialisation tables support impossible:', error.message)
    })
    .finally(() => {
      dbBootstrapPromise = null
    })

  if (!NEXT_BEST_VISIT_DISABLE_STARTUP_BACKGROUND_WORK) {
    ensureNextBestVisitProfilesReady({
      queryAsync,
      withTransaction,
      querySalesHistoryRowsForClients: nextBestVisitService.__testables.querySalesHistoryRowsForClients,
      normalizeSalesHistoryRowsForClients: nextBestVisitService.__testables.normalizeSalesHistoryRowsForClients,
      queryVisitHistoryRowsForClients: nextBestVisitService.__testables.queryVisitHistoryRowsForClients,
      normalizeVisitHistoryRowsForClients: nextBestVisitService.__testables.normalizeVisitHistoryRowsForClients,
      planningStartDate: formatLocalDate(new Date()),
      autoTriggerRebuild: true,
      logger: console
    })
      .then(result => {
        const readinessStatus = String(result?.status || 'missing')
        if (readinessStatus === 'ready') {
          console.log('Next Best Visit profiles already ready; startup rebuild skipped.')
          return
        }
        if (readinessStatus === 'building') {
          console.log('Next Best Visit profile rebuild started in background at startup.')
          return
        }
        if (readinessStatus === 'failed') {
          console.warn(`Next Best Visit startup readiness failed: ${result?.snapshotState?.latest_error_message || 'unknown_error'}`)
          return
        }
        console.log(`Next Best Visit startup readiness status: ${readinessStatus}`)
      })
      .catch(error => {
        console.error('Next Best Visit startup readiness trigger failed:', error.message || String(error))
      })
  }

  if (!SERVER_TOOLS_MODE) {
    startSalesLearningAutomaticCycleScheduler()
  }
}

function probeDbConnection() {
  return getPoolConnection()
    .then(connection => {
      connection.release()
      triggerDbBootstrap()
    })
    .catch(error => {
      if (error?.code === 'ECONNREFUSED' || error?.code === 'ER_ACCESS_DENIED_ERROR' || error?.code === 'ER_BAD_DB_ERROR') {
        console.error('Erreur SQL de connexion:', error.message)
      } else {
        console.error('Erreur SQL de connexion:', formatDbError(error))
      }
    })
}

function queryDb(sql, params, callback, connection = null) {
  const queryParams = typeof params === 'function' ? [] : params
  const queryCallback = typeof params === 'function' ? params : callback
  const executor = connection || dbPool

  if (connection) {
    attachDbErrorHandler(connection)
  }

  executor.query(sql, queryParams, (err, rows) => {
    if (err) {
      queryCallback(toDbError(err))
      return
    }

    triggerDbBootstrap()
    queryCallback(null, rows)
  })
}

function beginTransactionAsync(connection) {
  return new Promise((resolve, reject) => {
    connection.beginTransaction(err => {
      if (err) {
        reject(toDbError(err))
        return
      }

      resolve()
    })
  })
}

function commitAsync(connection) {
  return new Promise((resolve, reject) => {
    connection.commit(err => {
      if (err) {
        reject(toDbError(err))
        return
      }

      resolve()
    })
  })
}

function rollbackAsync(connection) {
  return new Promise((resolve, reject) => {
    connection.rollback(err => {
      if (err) {
        reject(toDbError(err))
        return
      }

      resolve()
    })
  })
}

async function withTransaction(handler, { logPrefix = 'SQL' } = {}) {
  const connection = await getPoolConnection()
  let transactionStarted = false

  try {
    await beginTransactionAsync(connection)
    transactionStarted = true

    const result = await handler(connection)
    await commitAsync(connection)
    return result
  } catch (error) {
    if (transactionStarted) {
      try {
        await rollbackAsync(connection)
      } catch (rollbackError) {
        console.error(`[${logPrefix}] Rollback impossible:`, rollbackError.message)
      }
    }

    throw error
  } finally {
    connection.release()
  }
}

probeDbConnection()

const COMMERCIAL_OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000
const AI_PREDICTION_CACHE_TTL_MS = 3 * 60 * 1000
const COVERAGE_DATA_VERSION = String(process.env.COVERAGE_DATA_VERSION || '1').trim() || '1'
function isCoveragePerfDebugEnabled() {
  return parseBooleanEnv(process.env.COVERAGE_PERF_DEBUG, false)
}
const COVERAGE_AI_CONCURRENCY = Math.max(1, parsePositiveIntEnv(process.env.COVERAGE_AI_CONCURRENCY, 2))
const COVERAGE_HISTORY_DISK_CACHE_ENABLED = parseBooleanEnv(process.env.COVERAGE_HISTORY_DISK_CACHE_ENABLED, false)
const COVERAGE_HISTORY_DISK_CACHE_TTL_MS = parsePositiveIntEnv(
  process.env.COVERAGE_HISTORY_DISK_CACHE_TTL_MS,
  DEFAULT_DISK_CACHE_TTL_MS
)
const COVERAGE_HISTORY_DISK_CACHE_DIR = path.resolve(
  apiDir,
  process.env.COVERAGE_HISTORY_DISK_CACHE_DIR || '.cache/coverage-history'
)
const COVERAGE_PURCHASE_CACHE_DIR = path.resolve(
  apiDir,
  process.env.COVERAGE_PURCHASE_CACHE_DIR || '.cache/coverage-purchase-predictions'
)
const COVERAGE_PURCHASE_CACHE_ENABLED = parseBooleanEnv(process.env.COVERAGE_PURCHASE_CACHE_ENABLED, false)
const COVERAGE_PURCHASE_CACHE_TTL_MS = parsePositiveIntEnv(
  process.env.COVERAGE_PURCHASE_CACHE_TTL_MS,
  DEFAULT_DISK_CACHE_TTL_MS
)
const COVERAGE_HISTORY_SCHEMA_VERSION = 'coverage_history_cache_v2'
const COVERAGE_PURCHASE_SCHEMA_VERSION = 'coverage_purchase_cache_v1'
const COVERAGE_CAPACITY_MODE_VALIDATED_VISIT = 'validated_visit_capacity'
const COVERAGE_CAPACITY_MODE_SALES_PROXY = 'sales_activity_proxy'
const COVERAGE_CAPACITY_MODE_CONFIGURED_HARD = 'configured_hard_capacity'
const COVERAGE_CAPACITY_MODE_UNKNOWN = 'unknown'
const COVERAGE_PLANNING_MODE_RECOVERY = 'recovery_coverage'
const COVERAGE_PLANNING_MODE_SALES = 'sales_coverage'
const DEFAULT_COVERAGE_WINDOW_DAYS = 14
const DEFAULT_DAILY_MAX_MODE = 'flexible'
const DAILY_MAX_MODE_STRICT = 'strict'
const DAILY_MAX_MODE_FLEXIBLE = 'flexible'
const COVERAGE_VALIDATED_VISIT_MIN_ACTIVE_DAYS = Math.max(
  1,
  Number.parseInt(process.env.COVERAGE_VALIDATED_VISIT_MIN_ACTIVE_DAYS || '20', 10) || 20
)
let commercialOptionsCache = {
  data: null,
  expiresAt: 0,
  pending: null
}
const aiPredictionRequestCache = new Map()
const COVERAGE_HISTORY_CODE_VERSION = computeSourceFingerprint(
  [
    path.join(apiDir, 'server.js'),
    path.join(apiDir, 'coverage_history_cache.js'),
    path.join(apiDir, 'client_identity.js'),
    path.join(apiDir, 'coverage_predicted_ca.js')
  ],
  [
    'client_history_sql_v3',
    'sales_profiles_sql_v2',
    'validated_visit_profiles_sql_v2'
  ]
)
const COVERAGE_PURCHASE_CODE_VERSION = computeSourceFingerprint(
  [
    path.join(apiDir, 'server.js'),
    path.join(apiDir, 'coverage_history_cache.js'),
    path.join(apiDir, 'coverage_purchase_prediction_profiles.js')
  ],
  [
    'coverage_purchase_cache_v1',
    'fetchLoggedAiPredictions',
    'computePriorityScore-v2-deterministic'
  ]
)
const COVERAGE_HISTORY_WINDOW_DAYS = DEFAULT_COVERAGE_HISTORY_WINDOW_DAYS
const COVERAGE_HISTORY_METRICS_WINDOW_DAYS = 365
const COVERAGE_DOC_TYPES = Object.freeze(['facture', 'bl', 'blf'])
const COVERAGE_HISTORY_FILTERS_SALES_PROFILES = Object.freeze({
  source: 'sales_capacity_profiles',
  deleted_at_null: true,
  doc_types: [...COVERAGE_DOC_TYPES],
  exclude_annule: '1'
})
const COVERAGE_HISTORY_FILTERS_VALIDATED_VISITS = Object.freeze({
  source: 'validated_visit_capacity_profiles',
  validation_status: 'validated'
})
const COVERAGE_HISTORY_FILTERS_CLIENT_HISTORY = Object.freeze({
  document_history: {
    deleted_at_null: true,
    doc_types: [...COVERAGE_DOC_TYPES]
  },
  visit_history: {
    validation_status: 'validated'
  },
  history_metrics_window_days: COVERAGE_HISTORY_METRICS_WINDOW_DAYS,
  history_metrics_exclude_annule: true
})
const coverageHistoryCache = createCoverageHistoryCache({
  ttlMs: COVERAGE_HISTORY_DISK_CACHE_ENABLED
    ? COVERAGE_HISTORY_DISK_CACHE_TTL_MS
    : undefined,
  diskEnabled: COVERAGE_HISTORY_DISK_CACHE_ENABLED,
  diskDir: COVERAGE_HISTORY_DISK_CACHE_DIR,
  logger: event => {
    const parts = [
      `[COVERAGE_HISTORY_CACHE] type=${String(event?.type || '').trim() || 'unknown'}`,
      `status=${String(event?.status || '').trim() || 'unknown'}`
    ]

    if (String(event?.key || '').trim()) {
      parts.push(`key=${String(event.key).trim()}`)
    }
    if (Number.isFinite(Number(event?.ageMs)) && Number(event.ageMs) >= 0) {
      parts.push(`age_ms=${Math.round(Number(event.ageMs))}`)
    }
    if (Number.isFinite(Number(event?.buildMs)) && Number(event.buildMs) >= 0) {
      parts.push(`build_ms=${Math.round(Number(event.buildMs))}`)
    }

    console.log(parts.join(' '))
  }
})
const coveragePurchasePredictionCache = new CoverageHistoryCache({
  ttlMs: COVERAGE_PURCHASE_CACHE_TTL_MS,
  maxEntries: 64,
  disabled: !COVERAGE_PURCHASE_CACHE_ENABLED,
  diskEnabled: COVERAGE_PURCHASE_CACHE_ENABLED,
  diskDir: COVERAGE_PURCHASE_CACHE_DIR,
  logger: event => {
    const parts = [
      `[COVERAGE_PURCHASE_CACHE] type=${String(event?.type || '').trim() || 'unknown'}`,
      `status=${String(event?.status || '').trim() || 'unknown'}`
    ]

    if (String(event?.key || '').trim()) {
      parts.push(`key=${String(event.key).trim()}`)
    }
    if (Number.isFinite(Number(event?.ageMs)) && Number(event.ageMs) >= 0) {
      parts.push(`age_ms=${Math.round(Number(event.ageMs))}`)
    }
    if (Number.isFinite(Number(event?.buildMs)) && Number(event.buildMs) >= 0) {
      parts.push(`build_ms=${Math.round(Number(event.buildMs))}`)
    }

    console.log(parts.join(' '))
  }
})

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return clamp(parsed, min, max)
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`
  }

  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }

  return JSON.stringify(value)
}

function createCoveragePerfTracker(requestId = crypto.randomUUID()) {
  const stages = []

  function logStage(stage, durationMs) {
    console.log(
      `[COVERAGE_PERF] request_id=${requestId} stage=${String(stage || 'unknown').trim() || 'unknown'} duration_ms=${Math.round(Number(durationMs || 0))}`
    )
  }

  return {
    requestId,
    stages,
    mark(stage, startedAt) {
      const durationMs = Date.now() - startedAt
      stages.push({
        stage,
        duration_ms: Math.max(0, Math.round(durationMs))
      })
      logStage(stage, durationMs)
      return durationMs
    },
    async time(stage, handler) {
      const startedAt = Date.now()
      try {
        return await handler()
      } finally {
        this.mark(stage, startedAt)
      }
    },
    merge(performanceEntries = []) {
      ;(Array.isArray(performanceEntries) ? performanceEntries : []).forEach(entry => {
        if (!entry || !entry.stage) return
        stages.push({
          stage: String(entry.stage),
          duration_ms: Math.max(0, Math.round(Number(entry.duration_ms || 0)))
        })
        logStage(entry.stage, entry.duration_ms)
      })
    },
    toMeta() {
      return {
        request_id: requestId,
        stages: stages.map(entry => ({
          stage: entry.stage,
          duration_ms: entry.duration_ms
        }))
      }
    }
  }
}

async function runCoveragePerfStage(perfTracker, stage, handler) {
  if (!perfTracker || typeof perfTracker.time !== 'function') {
    return handler()
  }

  return perfTracker.time(stage, handler)
}

function buildPredictionRequestCacheKey(requestPayload = {}) {
  if (!requestPayload || typeof requestPayload !== 'object') return ''

  const normalizedPayload = { ...requestPayload }
  if (Array.isArray(normalizedPayload.commercials)) {
    normalizedPayload.commercials = normalizedPayload.commercials
      .map(value => String(value || '').trim())
      .filter(Boolean)
      .sort()
  }

  return stableStringify(normalizedPayload)
}

function buildCoveragePurchaseCacheKey({ requestPayload = {}, cacheContext = {} } = {}) {
  return buildCoverageHistoryCacheKey({
    name: 'coveragePurchasePredictions',
    predictionDate: requestPayload?.date,
    activeClientIds: cacheContext?.activeClientIds || [],
    exactClientCodes: cacheContext?.exactClientCodes || [],
    database: DB_CONFIG.database,
    logicalSchemaVersion: COVERAGE_PURCHASE_SCHEMA_VERSION,
    sqlVersion: 'dashboard_predict_payload_v1',
    codeVersion: COVERAGE_PURCHASE_CODE_VERSION,
    dataVersion: COVERAGE_DATA_VERSION,
    predictionParams: requestPayload,
    modelVersion: String(cacheContext?.modelVersion || process.env.AI_MODEL_VERSION || 'unknown').trim(),
    datasetCutoff: String(cacheContext?.datasetCutoff || process.env.AI_DATASET_CUTOFF || '').trim(),
    scoreVersion: String(cacheContext?.scoreVersion || process.env.AI_SCORE_VERSION || 'computePriorityScore-v2-deterministic').trim(),
    extraContext: {
      request_context: cacheContext?.requestContext || {}
    }
  })
}

function resolveCoveragePlanningMode(rawValue) {
  return String(rawValue || '').trim().toLowerCase() === COVERAGE_PLANNING_MODE_SALES
    ? COVERAGE_PLANNING_MODE_SALES
    : COVERAGE_PLANNING_MODE_RECOVERY
}

function isSalesCoveragePlanningMode(rawValue) {
  return resolveCoveragePlanningMode(rawValue) === COVERAGE_PLANNING_MODE_SALES
}

function normalizeCoverageWindowDays(rawValue) {
  return Math.max(
    1,
    Math.min(180, Number.parseInt(rawValue, 10) || DEFAULT_COVERAGE_WINDOW_DAYS)
  )
}

function normalizeDailyMaxMode(rawValue) {
  return String(rawValue || '').trim().toLowerCase() === DAILY_MAX_MODE_STRICT
    ? DAILY_MAX_MODE_STRICT
    : DAILY_MAX_MODE_FLEXIBLE
}

function pruneExpiredPredictionCache(now = Date.now()) {
  for (const [cacheKey, entry] of aiPredictionRequestCache.entries()) {
    if (!entry) {
      aiPredictionRequestCache.delete(cacheKey)
      continue
    }

    if (!entry.pending && Number(entry.expiresAt || 0) <= now) {
      aiPredictionRequestCache.delete(cacheKey)
    }
  }
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = deg => (deg * Math.PI) / 180
  const R = 6371
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  return R * c
}

function hasValidClientGps(client) {
  const lat = Number(client?.latitude)
  const lon = Number(client?.longitude)
  if (client?.latitude == null || client?.longitude == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return false
  // -1/-1 et 0/0 sont des valeurs de remplissage laissees par l'ERP source (pas de vraie
  // position) : les traiter comme "valides" fausserait le centre de gravite et les
  // distances calculees pour TOUS les clients (cf. buildDistanceMap).
  if (lat === -1 || lon === -1) return false
  if (lat === 0 && lon === 0) return false
  return true
}

function buildDistanceMap(clients) {
  const geoClients = clients.filter(hasValidClientGps)
  if (!geoClients.length) {
    return { distanceMap: new Map(), maxDistance: 0 }
  }

  const centerLat = geoClients.reduce((sum, c) => sum + Number(c.latitude), 0) / geoClients.length
  const centerLon = geoClients.reduce((sum, c) => sum + Number(c.longitude), 0) / geoClients.length

  const distanceMap = new Map()
  let maxDistance = 0

  geoClients.forEach(c => {
    const dist = haversineKm(centerLat, centerLon, Number(c.latitude), Number(c.longitude))
    distanceMap.set(String(c.nbr_client), dist)
    if (dist > maxDistance) maxDistance = dist
  })

  return { distanceMap, maxDistance }
}

// Score de priorite de vente, 0-100, DETERMINISTE : paliers fixes en TND, jamais
// normalise sur le max de la population affichee (le meme client garde le meme score
// quels que soient les autres clients du plan). La distance ne rentre PAS dans le
// score : elle sert uniquement au calcul de l'itineraire.
// Composantes : CA attendu (58%) + signal d'achat historique (42%).
// Les parametres maxChiffre / maxDistanceKm sont conserves pour la compat d'appel mais
// ne sont plus utilises.
const SALES_SCORE_WEIGHTS = Object.freeze({ expected_ca: 0.58, purchase_signal: 0.42 })
// CA attendu (Vn_predit = CA_si_achat x proba) en TND -> sous-score 0..1.
const SALES_EXPECTED_CA_THRESHOLDS = Object.freeze([
  [0, 0], [20, 0.15], [60, 0.35], [150, 0.6], [400, 0.85], [1000, 1]
])
function computePriorityScore(chiffrePredit, maxChiffre, probAchat, habitScore, recencyScore, distanceKm, maxDistanceKm) { // eslint-disable-line no-unused-vars
  const caScore = interpolateThresholds(
    Math.max(0, Number(chiffrePredit) || 0),
    SALES_EXPECTED_CA_THRESHOLDS
  )
  const purchaseSignal = clamp(
    (((probAchat || 0) * 0.75) + ((habitScore || 0) * 0.15) + ((recencyScore || 0) * 0.10)) / 100,
    0,
    1
  )
  const scoreNorm =
    (SALES_SCORE_WEIGHTS.expected_ca * caScore) +
    (SALES_SCORE_WEIGHTS.purchase_signal * purchaseSignal)
  return roundScore(clamp(scoreNorm * 100, 0, 100))
}

// Interpolation lineaire sur une table de paliers [[x0,y0],...] triee par x.
function interpolateThresholds(value, thresholds) {
  const numeric = Number(value)
  const points = Array.isArray(thresholds) ? thresholds : []
  if (points.length === 0) return 0
  if (!Number.isFinite(numeric) || numeric <= points[0][0]) return points[0][1]
  const last = points[points.length - 1]
  if (numeric >= last[0]) return last[1]
  for (let index = 1; index < points.length; index += 1) {
    const [prevX, prevY] = points[index - 1]
    const [currX, currY] = points[index]
    if (numeric <= currX) {
      const span = currX - prevX
      const ratio = span > 0 ? (numeric - prevX) / span : 0
      return prevY + (ratio * (currY - prevY))
    }
  }
  return last[1]
}

// Le score de recouvrement est desormais deterministe (seuils fixes, sans distance ni
// normalisation sur la population) et centralise dans ./coverage_recovery_profiles.
// computeSmartRecoveryScore est importe ci-dessus ; les anciennes fonctions relatives a
// la population (computeRecoveryScore / computeSmartRecoveryScore local) sont supprimees.

function roundScore(value) {
  return Math.round(value * 10) / 10
}

// Classe un client vis-a-vis d'UNE date cible donnee (pas d'horizon multi-jours), a partir
// de son profil de cadence (client_cadence_intelligence.buildCadenceProfile) : le dashboard
// vente ne doit montrer que les clients REELLEMENT dus ce jour-la (due_now / overdue), plus
// les clients jamais achetes (exploration_needed) qu'on ne veut pas cacher indefiniment --
// pas "tous les clients viables si on les visitait aujourd'hui" independamment de leur
// rythme d'achat reel (c'est ce que faisait le dashboard avant, ce qui le rendait
// incoherent avec le plan de tournee, qui LUI respecte deja la cadence).
function resolveSalesCadenceDueStatus(profile = {}, targetDateIso) {
  const purchaseCount = Number(profile.purchase_count || profile.history_depth || 0)
  if (!purchaseCount) return 'exploration_needed'

  const nextDueDate = profile.next_purchase_date_estimate || null
  if (nextDueDate) {
    if (nextDueDate === targetDateIso) return 'due_now'
    if (nextDueDate < targetDateIso) return 'overdue'
  }

  const lastPurchaseDate = profile.last_purchase_date || null
  const recommendedIntervalDays = Number(profile.recommended_visit_interval_days)
  if (lastPurchaseDate && Number.isFinite(recommendedIntervalDays)) {
    const dueByAge = addDaysIso(lastPurchaseDate, recommendedIntervalDays)
    if (dueByAge && dueByAge <= targetDateIso) return 'overdue'
  }

  return 'not_due'
}

function addDaysIso(dateIso, days) {
  const parsed = new Date(`${String(dateIso).slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return null
  parsed.setUTCDate(parsed.getUTCDate() + Math.round(Number(days) || 0))
  return parsed.toISOString().slice(0, 10)
}

const SALES_CADENCE_DUE_STATUSES = new Set(['due_now', 'overdue', 'exploration_needed'])

// Filtre une liste de clients (lignes SQL {client_id, nbr_client, ...}) aux seuls clients
// dus a targetDateIso, en calculant leur profil de cadence a partir de l'historique reel.
// Ne modifie jamais le tableau passe : retourne un nouveau tableau. best-effort : si
// l'historique ne peut pas etre charge, on ne filtre rien (fail-open, jamais fail-closed
// sur une fonctionnalite qui pourrait sinon cacher tous les clients).
async function filterClientsByCadenceDueStatus({ clients = [], targetDateIso, sourceContext = '' } = {}) {
  if (!Array.isArray(clients) || clients.length === 0) return clients
  try {
    const [salesHistoryByClientId, visitHistoryByClientId] = await Promise.all([
      nextBestVisitService.__testables.fetchSalesHistoryForClients({
        queryAsync,
        activeClients: clients,
        referenceDate: targetDateIso
      }),
      nextBestVisitService.__testables.fetchVisitHistoryForClients({
        queryAsync,
        activeClients: clients,
        referenceDate: targetDateIso
      })
    ])
    const profiles = buildCadenceProfiles({
      clients,
      salesHistoryByClientId,
      visitHistoryByClientId,
      referenceDate: targetDateIso
    })
    const dueClientIds = new Set()
    profiles.forEach(profile => {
      const status = resolveSalesCadenceDueStatus(profile, targetDateIso)
      if (SALES_CADENCE_DUE_STATUSES.has(status)) dueClientIds.add(String(profile.client_id || ''))
    })
    return clients.filter(row => dueClientIds.has(String(row.client_id || '')))
  } catch (error) {
    console.error(`[SALES_CADENCE_GATE${sourceContext ? `:${sourceContext}` : ''}] Filtrage par cadence ignore (fail-open):`, error.message)
    return clients
  }
}

// Route dominante (= reelle) d'un commercial, a partir de la repartition ROUTE x nombre de
// clients (`routeCounts` = lignes {route, c}, triees ou non). Purement informatif : depuis
// que Route est ignore des qu'un Commercial est choisi (un commercial peut avoir de vrais
// clients sur plusieurs routes, cf note plus bas dans la route /api/tournees/plan), cette
// fonction ne sert plus qu'a renseigner `dominant_route` dans la reponse. Fonction pure,
// testee isolement.
function resolveDominantRoute(routeCounts = []) {
  const rows = (Array.isArray(routeCounts) ? routeCounts : [])
    .map(entry => ({ route: String(entry?.route ?? '').trim(), count: Number(entry?.c ?? entry?.count ?? 0) }))
    .filter(entry => entry.route)
    .sort((a, b) => b.count - a.count)
  return rows[0]?.route ?? null
}

function normalizeClientKeys(rawValue) {
  const exactCode = normalizeExactClientCode(rawValue)
  return exactCode ? [exactCode] : []
}

function setClientMapValue(map, rawValue, payload) {
  const exactCode = normalizeExactClientCode(rawValue)
  if (!exactCode) return
  map.set(exactCode, payload)
}

function getClientMapValue(map, rawValue) {
  const exactCode = normalizeExactClientCode(rawValue)
  return exactCode && map.has(exactCode) ? map.get(exactCode) : null
}

function getCanonicalClientKey(rawValue) {
  return normalizeExactClientCode(rawValue)
}

function getClientUniqueKey(row = {}) {
  return normalizeClientId(row.client_id ?? row.id ?? row.client_unique_key)
}

function fillMissingCoverageClientData(target, source) {
  if (!target || !source) return target

  const copyTextIfMissing = field => {
    const targetValue = String(target[field] ?? '').trim()
    const sourceValue = String(source[field] ?? '').trim()
    if (!targetValue && sourceValue) {
      target[field] = source[field]
    }
  }

  const copyNumberIfMissing = field => {
    const targetValue = Number(target[field])
    const sourceValue = Number(source[field])
    if (!Number.isFinite(targetValue) && Number.isFinite(sourceValue)) {
      target[field] = source[field]
    }
  }

  copyTextIfMissing('nom')
  copyTextIfMissing('user_code')
  copyTextIfMissing('routing_code')
  copyTextIfMissing('delegation')
  copyTextIfMissing('region')
  copyTextIfMissing('adresse')
  copyNumberIfMissing('potentiel')
  copyNumberIfMissing('latitude')
  copyNumberIfMissing('longitude')

  return target
}

function dedupeCoverageClientRows(rows = []) {
  const deduped = dedupeClientRowsById((Array.isArray(rows) ? rows : []).map(row => ({
    ...row,
    client_id: row?.client_id ?? row?.id,
    client_code: row?.client_code ?? row?.code ?? row?.nbr_client,
    nbr_client: normalizeExactClientCode(row?.nbr_client ?? row?.client_code ?? row?.code)
  })))

  deduped.rows.forEach(row => {
    row.nbr_client = normalizeExactClientCode(row.nbr_client || row.client_code)
    fillMissingCoverageClientData(row, {
      nom: row.nom,
      user_code: row.user_code,
      routing_code: row.routing_code,
      delegation: row.delegation,
      region: row.region,
      adresse: row.adresse,
      potentiel: row.potentiel,
      latitude: row.latitude,
      longitude: row.longitude
    })
  })

  return deduped
}

function estimateLikelyRecoveryAmount({
  encoursCredit,
  avgPaymentAmount,
  maxPaymentAmount,
  totalPaid30d,
  nbPaymentsHist,
  nbDocsCredit
}) {
  const encours = Number(encoursCredit || 0)
  if (encours <= 0) return 0

  const avgPaid = Number(avgPaymentAmount || 0)
  const maxPaid = Number(maxPaymentAmount || 0)
  const paid30d = Number(totalPaid30d || 0)
  const trancheRatio = nbDocsCredit > 0 ? Number(nbPaymentsHist || 0) / nbDocsCredit : 0
  const tendsToPayByTranches = trancheRatio > 1.2

  let estimated = avgPaid

  if (tendsToPayByTranches) {
    estimated = Math.max(avgPaid, paid30d > 0 ? paid30d * 0.6 : 0)
  } else {
    estimated = Math.max(avgPaid * 1.15, maxPaid * 0.5, paid30d > 0 ? paid30d * 0.4 : 0)
  }

  if (estimated <= 0) {
    estimated = Math.min(encours, maxPaid || avgPaid || encours * 0.25)
  }

  return roundScore(clamp(estimated, 0, encours))
}

function parseSqlDate(value) {
  if (!value) return null
  const datePart = String(value).slice(0, 10)
  const [year, month, day] = datePart.split('-').map(Number)
  if (!year || !month || !day) return null
  return new Date(Date.UTC(year, month - 1, day))
}

function diffDays(dateA, dateB) {
  const first = parseSqlDate(dateA)
  const second = parseSqlDate(dateB)
  if (!first || !second) return null
  return Math.max(0, Math.floor((second.getTime() - first.getTime()) / 86400000))
}

function buildDepotOrigin(depotConfig, route, commercial, depotCode, isFallback = false) {
  if (!depotConfig || !Number.isFinite(Number(depotConfig.latitude)) || !Number.isFinite(Number(depotConfig.longitude))) {
    return null
  }

  const routeLabel = route ? `Route ${route}` : 'Toutes les routes'
  const commercialLabel = commercial ? `Commercial ${commercial}` : 'Tous les commerciaux'

  return {
    latitude: Number(depotConfig.latitude),
    longitude: Number(depotConfig.longitude),
    nom: depotConfig.nom || SHARED_DEPOT_ORIGIN.nom,
    adresse: depotConfig.adresse || SHARED_DEPOT_ORIGIN.adresse,
    type: 'depot',
    depot_code: depotCode || null,
    route: route || null,
    commercial: commercial || null,
    // true quand aucune coordonnee reelle n'a ete trouvee pour ce depot (colonnes vides,
    // route sans depot_code...) et qu'on retombe sur SHARED_DEPOT_ORIGIN : le front doit
    // alors avertir l'utilisateur plutot que d'afficher silencieusement un faux depot.
    is_fallback_position: Boolean(isFallback),
    adresse: `${depotConfig.adresse || SHARED_DEPOT_ORIGIN.adresse} - ${routeLabel} / ${commercialLabel}`
  }
}

function getSharedDepotOrigin(route, commercial, depotCode = null) {
  return buildDepotOrigin(SHARED_DEPOT_ORIGIN, route, commercial, depotCode, true)
}

function queryAsync(sql, params = [], connection = null) {
  return new Promise((resolve, reject) => {
    queryDb(sql, params, (err, rows) => {
      if (err) reject(err)
      else resolve(rows)
    }, connection)
  })
}

function buildCoverageRecoveryQueryRows(queryExecutor = queryAsync, defaultConnection = null) {
  if (typeof queryExecutor !== 'function') {
    throw new Error('buildCoverageRecoveryQueryRows requires a query executor function.')
  }

  return async (sql, params = [], connection = defaultConnection) => queryExecutor(sql, params, connection)
}

// Instance stable : loadRecoveryProfiles met en cache le debut de l'historique des
// paiements par fonction queryRows ; une nouvelle closure par appel annulerait ce cache.
let sharedCoverageRecoveryQueryRows = null
function getSharedCoverageRecoveryQueryRows() {
  if (!sharedCoverageRecoveryQueryRows) sharedCoverageRecoveryQueryRows = buildCoverageRecoveryQueryRows(queryAsync)
  return sharedCoverageRecoveryQueryRows
}

let movementSupportTablesPending = null
let coverageSupportTablesPending = null
let predictionLoggingTablesPending = null
let predictionFeedbackTablesPending = null

function readCurrentIaPrecisionScore() {
  try {
    const precisionLue = fs.readFileSync(path.join(apiDir, 'precision.txt'), 'utf8')
    const parsedValue = parseFloat(precisionLue)
    return Number.isFinite(parsedValue) ? parsedValue : 0
  } catch (error) {
    return 0
  }
}

async function ensureMovementSupportTables() {
  if (movementSupportTablesPending) {
    return movementSupportTablesPending
  }

  movementSupportTablesPending = (async () => {
    await queryAsync(`
      CREATE TABLE IF NOT EXISTS stock_depots (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        produit_code VARCHAR(255) NOT NULL,
        soussociete_code VARCHAR(255) NOT NULL,
        quantite DOUBLE NOT NULL DEFAULT 0,
        retour DOUBLE NOT NULL DEFAULT 0,
        dlc DOUBLE NOT NULL DEFAULT 0,
        casse DOUBLE NOT NULL DEFAULT 0,
        reservation DOUBLE NOT NULL DEFAULT 0,
        securite DOUBLE NOT NULL DEFAULT 0,
        created_at TIMESTAMP NULL DEFAULT NULL,
        updated_at TIMESTAMP NULL DEFAULT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY stock_depots_unique (produit_code, soussociete_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await queryAsync(`
      CREATE TABLE IF NOT EXISTS stock_depot_info (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        user_code VARCHAR(255) DEFAULT NULL,
        commercial_code VARCHAR(255) DEFAULT NULL,
        soussociete_code VARCHAR(255) DEFAULT NULL,
        code VARCHAR(255) DEFAULT NULL,
        produit_code VARCHAR(255) DEFAULT NULL,
        old_quantite DOUBLE DEFAULT NULL,
        diff_quantite DOUBLE DEFAULT NULL,
        new_quantite DOUBLE DEFAULT NULL,
        module_nomadis VARCHAR(255) DEFAULT NULL,
        type_mouvement VARCHAR(255) DEFAULT NULL,
        cause VARCHAR(255) DEFAULT NULL,
        etat VARCHAR(255) DEFAULT NULL,
        latitude VARCHAR(255) DEFAULT NULL,
        longitude VARCHAR(255) DEFAULT NULL,
        date DATETIME DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT NULL,
        updated_at TIMESTAMP NULL DEFAULT NULL,
        PRIMARY KEY (id),
        KEY stock_depot_info_code_idx (code),
        KEY stock_depot_info_produit_idx (produit_code),
        KEY stock_depot_info_soussociete_idx (soussociete_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await queryAsync(`
      CREATE TABLE IF NOT EXISTS mouvements_deleted (
        archive_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        id BIGINT UNSIGNED NOT NULL,
        magasinier_code VARCHAR(255) DEFAULT NULL,
        depot_code VARCHAR(255) DEFAULT NULL,
        commercial_code VARCHAR(255) DEFAULT NULL,
        caisse_code VARCHAR(191) DEFAULT NULL,
        soussociete_code VARCHAR(255) DEFAULT NULL,
        produit_code VARCHAR(255) DEFAULT NULL,
        prix_achat_ht DOUBLE DEFAULT NULL,
        prix_achat_ttc DOUBLE DEFAULT NULL,
        quantite DOUBLE DEFAULT NULL,
        qte_demande DOUBLE DEFAULT NULL,
        prix_ht DOUBLE DEFAULT NULL,
        prix_ttc DOUBLE DEFAULT NULL,
        p_tva DOUBLE DEFAULT NULL,
        taux_tva DOUBLE DEFAULT NULL,
        remise DOUBLE DEFAULT NULL,
        type VARCHAR(255) DEFAULT NULL,
        num_serie VARCHAR(255) DEFAULT NULL,
        numero VARCHAR(255) DEFAULT NULL,
        configuration VARCHAR(255) DEFAULT NULL,
        etat VARCHAR(255) DEFAULT NULL,
        isSync TINYINT(1) DEFAULT 0,
        wavesoft VARCHAR(50) DEFAULT NULL,
        num_lot VARCHAR(50) DEFAULT NULL,
        deleted_at TIMESTAMP NULL DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT NULL,
        updated_at TIMESTAMP NULL DEFAULT NULL,
        date DATETIME DEFAULT NULL,
        date_accept DATETIME DEFAULT NULL,
        from_stock TINYINT(1) DEFAULT NULL,
        PRIMARY KEY (archive_id),
        KEY mouvements_deleted_id_idx (id),
        KEY mouvements_deleted_numero_idx (numero),
        KEY mouvements_deleted_produit_idx (produit_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    console.log('Tables support mouvements verifiees.')
  })().catch(error => {
    movementSupportTablesPending = null
    throw error
  })

  return movementSupportTablesPending
}

async function ensureCoverageSupportTables() {
  if (coverageSupportTablesPending) {
    return coverageSupportTablesPending
  }

  coverageSupportTablesPending = (async () => {
    await queryAsync(`
      CREATE TABLE IF NOT EXISTS client_visits (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        client_id BIGINT UNSIGNED DEFAULT NULL,
        client_code VARCHAR(191) NOT NULL,
        commercial_code VARCHAR(191) NOT NULL,
        tournee_code VARCHAR(191) DEFAULT NULL,
        planned_date DATE DEFAULT NULL,
        check_in_at DATETIME DEFAULT NULL,
        check_out_at DATETIME DEFAULT NULL,
        check_in_latitude DECIMAL(10,7) DEFAULT NULL,
        check_in_longitude DECIMAL(10,7) DEFAULT NULL,
        validation_status VARCHAR(50) NOT NULL DEFAULT 'pending',
        visit_result VARCHAR(50) DEFAULT NULL,
        sale_amount DECIMAL(15,3) DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_client_visits_client_date (client_code, check_in_at),
        KEY idx_client_visits_commercial_date (commercial_code, check_in_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await ensureTableColumn('client_visits', 'client_id', 'BIGINT UNSIGNED DEFAULT NULL')
    await ensureTableIndex('client_visits', 'idx_client_visits_client_id_date', 'INDEX `idx_client_visits_client_id_date` (`client_id`, `check_in_at`)')

    console.log('Table client_visits verifiee.')

    await queryAsync(`
      CREATE TABLE IF NOT EXISTS sales_v2_visit_feedback (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        planned_visit_id VARCHAR(191) NOT NULL,
        assigned_slot_id VARCHAR(191) DEFAULT NULL,
        client_id VARCHAR(191) DEFAULT NULL,
        client_code VARCHAR(191) NOT NULL,
        commercial_code VARCHAR(191) NOT NULL,
        planned_date DATE NOT NULL,
        execution_status VARCHAR(50) NOT NULL DEFAULT 'pending',
        purchase_made TINYINT(1) DEFAULT NULL,
        actual_ca DECIMAL(15,3) DEFAULT NULL,
        actual_quantity DECIMAL(15,3) DEFAULT NULL,
        visit_date_actual DATETIME DEFAULT NULL,
        note TEXT DEFAULT NULL,
        non_visit_reason TEXT DEFAULT NULL,
        no_purchase_reason TEXT DEFAULT NULL,
        prediction_snapshot_json LONGTEXT DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_sales_v2_visit_feedback_planned_visit (planned_visit_id),
        KEY idx_sales_v2_visit_feedback_client_date (client_code, planned_date),
        KEY idx_sales_v2_visit_feedback_commercial_date (commercial_code, planned_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await ensureTableColumn('sales_v2_visit_feedback', 'tournee_code', 'VARCHAR(191) DEFAULT NULL')
    // Panier reel par produit (compare au panier predit deja present dans
    // prediction_snapshot_json.recommended_products) : voir sales_basket_ground_truth_service.js.
    await ensureTableColumn('sales_v2_visit_feedback', 'actual_products_json', 'TEXT DEFAULT NULL')
    await ensureTableIndex(
      'sales_v2_visit_feedback',
      'idx_sales_v2_visit_feedback_tournee_status',
      'INDEX `idx_sales_v2_visit_feedback_tournee_status` (`tournee_code`, `execution_status`)'
    )

    console.log('Table sales_v2_visit_feedback verifiee.')

    await queryAsync(`
      CREATE TABLE IF NOT EXISTS sales_v2_validated_tours (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tournee_code VARCHAR(191) NOT NULL,
        commercial_code VARCHAR(191) NOT NULL,
        tour_type VARCHAR(64) NOT NULL DEFAULT 'sales_v2',
        planned_date DATE NOT NULL,
        route_code VARCHAR(191) DEFAULT NULL,
        depot_code VARCHAR(191) DEFAULT NULL,
        clients_count INT NOT NULL DEFAULT 0,
        status VARCHAR(32) NOT NULL DEFAULT 'validated',
        replaced_by_tournee_code VARCHAR(191) DEFAULT NULL,
        started_at DATETIME DEFAULT NULL,
        completed_at DATETIME DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        active_business_key VARCHAR(400) GENERATED ALWAYS AS (
          CASE WHEN status IN ('validated', 'in_progress')
            THEN CONCAT(commercial_code, '|', tour_type, '|', planned_date)
            ELSE NULL
          END
        ) STORED,
        PRIMARY KEY (id),
        UNIQUE KEY uq_sales_v2_validated_tours_active (active_business_key),
        KEY idx_sales_v2_validated_tours_business (commercial_code, tour_type, planned_date),
        KEY idx_sales_v2_validated_tours_code (tournee_code),
        KEY idx_sales_v2_validated_tours_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    console.log('Table sales_v2_validated_tours verifiee.')

    await ensureRecoveryLifecycleTables(queryAsync)
    console.log('Tables recovery_tour_lifecycle / recovery_visit_outcome verifiees.')
  })().catch(error => {
    coverageSupportTablesPending = null
    throw error
  })

  return coverageSupportTablesPending
}

async function ensurePredictionLoggingTables() {
  if (predictionLoggingTablesPending) {
    return predictionLoggingTablesPending
  }

  predictionLoggingTablesPending = (async () => {
    await queryAsync(`
      CREATE TABLE IF NOT EXISTS ia_prediction_runs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        run_code VARCHAR(191) NOT NULL,
        source_context VARCHAR(191) NOT NULL,
        source_mode VARCHAR(191) DEFAULT NULL,
        request_date DATE DEFAULT NULL,
        request_payload_json LONGTEXT DEFAULT NULL,
        request_context_json LONGTEXT DEFAULT NULL,
        request_commercials_json LONGTEXT DEFAULT NULL,
        request_route_code VARCHAR(191) DEFAULT NULL,
        request_commercial_code VARCHAR(191) DEFAULT NULL,
        request_top_clients INT DEFAULT NULL,
        request_target_chiffre DOUBLE DEFAULT NULL,
        response_status VARCHAR(64) DEFAULT NULL,
        response_message TEXT DEFAULT NULL,
        response_meta_json LONGTEXT DEFAULT NULL,
        total_candidates INT DEFAULT NULL,
        selected_clients INT DEFAULT NULL,
        expected_buyers_estimate INT DEFAULT NULL,
        selection_limit INT DEFAULT NULL,
        model_version VARCHAR(255) DEFAULT NULL,
        precision_score DOUBLE DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY ia_prediction_runs_code_unique (run_code),
        KEY ia_prediction_runs_context_idx (source_context),
        KEY ia_prediction_runs_request_date_idx (request_date),
        KEY ia_prediction_runs_commercial_idx (request_commercial_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await queryAsync(`
      CREATE TABLE IF NOT EXISTS ia_prediction_items (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        run_code VARCHAR(191) NOT NULL,
        client_id BIGINT UNSIGNED DEFAULT NULL,
        client_code VARCHAR(191) NOT NULL,
        prediction_rank INT DEFAULT NULL,
        best_commercial_code VARCHAR(191) DEFAULT NULL,
        predicted_score DOUBLE DEFAULT NULL,
        confidence_score DOUBLE DEFAULT NULL,
        vip_score INT DEFAULT NULL,
        predicted_qte DOUBLE DEFAULT NULL,
        predicted_ca DOUBLE DEFAULT NULL,
        predicted_ca_if_buy DOUBLE DEFAULT NULL,
        predicted_qte_if_buy DOUBLE DEFAULT NULL,
        predicted_unit_price DOUBLE DEFAULT NULL,
        prob_achat DOUBLE DEFAULT NULL,
        habit_score DOUBLE DEFAULT NULL,
        recency_score DOUBLE DEFAULT NULL,
        details_json LONGTEXT DEFAULT NULL,
        commercial_scores_json LONGTEXT DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY ia_prediction_items_run_client_unique (run_code, client_code),
        KEY ia_prediction_items_run_code_idx (run_code),
        KEY ia_prediction_items_best_commercial_idx (best_commercial_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await ensureTableColumn('ia_prediction_items', 'client_id', 'BIGINT UNSIGNED DEFAULT NULL')
    await ensureTableIndex('ia_prediction_items', 'ia_prediction_items_client_id_idx', 'INDEX `ia_prediction_items_client_id_idx` (`client_id`)')

    console.log('Tables logging IA verifiees.')
  })().catch(error => {
    predictionLoggingTablesPending = null
    throw error
  })

  return predictionLoggingTablesPending
}

async function ensurePredictionFeedbackTables() {
  if (predictionFeedbackTablesPending) {
    return predictionFeedbackTablesPending
  }

  predictionFeedbackTablesPending = (async () => {
    await queryAsync(`
      CREATE TABLE IF NOT EXISTS ia_prediction_feedback (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        run_code VARCHAR(191) NOT NULL,
        client_id BIGINT UNSIGNED DEFAULT NULL,
        client_code VARCHAR(191) NOT NULL,
        feedback_stage VARCHAR(64) NOT NULL,
        feedback_date DATE DEFAULT NULL,
        request_date DATE DEFAULT NULL,
        source_context VARCHAR(191) DEFAULT NULL,
        source_mode VARCHAR(191) DEFAULT NULL,
        was_predicted TINYINT(1) NOT NULL DEFAULT 1,
        selected_in_final_plan TINYINT(1) NOT NULL DEFAULT 0,
        selection_source VARCHAR(64) DEFAULT NULL,
        predicted_rank INT DEFAULT NULL,
        predicted_score DOUBLE DEFAULT NULL,
        predicted_ca DOUBLE DEFAULT NULL,
        predicted_qte DOUBLE DEFAULT NULL,
        prob_achat DOUBLE DEFAULT NULL,
        best_commercial_code VARCHAR(191) DEFAULT NULL,
        final_rank INT DEFAULT NULL,
        final_commercial_code VARCHAR(191) DEFAULT NULL,
        final_route_code VARCHAR(191) DEFAULT NULL,
        final_depot_code VARCHAR(191) DEFAULT NULL,
        final_tournee_code VARCHAR(191) DEFAULT NULL,
        actual_sale_amount DOUBLE DEFAULT NULL,
        actual_sale_qty DOUBLE DEFAULT NULL,
        actual_purchase_flag TINYINT(1) DEFAULT NULL,
        actual_doc_count INT DEFAULT NULL,
        actual_checked_at DATETIME DEFAULT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY ia_prediction_feedback_run_client_stage_unique (run_code, client_code, feedback_stage),
        KEY ia_prediction_feedback_run_code_idx (run_code),
        KEY ia_prediction_feedback_feedback_date_idx (feedback_date),
        KEY ia_prediction_feedback_final_commercial_idx (final_commercial_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
    `)

    await ensureTableColumn('ia_prediction_feedback', 'client_id', 'BIGINT UNSIGNED DEFAULT NULL')
    await ensureTableIndex('ia_prediction_feedback', 'ia_prediction_feedback_client_id_idx', 'INDEX `ia_prediction_feedback_client_id_idx` (`client_id`)')

    console.log('Table feedback IA verifiee.')
  })().catch(error => {
    predictionFeedbackTablesPending = null
    throw error
  })

  return predictionFeedbackTablesPending
}

async function recordPredictionValidationFeedback({
  predictionRunCode,
  feedbackDate,
  commercialCode,
  routeCode,
  depotCode,
  validationCode,
  stops,
  logPrefix = 'PLAN_VALIDATE'
}) {
  const normalizedRunCode = String(predictionRunCode || '').trim()
  if (!normalizedRunCode) {
    return {
      savedRows: 0,
      predictedRows: 0,
      selectedRows: 0,
      unmatchedSelectedRows: 0,
      skipped: true,
      reason: 'missing_prediction_run_code'
    }
  }

  const normalizedStops = normalizeValidatedStops(stops)
  if (!normalizedStops.length) {
    return {
      savedRows: 0,
      predictedRows: 0,
      selectedRows: 0,
      unmatchedSelectedRows: 0,
      skipped: true,
      reason: 'empty_stops'
    }
  }

  await ensurePredictionFeedbackTables()

  const runRows = await queryAsync(
    `SELECT run_code, request_date, source_context, source_mode
     FROM ia_prediction_runs
     WHERE run_code = ?
     LIMIT 1`,
    [normalizedRunCode]
  )

  const runMeta = runRows[0]
  if (!runMeta) {
    return {
      savedRows: 0,
      predictedRows: 0,
      selectedRows: normalizedStops.length,
      unmatchedSelectedRows: normalizedStops.length,
      skipped: true,
      reason: 'prediction_run_not_found'
    }
  }

  const predictedItems = await queryAsync(
    `SELECT
       client_id,
       client_code,
       prediction_rank,
       best_commercial_code,
       predicted_score,
       predicted_ca,
       predicted_qte,
       prob_achat
     FROM ia_prediction_items
     WHERE run_code = ?
     ORDER BY prediction_rank ASC, client_code ASC`,
    [normalizedRunCode]
  )

  const selectedByClientId = new Map()
  const selectedByClientCode = new Map()
  normalizedStops.forEach((stop, index) => {
    const clientId = normalizeClientId(stop.client_id)
    const clientCode = normalizeExactClientCode(stop.client_code)
    const selectedEntry = {
      stop,
      finalRank: index + 1
    }

    if (clientId && !selectedByClientId.has(clientId)) {
      selectedByClientId.set(clientId, selectedEntry)
    }
    if (clientCode && !selectedByClientCode.has(clientCode)) {
      selectedByClientCode.set(clientCode, selectedEntry)
    }
  })

  await queryAsync(
    `DELETE FROM ia_prediction_feedback
     WHERE run_code = ?
       AND feedback_stage = 'tournee_validation'`,
    [normalizedRunCode]
  )

  const matchedSelectedClientIds = new Set()
  let savedRows = 0

  for (const item of predictedItems) {
    const itemClientId = normalizeClientId(item.client_id)
    const itemClientCode = normalizeExactClientCode(item.client_code)
    if (!itemClientId && !itemClientCode) continue

    const selectedEntry = (
      (itemClientId ? selectedByClientId.get(itemClientId) : null) ||
      (itemClientCode ? selectedByClientCode.get(itemClientCode) : null) ||
      null
    )
    if (selectedEntry?.stop?.client_id) {
      matchedSelectedClientIds.add(normalizeClientId(selectedEntry.stop.client_id))
    }

    await queryAsync(
      `INSERT INTO ia_prediction_feedback (
        run_code,
        client_id,
        client_code,
        feedback_stage,
        feedback_date,
        request_date,
        source_context,
        source_mode,
        was_predicted,
        selected_in_final_plan,
        selection_source,
        predicted_rank,
        predicted_score,
        predicted_ca,
        predicted_qte,
        prob_achat,
        best_commercial_code,
        final_rank,
        final_commercial_code,
        final_route_code,
        final_depot_code,
        final_tournee_code
      ) VALUES (?, ?, 'tournee_validation', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        normalizedRunCode,
        itemClientId || normalizeClientId(selectedEntry?.stop?.client_id) || null,
        String(item.client_code || '').trim(),
        feedbackDate || null,
        runMeta.request_date || null,
        runMeta.source_context || null,
        runMeta.source_mode || null,
        selectedEntry ? 1 : 0,
        selectedEntry ? 'validated_selected' : 'validated_not_selected',
        item.prediction_rank != null ? Number(item.prediction_rank) : null,
        item.predicted_score != null ? Number(item.predicted_score) : null,
        item.predicted_ca != null ? Number(item.predicted_ca) : null,
        item.predicted_qte != null ? Number(item.predicted_qte) : null,
        item.prob_achat != null ? Number(item.prob_achat) : null,
        String(item.best_commercial_code || '').trim() || null,
        selectedEntry ? selectedEntry.finalRank : null,
        String(commercialCode || '').trim() || null,
        String(routeCode || '').trim() || null,
        String(depotCode || '').trim() || null,
        String(validationCode || '').trim() || null
      ]
    )

    savedRows += 1
  }

  let unmatchedSelectedRows = 0
  for (const [clientId, selectedEntry] of selectedByClientId.entries()) {
    if (matchedSelectedClientIds.has(clientId)) continue

    const fallbackClientCode = String(selectedEntry.stop.client_code || '').trim()
    if (!fallbackClientCode) continue

    await queryAsync(
      `INSERT INTO ia_prediction_feedback (
        run_code,
        client_id,
        client_code,
        feedback_stage,
        feedback_date,
        request_date,
        source_context,
        source_mode,
        was_predicted,
        selected_in_final_plan,
        selection_source,
        final_rank,
        final_commercial_code,
        final_route_code,
        final_depot_code,
        final_tournee_code
      ) VALUES (?, ?, 'tournee_validation', ?, ?, ?, ?, 0, 1, 'validated_manual_only', ?, ?, ?, ?, ?)`,
      [
        normalizedRunCode,
        clientId || null,
        fallbackClientCode,
        feedbackDate || null,
        runMeta.request_date || null,
        runMeta.source_context || null,
        runMeta.source_mode || null,
        selectedEntry.finalRank,
        String(commercialCode || '').trim() || null,
        String(routeCode || '').trim() || null,
        String(depotCode || '').trim() || null,
        String(validationCode || '').trim() || null
      ]
    )

    savedRows += 1
    unmatchedSelectedRows += 1
  }

  console.log(
    `[${logPrefix}] Feedback prediction enregistre -> run=${normalizedRunCode} rows=${savedRows} predicted=${predictedItems.length} selected=${selectedByKey.size} unmatched=${unmatchedSelectedRows}`
  )

  return {
    savedRows,
    predictedRows: predictedItems.length,
    selectedRows: selectedByClientId.size,
    unmatchedSelectedRows,
    skipped: false,
    reason: null
  }
}

async function reconcilePredictionFeedbackActualSales({
  runCode = null,
  feedbackDate = null,
  dateFrom = null,
  dateTo = null,
  onlyPending = true,
  logPrefix = 'PREDICTION_RECONCILE'
}) {
  await ensurePredictionFeedbackTables()

  const whereClauses = [`feedback_stage = 'tournee_validation'`]
  const params = []

  const normalizedRunCode = String(runCode || '').trim()
  if (normalizedRunCode) {
    whereClauses.push('run_code = ?')
    params.push(normalizedRunCode)
  }

  const normalizedFeedbackDate = normalizeDateOnly(feedbackDate)
  const normalizedDateFrom = normalizeDateOnly(dateFrom)
  const normalizedDateTo = normalizeDateOnly(dateTo)

  if (normalizedFeedbackDate) {
    whereClauses.push('feedback_date = ?')
    params.push(normalizedFeedbackDate)
  } else if (normalizedDateFrom && normalizedDateTo) {
    whereClauses.push('feedback_date BETWEEN ? AND ?')
    params.push(normalizedDateFrom, normalizedDateTo)
  } else if (normalizedDateFrom) {
    whereClauses.push('feedback_date >= ?')
    params.push(normalizedDateFrom)
  } else if (normalizedDateTo) {
    whereClauses.push('feedback_date <= ?')
    params.push(normalizedDateTo)
  }

  if (onlyPending) {
    whereClauses.push('(actual_checked_at IS NULL OR actual_purchase_flag IS NULL)')
  }

  const feedbackRows = await queryAsync(
    `SELECT
       id,
       run_code,
       client_code,
       feedback_date
     FROM ia_prediction_feedback
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY feedback_date ASC, client_code ASC`,
    params
  )

  if (!feedbackRows.length) {
    return {
      requestedRows: 0,
      checkedRows: 0,
      purchasedRows: 0,
      zeroSaleRows: 0,
      skippedRows: 0,
      sourceSalesRows: 0,
      skipped: true,
      reason: 'no_feedback_rows'
    }
  }

  const eligibleRows = feedbackRows.filter(row => {
    const rowDate = normalizeDateOnly(row.feedback_date)
    const clientCode = String(row.client_code || '').trim()
    return rowDate && clientCode
  })

  const skippedRows = feedbackRows.length - eligibleRows.length
  if (!eligibleRows.length) {
    return {
      requestedRows: feedbackRows.length,
      checkedRows: 0,
      purchasedRows: 0,
      zeroSaleRows: 0,
      skippedRows,
      sourceSalesRows: 0,
      skipped: true,
      reason: 'no_eligible_feedback_rows'
    }
  }

  const clientCodesForSales = [...new Set(
    eligibleRows
      .map(row => normalizeExactClientCode(row.client_code))
      .filter(Boolean)
  )]

  if (!clientCodesForSales.length) {
    return {
      requestedRows: feedbackRows.length,
      checkedRows: 0,
      purchasedRows: 0,
      zeroSaleRows: 0,
      skippedRows: feedbackRows.length,
      sourceSalesRows: 0,
      skipped: true,
      reason: 'no_exact_client_codes'
    }
  }

  const eligibleDates = eligibleRows
    .map(row => normalizeDateOnly(row.feedback_date))
    .filter(Boolean)
    .sort()

  const salesDateFrom = eligibleDates[0]
  const salesDateTo = eligibleDates[eligibleDates.length - 1]
  const clientFilter = buildInClause(`TRIM(e.client_code)`, clientCodesForSales)

  const salesRows = await queryAsync(
    `
      SELECT
        sales_docs.sale_date,
        sales_docs.client_code,
        COUNT(*) AS actual_doc_count,
        SUM(sales_docs.net_amount) AS actual_sale_amount,
        SUM(COALESCE(doc_quantities.total_qty, 0)) AS actual_sale_qty
      FROM (
        SELECT
          e.code AS doc_code,
          DATE(e.date) AS sale_date,
          TRIM(e.client_code) AS client_code,
          CAST(COALESCE(e.net_a_payer, '0') AS DECIMAL(15,3)) AS net_amount
        FROM entetecommercials e
        WHERE e.deleted_at IS NULL
          AND e.type IN ('facture', 'bl', 'blf')
          AND DATE(e.date) BETWEEN ? AND ?
          ${clientFilter.sql}
      ) sales_docs
      LEFT JOIN (
        SELECT
          l.entetecommercial_code AS doc_code,
          SUM(CAST(COALESCE(l.quantite, '0') AS DECIMAL(15,3))) AS total_qty
        FROM lignecommercials l
        GROUP BY l.entetecommercial_code
      ) doc_quantities ON doc_quantities.doc_code = sales_docs.doc_code
      GROUP BY sales_docs.sale_date, sales_docs.client_code
      ORDER BY sales_docs.sale_date ASC, sales_docs.client_code ASC
    `,
    [salesDateFrom, salesDateTo, ...clientFilter.params]
  )

  const salesByDateClient = new Map()
  ;(salesRows || []).forEach(row => {
    const salesKey = `${normalizeDateOnly(row.sale_date)}::${normalizeExactClientCode(row.client_code)}`
    salesByDateClient.set(salesKey, {
      actualDocCount: Number(row.actual_doc_count || 0),
      actualSaleAmount: Number(row.actual_sale_amount || 0),
      actualSaleQty: Number(row.actual_sale_qty || 0)
    })
  })

  let checkedRows = 0
  let purchasedRows = 0
  let zeroSaleRows = 0

  for (const row of eligibleRows) {
    const rowDate = normalizeDateOnly(row.feedback_date)
    const salesKey = `${rowDate}::${normalizeExactClientCode(row.client_code)}`
    const actualSales = salesByDateClient.get(salesKey) || null

    const actualDocCount = Math.max(0, Number(actualSales?.actualDocCount || 0))
    const actualSaleAmount = Number(actualSales?.actualSaleAmount || 0)
    const actualSaleQty = Number(actualSales?.actualSaleQty || 0)
    const actualPurchaseFlag = actualDocCount > 0 || actualSaleAmount > 0 || actualSaleQty > 0 ? 1 : 0

    await queryAsync(
      `UPDATE ia_prediction_feedback
       SET
         actual_sale_amount = ?,
         actual_sale_qty = ?,
         actual_purchase_flag = ?,
         actual_doc_count = ?,
         actual_checked_at = NOW()
       WHERE id = ?`,
      [
        Number(actualSaleAmount.toFixed(3)),
        Number(actualSaleQty.toFixed(3)),
        actualPurchaseFlag,
        actualDocCount,
        row.id
      ]
    )

    checkedRows += 1
    if (actualPurchaseFlag) purchasedRows += 1
    else zeroSaleRows += 1
  }

  console.log(
    `[${logPrefix}] Reconciliation ventes -> rows=${checkedRows} purchased=${purchasedRows} zero=${zeroSaleRows} sales=${salesRows.length}`
  )

  return {
    requestedRows: feedbackRows.length,
    checkedRows,
    purchasedRows,
    zeroSaleRows,
    skippedRows,
    sourceSalesRows: salesRows.length,
    skipped: false,
    reason: null,
    range: {
      from: salesDateFrom,
      to: salesDateTo
    }
  }
}

async function fetchLoggedAiPredictions(requestPayload, loggingContext = {}, options = {}) {
  const bypassPersistentCache = Boolean(options?.bypassPersistentCache)
  const purchaseCacheKey = COVERAGE_PURCHASE_CACHE_ENABLED
    ? buildCoveragePurchaseCacheKey({
        requestPayload,
        cacheContext: loggingContext?.cacheContext || {}
      })
    : ''
  const cacheKey = purchaseCacheKey || buildPredictionRequestCacheKey(requestPayload)
  const now = Date.now()

  if (purchaseCacheKey && !bypassPersistentCache) {
    const cachedData = await coveragePurchasePredictionCache.getOrCreate({
      key: purchaseCacheKey,
      type: 'purchase_predictions',
      build: async () => {
        const response = await axios.post(`${AI_BASE_URL}/api/predict`, requestPayload)
        return response?.data || null
      }
    })

    return {
      response: { data: cachedData },
      loggingResult: {
        runCode: cachedData?.prediction_run_code || null,
        sourceContext: loggingContext.sourceContext || null
      },
      cacheStatus: 'persistent'
    }
  }

  if (aiPredictionRequestCache.size > 200) {
    pruneExpiredPredictionCache(now)
  }

  if (cacheKey) {
    const cachedEntry = aiPredictionRequestCache.get(cacheKey)
    if (cachedEntry?.data && Number(cachedEntry.expiresAt || 0) > now) {
      return {
        response: { data: cachedEntry.data },
        loggingResult: {
          runCode: cachedEntry.data?.prediction_run_code || null,
          sourceContext: loggingContext.sourceContext || null
        },
        cacheStatus: 'hit'
      }
    }

    if (cachedEntry?.pending) {
      const sharedResponse = await cachedEntry.pending
      return {
        response: sharedResponse,
        loggingResult: {
          runCode: sharedResponse?.data?.prediction_run_code || null,
          sourceContext: loggingContext.sourceContext || null
        },
        cacheStatus: 'shared'
      }
    }
  }

  const pendingResponse = axios.post(`${AI_BASE_URL}/api/predict`, requestPayload)
    .then(response => {
      if (cacheKey) {
        aiPredictionRequestCache.set(cacheKey, {
          data: response?.data || null,
          expiresAt: Date.now() + AI_PREDICTION_CACHE_TTL_MS,
          pending: null
        })
      }
      return response
    })
    .catch(error => {
      if (cacheKey) {
        aiPredictionRequestCache.delete(cacheKey)
      }
      throw error
    })

  if (cacheKey) {
    aiPredictionRequestCache.set(cacheKey, {
      data: null,
      expiresAt: now + AI_PREDICTION_CACHE_TTL_MS,
      pending: pendingResponse
    })
  }

  const response = await pendingResponse
  return {
    response,
    loggingResult: {
      runCode: response?.data?.prediction_run_code || null,
      sourceContext: loggingContext.sourceContext || null
    },
    cacheStatus: 'miss'
  }
}

// Un reload qui doit relire le feature store (premier chargement, store change) prend
// plusieurs minutes sur une petite machine : 2 min faisait echouer toute promotion.
const AI_RELOAD_TIMEOUT_MS = parsePositiveIntEnv(process.env.AI_RELOAD_TIMEOUT_MS, 10 * 60 * 1000)

async function reloadIaModelsFromFlask({ expected_model_version = null, action = 'promote' } = {}) {
  const response = await axios.post(`${AI_BASE_URL}/api/reload-models`, {
    expected_model_version,
    action
  }, {
    timeout: AI_RELOAD_TIMEOUT_MS
  })

  if (response.status !== 200 || response.data?.status !== 'success') {
    throw new Error(response.data?.message || 'Reload IA Flask impossible.')
  }

  return response.data
}

async function fetchIaModelStatusFromFlask() {
  const response = await axios.get(`${AI_BASE_URL}/api/model-status`, {
    timeout: 30000
  })

  if (response.status !== 200 || response.data?.status !== 'success') {
    throw new Error(response.data?.message || 'Statut IA Flask indisponible.')
  }

  return response.data
}

async function invalidateSalesLearningModelDependentCaches({
  action = 'promote',
  previous_model_version = null,
  current_model_version = null
} = {}) {
  const aiPredictionRequestEntriesBefore = aiPredictionRequestCache.size
  aiPredictionRequestCache.clear()

  const coveragePurchaseMemoryEntriesBefore = coveragePurchasePredictionCache.entries?.size || 0
  if (typeof coveragePurchasePredictionCache.clearMemory === 'function') {
    coveragePurchasePredictionCache.clearMemory()
  }

  let coveragePurchaseDiskClear = null
  if (COVERAGE_PURCHASE_CACHE_ENABLED) {
    coveragePurchaseDiskClear = clearCacheDirectory(COVERAGE_PURCHASE_CACHE_DIR)
  }

  const nextBestVisitCacheClear = clearNextBestVisitModelDependentCaches()

  return {
    status: 'cleared',
    action,
    previous_model_version: previous_model_version || null,
    current_model_version: current_model_version || null,
    cleared_caches: [
      'ai_prediction_request_cache',
      'coverage_purchase_prediction_cache_memory',
      'coverage_purchase_prediction_cache_disk',
      'next_best_visit_plan_cache'
    ],
    ai_prediction_request_entries_before: aiPredictionRequestEntriesBefore,
    ai_prediction_request_entries_after: aiPredictionRequestCache.size,
    coverage_purchase_prediction_cache_memory_before: coveragePurchaseMemoryEntriesBefore,
    coverage_purchase_prediction_cache_memory_after: coveragePurchasePredictionCache.entries?.size || 0,
    coverage_purchase_prediction_cache_disk: coveragePurchaseDiskClear,
    next_best_visit_cache: nextBestVisitCacheClear
  }
}

async function runAutomaticSalesLearningCycle({
  force = false,
  trigger = 'automatic'
} = {}) {
  const result = await startAutomaticSalesLearningCycle({
    queryAsync,
    baseDir: __dirname,
    force,
    trigger,
    reloadPredictionService: reloadIaModelsFromFlask,
    fetchPredictionServiceStatus: fetchIaModelStatusFromFlask,
    invalidateModelDependentCaches: invalidateSalesLearningModelDependentCaches
  })

  const status = String(result?.status || '').trim()
  if (status === 'promoted' || status === 'successful') {
    console.log(`Sales V2 automatic learning promoted a new model (${result?.current_model?.model_version || 'unknown'}).`)
  } else if (status === 'current_kept' || status === 'current_retained' || status === 'insufficient_evidence') {
    console.log(`Sales V2 automatic learning kept current model (${result?.current_model?.model_version || 'unknown'}).`)
  } else if (status === 'waiting_for_feedback') {
    console.log('Sales V2 automatic learning waiting for new valid feedback.')
  } else if (status === 'failed') {
    console.warn(`Sales V2 automatic learning cycle failed: ${result?.error || result?.message || 'unknown_error'}`)
  }

  return result
}

function buildPredictionServiceHooks() {
  return {
    reloadPredictionService: reloadIaModelsFromFlask,
    fetchPredictionServiceStatus: fetchIaModelStatusFromFlask,
    invalidateModelDependentCaches: invalidateSalesLearningModelDependentCaches
  }
}

async function runScheduledFullRetrainCheck() {
  const outcome = await runScheduledFullRetrainIfDue({
    queryAsync,
    baseDir: __dirname,
    ...buildPredictionServiceHooks()
  })
  if (outcome.status === 'ran') {
    console.log(`Retrain complet planifie termine : ${outcome.result?.status || 'unknown'} (${outcome.result?.message || ''}).`)
  }
  return outcome
}

function startSalesLearningAutomaticCycleScheduler() {
  if ((!SALES_V2_AUTO_LEARNING_ENABLED && !SALES_FULL_RETRAIN_AUTO_ENABLED) || salesLearningAutoSchedulerStarted) {
    return
  }

  salesLearningAutoSchedulerStarted = true
  console.log(
    `Learning scheduler enabled (interval=${SALES_V2_AUTO_LEARNING_CHECK_INTERVAL_MS}ms, ` +
    `startup_delay=${SALES_V2_AUTO_LEARNING_STARTUP_DELAY_MS}ms, ` +
    `feedback_cycle=${SALES_V2_AUTO_LEARNING_ENABLED}, ` +
    `full_retrain=${SALES_FULL_RETRAIN_AUTO_ENABLED ? `every ${DEFAULT_FULL_RETRAIN_INTERVAL_DAYS}d` : 'off'}).`
  )

  // Les deux taches ecrivent les artefacts de production : le service les serialise.
  const tick = trigger => {
    if (SALES_V2_AUTO_LEARNING_ENABLED) {
      runAutomaticSalesLearningCycle({ trigger }).catch(error => {
        console.error(`Sales V2 automatic learning ${trigger} cycle failed:`, error.message || String(error))
      })
    }
    if (SALES_FULL_RETRAIN_AUTO_ENABLED) {
      runScheduledFullRetrainCheck().catch(error => {
        console.error(`Scheduled full retrain ${trigger} check failed:`, error.message || String(error))
      })
    }
  }

  setTimeout(() => tick('startup'), SALES_V2_AUTO_LEARNING_STARTUP_DELAY_MS)
  setInterval(() => tick('interval'), SALES_V2_AUTO_LEARNING_CHECK_INTERVAL_MS)
}

async function fetchAiPredictionsForClientBatch({
  targetDate,
  clientCodes = []
}) {
  const normalizedClientCodes = [...new Set(
    (Array.isArray(clientCodes) ? clientCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )]

  const response = await axios.post(`${AI_BASE_URL}/api/predict-client-batch`, {
    date: targetDate,
    target_date: targetDate,
    client_codes: normalizedClientCodes
  }, {
    timeout: 180000
  })

  return response?.data || {}
}

async function fetchOrToolsCoveragePlan(requestPayload) {
  return axios.post(`${AI_BASE_URL}/api/optimize-coverage`, requestPayload, {
    timeout: 180000
  })
}

async function tableExists(tableName, connection = null) {
  const rows = await queryAsync(
    `
      SELECT 1
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
      LIMIT 1
    `,
    [DB_CONFIG.database, tableName],
    connection
  )
  return rows.length > 0
}

async function columnExists(tableName, columnName, connection = null) {
  const rows = await queryAsync(
    `
      SELECT 1
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND COLUMN_NAME = ?
      LIMIT 1
    `,
    [DB_CONFIG.database, tableName, columnName],
    connection
  )
  return rows.length > 0
}

async function indexExists(tableName, indexName, connection = null) {
  const rows = await queryAsync(
    `
      SELECT 1
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND INDEX_NAME = ?
      LIMIT 1
    `,
    [DB_CONFIG.database, tableName, indexName],
    connection
  )
  return rows.length > 0
}

async function ensureTableColumn(tableName, columnName, definition, connection = null) {
  if (!await tableExists(tableName, connection)) return false
  if (await columnExists(tableName, columnName, connection)) return false

  await queryAsync(
    `ALTER TABLE \`${tableName}\` ADD COLUMN \`${columnName}\` ${definition}`,
    [],
    connection
  )
  return true
}

async function ensureTableIndex(tableName, indexName, definition, connection = null) {
  if (!await tableExists(tableName, connection)) return false
  if (await indexExists(tableName, indexName, connection)) return false

  await queryAsync(
    `ALTER TABLE \`${tableName}\` ADD ${definition}`,
    [],
    connection
  )
  return true
}

async function fetchOrToolsCoverageAnalysis(requestPayload) {
  return axios.post(`${AI_BASE_URL}/api/analyze-coverage`, requestPayload, {
    timeout: 120000
  })
}

const COVERAGE_AUTO_PERIOD_LIMIT_DAYS = 180
const COVERAGE_MIN_SPARE_VISITS = 1
const COVERAGE_MAX_SOLVER_RETRIES = 1
const DEFAULT_COVERAGE_SERVICE_MINUTES = 12

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : []
  const safeConcurrency = Math.max(1, Math.min(Number(concurrency || 1), list.length || 1))
  const results = new Array(list.length)
  let nextIndex = 0

  async function runWorker() {
    while (true) {
      const currentIndex = nextIndex
      nextIndex += 1

      if (currentIndex >= list.length) {
        return
      }

      results[currentIndex] = await worker(list[currentIndex], currentIndex)
    }
  }

  await Promise.all(
    Array.from({ length: safeConcurrency }, () => runWorker())
  )

  return results
}

function buildCoverageOptimizerSlots(workingDays, commercials, totalClients, minVisits, maxVisits, capacityProfiles = new Map()) {
  const safeMinVisits = Math.max(1, Number(minVisits || 1))
  const safeMaxVisits = Math.max(safeMinVisits, Number(maxVisits || safeMinVisits))
  const slots = []

  workingDays.forEach(day => {
    commercials.forEach(commercial => {
      const commercialCode = String(commercial.value || '').trim()
      const capacity = resolveCommercialCapacityForDay(
        capacityProfiles.get(commercialCode) || null,
        day.dayIndex,
        safeMaxVisits
      )

      const historicalCap = Math.max(0, Number(capacity.historicalClientCapacity || 0))
      const loadUnitsPerClient = Math.max(1, Number(capacity.loadUnitsPerClient || 0) || 1)
      const hardMaxClients = safeMaxVisits

      slots.push({
        id: `${day.date}::${commercialCode}`,
        date: day.date,
        day_label: day.label,
        day_index: day.dayIndex,
        commercial_code: commercialCode,
        commercial_label: commercial.label,
        requested_max_clients: safeMaxVisits,
        hard_max_clients: hardMaxClients,
        historical_max_clients: historicalCap > 0 ? historicalCap : null,
        max_truck_units: null,
        truck_bound_client_capacity: null,
        route_capacity_hint: null,
        capacity_has_signal: false,
        client_capacity_source: 'requested_constraints',
        truck_capacity_source: 'disabled_for_exact_planner',
        load_units_per_client: roundScore(loadUnitsPerClient)
      })
    })
  })

  return slots
}

function buildCoverageCapacityWindow(startDate, periodDays, commercials, totalClients, minVisits, maxVisits, capacityProfiles = new Map()) {
  const workingDays = buildWorkingDays(startDate, periodDays)
  const slots = buildCoverageOptimizerSlots(
    workingDays,
    commercials,
    totalClients,
    minVisits,
    maxVisits,
    capacityProfiles
  )
  const safeTotalClients = Math.max(0, Number(totalClients || 0))
  const totalPotentialBlocks = workingDays.length * commercials.length
  const minimumRequiredBlocks = safeTotalClients > 0
    ? Math.ceil(safeTotalClients / Math.max(1, maxVisits || 1))
    : 0
  const maximumUsableBlocks = safeTotalClients > 0
    ? Math.min(totalPotentialBlocks, Math.floor(safeTotalClients / Math.max(1, minVisits || 1)))
    : 0
  const requiredAverageVisitsPerBlock = minimumRequiredBlocks > 0
    ? Math.ceil(safeTotalClients / minimumRequiredBlocks)
    : 0
  const totalRequestedCapacity = totalPotentialBlocks * Math.max(1, maxVisits || 1)
  const totalOperationalCapacity = totalRequestedCapacity
  const totalHistoricalCapacity = slots.reduce(
    (sum, slot) => sum + Math.max(0, Number(slot.historical_max_clients || 0)),
    0
  )
  const totalTruckCapacityUnits = 0
  const maxOperationalBlockCapacity = slots.reduce(
    (max, slot) => Math.max(max, Number(slot.hard_max_clients || 0)),
    0
  )
  const coverageSafetyBufferVisits = safeTotalClients > 0 ? COVERAGE_MIN_SPARE_VISITS : 0

  return {
    startDate,
    periodDays,
    workingDays,
    slots,
    totalClients: safeTotalClients,
    totalPotentialBlocks,
    minimumRequiredBlocks,
    maximumUsableBlocks,
    requiredAverageVisitsPerBlock,
    totalRequestedCapacity,
    totalOperationalCapacity,
    totalHistoricalCapacity,
    totalTruckCapacityUnits,
    maxOperationalBlockCapacity,
    coverageSafetyBufferVisits,
    requestedFullCoverageImpossible: safeTotalClients > totalRequestedCapacity,
    operationalFullCoverageImpossible: safeTotalClients > totalOperationalCapacity,
    operationalCoverageBufferImpossible: totalOperationalCapacity < (safeTotalClients + coverageSafetyBufferVisits),
    requestedShortfall: Math.max(0, safeTotalClients - totalRequestedCapacity),
    operationalShortfall: Math.max(0, safeTotalClients - totalOperationalCapacity)
  }
}

function resolveCoveragePlanningWindow({
  startDate,
  requestedPeriodDays,
  seedPeriodDays = requestedPeriodDays,
  commercials,
  totalClients,
  minVisits,
  maxVisits,
  capacityProfiles = new Map(),
  maxSearchPeriodDays = COVERAGE_AUTO_PERIOD_LIMIT_DAYS,
  allowAutoExtension = true
}) {
  const safeRequestedPeriodDays = Math.max(1, Number(requestedPeriodDays || 1))
  const safeMaxSearchPeriodDays = Math.max(
    safeRequestedPeriodDays,
    Number(maxSearchPeriodDays || safeRequestedPeriodDays)
  )
  const requestedWindow = buildCoverageCapacityWindow(
    startDate,
    safeRequestedPeriodDays,
    commercials,
    totalClients,
    minVisits,
    maxVisits,
    capacityProfiles
  )

  const safeSeedPeriodDays = Math.max(
    safeRequestedPeriodDays,
    Math.min(safeMaxSearchPeriodDays, Number(seedPeriodDays || safeRequestedPeriodDays))
  )
  let currentPeriodDays = safeSeedPeriodDays
  let effectiveWindow = currentPeriodDays === safeRequestedPeriodDays
    ? requestedWindow
    : buildCoverageCapacityWindow(
        startDate,
        currentPeriodDays,
        commercials,
        totalClients,
        minVisits,
        maxVisits,
        capacityProfiles
      )

  while (
    allowAutoExtension &&
    effectiveWindow.operationalCoverageBufferImpossible &&
    currentPeriodDays < safeMaxSearchPeriodDays
  ) {
    currentPeriodDays += 1
    effectiveWindow = buildCoverageCapacityWindow(
      startDate,
      currentPeriodDays,
      commercials,
      totalClients,
      minVisits,
      maxVisits,
      capacityProfiles
    )
  }

  return {
    requestedWindow,
    effectiveWindow,
    periodWasExtended: currentPeriodDays > safeRequestedPeriodDays,
    maxSearchPeriodDays: safeMaxSearchPeriodDays,
    extensionLimitReached: effectiveWindow.operationalFullCoverageImpossible,
    recommendedPeriodDays: effectiveWindow.operationalFullCoverageImpossible
      ? null
      : currentPeriodDays
  }
}

async function fetchCommercialOptions({ fresh = false } = {}) {
  const now = Date.now()
  if (!fresh && commercialOptionsCache.data !== null && commercialOptionsCache.expiresAt > now) {
    return commercialOptionsCache.data
  }

  if (commercialOptionsCache.pending) {
    return commercialOptionsCache.pending
  }

  commercialOptionsCache.pending = (async () => {
    const rows = await queryAsync(`
      SELECT
        u.code AS commercial,
        NULLIF(TRIM(CONCAT(COALESCE(u.prenom, ''), ' ', COALESCE(u.nom, ''))), '') AS full_name
      FROM users u
      WHERE u.isactif = 1
        AND COALESCE(u.isadmin, 0) = 0
        AND u.deleted_at IS NULL
        AND u.role_code = 'commercial'
        AND u.type IN ('prevendeur', 'cashvan', 'cashvan_livreur')
        AND u.code IS NOT NULL
        AND u.code <> ''
        AND EXISTS (
          SELECT 1
          FROM clients c
          WHERE c.user_code = u.code
            AND c.deleted_at IS NULL
            AND c.isactif = '1'
            AND EXISTS (
              SELECT 1
              FROM entetecommercials e
              WHERE e.client_code = c.code
                AND e.deleted_at IS NULL
                AND e.type IN ('facture', 'bl', 'blf')
                AND (
                  e.commercial_code = u.code
                  OR e.user_code = u.code
                )
            )
        )
      ORDER BY COALESCE(u.ordre, 999999), u.code
    `)

    const data = (rows || [])
      .map(row => {
        const value = String(row.commercial || '').trim()
        const fullName = String(row.full_name || '').trim()
        return {
          value,
          label: fullName ? `${fullName} (${value})` : `Commercial ${value}`
        }
      })
      .filter(item => item.value)

    commercialOptionsCache.data = data
    commercialOptionsCache.expiresAt = Date.now() + COMMERCIAL_OPTIONS_CACHE_TTL_MS

    return data
  })()

  try {
    return await commercialOptionsCache.pending
  } finally {
    commercialOptionsCache.pending = null
  }
}

function resolveCoverageClientScope({
  selectedCommercialCodes = [],
  selectedClientIds = [],
  availableCommercialCodes = []
} = {}) {
  const normalizedSelectedCommercialCodes = [...new Set(
    (Array.isArray(selectedCommercialCodes) ? selectedCommercialCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )]
  const normalizedSelectedClientIds = [...new Set(
    (Array.isArray(selectedClientIds) ? selectedClientIds : [])
      .map(value => normalizeClientId(value))
      .filter(Boolean)
  )]
  const normalizedAvailableCommercialCodes = [...new Set(
    (Array.isArray(availableCommercialCodes) ? availableCommercialCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )]
  const selectedCommercialSet = new Set(normalizedSelectedCommercialCodes)
  const selectedClientIdSet = new Set(normalizedSelectedClientIds)
  const allCommercialsSelected = normalizedSelectedCommercialCodes.length === 0 || (
    normalizedAvailableCommercialCodes.length > 0 &&
    normalizedSelectedCommercialCodes.length === normalizedAvailableCommercialCodes.length
  )
  const commercialFilterApplied = !allCommercialsSelected && selectedCommercialSet.size > 0
  const explicitClientIdsApplied = selectedClientIdSet.size > 0
  let mode = 'all_active_clients'

  if (commercialFilterApplied && explicitClientIdsApplied) {
    mode = 'specific_commercial_with_client_ids'
  } else if (commercialFilterApplied) {
    mode = 'specific_commercial'
  } else if (explicitClientIdsApplied) {
    mode = 'explicit_client_ids'
  }

  return {
    mode,
    selectedCommercialCodes: normalizedSelectedCommercialCodes,
    selectedCommercialSet,
    selectedCommercialCodesCount: allCommercialsSelected
      ? normalizedAvailableCommercialCodes.length
      : normalizedSelectedCommercialCodes.length,
    selectedClientIds: normalizedSelectedClientIds,
    selectedClientIdSet,
    explicitClientIdsApplied,
    allCommercialsSelected,
    commercialFilterApplied,
    client_filter_applied: commercialFilterApplied || explicitClientIdsApplied
  }
}

function buildCoverageClientScopePayload(clientScope = null, activeClientsCount = 0) {
  const scope = clientScope && typeof clientScope === 'object' ? clientScope : {}
  return {
    mode: String(scope.mode || 'all_active_clients'),
    active_clients_count: Math.max(0, Number(activeClientsCount || 0) || 0),
    selected_commercial_codes_count: Math.max(0, Number(scope.selectedCommercialCodesCount || 0) || 0),
    client_filter_applied: Boolean(scope.client_filter_applied)
  }
}

function filterCoverageClientsByScope(clients = [], clientScope = null) {
  const scope = clientScope && typeof clientScope === 'object' ? clientScope : resolveCoverageClientScope()
  const list = Array.isArray(clients) ? clients : []

  return list
    .filter(client => (
      scope.selectedClientIdSet.size === 0 ||
      scope.selectedClientIdSet.has(normalizeClientId(client?.client_id))
    ))
    .filter(client => (
      !scope.commercialFilterApplied ||
      scope.selectedCommercialSet.has(String(client?.resolved_commercial_code || '').trim())
    ))
}

async function countCoverageActiveClientsLight({
  selectedCommercialCodes = [],
  selectedClientIds = [],
  availableCommercialCodes = [],
  clientScope = null,
  queryImpl = queryAsync
} = {}) {
  const resolvedClientScope = clientScope && typeof clientScope === 'object'
    ? clientScope
    : resolveCoverageClientScope({
        selectedCommercialCodes,
        selectedClientIds,
        availableCommercialCodes
      })
  const whereClauses = [
    'c.deleted_at IS NULL',
    "c.isactif = '1'"
  ]
  const params = []
  const clientAlias = 'c'
  const visitAlias = 'client_visit_activity_light'
  const documentAlias = 'client_doc_activity_light'
  const joins = []

  if (resolvedClientScope.commercialFilterApplied) {
    joins.push(buildCoverageClientVisitActivityJoin(clientAlias, visitAlias))
    joins.push(buildCoverageClientDocumentActivityJoin(clientAlias, documentAlias))
    const resolvedCommercialExpression = buildCoverageClientResolvedCommercialExpression({
      clientAlias,
      visitAlias,
      documentAlias
    })
    const placeholders = resolvedClientScope.selectedCommercialCodes.map(() => '?').join(', ')
    whereClauses.push(`TRIM(COALESCE(${resolvedCommercialExpression}, '')) IN (${placeholders})`)
    params.push(...resolvedClientScope.selectedCommercialCodes)
  }

  if (resolvedClientScope.selectedClientIdSet.size > 0) {
    const placeholders = [...resolvedClientScope.selectedClientIdSet].map(() => '?').join(', ')
    whereClauses.push(`CAST(c.id AS CHAR) IN (${placeholders})`)
    params.push(...resolvedClientScope.selectedClientIdSet)
  }

  const rows = await queryImpl(
    `
      SELECT COUNT(DISTINCT c.id) AS active_clients_count
      FROM clients c
      ${joins.join('\n      ')}
      WHERE ${whereClauses.join('\n        AND ')}
    `,
    params
  )

  return Number(rows?.[0]?.active_clients_count || 0)
}

function buildCoverageClientVisitActivityJoin(clientAlias = 'c', activityAlias = 'client_visit_activity') {
  return `
    LEFT JOIN (
      SELECT
        latest_visits.client_code,
        SUBSTRING_INDEX(
          GROUP_CONCAT(
            latest_visits.commercial_code
            ORDER BY latest_visits.activity_date DESC, latest_visits.visit_id DESC SEPARATOR ','
          ),
          ',',
          1
        ) AS commercial_code
      FROM (
        SELECT
          TRIM(v.client_code) AS client_code,
          TRIM(v.commercial_code) AS commercial_code,
          DATE(v.check_in_at) AS activity_date,
          v.id AS visit_id
        FROM client_visits v
        WHERE v.validation_status = 'validated'
          AND v.check_in_at IS NOT NULL
          AND TRIM(COALESCE(v.client_code, '')) <> ''
          AND TRIM(COALESCE(v.commercial_code, '')) <> ''
      ) latest_visits
      GROUP BY latest_visits.client_code
    ) ${activityAlias} ON ${activityAlias}.client_code = TRIM(${clientAlias}.code)
  `
}

function buildCoverageClientDocumentActivityJoin(clientAlias = 'c', activityAlias = 'client_doc_activity') {
  return `
    LEFT JOIN (
      SELECT
        latest_docs.client_code,
        SUBSTRING_INDEX(
          GROUP_CONCAT(
            latest_docs.commercial_code
            ORDER BY latest_docs.activity_date DESC, latest_docs.document_code DESC SEPARATOR ','
          ),
          ',',
          1
        ) AS commercial_code
      FROM (
        SELECT
          TRIM(e.client_code) AS client_code,
          COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) AS commercial_code,
          DATE(e.date) AS activity_date,
          e.code AS document_code
        FROM entetecommercials e
        WHERE e.deleted_at IS NULL
          AND e.type IN ('facture', 'bl', 'blf')
          AND TRIM(COALESCE(e.client_code, '')) <> ''
          AND COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) IS NOT NULL
      ) latest_docs
      GROUP BY latest_docs.client_code
    ) ${activityAlias} ON ${activityAlias}.client_code = TRIM(${clientAlias}.code)
  `
}

function buildCoverageClientResolvedCommercialExpression({
  clientAlias = 'c',
  visitAlias = 'client_visit_activity',
  documentAlias = 'client_doc_activity'
} = {}) {
  return `COALESCE(
    NULLIF(TRIM(${clientAlias}.user_code), ''),
    NULLIF(TRIM(${visitAlias}.commercial_code), ''),
    NULLIF(TRIM(${documentAlias}.commercial_code), '')
  )`
}

async function ensureDepotCoordinateColumns(connection = null) {
  // Certaines bases clients (schema ERP d'origine) n'ont pas ces colonnes : le depot est
  // alors identifie par son libelle mais sans coordonnees ni drapeau actif. On les ajoute
  // ici, sans ecraser une base qui les a deja (ex. notre propre schema de test).
  await ensureTableColumn('depots', 'latitude', 'DOUBLE DEFAULT NULL', connection)
  await ensureTableColumn('depots', 'longitude', 'DOUBLE DEFAULT NULL', connection)
  await ensureTableColumn('depots', 'actif', 'TINYINT(1) NOT NULL DEFAULT 1', connection)
}

async function resolveDepotOrigin(route, commercial) {
  if (!route && commercial) {
    // Commercial sans route choisie : son point de depart est celui de sa route principale
    // (route la plus frequente de ses clients actifs).
    try {
      const rows = await queryAsync(
        `SELECT routing_code AS route, COUNT(*) AS c FROM clients
         WHERE deleted_at IS NULL AND isactif = '1' AND user_code = ?
           AND routing_code IS NOT NULL AND routing_code <> ''
         GROUP BY routing_code ORDER BY c DESC LIMIT 1`,
        [commercial]
      )
      if (rows[0]?.route) return resolveDepotOrigin(String(rows[0].route).trim(), commercial)
    } catch (error) {
      console.error('Impossible de retrouver la route principale du commercial:', error.message)
    }
  }
  if (!route) {
    return getSharedDepotOrigin(route, commercial)
  }

  try {
    const rows = await queryAsync(
      `SELECT code, depot_code FROM routings WHERE code = ? LIMIT 1`,
      [route]
    )

    const routing = rows[0]
    if (!routing || !routing.depot_code) {
      return getSharedDepotOrigin(route, commercial)
    }

    await ensureDepotCoordinateColumns()

    const depotRows = await queryAsync(
      `SELECT code, libelle AS nom, latitude, longitude, adresse
       FROM depots
       WHERE code = ? AND actif = 1
       LIMIT 1`,
      [routing.depot_code]
    )

    const depot = depotRows[0]
    // Colonnes vides (NULL) : Number(null) vaut 0, une "position" en plein ocean. Seules de
    // vraies coordonnees (ni vides, ni 0, ni -1) comptent ; sinon on passe a la configuration.
    const isRealCoordinate = value => value !== null && value !== undefined && String(value).trim() !== '' &&
      Number.isFinite(Number(value)) && Number(value) !== 0 && Number(value) !== -1
    if (depot && isRealCoordinate(depot.latitude) && isRealCoordinate(depot.longitude)) {
      return buildDepotOrigin(depot, route, commercial, routing.depot_code)
    }

    const depotConfig = DEPOT_COORDS_BY_CODE[routing.depot_code]
    if (depotConfig) {
      return buildDepotOrigin(depotConfig, route, commercial, routing.depot_code)
    }

    return getSharedDepotOrigin(route, commercial, routing.depot_code)
  } catch (error) {
    console.error('Impossible de resoudre le depot de la route:', error.message)
    return getSharedDepotOrigin(route, commercial)
  }
}

// Capacite journaliere reelle d'un commercial pour le dashboard recouvrement : meme source
// que le Plan de Recouvrement (visites validees si assez d'historique, sinon activite de
// vente), par jour de semaine, sommee sur la periode. Sans commercial ou sans historique :
// aucune limite (applied=false).
async function resolveDashboardRecoveryCapacity({
  commercialCode,
  startDate,
  endDate,
  loadVisitProfiles = fetchCoverageValidatedVisitCapacityProfiles,
  loadSalesProfiles = fetchCoverageCommercialCapacityProfiles
} = {}) {
  const code = String(commercialCode || '').trim()
  if (!code || !startDate) {
    return { applied: false, reason: 'no_commercial_selected', max_clients: null }
  }

  let visitProfiles = new Map()
  let salesProfiles = new Map()
  try {
    visitProfiles = await loadVisitProfiles([code], startDate)
  } catch (error) {
    visitProfiles = new Map()
  }
  try {
    salesProfiles = await loadSalesProfiles([code], startDate)
  } catch (error) {
    salesProfiles = new Map()
  }

  const { capacityMode } = resolveCoverageCapacityMode({ visitProfiles, salesProfiles })
  const profiles = capacityMode === COVERAGE_CAPACITY_MODE_VALIDATED_VISIT ? visitProfiles : salesProfiles
  const profile = profiles instanceof Map ? profiles.get(code) : null
  if (!profile) {
    return { applied: false, reason: 'no_capacity_history', max_clients: null, capacity_mode: capacityMode }
  }

  const days = []
  const start = parseLocalDate(startDate)
  const end = parseLocalDate(endDate || startDate)
  for (let day = new Date(start); day <= end && days.length < 31; day = addLocalDays(day, 1)) {
    const dayProfile = profile.byDayIndex?.get(day.getDay()) || null
    const dayCapacity = Number(dayProfile?.client_capacity_limit || profile.overall?.client_capacity_limit || 0)
    days.push({
      date: formatLocalDate(day),
      max_clients: dayCapacity > 0 ? dayCapacity : null,
      source: dayProfile?.client_capacity_limit ? 'commercial_weekday' : 'commercial_overall'
    })
  }

  const total = days.reduce((sum, day) => sum + (Number(day.max_clients) || 0), 0)
  if (!(total > 0)) {
    return { applied: false, reason: 'no_capacity_history', max_clients: null, capacity_mode: capacityMode }
  }

  return {
    applied: true,
    reason: 'commercial_historical_capacity',
    max_clients: total,
    capacity_mode: capacityMode,
    confidence: String(profile.overall?.confidence || 'low'),
    days
  }
}

function splitClientObjective(sortedClients, maxClients, targetChiffre, { accrualField = 'chiffre_brut' } = {}) {
  const hasMaxClients = Number.isFinite(maxClients) && maxClients > 0
  const cappedClients = hasMaxClients ? sortedClients.slice(0, maxClients) : [...sortedClients]
  if (!targetChiffre || targetChiffre <= 0) {
    return {
      selected: cappedClients,
      suggestions: hasMaxClients ? sortedClients.slice(maxClients) : []
    }
  }

  const selected = []
  let cumulativeChiffre = 0

  for (const client of cappedClients) {
    selected.push(client)
    // Vente : on cumule le CA predit. Recouvrement : on cumule l'encours (dette) reel,
    // car le seuil saisi par l'utilisateur est un "seuil encours".
    cumulativeChiffre += Number(client[accrualField] ?? client.chiffre_brut ?? 0)
    if (cumulativeChiffre >= targetChiffre) {
      break
    }
  }

  return {
    selected,
    suggestions: [
      ...cappedClients.slice(selected.length),
      ...(hasMaxClients ? sortedClients.slice(maxClients) : [])
    ]
  }
}

const FRENCH_DAY_NAMES = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi']

function parseLocalDate(value) {
  if (!value) {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    return today
  }

  const [year, month, day] = String(value).slice(0, 10).split('-').map(Number)
  const parsed = new Date(year, (month || 1) - 1, day || 1)
  parsed.setHours(0, 0, 0, 0)
  return parsed
}

function formatLocalDate(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function normalizeDateOnly(value) {
  if (!value) return ''

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return formatLocalDate(value)
  }

  const rawValue = String(value).trim()
  if (!rawValue) return ''

  const isoMatch = rawValue.match(/^(\d{4}-\d{2}-\d{2})/)
  if (isoMatch) {
    return isoMatch[1]
  }

  const parsed = new Date(rawValue)
  if (!Number.isNaN(parsed.getTime())) {
    return formatLocalDate(parsed)
  }

  return ''
}

function addLocalDays(date, days) {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  next.setHours(0, 0, 0, 0)
  return next
}

function resolveFrenchDayLabel(dateValue, fallbackLabel = null) {
  const parsed = parseLocalDate(dateValue)
  const computed = FRENCH_DAY_NAMES[parsed.getDay()]
  return FRENCH_DAY_NAMES.includes(fallbackLabel) ? fallbackLabel : computed
}

function buildWorkingDays(startDateValue, periodDays) {
  const startDate = parseLocalDate(startDateValue)
  const days = []

  for (let offset = 0; offset < periodDays; offset += 1) {
    const current = addLocalDays(startDate, offset)

    days.push({
      date: formatLocalDate(current),
      dayIndex: current.getDay(),
      label: FRENCH_DAY_NAMES[current.getDay()]
    })
  }

  return days
}

function parseBooleanFlag(rawValue, defaultValue = false) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return defaultValue
  }

  if (typeof rawValue === 'boolean') {
    return rawValue
  }

  const normalized = String(rawValue).trim().toLowerCase()
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false
  return defaultValue
}

function parseWorkingDaySelection(rawValue) {
  const fallbackDays = [0, 1, 2, 3, 4, 5, 6]
  const list = Array.isArray(rawValue)
    ? rawValue
    : typeof rawValue === 'string' && rawValue.trim()
      ? rawValue.split(',')
      : []

  const normalizedDays = [...new Set(
    list
      .map(value => Number.parseInt(value, 10))
      .filter(value => Number.isFinite(value) && value >= 0 && value <= 6)
  )].sort((a, b) => a - b)

  return normalizedDays.length ? normalizedDays : fallbackDays
}

function parseCoverageAvailabilityPayload(rawValue) {
  if (!rawValue) return {}
  if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    return rawValue
  }

  if (typeof rawValue === 'string') {
    try {
      const parsed = JSON.parse(rawValue)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      return {}
    }
  }

  return {}
}

function normalizeCoverageDateList(values = []) {
  if (!Array.isArray(values)) return []

  return [...new Set(
    values
      .map(value => normalizeDateOnly(value))
      .filter(Boolean)
  )].sort()
}

function buildCoverageCommercialAvailability({
  planningDays,
  commercialCode,
  defaultMaxVisitsPerSlot,
  minDailyCaPerCommercial,
  rawAvailabilityEntry
}) {
  const entry = rawAvailabilityEntry && typeof rawAvailabilityEntry === 'object'
    ? rawAvailabilityEntry
    : {}
  const workingDaySet = new Set(
    (Array.isArray(entry.working_days) ? entry.working_days : [])
      .map(value => Number.parseInt(value, 10))
      .filter(value => Number.isFinite(value) && value >= 0 && value <= 6)
  )
  const applicablePlanningDays = workingDaySet.size
    ? planningDays.filter(day => workingDaySet.has(day.dayIndex))
    : planningDays
  const availableDatesInput = normalizeCoverageDateList(entry.available_dates)
  const unavailableDates = new Set(normalizeCoverageDateList(entry.unavailable_dates))
  const planningDateSet = new Set(applicablePlanningDays.map(day => day.date))
  const baselineDates = availableDatesInput.length
    ? availableDatesInput.filter(date => planningDateSet.has(date))
    : applicablePlanningDays.map(day => day.date).filter(date => !unavailableDates.has(date))

  const maxVisitsByDate = {}
  const hardMaxVisitsByDate = {}
  const minCaByDate = {}
  const maxLoadUnitsByDate = {}
  baselineDates.forEach(date => {
    const rawMaxVisits = entry.max_visits_by_date?.[date]
    const parsedMaxVisits = Number.parseInt(rawMaxVisits, 10)
    maxVisitsByDate[date] = Number.isFinite(parsedMaxVisits) && parsedMaxVisits > 0
      ? Math.min(250, parsedMaxVisits)
      : defaultMaxVisitsPerSlot

    const rawHardMaxVisits = entry.hard_max_visits_by_date?.[date] ?? entry.max_visits_hard_by_date?.[date]
    const parsedHardMaxVisits = Number.parseInt(rawHardMaxVisits, 10)
    if (Number.isFinite(parsedHardMaxVisits) && parsedHardMaxVisits > 0) {
      hardMaxVisitsByDate[date] = Math.min(250, parsedHardMaxVisits)
    }

    const rawMinCa = Number(entry.min_ca_by_date?.[date])
    minCaByDate[date] = Number.isFinite(rawMinCa) && rawMinCa > 0
      ? roundScore(rawMinCa)
      : roundScore(minDailyCaPerCommercial)

    const rawMaxLoadUnits = Number(
      entry.max_load_units_by_date?.[date] ??
      entry.hard_max_load_units_by_date?.[date]
    )
    if (Number.isFinite(rawMaxLoadUnits) && rawMaxLoadUnits > 0) {
      maxLoadUnitsByDate[date] = roundScore(rawMaxLoadUnits)
    }
  })

  return {
    commercialCode,
    availableDates: baselineDates,
    maxVisitsByDate,
    hardMaxVisitsByDate,
    minCaByDate,
    maxLoadUnitsByDate
  }
}

function assertCoverageConstraintPayload(payload = {}) {
  const commercials = Array.isArray(payload.commercials) ? payload.commercials : []
  const clients = Array.isArray(payload.clients) ? payload.clients : []

  commercials.forEach(commercial => {
    const availableDates = new Set(
      (Array.isArray(commercial.available_dates) ? commercial.available_dates : [])
        .map(value => normalizeDateOnly(value))
        .filter(Boolean)
    )

    Object.entries(commercial.hard_capacity_by_date || {}).forEach(([dateKey, value]) => {
      const dateIso = normalizeDateOnly(dateKey)
      if (!dateIso || !Number.isFinite(Number(value)) || Number(value) <= 0) return
      if (!availableDates.has(dateIso)) {
        throw new Error(`Coverage hard capacity references unavailable slot ${commercial.code || commercial.commercial_code}:${dateIso}.`)
      }
      if (!commercial.hard_capacity_known_by_date?.[dateIso]) {
        throw new Error(`Coverage hard capacity is missing hard_capacity_known_by_date for ${commercial.code || commercial.commercial_code}:${dateIso}.`)
      }
    })

    Object.entries(commercial.max_load_units_by_date || {}).forEach(([dateKey, value]) => {
      const dateIso = normalizeDateOnly(dateKey)
      if (!dateIso || !Number.isFinite(Number(value)) || Number(value) <= 0) return
      if (!availableDates.has(dateIso)) {
        throw new Error(`Coverage truck capacity references unavailable slot ${commercial.code || commercial.commercial_code}:${dateIso}.`)
      }
    })
  })

  clients.forEach(client => {
    const allowedCommercialCodes = (Array.isArray(client.allowed_commercial_codes) ? client.allowed_commercial_codes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
    if (allowedCommercialCodes.length === 0) {
      throw new Error(`Coverage client ${client.client_id || client.client_code || '?'} has no allowed commercial codes.`)
    }
  })
}

function assertCoverageConstraintResult(payload = {}, result = {}) {
  const slotById = new Map()
  ;(Array.isArray(payload.commercials) ? payload.commercials : []).forEach(commercial => {
    ;(Array.isArray(commercial.available_dates) ? commercial.available_dates : []).forEach(dateIso => {
      const slotId = `${dateIso}::${commercial.code}`
      slotById.set(slotId, {
        commercial_code: commercial.code,
        hard_capacity: Number(commercial.hard_capacity_by_date?.[dateIso] || 0) || 0,
        max_load_units: Number(commercial.max_load_units_by_date?.[dateIso] || 0) || 0,
        max_route_minutes: Number(commercial.max_route_minutes_by_date?.[dateIso] || 0) || 0
      })
    })
  })

  const clientById = new Map(
    (Array.isArray(payload.clients) ? payload.clients : [])
      .map(client => [String(client.client_id || '').trim(), client])
      .filter(entry => entry[0])
  )

  ;(Array.isArray(result.blocks) ? result.blocks : []).forEach(block => {
    const slotId = String(block.slot_id || '').trim()
    const slot = slotById.get(slotId)
    if (!slot) return

    const plannedClients = Array.isArray(block.clients) ? block.clients : []
    if (slot.hard_capacity > 0 && plannedClients.length > slot.hard_capacity) {
      throw new Error(`Coverage result exceeds hard capacity on ${slotId}.`)
    }

    if (slot.max_load_units > 0) {
      const plannedLoadUnits = plannedClients.reduce((sum, client) => sum + (Number(client.predicted_load_units || 0) || 0), 0)
      if (plannedLoadUnits > slot.max_load_units + 1e-9) {
        throw new Error(`Coverage result exceeds truck capacity on ${slotId}.`)
      }
    }
    const routeMinutesWithoutBreak = Number(block.time?.route_minutes_without_break || 0) || 0
    if (slot.max_route_minutes > 0 && Boolean(block.time?.time_capacity_known) && routeMinutesWithoutBreak > slot.max_route_minutes + 1e-9) {
      throw new Error(`Coverage result exceeds route time on ${slotId}.`)
    }

    plannedClients.forEach(client => {
      const clientId = String(client.client_id || '').trim()
      const payloadClient = clientById.get(clientId)
      const allowedCodes = (Array.isArray(payloadClient?.allowed_commercial_codes) ? payloadClient.allowed_commercial_codes : [])
        .map(value => String(value || '').trim())
        .filter(Boolean)
      if (allowedCodes.length && !allowedCodes.includes(slot.commercial_code)) {
        throw new Error(`Coverage result assigned forbidden commercial ${slot.commercial_code} to client ${clientId}.`)
      }
    })
  })
}

function roundRecoveryMoney(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function buildCoverageRecoveryPayloadFields(profile = null) {
  const credit = profile?.credit || {}
  const paymentBehavior = profile?.payment_behavior || {}
  const recovery = profile?.recovery || {}
  const sources = profile?.sources || {}

  const totalBalance = Number(credit.total_balance)
  const dueAmount = Number(credit.due_amount)
  const daysPastDue = Number(credit.days_past_due)
  const daysSinceExpectedPayment = Number(paymentBehavior.days_since_expected_payment)
  const paymentCadenceDays = Number(paymentBehavior.payment_cadence_days)
  const missedPaymentCycles = Number(paymentBehavior.missed_payment_cycles)
  const usualPaymentAmount = Number(paymentBehavior.usual_payment_amount)
  const paymentBehaviorScore = Number(paymentBehavior.payment_behavior_score)
  const expectedCollectionToday = Number(recovery.expected_collection_today)
  const expectedCollectionTodayKnown = recovery.expected_collection_today !== null &&
    recovery.expected_collection_today !== undefined &&
    Number.isFinite(expectedCollectionToday)
  const remainingAfterPayment = Number(recovery.remaining_balance_after_expected_payment)
  const recoveryPriorityScore = Number(recovery.collection_priority_score)
  const cadenceAvailable = Boolean(paymentBehavior.payment_cadence_available)

  const recoveryDataKnown = [
    Number.isFinite(totalBalance),
    Number.isFinite(dueAmount),
    Number.isFinite(daysPastDue),
    Boolean(String(paymentBehavior.expected_next_payment_date || '').trim()),
    Number.isFinite(daysSinceExpectedPayment),
    Number.isFinite(paymentBehaviorScore),
    Number.isFinite(recoveryPriorityScore)
  ].some(Boolean)

  const recoverySourceParts = []
  if (sources.credit) recoverySourceParts.push(`credit:${String(sources.credit).trim()}`)
  if (sources.payments) recoverySourceParts.push(`payments:${String(sources.payments).trim()}`)

  return {
    // Dette : deux valeurs distinctes du montant prevu aujourd'hui.
    recovery_total_balance: Number.isFinite(totalBalance)
      ? roundRecoveryMoney(Math.max(0, totalBalance))
      : null,
    recovery_total_credit_balance: Number.isFinite(totalBalance)
      ? roundRecoveryMoney(Math.max(0, totalBalance))
      : null,
    recovery_due_amount: Number.isFinite(dueAmount)
      ? roundRecoveryMoney(Math.max(0, dueAmount))
      : null,
    recovery_due_credit_balance: Number.isFinite(dueAmount)
      ? roundRecoveryMoney(Math.max(0, dueAmount))
      : null,
    recovery_days_past_due: Number.isFinite(daysPastDue)
      ? Math.max(0, Math.round(daysPastDue))
      : null,
    // Paiement habituel du client (mediane recente, moyenne en repli).
    recovery_usual_payment_amount: Number.isFinite(usualPaymentAmount) && usualPaymentAmount > 0
      ? roundScore(usualPaymentAmount)
      : null,
    // Cadence : disponible / non disponible + les deux dates distinctes.
    recovery_payment_cadence_available: cadenceAvailable,
    recovery_payment_cadence_days: cadenceAvailable && Number.isFinite(paymentCadenceDays) && paymentCadenceDays > 0
      ? roundScore(paymentCadenceDays)
      : null,
    recovery_invoice_due_date: String(paymentBehavior.invoice_due_date || '').trim() || null,
    recovery_cadence_expected_payment_date: cadenceAvailable
      ? (String(paymentBehavior.cadence_expected_payment_date || '').trim() || null)
      : null,
    recovery_expected_next_payment_date: String(paymentBehavior.expected_next_payment_date || '').trim() || null,
    recovery_expected_next_payment_date_source: String(paymentBehavior.expected_next_payment_date_source || '').trim() || null,
    recovery_days_since_expected_payment: Number.isFinite(daysSinceExpectedPayment)
      ? Math.max(0, Math.round(daysSinceExpectedPayment))
      : null,
    recovery_missed_payment_cycles: cadenceAvailable && Number.isFinite(missedPaymentCycles)
      ? roundScore(Math.max(0, missedPaymentCycles))
      : null,
    recovery_payment_behavior_score: Number.isFinite(paymentBehaviorScore)
      ? roundScore(Math.max(0, Math.min(100, paymentBehaviorScore)))
      : null,
    // Montant PREVU aujourd'hui : estimation comportementale. null = non estimable.
    recovery_expected_collection_today: expectedCollectionTodayKnown
      ? roundScore(Math.max(0, expectedCollectionToday))
      : null,
    recovery_expected_collection_confidence: String(recovery.expected_collection_confidence || 'not_estimable'),
    recovery_expected_collection_reason: String(recovery.expected_collection_reason || 'insufficient_payment_history'),
    recovery_remaining_balance_after_expected_payment: Number.isFinite(remainingAfterPayment)
      ? roundRecoveryMoney(Math.max(0, remainingAfterPayment))
      : null,
    // Alias retro-compatible (0 quand non estimable, jamais la dette).
    recovery_expected_collection_amount: expectedCollectionTodayKnown
      ? roundScore(Math.max(0, expectedCollectionToday))
      : (recovery.expected_collection_today === null ? 0 : null),
    recovery_priority_score: Number.isFinite(recoveryPriorityScore)
      ? roundScore(Math.max(0, Math.min(100, recoveryPriorityScore)))
      : null,
    recovery_has_impaye: Number(profile?.legacy?.has_impaye || 0) === 1,
    recovery_data_known: recoveryDataKnown,
    recovery_source: recoverySourceParts.length ? recoverySourceParts.join('|') : null,
    // Historique du dernier passage de recouvrement (audit + affichage). Aucun impact sur
    // le score : simple contexte pour le commercial.
    recovery_previous_outcome: recovery.previous_outcome || null,
    recovery_previous_visit_date: recovery.previous_visit_date || null,
    recovery_previous_next_follow_up_date: recovery.previous_next_follow_up_date || null,
    recovery_previous_return_reason: recovery.previous_return_reason || null,
    recovery_outcome_adjusted_amount: Number.isFinite(Number(recovery.outcome_adjusted_amount))
      ? roundScore(Math.max(0, Number(recovery.outcome_adjusted_amount)))
      : null
  }
}

// Descripteur du score de recouvrement expose dans les diagnostics : permet a l'UI
// d'afficher la formule exacte. Le score est DETERMINISTE, sans distance et SANS le
// montant prevu aujourd'hui (valeur distincte).
const RECOVERY_SCORE_DESCRIPTOR = Object.freeze({
  deterministic: true,
  population_relative: false,
  includes_distance: false,
  includes_expected_collection: false,
  range: [0, 100],
  weights: { ...RECOVERY_SCORE_WEIGHTS },
  formula: 'score = 70 x min(log10(1 + dette) / log10(1 + 100000), 1) + 30 x min(retard_jours / 90, 1)',
  components: {
    debt_amount: 'Montant du (echu, ou total si rien n est echu) en DT, echelle logarithmique plafonnee a 100 000 DT',
    overdue_days: 'Jours de retard du plus ancien BL non solde, plafonnes a 90 jours'
  }
})

async function fetchCoverageCommercialCapacityProfiles(commercialCodes = [], startDate, options = {}) {
  const normalizedCodes = [...new Set(
    (Array.isArray(commercialCodes) ? commercialCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )]

  if (!normalizedCodes.length || !startDate) {
    return new Map()
  }

  const cacheKey = buildCoverageHistoryCacheKey({
    name: 'salesCapacityProfiles',
    startDate,
    historyWindowDays: COVERAGE_HISTORY_WINDOW_DAYS,
    commercialCodes: normalizedCodes,
    documentFilters: COVERAGE_HISTORY_FILTERS_SALES_PROFILES,
    database: DB_CONFIG.database,
    logicalSchemaVersion: COVERAGE_HISTORY_SCHEMA_VERSION,
    sqlVersion: 'sales_capacity_profiles_sql_v2',
    codeVersion: COVERAGE_HISTORY_CODE_VERSION,
    dataVersion: COVERAGE_DATA_VERSION,
    ...(options.historySourceRevision ? { extraContext: { source_revision: options.historySourceRevision } } : {})
  })

  return coverageHistoryCache.getOrCreate({
    key: cacheKey,
    type: 'sales_profiles',
    metrics: options.cacheMetrics,
    bypass: Boolean(options.historyCacheBypass),
    build: async () => {
      return runCoveragePerfStage(options.perfTracker, 'load_sales_profiles', async () => {
        const commercialFilter = buildInClause(
          "COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), ''))",
          normalizedCodes
        )

        const activityRows = await queryAsync(
          `
            SELECT
              COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) AS commercial_code,
              DATE(e.date) AS activity_date,
              DAYOFWEEK(DATE(e.date)) - 1 AS day_index,
              COUNT(DISTINCT TRIM(e.client_code)) AS unique_clients,
              SUM(CAST(COALESCE(l.quantite, '0') AS DECIMAL(15,3))) AS total_quantity
            FROM entetecommercials e
            LEFT JOIN lignecommercials l ON l.entetecommercial_code = e.code
            WHERE e.deleted_at IS NULL
              AND e.type IN ('facture', 'bl', 'blf')
              AND COALESCE(TRIM(e.annule), '') <> '1'
              AND DATE(e.date) >= DATE_SUB(?, INTERVAL ${COVERAGE_HISTORY_WINDOW_DAYS} DAY)
              AND DATE(e.date) < ?
              ${commercialFilter.sql}
            GROUP BY commercial_code, activity_date, day_index
            ORDER BY commercial_code ASC, activity_date ASC
          `,
          [startDate, startDate, ...commercialFilter.params]
        )

        return buildCommercialCapacityProfiles(
          activityRows || [],
          [],
          COVERAGE_CAPACITY_MODE_SALES_PROXY
        )
      })
    }
  })
}

async function fetchCoverageValidatedVisitCapacityProfiles(commercialCodes = [], startDate, options = {}) {
  const normalizedCodes = [...new Set(
    (Array.isArray(commercialCodes) ? commercialCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )]

  if (!normalizedCodes.length || !startDate) {
    return new Map()
  }

  const cacheKey = buildCoverageHistoryCacheKey({
    name: 'validatedVisitCapacityProfiles',
    startDate,
    historyWindowDays: COVERAGE_HISTORY_WINDOW_DAYS,
    commercialCodes: normalizedCodes,
    documentFilters: COVERAGE_HISTORY_FILTERS_VALIDATED_VISITS,
    database: DB_CONFIG.database,
    logicalSchemaVersion: COVERAGE_HISTORY_SCHEMA_VERSION,
    sqlVersion: 'validated_visit_profiles_sql_v2',
    codeVersion: COVERAGE_HISTORY_CODE_VERSION,
    dataVersion: COVERAGE_DATA_VERSION,
    ...(options.historySourceRevision ? { extraContext: { source_revision: options.historySourceRevision } } : {})
  })

  return coverageHistoryCache.getOrCreate({
    key: cacheKey,
    type: 'validated_visit_profiles',
    metrics: options.cacheMetrics,
    bypass: Boolean(options.historyCacheBypass),
    build: async () => {
      return runCoveragePerfStage(options.perfTracker, 'load_validated_visits', async () => {
        const commercialFilter = buildInClause(
          "TRIM(v.commercial_code)",
          normalizedCodes
        )

        const activityRows = await queryAsync(
          `
            SELECT
              TRIM(v.commercial_code) AS commercial_code,
              DATE(v.check_in_at) AS activity_date,
              DAYOFWEEK(DATE(v.check_in_at)) - 1 AS day_index,
              COUNT(DISTINCT COALESCE(NULLIF(CAST(v.client_id AS CHAR), ''), CONCAT('code:', TRIM(v.client_code)))) AS unique_clients,
              0 AS total_quantity
            FROM client_visits v
            WHERE v.validation_status = 'validated'
              AND v.check_in_at IS NOT NULL
              AND TRIM(COALESCE(v.commercial_code, '')) <> ''
              AND DATE(v.check_in_at) >= DATE_SUB(?, INTERVAL ${COVERAGE_HISTORY_WINDOW_DAYS} DAY)
              AND DATE(v.check_in_at) < ?
              ${commercialFilter.sql}
            GROUP BY commercial_code, activity_date, day_index
            ORDER BY commercial_code ASC, activity_date ASC
          `,
          [startDate, startDate, ...commercialFilter.params]
        )

        return buildCommercialCapacityProfiles(
          activityRows || [],
          [],
          COVERAGE_CAPACITY_MODE_VALIDATED_VISIT
        )
      })
    }
  })
}

function buildCoveragePlannerMessage(result = {}) {
  if (String(result.user_message || '').trim()) {
    return String(result.user_message).trim()
  }

  const summary = result.summary || {}
  const diagnostics = result.diagnostics || {}
  const operational = result.operational || {}
  const clientsToCover = Number(summary.clients_to_cover || 0)
  const coveredClients = Number(summary.unique_clients_covered || 0)
  const missingClients = Number(summary.missing_clients_count || 0)
  const duplicateClients = Number(summary.duplicate_clients_count || 0)
  const usedSlots = Number(summary.used_slots || 0)
  const capacityMode = String(summary.capacity_mode || operational.capacity_mode || '').trim()
  const operationalCapacityKnown = Boolean(
    summary.operational_capacity_known ??
    operational.operational_capacity_known
  )

  if (!operationalCapacityKnown && capacityMode === COVERAGE_CAPACITY_MODE_SALES_PROXY) {
    return 'Le plan couvre les clients et repartit la charge selon l activite de vente historique. La faisabilite terrain reste a confirmer, car les visites reelles, les durees et les temps de trajet ne sont pas encore mesures.'
  }

  if (operational.status === 'under_tension' || operational.status === 'critical_overload') {
    return 'La couverture complete necessite une charge superieure aux capacites historiques. Consultez les commerciaux surcharges ou augmentez la periode / les ressources.'
  }

  if (result.status === 'success') {
    const notes = [
      `${coveredClients} client(s) uniques planifies sur ${usedSlots} block(s).`,
      Number(summary.total_ca_shortfall || 0) > 0
        ? `Deficit CA restant: ${Number(summary.total_ca_shortfall || 0).toFixed(1)} TND.`
        : 'Aucun deficit CA residuel.',
      diagnostics.invalid_gps_clients?.length
        ? `${diagnostics.invalid_gps_clients.length} client(s) sans GPS valide ont ete conserves dans le plan.`
        : null
    ].filter(Boolean)
    return notes.join(' ')
  }

  if (result.reason === 'insufficient_commercial_capacity') {
    return `Capacite insuffisante pour ${result.commercial || 'le commercial'}: ${result.clients_required || 0} client(s) a couvrir pour ${result.capacity || 0} visite(s) disponibles.`
  }

  if (result.reason === 'insufficient_visit_capacity') {
    return `Capacites physiques insuffisantes: ${clientsToCover} client(s) obligatoires pour ${Number(summary.total_capacity || 0)} visite(s) disponibles apres application des limites dures.`
  }

  if (result.reason === 'deadline_or_commercial_unreachable') {
    return `Au moins ${diagnostics.deadline_issues?.length || 0} client(s) ne peuvent pas etre places avant leur date limite ou sur un commercial autorise.`
  }

  if (result.reason === 'physical_slot_unreachable') {
    return 'Au moins un client depasse la capacite physique de tous les slots compatibles vendeurs/camions.'
  }

  if (result.reason === 'daily_ca_target_unreachable') {
    return 'Le CA minimum journalier par commercial est infaisable en mode strict avec les donnees actuelles.'
  }

  if (result.status === 'invalid') {
    return `Le plan retourne par le solveur est invalide: ${missingClients} manquant(s), ${duplicateClients} doublon(s).`
  }

  return result.message || "Le plan de couverture n'a pas pu etre calcule avec ces contraintes."
}

function buildCoveragePlanInputFromQuery(query = {}) {
  const normalizedCommercials = Array.isArray(query.commercials)
    ? query.commercials
    : (query.commercials ? parseCommercialSelection(query.commercials) : (
      query.commercial_codes ? parseCommercialSelection(query.commercial_codes) : undefined
    ))
  const normalizedClients = Array.isArray(query.clients)
    ? query.clients
    : (query.clients ? parseClientSelection(query.clients) : undefined)

  return {
    planning_mode: resolveCoveragePlanningMode(query.planning_mode),
    start_date: query.start_date,
    planning_start_date: query.planning_start_date,
    planning_horizon_days: query.planning_horizon_days,
    period_days: query.period_days,
    planning_days: query.planning_days,
    min_clients: query.min_clients ?? query.min_visits,
    max_clients: query.max_clients ?? query.max_visits,
    coverage_window_days: query.coverage_window_days,
    visit_frequency_days: query.visit_frequency_days || query.coverage_frequency_days,
    target_collection_amount: query.target_collection_amount,
    workday_hours: query.workday_hours,
    visit_service_minutes: query.visit_service_minutes,
    travel_speed_kmh: query.travel_speed_kmh,
    daily_max_mode: query.daily_max_mode,
    default_max_visits_per_slot: query.default_max_visits_per_slot || query.max_visits,
    min_daily_ca_per_commercial: query.min_daily_ca_per_commercial ?? query.min_daily_ca ?? query.min_total_ca,
    strict_ca: query.strict_ca,
    allow_commercial_reassignment: query.allow_commercial_reassignment,
    working_days: query.working_days,
    commercials: normalizedCommercials,
    commercial_codes: normalizedCommercials,
    clients: normalizedClients,
    commercial_availability: query.commercial_availability
  }
}

function parseOptionalCoverageMaxVisits(rawValue) {
  if (rawValue === '' || rawValue === null || rawValue === undefined) {
    return null
  }

  const parsed = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsed)) {
    return null
  }

  return Math.max(1, Math.min(250, parsed))
}

function parseCoverageTargetCollectionAmount(rawValue, planningMode) {
  if (planningMode !== COVERAGE_PLANNING_MODE_RECOVERY) {
    return { value: undefined }
  }

  if (rawValue === null || rawValue === undefined) {
    return { value: null }
  }

  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return { value: null }
  }

  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed < 0) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'target_collection_amount doit etre un nombre fini superieur ou egal a 0 en mode recovery_coverage.'
      }
    }
  }

  return { value: parsed }
}

function computeCoverageRecommendedMaxCapacity(clientsToCover, totalSlots) {
  const normalizedClients = Math.max(0, Number.parseInt(clientsToCover, 10) || 0)
  const normalizedSlots = Math.max(0, Number.parseInt(totalSlots, 10) || 0)
  if (normalizedClients <= 0 || normalizedSlots <= 0) {
    return 0
  }
  return Math.ceil(normalizedClients / normalizedSlots)
}

function buildCoverageBlockingReasons({
  analysisResult,
  planningContext
}) {
  const reasons = []
  const feasibility = analysisResult?.feasibility || {}
  const strictCa = analysisResult?.strict_ca || {}
  const unavailableSlotsRemoved = Math.max(
    0,
    Number(planningContext?.theoreticalTotalSlots || 0) - Number(planningContext?.totalSlots || 0)
  )

  const pushReason = (code, title, detail) => {
    if (!code || reasons.some(item => item.code === code)) return
    reasons.push({ code, title, detail })
  }

  switch (String(analysisResult?.reason || '').trim()) {
    case 'insufficient_visit_capacity':
      pushReason(
        'capacites_physiques_insuffisantes',
        'Capacites physiques insuffisantes',
        `${Number(feasibility.clients_to_cover || 0)} client(s) a couvrir pour ${Number(feasibility.configured_total_capacity || 0)} visite(s) disponibles apres application des limites dures.`
      )
      break
    case 'insufficient_commercial_capacity':
      pushReason(
        'capacite_portefeuille_fixe_insuffisante',
        'Capacite insuffisante pour un commercial ayant un portefeuille fixe',
        `${analysisResult?.feasibility?.commercial || 'Ce commercial'} doit couvrir ${Number(feasibility.clients_required || 0)} client(s), mais seulement ${Number(feasibility.capacity || 0)} visite(s) restent disponibles sur la periode.`
      )
      break
    case 'no_available_slots':
      pushReason(
        'indisponibilites_trop_nombreuses',
        'Indisponibilites trop nombreuses',
        `Aucun slot n'est disponible sur ${Number(planningContext?.activeDaysCount || 0)} jour(s) actif(s) pour les commerciaux selectionnes.`
      )
      break
    case 'deadline_or_commercial_unreachable':
      pushReason(
        unavailableSlotsRemoved > 0 ? 'indisponibilites_trop_nombreuses' : 'dates_limites_ou_portefeuille_bloquant',
        unavailableSlotsRemoved > 0 ? 'Indisponibilites trop nombreuses' : 'Dates limites ou portefeuille bloquant',
        unavailableSlotsRemoved > 0
          ? `Les indisponibilites retirent ${unavailableSlotsRemoved} slot(s), ce qui laisse certains clients sans date ou sans commercial possible avant leur echeance.`
          : `Au moins ${Array.isArray(feasibility.details) ? feasibility.details.length : 0} client(s) n'ont aucun slot compatible avant leur date limite.`
      )
      break
    case 'physical_slot_unreachable':
      pushReason(
        'contraintes_physiques_insuffisantes',
        'Contraintes physiques vendeurs/camions insuffisantes',
        Array.isArray(feasibility.details) && feasibility.details.length
          ? `Au moins ${feasibility.details.length} client(s) ont une charge previsionnelle superieure a la capacite de tous les slots compatibles.`
          : 'Au moins un client ne peut pas etre place sans depasser les capacites physiques disponibles.'
      )
      break
    default:
      break
  }

  if (strictCa.enabled && strictCa.possible === false) {
    const totalRequiredCa = Number(strictCa.total_required_ca || 0)
    const totalPossibleCa = Number(strictCa.total_possible_ca || 0)
    const strictCaIssues = Array.isArray(strictCa.issues) ? strictCa.issues.length : 0
    pushReason(
      'objectif_ca_impossible_strict',
      'Objectif CA impossible en mode strict',
      totalRequiredCa > totalPossibleCa
        ? `Le CA minimum cumule demande est de ${totalRequiredCa.toFixed(1)} TND, alors que le potentiel total disponible atteint ${totalPossibleCa.toFixed(1)} TND.`
        : `${strictCaIssues} slot(s) ne peuvent pas atteindre leur CA minimum journalier, meme avec la meilleure affectation theorique.`
    )
  }

  return reasons
}

function hasCoverageAdjustedParameters(planningContext) {
  return (
    Number(planningContext?.adjustedTargetMaxVisitsPerSlot || 0) > Number(planningContext?.requestedUserMaxVisits || 0) ||
    Number(planningContext?.normalizedUserMinVisits || 0) !== Number(planningContext?.requestedUserMinVisits || 0)
  )
}

function resolveCoverageGuaranteeStatus() {
  return 'single_visit_only'
}

function buildCoverageSingleVisitDisclaimer(planningContext) {
  const coverageWindowDays = Number(
    planningContext?.coverageWindowDays ??
    planningContext?.visitFrequencyDays ??
    DEFAULT_COVERAGE_WINDOW_DAYS
  )
  return `Ce plan repartit une visite par client sur l horizon. La couverture recurrente tous les ${coverageWindowDays} jours n est pas encore garantie.`
}

function resolveCoverageBlockEstimatedMinutes(block = {}) {
  const rawValue = (
    block?.total_estimated_minutes ??
    block?.time?.route_minutes_with_break ??
    block?.time?.route_minutes_total ??
    block?.time?.route_minutes ??
    block?.estimated_duration_minutes
  )
  const normalized = Number(rawValue)
  return Number.isFinite(normalized) ? normalized : null
}

function buildCoverageCapacityMessage(planningContext, summary = {}, blocks = []) {
  const requestedUserMaxVisits = Math.max(0, Number(planningContext?.requestedUserMaxVisits || 0))
  const capacityDeficit = Math.max(0, Number(planningContext?.capacityPrecheck?.capacity_deficit || 0))
  const missingClientsCount = Math.max(0, Number(summary?.missing_clients_count || 0))
  const blocksAboveUserMax = requestedUserMaxVisits > 0
    ? blocks.filter(block => Number(block?.over_requested_max_by || 0) > 0).length
    : 0
  const maximumBlockOverage = requestedUserMaxVisits > 0
    ? blocks.reduce((maxValue, block) => Math.max(maxValue, Number(block?.over_requested_max_by || 0)), 0)
    : 0

  if (planningContext?.dailyMaxMode === DAILY_MAX_MODE_STRICT) {
    if (missingClientsCount > 0) {
      return `Mode maximum strict: ${missingClientsCount} client(s) restent non planifies pour respecter le maximum quotidien de ${requestedUserMaxVisits} client(s).`
    }
    if (requestedUserMaxVisits > 0) {
      return `Mode maximum strict: aucun block ne depasse ${requestedUserMaxVisits} client(s).`
    }
    return 'Mode maximum strict actif.'
  }

  if (capacityDeficit > 0 && blocksAboveUserMax > 0) {
    return `La capacite demandee est insuffisante de ${capacityDeficit} visite(s). Pour couvrir les clients, ${blocksAboveUserMax} block(s) depassent le maximum demande, jusqu a +${maximumBlockOverage}.`
  }
  if (capacityDeficit > 0) {
    return `La capacite demandee est insuffisante de ${capacityDeficit} visite(s). En mode flexible, certains blocks peuvent depasser le maximum demande.`
  }
  if (requestedUserMaxVisits > 0) {
    return `Mode maximum flexible: le seuil demande reste ${requestedUserMaxVisits} client(s) par block, avec depassement autorise uniquement si necessaire.`
  }
  return 'Mode maximum flexible actif.'
}

function buildCoverageResponseMessage(result = {}, planningContext, summary = {}, blocks = []) {
  const parts = [
    buildCoveragePlannerMessage(result),
    buildCoverageCapacityMessage(planningContext, summary, blocks),
    buildCoverageSingleVisitDisclaimer(planningContext)
  ].filter(Boolean)

  return [...new Set(parts)].join(' ')
}

function buildCoverageCapacityPrecheck(planningContext) {
  const basePrecheck = planningContext?.capacityPrecheck && typeof planningContext.capacityPrecheck === 'object'
    ? planningContext.capacityPrecheck
    : {}

  return {
    active_clients_count: Number(basePrecheck.active_clients_count || planningContext?.selectedClientsCount || 0),
    required_visits_count: Number(basePrecheck.required_visits_count || planningContext?.requiredVisitsCount || 0),
    available_slots_count: Number(basePrecheck.available_slots_count || planningContext?.theoreticalTotalSlots || 0),
    available_slots_after_constraints_count: Number(basePrecheck.available_slots_after_constraints_count || planningContext?.totalSlots || 0),
    strict_capacity: Number(basePrecheck.strict_capacity || 0),
    capacity_deficit: Number(basePrecheck.capacity_deficit || 0),
    minimum_required_average: Number(basePrecheck.minimum_required_average || 0),
    minimum_required_peak_estimate: Number(basePrecheck.minimum_required_peak_estimate || 0),
    feasibility_status: String(basePrecheck.feasibility_status || 'unknown'),
    coverage_guarantee_status: resolveCoverageGuaranteeStatus(),
    planning_horizon_days: Number(planningContext?.planningHorizonDays || planningContext?.planningDays || 0),
    coverage_window_days: Number(planningContext?.coverageWindowDays || planningContext?.visitFrequencyDays || DEFAULT_COVERAGE_WINDOW_DAYS),
    daily_max_mode: String(planningContext?.dailyMaxMode || DEFAULT_DAILY_MAX_MODE)
  }
}

// L'optimiseur Python ne renvoie qu'un sous-ensemble des champs recovery_* (ceux qu'il
// utilise). Les champs d'affichage (montant prevu du jour, confiance, paiement habituel,
// cadence...) sont repris du payload envoye, sinon le front retombe sur
// recovery_expected_collection_amount avec une confiance par defaut "non estimable".
// Seuls les champs ABSENTS de la reponse sont completes.
function restoreCoverageRecoveryClientFields(clients = [], payloadClientById = new Map()) {
  return clients.map(client => {
    const payloadClient = payloadClientById.get(String(client?.client_id ?? '').trim())
    if (!payloadClient) return client
    const restored = { ...client }
    Object.keys(payloadClient).forEach(key => {
      if (key.startsWith('recovery_') && restored[key] === undefined) {
        restored[key] = payloadClient[key]
      }
    })
    return restored
  })
}

function decorateCoverageBlocks(blocks = [], planningContext, payloadClients = []) {
  const requestedUserMaxVisits = Math.max(0, Number(planningContext?.requestedUserMaxVisits || 0))
  const payloadClientById = new Map(
    (Array.isArray(payloadClients) ? payloadClients : [])
      .map(client => [String(client?.client_id ?? '').trim(), client])
  )

  return (Array.isArray(blocks) ? blocks : []).map(block => {
    const clientsCount = Number(block?.clients_count || 0)
    const totalEstimatedMinutes = resolveCoverageBlockEstimatedMinutes(block)
    const maxRouteMinutes = Number(block?.time?.max_route_minutes ?? 0)
    const workdayLimitKnown = Number.isFinite(maxRouteMinutes) && maxRouteMinutes > 0
    const exceedsWorkday = Boolean(
      workdayLimitKnown &&
      totalEstimatedMinutes != null &&
      totalEstimatedMinutes > maxRouteMinutes
    )
    const overRequestedMaxBy = requestedUserMaxVisits > 0 && clientsCount > requestedUserMaxVisits
      ? clientsCount - requestedUserMaxVisits
      : 0

    return {
      ...block,
      ...(Array.isArray(block?.clients)
        ? { clients: restoreCoverageRecoveryClientFields(block.clients, payloadClientById) }
        : {}),
      total_estimated_minutes: totalEstimatedMinutes,
      workday_limit_known: workdayLimitKnown,
      exceeds_workday: exceedsWorkday,
      requested_user_max_visits: requestedUserMaxVisits || null,
      exceeds_requested_max: overRequestedMaxBy > 0,
      over_requested_max_by: overRequestedMaxBy
    }
  })
}

function decorateCoverageSummary(summary = {}, planningContext, blocks = []) {
  const requestedUserMaxVisits = Math.max(0, Number(planningContext?.requestedUserMaxVisits || 0))
  const usedBlocks = blocks.filter(block => Number(block?.clients_count || 0) > 0)
  const blocksAboveUserMax = requestedUserMaxVisits > 0
    ? usedBlocks.filter(block => Number(block?.over_requested_max_by || 0) > 0).length
    : 0
  const maximumBlockOverage = requestedUserMaxVisits > 0
    ? usedBlocks.reduce((maxValue, block) => Math.max(maxValue, Number(block?.over_requested_max_by || 0)), 0)
    : 0
  const totalVisits = Number(summary?.total_visits || 0)
  const capacityPrecheck = buildCoverageCapacityPrecheck(planningContext)

  return {
    ...summary,
    planning_horizon_days: Number(planningContext?.planningHorizonDays || planningContext?.planningDays || 0),
    coverage_window_days: Number(planningContext?.coverageWindowDays || planningContext?.visitFrequencyDays || DEFAULT_COVERAGE_WINDOW_DAYS),
    daily_max_mode: String(planningContext?.dailyMaxMode || DEFAULT_DAILY_MAX_MODE),
    strict_capacity: capacityPrecheck.strict_capacity,
    required_visits_count: capacityPrecheck.required_visits_count,
    available_slots_count: capacityPrecheck.available_slots_count,
    capacity_deficit: capacityPrecheck.capacity_deficit,
    minimum_required_average: capacityPrecheck.minimum_required_average,
    minimum_required_peak_estimate: capacityPrecheck.minimum_required_peak_estimate,
    visits_planned_count: totalVisits,
    visits_non_planned_count: Number(summary?.missing_clients_count || 0),
    blocks_above_user_max: blocksAboveUserMax,
    maximum_block_overage: maximumBlockOverage,
    actual_average_clients_per_used_block: usedBlocks.length > 0 ? roundScore(totalVisits / usedBlocks.length) : 0,
    coverage_guarantee_status: resolveCoverageGuaranteeStatus()
  }
}

function buildCoveragePrecheckResponse(planningContext) {
  const capacityPrecheck = buildCoverageCapacityPrecheck(planningContext)
  const requestedUserMaxVisits = Math.max(0, Number(planningContext?.requestedUserMaxVisits || 0))
  const message = (
    planningContext?.dailyMaxMode === DAILY_MAX_MODE_STRICT && capacityPrecheck.capacity_deficit > 0
      ? `La capacite stricte demandee est insuffisante de ${capacityPrecheck.capacity_deficit} visite(s). En mode strict, certains clients resteront non planifies.`
      : planningContext?.dailyMaxMode === DAILY_MAX_MODE_FLEXIBLE && capacityPrecheck.capacity_deficit > 0
        ? `La capacite demandee est insuffisante de ${capacityPrecheck.capacity_deficit} visite(s). En mode flexible, certains blocks pourront depasser le maximum demande.`
        : requestedUserMaxVisits > 0
          ? `Capacite theorique stricte: ${capacityPrecheck.strict_capacity} visite(s) pour ${capacityPrecheck.required_visits_count} visite(s) requises.`
          : 'Resume de faisabilite calcule avant generation.'
  )

  return {
    status: 'ready',
    can_continue: true,
    client_scope: buildCoverageClientScopePayload(
      planningContext?.clientScope,
      capacityPrecheck.active_clients_count
    ),
    capacity_precheck: capacityPrecheck,
    request_context: buildCoverageRequestContext(planningContext, planningContext.strictCa),
    message: `${message} ${buildCoverageSingleVisitDisclaimer(planningContext)}`.trim()
  }
}

async function buildCoverageCapacityPrecheckContext(rawBody = {}, dependencyOverrides = {}) {
  const {
    fetchCommercialOptions: fetchCommercialOptionsImpl = fetchCommercialOptions,
    countCoverageActiveClientsLight: countCoverageActiveClientsLightImpl = countCoverageActiveClientsLight
  } = dependencyOverrides || {}
  const startedAt = Date.now()
  const todayIso = businessTodayIso()
  const startDate = normalizeDateOnly(rawBody.start_date || rawBody.planning_start_date) || todayIso
  const planningHorizonDays = Math.max(
    1,
    Math.min(60, Number.parseInt(rawBody.planning_horizon_days ?? rawBody.period_days ?? rawBody.planning_days, 10) || 14)
  )
  const coverageWindowDays = normalizeCoverageWindowDays(rawBody.coverage_window_days ?? rawBody.visit_frequency_days)
  const dailyMaxMode = normalizeDailyMaxMode(rawBody.daily_max_mode)
  const requestedUserMinVisits = Math.max(
    0,
    Number.parseInt(rawBody.minimum_clients ?? rawBody.min_clients ?? rawBody.min_visits, 10) || 0
  )
  const requestedUserMaxVisits = Math.max(
    0,
    Number.parseInt(rawBody.maximum_clients ?? rawBody.max_clients ?? rawBody.max_visits, 10) || 0
  )
  const selectedCommercialCodes = parseCommercialSelection(
    rawBody.commercial === 'all'
      ? []
      : (rawBody.commercial ?? rawBody.commercials ?? rawBody.commercial_codes)
  )
  const selectedClientIds = parseClientSelection(rawBody.clients ?? rawBody.client_ids ?? rawBody.client_codes)
  const workingDaySelection = parseWorkingDaySelection(rawBody.working_days)
  const planningDaysList = buildWorkingDays(startDate, planningHorizonDays)
    .filter(day => workingDaySelection.includes(day.dayIndex))

  if (!planningDaysList.length) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Aucun jour travaille n est selectionne sur la periode demandee.'
      }
    }
  }

  const allCommercials = await fetchCommercialOptionsImpl()
  const selectedCommercials = selectedCommercialCodes.length
    ? allCommercials.filter(item => selectedCommercialCodes.includes(item.value))
    : allCommercials
  const clientScope = resolveCoverageClientScope({
    selectedCommercialCodes: selectedCommercials.map(item => item.value),
    selectedClientIds,
    availableCommercialCodes: allCommercials.map(item => item.value)
  })

  if (!selectedCommercials.length) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Aucun commercial actif disponible pour le precontrole de capacite.'
      }
    }
  }

  const activeClientsCount = await countCoverageActiveClientsLightImpl({
    selectedCommercialCodes: clientScope.selectedCommercialCodes,
    selectedClientIds: clientScope.selectedClientIds,
    availableCommercialCodes: allCommercials.map(item => item.value),
    clientScope
  })
  const workingDaysCount = planningDaysList.length
  const selectedCommercialsCount = selectedCommercials.length
  const availableSlotsCount = workingDaysCount * selectedCommercialsCount
  const requiredVisitsCount = activeClientsCount
  const strictCapacity = availableSlotsCount > 0 && requestedUserMaxVisits > 0
    ? availableSlotsCount * requestedUserMaxVisits
    : 0
  const capacityDeficit = Math.max(0, requiredVisitsCount - strictCapacity)
  const minimumRequiredAverage = availableSlotsCount > 0
    ? Number((requiredVisitsCount / availableSlotsCount).toFixed(2))
    : 0
  const minimumRequiredPeakEstimate = availableSlotsCount > 0
    ? Math.ceil(requiredVisitsCount / availableSlotsCount)
    : 0
  const capacityPrecheck = {
    active_clients_count: activeClientsCount,
    required_visits_count: requiredVisitsCount,
    working_days_count: workingDaysCount,
    selected_commercials_count: selectedCommercialsCount,
    available_slots_count: availableSlotsCount,
    strict_capacity: strictCapacity,
    capacity_deficit: capacityDeficit,
    minimum_required_average: minimumRequiredAverage,
    minimum_required_peak_estimate: minimumRequiredPeakEstimate,
    feasibility_status: availableSlotsCount <= 0
      ? 'no_available_slots'
      : requestedUserMaxVisits <= 0
        ? 'no_strict_max_configured'
        : capacityDeficit > 0
          ? 'strict_capacity_insufficient'
          : 'strict_capacity_sufficient',
    coverage_guarantee_status: resolveCoverageGuaranteeStatus(),
    planning_horizon_days: planningHorizonDays,
    coverage_window_days: coverageWindowDays,
    daily_max_mode: dailyMaxMode
  }
  const totalMs = Math.max(0, Date.now() - startedAt)
  console.log(`[COVERAGE_PRECHECK_PERF] total_ms=${totalMs}`)

  return {
    startDate,
    planningMode: COVERAGE_PLANNING_MODE_SALES,
    planningDays: planningHorizonDays,
    planningHorizonDays,
    visitFrequencyDays: coverageWindowDays,
    coverageWindowDays,
    dailyMaxMode,
    requestedUserMinVisits,
    normalizedUserMinVisits: requestedUserMinVisits,
    requestedUserMaxVisits,
    normalizedUserMaxVisits: requestedUserMaxVisits,
    strictCa: false,
    requiredVisitsCount,
    selectedClientsCount: activeClientsCount,
    selectedCommercials,
    clientScope,
    workingDaySelection,
    planningDaysList,
    theoreticalTotalSlots: availableSlotsCount,
    totalSlots: availableSlotsCount,
    totalConfiguredCapacity: strictCapacity,
    activeDaysCount: workingDaysCount,
    dedupedClientResult: { duplicateRows: 0 },
    historyMatchDiagnostics: null,
    historyCacheHits: 0,
    historyCacheMisses: 0,
    historyBuildMs: 0,
    minDailyCaPerCommercial: 0,
    allowCommercialReassignment: true,
    recommendedMaxVisitsPerSlot: requestedUserMaxVisits,
    adjustedTargetMaxVisitsPerSlot: requestedUserMaxVisits,
    resolvedMaxVisitsPerSlot: requestedUserMaxVisits,
    hardPhysicalLimitedSlotsCount: 0,
    maxHardPhysicalMaxVisitsPerSlot: requestedUserMaxVisits || null,
    historicalSoftCapacityTotal: 0,
    salesActivityProxyTotal: 0,
    capacityMode: COVERAGE_CAPACITY_MODE_UNKNOWN,
    timeCapacityKnown: false,
    operationalCapacityKnown: false,
    requestedManualMaxVisits: null,
    capacityPrecheck
  }
}

function buildCoverageRequestContext(planningContext, strictCaValue) {
  return {
    planning_mode: planningContext.planningMode || COVERAGE_PLANNING_MODE_RECOVERY,
    start_date: planningContext.startDate,
    planning_days: planningContext.planningDays,
    planning_horizon_days: planningContext.planningHorizonDays || planningContext.planningDays,
    visit_frequency_days: planningContext.visitFrequencyDays,
    coverage_window_days: planningContext.coverageWindowDays || planningContext.visitFrequencyDays,
    daily_max_mode: planningContext.dailyMaxMode || DEFAULT_DAILY_MAX_MODE,
    selected_commercials_count: planningContext.selectedCommercials.length,
    selected_clients_count: planningContext.selectedClientsCount || 0,
    required_visits_count: planningContext.requiredVisitsCount || planningContext.selectedClientsCount || 0,
    available_slots_count: planningContext.theoreticalTotalSlots || 0,
    strict_capacity: planningContext.capacityPrecheck?.strict_capacity || 0,
    capacity_deficit: planningContext.capacityPrecheck?.capacity_deficit || 0,
    coverage_guarantee_status: resolveCoverageGuaranteeStatus(),
    user_min_visits_per_slot: planningContext.requestedUserMinVisits,
    adjusted_user_min_visits_per_slot: planningContext.normalizedUserMinVisits,
    user_max_visits_per_slot: planningContext.requestedUserMaxVisits,
    adjusted_target_max_visits_per_slot: planningContext.adjustedTargetMaxVisitsPerSlot,
    hard_physical_max_visits_per_slot: planningContext.maxHardPhysicalMaxVisitsPerSlot || null,
    hard_physical_limited_slots_count: planningContext.hardPhysicalLimitedSlotsCount || 0,
    strict_ca: strictCaValue,
    default_max_visits_per_slot: planningContext.adjustedTargetMaxVisitsPerSlot,
    recommended_max_capacity: planningContext.recommendedMaxVisitsPerSlot,
    resolved_max_capacity: planningContext.resolvedMaxVisitsPerSlot,
    capacity_mode: planningContext.capacityMode || COVERAGE_CAPACITY_MODE_UNKNOWN,
    time_capacity_known: Boolean(planningContext.timeCapacityKnown),
    operational_capacity_known: Boolean(planningContext.operationalCapacityKnown),
    historical_soft_capacity_total: planningContext.historicalSoftCapacityTotal || 0,
    sales_activity_proxy_total: planningContext.salesActivityProxyTotal || 0,
    validated_visit_min_active_days: COVERAGE_VALIDATED_VISIT_MIN_ACTIVE_DAYS,
    min_daily_ca_per_commercial: roundScore(planningContext.minDailyCaPerCommercial),
    ...(planningContext.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
      ? { target_collection_amount: planningContext.targetCollectionAmount ?? null }
      : {}),
    allow_commercial_reassignment: planningContext.allowCommercialReassignment,
    working_days: planningContext.workingDaySelection,
    history_cache_hits: Number(planningContext.historyCacheHits || 0),
    history_cache_misses: Number(planningContext.historyCacheMisses || 0),
    history_build_ms: Number(planningContext.historyBuildMs || 0),
    duplicate_source_rows_removed: planningContext.dedupedClientResult.duplicateRows,
    history_match_diagnostics: planningContext.historyMatchDiagnostics || {
      resolution_counts: {
        exact_match: 0,
        unique_normalized_match: 0,
        ambiguous_match: 0,
        no_match: 0
      },
      ambiguous_match_rows: 0,
      no_match_rows: 0,
      ambiguous_normalized_codes: []
    }
  }
}

function roundCoverageCollectionAmount(value) {
  if (value === null || value === undefined || value === '') {
    return null
  }
  const numericValue = Number(value)
  if (!Number.isFinite(numericValue)) {
    return null
  }
  return Number(numericValue.toFixed(2))
}

function normalizeRecoveryCollectionTargetContext(planningContext, sourceContext = null, overrides = {}) {
  const requestedTargetFromRequest = roundCoverageCollectionAmount(planningContext?.targetCollectionAmount)
  const requestedTargetFromSource = roundCoverageCollectionAmount(sourceContext?.requested_target_collection_amount)
  const requestedTargetCollectionAmount = requestedTargetFromRequest !== null
    ? requestedTargetFromRequest
    : requestedTargetFromSource
  const hasPositiveTarget = requestedTargetCollectionAmount !== null && requestedTargetCollectionAmount > 0

  if (!hasPositiveTarget) {
    return {
      mode: 'full_coverage',
      requested_target_collection_amount: requestedTargetCollectionAmount,
      selected_estimated_collection_amount: null,
      estimated_remaining_amount: null,
      is_target_reached: null,
      stop_reason: 'full_coverage'
    }
  }

  const normalizedSourceContext = sourceContext && typeof sourceContext === 'object'
    ? sourceContext
    : {}
  const selectedAmountOverride = Object.prototype.hasOwnProperty.call(overrides, 'selected_estimated_collection_amount')
    ? overrides.selected_estimated_collection_amount
    : normalizedSourceContext.selected_estimated_collection_amount
  const remainingAmountOverride = Object.prototype.hasOwnProperty.call(overrides, 'estimated_remaining_amount')
    ? overrides.estimated_remaining_amount
    : normalizedSourceContext.estimated_remaining_amount
  let selectedEstimatedCollectionAmount = roundCoverageCollectionAmount(selectedAmountOverride)
  let estimatedRemainingAmount = roundCoverageCollectionAmount(remainingAmountOverride)

  if (selectedEstimatedCollectionAmount === null && estimatedRemainingAmount !== null) {
    selectedEstimatedCollectionAmount = roundCoverageCollectionAmount(
      Math.max(0, requestedTargetCollectionAmount - estimatedRemainingAmount)
    )
  }

  if (estimatedRemainingAmount === null && selectedEstimatedCollectionAmount !== null) {
    estimatedRemainingAmount = roundCoverageCollectionAmount(
      Math.max(0, requestedTargetCollectionAmount - selectedEstimatedCollectionAmount)
    )
  }

  const isTargetReached = typeof overrides.is_target_reached === 'boolean'
    ? overrides.is_target_reached
    : typeof normalizedSourceContext.is_target_reached === 'boolean'
      ? normalizedSourceContext.is_target_reached
      : selectedEstimatedCollectionAmount !== null
        ? selectedEstimatedCollectionAmount >= requestedTargetCollectionAmount
        : false
  const stopReason = String(
    overrides.stop_reason ??
    normalizedSourceContext.stop_reason ??
    (isTargetReached ? 'target_reached' : 'target_unreachable')
  ).trim() || (isTargetReached ? 'target_reached' : 'target_unreachable')

  return {
    mode: String(normalizedSourceContext.mode || 'target_collection').trim() === 'full_coverage'
      ? 'full_coverage'
      : 'target_collection',
    requested_target_collection_amount: requestedTargetCollectionAmount,
    selected_estimated_collection_amount: selectedEstimatedCollectionAmount,
    estimated_remaining_amount: estimatedRemainingAmount,
    is_target_reached: isTargetReached,
    stop_reason: stopReason
  }
}

function buildCoveragePlannerEmptyResponse(planningContext) {
  const recoveryEligibilityDiagnostic = planningContext?.recoveryEligibilityDiagnostic
    ? {
        population_before_filtering: Number(planningContext.recoveryEligibilityDiagnostic.population_before_filtering || 0),
        eligible_count: Number(planningContext.recoveryEligibilityDiagnostic.eligible_count || 0),
        excluded_count: Number(planningContext.recoveryEligibilityDiagnostic.excluded_count || 0),
        recovery_history: planningContext.recoveryEligibilityDiagnostic.recovery_history || null,
        reasonCounts: {
          ...(planningContext.recoveryEligibilityDiagnostic.reasonCounts || {})
        }
      }
    : null

  return {
    status: 'success',
    summary: {
      planning_start_date: planningContext.startDate,
      planning_end_date: planningContext.planningDaysList[planningContext.planningDaysList.length - 1]?.date || planningContext.startDate,
      planning_horizon_days: planningContext.planningHorizonDays || planningContext.planningDays,
      coverage_window_days: planningContext.coverageWindowDays || planningContext.visitFrequencyDays,
      daily_max_mode: planningContext.dailyMaxMode || DEFAULT_DAILY_MAX_MODE,
      clients_to_cover: 0,
      unique_clients_covered: 0,
      missing_clients_count: 0,
      duplicate_clients_count: 0,
      total_visits: 0,
      total_slots: planningContext.totalSlots,
      used_slots: 0,
      unused_slots: planningContext.totalSlots,
      total_capacity: planningContext.totalConfiguredCapacity,
      required_average_per_slot: 0,
      required_minimum_max_per_slot: 0,
      total_predicted_ca: 0,
      total_ca_shortfall: 0,
      solver_status: 'OPTIMAL',
      time_capacity_known: Boolean(planningContext.timeCapacityKnown),
      operational_capacity_known: Boolean(planningContext.operationalCapacityKnown),
      strict_capacity: Number(planningContext.capacityPrecheck?.strict_capacity || 0),
      required_visits_count: Number(planningContext.capacityPrecheck?.required_visits_count || 0),
      available_slots_count: Number(planningContext.capacityPrecheck?.available_slots_count || 0),
      capacity_deficit: Number(planningContext.capacityPrecheck?.capacity_deficit || 0),
      minimum_required_average: Number(planningContext.capacityPrecheck?.minimum_required_average || 0),
      minimum_required_peak_estimate: Number(planningContext.capacityPrecheck?.minimum_required_peak_estimate || 0),
      coverage_guarantee_status: resolveCoverageGuaranteeStatus()
    },
    blocks: [],
    diagnostics: {
      capacity_issues: [],
      commercial_capacity_issues: [],
      deadline_issues: [],
      ca_issues: [],
      invalid_gps_clients: [],
      input_duplicate_clients_removed: [],
      ...(recoveryEligibilityDiagnostic
        ? { recovery_eligibility: recoveryEligibilityDiagnostic, recovery_score: RECOVERY_SCORE_DESCRIPTOR }
        : {})
    },
    depot: SHARED_DEPOT_ORIGIN,
    client_scope: buildCoverageClientScopePayload(
      planningContext?.clientScope,
      planningContext?.capacityPrecheck?.active_clients_count || planningContext?.selectedClientsCount || 0
    ),
    capacity_precheck: buildCoverageCapacityPrecheck(planningContext),
    request_context: buildCoverageRequestContext(planningContext, planningContext.strictCa),
    ...(planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
      ? (() => {
          const integrity = buildRecoveryPlanIntegrityReport({
            blocks: [],
            summary: {},
            planningContext,
            eligibilityDiagnostic: recoveryEligibilityDiagnostic
          })
          return { plan_integrity: integrity, result_status: integrity.result_status, plan_validatable: false }
        })()
      : {}),
    ...(planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
      ? {
          collection_target_context: normalizeRecoveryCollectionTargetContext(
            planningContext,
            null,
            Number(planningContext?.targetCollectionAmount || 0) > 0
              ? {
                  selected_estimated_collection_amount: 0,
                  estimated_remaining_amount: planningContext.targetCollectionAmount,
                  is_target_reached: false,
                  stop_reason: 'no_candidates'
                }
              : {}
          )
        }
      : {}),
    message: planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY && recoveryEligibilityDiagnostic
      ? `Aucun client recouvrable sur la periode analysee. ${buildCoverageSingleVisitDisclaimer(planningContext)}`
      : `Aucun client actif a couvrir sur la periode analysee. ${buildCoverageSingleVisitDisclaimer(planningContext)}`
  }
}

async function buildCoveragePlanningContext(rawBody = {}, dependencyOverrides = {}, runtimeOptions = {}) {
  const {
    fetchCommercialOptions: fetchCommercialOptionsImpl = fetchCommercialOptions,
    fetchCoverageActiveClients: fetchCoverageActiveClientsImpl = fetchCoverageActiveClients,
    loadCoverageConstraints: loadCoverageConstraintsImpl = loadCoverageConstraints,
    fetchCoverageCommercialCapacityProfiles: fetchCoverageCommercialCapacityProfilesImpl = fetchCoverageCommercialCapacityProfiles,
    fetchCoverageValidatedVisitCapacityProfiles: fetchCoverageValidatedVisitCapacityProfilesImpl = fetchCoverageValidatedVisitCapacityProfiles,
    loadRecoveryProfiles: loadRecoveryProfilesImpl = loadRecoveryProfiles,
    loadRecoveryOutcomeAdjustments: loadRecoveryOutcomeAdjustmentsImpl = loadRecoveryOutcomeAdjustments,
    recoveryQueryRows = getSharedCoverageRecoveryQueryRows(),
    loadCoveragePurchasePredictionProfiles: loadCoveragePurchasePredictionProfilesImpl = loadCoveragePurchasePredictionProfiles,
    fetchLoggedAiPredictions: fetchLoggedAiPredictionsImpl = fetchLoggedAiPredictions
  } = dependencyOverrides || {}
  const perfTracker = runtimeOptions?.perfTracker || null
  const historySourceRevision = runtimeOptions.recoverySourceRevision?.history || runtimeOptions.recoverySourceRevision || null
  const historyCacheBypass = Boolean(runtimeOptions.historyCacheBypass)
  const precheckOnly = Boolean(runtimeOptions?.precheckOnly)
  const planningMode = resolveCoveragePlanningMode(rawBody.planning_mode)
  const isSalesCoverageMode = planningMode === COVERAGE_PLANNING_MODE_SALES
  const targetCollectionAmountResult = parseCoverageTargetCollectionAmount(
    rawBody.target_collection_amount,
    planningMode
  )
  if (targetCollectionAmountResult.invalidResponse) {
    return {
      invalidResponse: targetCollectionAmountResult.invalidResponse
    }
  }
  const targetCollectionAmount = targetCollectionAmountResult.value
  const coverageHistoryCacheMetrics = createCoverageHistoryCacheMetrics()
  const todayIso = businessTodayIso()
  const startDate = normalizeDateOnly(rawBody.start_date || rawBody.planning_start_date) || todayIso
  const planningDays = Math.max(
    1,
    Math.min(60, Number.parseInt(rawBody.planning_horizon_days ?? rawBody.period_days ?? rawBody.planning_days, 10) || 14)
  )
  const visitFrequencyDays = normalizeCoverageWindowDays(rawBody.coverage_window_days ?? rawBody.visit_frequency_days)
  const requestedManualMaxVisits = parseOptionalCoverageMaxVisits(rawBody.default_max_visits_per_slot)
  const requestedUserMinVisits = Math.max(0, Number.parseInt(rawBody.min_clients ?? rawBody.min_visits, 10) || 0)
  const requestedUserMaxVisits = Math.max(0, Number.parseInt(rawBody.max_clients ?? rawBody.max_visits, 10) || 0)

  // min_clients est une preference, max_clients une limite haute STRICTE. Des bornes
  // incoherentes (min > max) sont rejetees avant toute optimisation.
  if (requestedUserMinVisits > 0 && requestedUserMaxVisits > 0 && requestedUserMinVisits > requestedUserMaxVisits) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: `Parametres incoherents : min_clients (${requestedUserMinVisits}) ne peut pas etre superieur a max_clients (${requestedUserMaxVisits}).`
      }
    }
  }

  // En recouvrement, le maximum saisi est une limite dure : on force le mode strict des
  // qu'un maximum est fourni pour qu'aucun block ne puisse le depasser.
  const dailyMaxMode = (!isSalesCoverageMode && requestedUserMaxVisits > 0)
    ? DAILY_MAX_MODE_STRICT
    : normalizeDailyMaxMode(rawBody.daily_max_mode)
  const requestedMinDailyCaPerCommercial = Math.max(
    0,
    Number(rawBody.min_daily_ca_per_commercial ?? rawBody.min_daily_ca ?? rawBody.min_total_ca ?? 0) || 0
  )
  const requestedStrictCa = parseBooleanFlag(rawBody.strict_ca, false)
  // Parametres de temps estimes (defauts configurables quand la base n'a ni horaires ni duree).
  const workdayHours = clampNumber(Number(rawBody.workday_hours), 1, 14, 8)
  const visitServiceMinutes = clampNumber(Number(rawBody.visit_service_minutes), 1, 120, 15)
  const travelSpeedKmh = clampNumber(Number(rawBody.travel_speed_kmh), 5, 120, 30)
  const minDailyCaPerCommercial = isSalesCoverageMode ? requestedMinDailyCaPerCommercial : 0
  const strictCa = isSalesCoverageMode ? requestedStrictCa : false
  const allowCommercialReassignment = parseBooleanFlag(rawBody.allow_commercial_reassignment, true)
  const selectedCommercialCodes = parseCommercialSelection(rawBody.commercials ?? rawBody.commercial_codes)
  const selectedClientIds = parseClientSelection(rawBody.clients ?? rawBody.client_ids ?? rawBody.client_codes)
  const workingDaySelection = parseWorkingDaySelection(rawBody.working_days)
  const planningDaysList = buildWorkingDays(startDate, planningDays)
    .filter(day => workingDaySelection.includes(day.dayIndex))
  const availabilityPayload = parseCoverageAvailabilityPayload(rawBody.commercial_availability)

  if (!planningDaysList.length) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Aucun jour travaille n\'est selectionne sur la periode demandee.'
      }
    }
  }

  const allCommercials = await fetchCommercialOptionsImpl({ fresh: Boolean(historySourceRevision) })
  const selectedCommercials = selectedCommercialCodes.length
    ? allCommercials.filter(item => selectedCommercialCodes.includes(item.value))
    : allCommercials
  const clientScope = resolveCoverageClientScope({
    selectedCommercialCodes: selectedCommercials.map(item => item.value),
    selectedClientIds,
    availableCommercialCodes: allCommercials.map(item => item.value)
  })

  if (!selectedCommercials.length) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Aucun commercial actif disponible pour la planification.'
      }
    }
  }

  const availabilityDrafts = selectedCommercials.map(item => {
    const availability = buildCoverageCommercialAvailability({
      planningDays: planningDaysList,
      commercialCode: item.value,
      defaultMaxVisitsPerSlot: dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
        ? requestedUserMaxVisits
        : 1,
      minDailyCaPerCommercial,
      rawAvailabilityEntry: availabilityPayload[item.value]
    })

    return {
      code: item.value,
      label: item.label,
      available_dates: availability.availableDates
    }
  })

  const activeAvailabilityDrafts = availabilityDrafts.filter(item => item.available_dates.length > 0)
  if (!activeAvailabilityDrafts.length) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Toutes les disponibilites commerciales sont vides sur la periode selectionnee.'
      }
    }
  }

  const coverageClientDirectory = await fetchCoverageActiveClientsImpl({
    selectedCommercialCodes: clientScope.selectedCommercialCodes,
    selectedClientIds: clientScope.selectedClientIds,
    startDate,
    allCommercialsSelected: clientScope.allCommercialsSelected,
    clientScope,
    cacheMetrics: coverageHistoryCacheMetrics,
    perfTracker,
    historySourceRevision,
    historyCacheBypass
  })
  const dedupedClientResult = coverageClientDirectory.dedupedClientResult
  const historyMatchDiagnostics = coverageClientDirectory.historySnapshot.diagnostics
  const clients = coverageClientDirectory.clients
  const planningEndDate = planningDaysList[planningDaysList.length - 1]?.date || startDate
  let recoveryEligibilityDiagnostic
  let planningClients = clients
  let eligibleRecoveryProfiles = []

  if (!isSalesCoverageMode) {
    // Couche d'ajustement : encaissements DECLARES en visite de recouvrement non encore
    // reconcilies dans `paiements`. Le solde vivant (entetecommercials/paiements) reste la
    // base ; on ne repart jamais de l'instantane du plan valide precedent.
    let outcomeAdjustmentsByClientCode = null
    try {
      outcomeAdjustmentsByClientCode = await runCoveragePerfStage(
        perfTracker,
        'load_recovery_outcome_adjustments',
        async () => loadRecoveryOutcomeAdjustmentsImpl(recoveryQueryRows, {
          clientCodes: clients
            .map(client => client.client_code ?? client.nbr_client ?? client.code)
            .filter(Boolean),
          referenceDate: startDate,
          strictFinancialReads: Boolean(runtimeOptions.strictFinancialReads)
        })
      )
    } catch (error) {
      if (runtimeOptions.strictFinancialReads) {
        throw new Error('Lecture des encaissements declares impossible : generation du plan annulee.')
      }
      outcomeAdjustmentsByClientCode = null
    }

    const loadedRecoveryProfiles = await runCoveragePerfStage(
      perfTracker,
      'load_recovery_profiles',
      async () => loadRecoveryProfilesImpl({
        clientIds: clients.map(client => client.client_id),
        referenceDate: startDate,
        queryRows: recoveryQueryRows,
        clientRows: clients,
        outcomeAdjustmentsByClientCode
      })
    )
    if (loadedRecoveryProfiles.some(profile => profile?.diagnostics?.payment_query_failed)) {
      throw new Error('Lecture des paiements impossible : generation du plan annulee.')
    }
    const recoveryClassification = await runCoveragePerfStage(
      perfTracker,
      'classify_recovery_profiles',
      async () => classifyRecoveryProfilesForPeriod({
        profiles: loadedRecoveryProfiles,
        startDate,
        endDate: planningEndDate
      })
    )
    const eligibleRecoveryClientIds = new Set(
      recoveryClassification.eligibleProfiles
        .map(profile => String(profile?.client_id || '').trim())
        .filter(Boolean)
    )

    planningClients = clients.filter(client => eligibleRecoveryClientIds.has(String(client?.client_id || '').trim()))
    eligibleRecoveryProfiles = recoveryClassification.eligibleProfiles
    const clientsWithPositiveCredit = loadedRecoveryProfiles.filter(
      profile => Number(profile?.credit?.total_balance || 0) > 0
    ).length
    const eligibleExpectedCollectionTotal = roundScore(
      recoveryClassification.eligibleProfiles.reduce(
        (sum, profile) => sum + Math.max(0, Number(profile?.recovery?.expected_collection_amount || 0)),
        0
      )
    )
    recoveryEligibilityDiagnostic = {
      population_before_filtering: clients.length,
      clients_with_positive_credit: clientsWithPositiveCredit,
      eligible_count: recoveryClassification.eligibleCount,
      excluded_count: recoveryClassification.excludedCount,
      expected_collection_total_eligible: eligibleExpectedCollectionTotal,
      recovery_history: summarizeRecoveryHistoryCoverage(loadedRecoveryProfiles),
      reasonCounts: {
        ...(recoveryClassification.reasonCounts || {})
      }
    }
  }

  const coverageConstraints = await runCoveragePerfStage(perfTracker, 'load_constraints', async () => loadCoverageConstraintsImpl({
    startDate,
    endDate: planningEndDate,
    commercialCodes: selectedCommercials.map(item => item.value),
    clientIds: planningClients.map(client => client.client_id)
  }, {
    queryAsync,
    database: DB_CONFIG.database
  }))
  const mergedAvailabilityPayload = selectedCommercials.reduce((accumulator, item) => {
    accumulator[item.value] = mergeCoverageCommercialConstraintEntries(
      coverageConstraints.commercials?.[item.value] || {},
      availabilityPayload[item.value] || {}
    )
    return accumulator
  }, {})
  const availabilityDraftsWithConstraints = selectedCommercials.map(item => {
    const availability = buildCoverageCommercialAvailability({
      planningDays: planningDaysList,
      commercialCode: item.value,
      defaultMaxVisitsPerSlot: dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
        ? requestedUserMaxVisits
        : 1,
      minDailyCaPerCommercial,
      rawAvailabilityEntry: mergedAvailabilityPayload[item.value]
    })

    return {
      code: item.value,
      label: item.label,
      available_dates: availability.availableDates
    }
  })
  const totalSlots = availabilityDraftsWithConstraints.reduce((sum, item) => sum + item.available_dates.length, 0)
  if (!totalSlots) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Toutes les disponibilites commerciales sont indisponibles sur la periode selectionnee.'
      }
    }
  }
  const recommendedMaxVisitsPerSlot = computeCoverageRecommendedMaxCapacity(planningClients.length, totalSlots)
  const flexibleCapacityTarget = computeAdjustedTargetMaxVisits({
    userMaxVisits: requestedUserMaxVisits,
    activeClients: planningClients.length,
    availableSlots: totalSlots,
    manualMaxVisits: requestedManualMaxVisits
  })
  const theoreticalTotalSlots = planningDaysList.length * selectedCommercials.length
  const requiredVisitsCount = planningClients.length
  const strictCapacity = theoreticalTotalSlots > 0 && requestedUserMaxVisits > 0
    ? theoreticalTotalSlots * requestedUserMaxVisits
    : 0
  const capacityDeficit = Math.max(0, requiredVisitsCount - strictCapacity)
  const minimumRequiredAverage = theoreticalTotalSlots > 0
    ? Number((requiredVisitsCount / theoreticalTotalSlots).toFixed(2))
    : 0
  const minimumRequiredPeakEstimate = theoreticalTotalSlots > 0
    ? Math.ceil(requiredVisitsCount / theoreticalTotalSlots)
    : 0
  const adjustedCapacityTarget = dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
    ? {
        ...flexibleCapacityTarget,
        userPreferredMaxVisits: requestedUserMaxVisits,
        effectiveTargetMaxVisits: requestedUserMaxVisits,
        adjustedTargetMaxVisits: requestedUserMaxVisits,
        adjustmentReason: capacityDeficit > 0
          ? 'strict_capacity_insufficient'
          : 'user_range_enforced_strict'
      }
    : flexibleCapacityTarget
  const adjustedTargetMaxVisitsPerSlot = Math.max(
    1,
    Number(adjustedCapacityTarget.adjustedTargetMaxVisits || 0) || 1
  )
  const normalizedUserMinVisits = requestedUserMinVisits
  const normalizedUserMaxVisits = requestedUserMaxVisits
  const userPreferredMaxVisitsPerSlot = Math.max(
    0,
    Number(adjustedCapacityTarget.userPreferredMaxVisits || normalizedUserMaxVisits || 0) || 0
  )
  const capacityPrecheck = {
    active_clients_count: requiredVisitsCount,
    required_visits_count: requiredVisitsCount,
    available_slots_count: theoreticalTotalSlots,
    available_slots_after_constraints_count: totalSlots,
    strict_capacity: strictCapacity,
    capacity_deficit: capacityDeficit,
    minimum_required_average: minimumRequiredAverage,
    minimum_required_peak_estimate: minimumRequiredPeakEstimate,
    feasibility_status: theoreticalTotalSlots <= 0
      ? 'no_available_slots'
      : requestedUserMaxVisits <= 0
        ? 'no_strict_max_configured'
        : capacityDeficit > 0
          ? 'strict_capacity_insufficient'
          : 'strict_capacity_sufficient',
    coverage_guarantee_status: 'single_visit_only'
  }

  const [salesCapacityProfiles, validatedVisitCapacityProfiles] = await Promise.all([
    fetchCoverageCommercialCapacityProfilesImpl(
      selectedCommercials.map(item => item.value),
      startDate,
      { cacheMetrics: coverageHistoryCacheMetrics, perfTracker, historySourceRevision, historyCacheBypass }
    ),
    fetchCoverageValidatedVisitCapacityProfilesImpl(
      selectedCommercials.map(item => item.value),
      startDate,
      { cacheMetrics: coverageHistoryCacheMetrics, perfTracker, historySourceRevision, historyCacheBypass }
    )
  ])
  const capacityModeContext = resolveCoverageCapacityMode({
    visitProfiles: validatedVisitCapacityProfiles,
    salesProfiles: salesCapacityProfiles
  })
  const timeCapacityKnown = Boolean(coverageConstraints.diagnostic?.time_capacity_known)
  const operationalCapacityKnown = Boolean(timeCapacityKnown)
  const selectedCapacityProfiles = capacityModeContext.capacityMode === COVERAGE_CAPACITY_MODE_VALIDATED_VISIT
    ? validatedVisitCapacityProfiles
    : salesCapacityProfiles
  const historicalFallbackCapacity = computeCoverageHistoricalFallbackCapacity(
    selectedCapacityProfiles,
    adjustedTargetMaxVisitsPerSlot
  )
  const salesProxyFallbackCapacity = computeCoverageHistoricalFallbackCapacity(
    salesCapacityProfiles,
    adjustedTargetMaxVisitsPerSlot
  )
  const dayIndexByDate = new Map(planningDaysList.map(day => [day.date, day.dayIndex]))
  let historicalSoftCapacityTotal = 0
  let salesActivityProxyTotal = 0
  let hardPhysicalCapacityTotal = 0
  let hardPhysicalLimitedSlotsCount = 0
  let maxHardPhysicalMaxVisitsPerSlot = 0
  const commercials = await runCoveragePerfStage(perfTracker, 'build_slots', async () => availabilityDraftsWithConstraints
    .map(item => {
      const availability = buildCoverageCommercialAvailability({
        planningDays: planningDaysList,
        commercialCode: item.code,
        defaultMaxVisitsPerSlot: dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
          ? requestedUserMaxVisits
          : Math.max(1, userPreferredMaxVisitsPerSlot || adjustedTargetMaxVisitsPerSlot),
        minDailyCaPerCommercial,
        rawAvailabilityEntry: mergedAvailabilityPayload[item.code]
      })
      const profile = selectedCapacityProfiles.get(item.code) || null
      const salesProxyProfile = salesCapacityProfiles.get(item.code) || null
      const maxVisitsByDate = {}
      const userPreferredMinByDate = {}
      const userPreferredMaxByDate = {}
      const recommendedMinByDate = {}
      const recommendedMaxByDate = {}
      const effectiveTargetMinByDate = {}
      const effectiveTargetMaxByDate = {}
      const hardCapacityKnownByDate = {}
      const adjustmentReasonByDate = {}
      const maxLoadUnitsByDate = {}
      const historicalSoftCapacityByDate = {}
      const salesActivityProxyByDate = {}
      const salesProxySourceByDate = {}
      const salesProxyConfidenceByDate = {}
      const recommendedCapacityByDate = {}
      const hardCapacityByDate = {}
      const capacitySourceByDate = {}
      const shiftStartTimeByDate = {}
      const shiftEndTimeByDate = {}
      const maxRouteMinutesByDate = {}
      const breakMinutesByDate = {}
      const depotByDate = {}
      const timeConstraintSourceByDate = {}

      availability.availableDates.forEach(date => {
        const preferredMaxForDate = Math.max(
          0,
          Number(availability.maxVisitsByDate?.[date] || userPreferredMaxVisitsPerSlot || 0) || 0
        )
        const requestedCapacityForDate = dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
          ? Math.max(preferredMaxForDate, requestedUserMaxVisits, 1)
          : Math.max(
              adjustedTargetMaxVisitsPerSlot,
              preferredMaxForDate,
              1
            )
        const capacity = resolveCommercialCapacityForDay(
          profile,
          dayIndexByDate.get(date),
          {
            requestedMaxVisits: requestedCapacityForDate,
            adjustedTargetMaxVisits: dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
              ? requestedCapacityForDate
              : adjustedTargetMaxVisitsPerSlot,
            fallbackHistoricalCapacity: historicalFallbackCapacity,
            hardMaxVisits: availability.hardMaxVisitsByDate?.[date],
            hardMaxLoadUnits: availability.maxLoadUnitsByDate?.[date]
          }
        )
        const salesProxyCapacity = salesProxyProfile
          ? resolveCommercialCapacityForDay(
              salesProxyProfile,
              dayIndexByDate.get(date),
              {
                requestedMaxVisits: requestedCapacityForDate,
                adjustedTargetMaxVisits: dailyMaxMode === DAILY_MAX_MODE_STRICT && requestedUserMaxVisits > 0
                  ? requestedCapacityForDate
                  : adjustedTargetMaxVisitsPerSlot,
                fallbackHistoricalCapacity: salesProxyFallbackCapacity
              }
            )
          : null
        maxVisitsByDate[date] = capacity.maxClients
        userPreferredMinByDate[date] = Math.max(0, Number(normalizedUserMinVisits || 0) || 0)
        userPreferredMaxByDate[date] = preferredMaxForDate > 0 ? preferredMaxForDate : null
        historicalSoftCapacityByDate[date] = Number(capacity.historicalSoftCapacity || historicalFallbackCapacity || 1)
        recommendedCapacityByDate[date] = Number(capacity.recommendedCapacity || capacity.historicalSoftCapacity || historicalFallbackCapacity || 1)
        recommendedMinByDate[date] = recommendedCapacityByDate[date]
        recommendedMaxByDate[date] = recommendedCapacityByDate[date]
        effectiveTargetMinByDate[date] = Math.max(0, Number(normalizedUserMinVisits || 0) || 0)
        effectiveTargetMaxByDate[date] = Math.max(1, Number(adjustedTargetMaxVisitsPerSlot || 1) || 1)
        hardCapacityKnownByDate[date] = Boolean(capacity.hardCapacityKnown)
        adjustmentReasonByDate[date] = String(adjustedCapacityTarget.adjustmentReason || 'user_range_accepted').trim() || 'user_range_accepted'
        capacitySourceByDate[date] = String(capacity.capacitySource || 'fallback_operational_capacity').trim() || 'fallback_operational_capacity'
        historicalSoftCapacityTotal += Number(capacity.historicalSoftCapacity || historicalFallbackCapacity || 0)
        if (salesProxyCapacity && Number.isFinite(Number(salesProxyCapacity.historicalSoftCapacity)) && Number(salesProxyCapacity.historicalSoftCapacity) > 0) {
          const proxyValue = Number(salesProxyCapacity.historicalSoftCapacity)
          salesActivityProxyByDate[date] = proxyValue
          salesActivityProxyTotal += proxyValue
          salesProxySourceByDate[date] = String(salesProxyCapacity.historicalCapacitySource || salesProxyCapacity.capacitySource || 'global_sales_history_fallback').trim() || 'global_sales_history_fallback'
          salesProxyConfidenceByDate[date] = String(salesProxyCapacity.capacityConfidence || 'low').trim().toLowerCase() || 'low'
        } else {
          salesProxySourceByDate[date] = 'no_sales_history'
          salesProxyConfidenceByDate[date] = 'low'
        }
        if (Number.isFinite(Number(capacity.maxLoadUnits)) && Number(capacity.maxLoadUnits) > 0) {
          maxLoadUnitsByDate[date] = roundScore(Number(capacity.maxLoadUnits))
        }
        if (Number.isFinite(Number(capacity.hardCapacity)) && Number(capacity.hardCapacity) > 0) {
          hardCapacityByDate[date] = Number(capacity.hardCapacity)
        }
        if (capacity.hasHardPhysicalCapacity) {
          hardPhysicalLimitedSlotsCount += 1
          hardPhysicalCapacityTotal += Number(capacity.maxClients || 0)
        }
        if (Number.isFinite(Number(capacity.hardPhysicalMaxVisits)) && Number(capacity.hardPhysicalMaxVisits) > 0) {
          maxHardPhysicalMaxVisitsPerSlot = Math.max(
            maxHardPhysicalMaxVisitsPerSlot,
            Number(capacity.hardPhysicalMaxVisits)
          )
        }
        const shiftStartTime = String(mergedAvailabilityPayload[item.code]?.shift_start_time_by_date?.[date] || '').trim()
        const shiftEndTime = String(mergedAvailabilityPayload[item.code]?.shift_end_time_by_date?.[date] || '').trim()
        const maxRouteMinutes = Number(mergedAvailabilityPayload[item.code]?.max_route_minutes_by_date?.[date])
        const breakMinutes = Number(mergedAvailabilityPayload[item.code]?.break_minutes_by_date?.[date])
        const depotLatitude = Number(mergedAvailabilityPayload[item.code]?.depot_latitude_by_date?.[date])
        const depotLongitude = Number(mergedAvailabilityPayload[item.code]?.depot_longitude_by_date?.[date])
        const depotId = String(mergedAvailabilityPayload[item.code]?.depot_id_by_date?.[date] || '').trim()
        const timeConstraintSource = String(
          mergedAvailabilityPayload[item.code]?.time_constraint_source_by_date?.[date] ||
          mergedAvailabilityPayload[item.code]?.constraint_sources_by_date?.[date] ||
          ''
        ).trim()
        if (shiftStartTime) {
          shiftStartTimeByDate[date] = shiftStartTime
        }
        if (shiftEndTime) {
          shiftEndTimeByDate[date] = shiftEndTime
        }
        if (Number.isFinite(maxRouteMinutes) && maxRouteMinutes > 0) {
          maxRouteMinutesByDate[date] = roundScore(maxRouteMinutes)
        } else if (!timeCapacityKnown) {
          // Aucune donnee terrain: on borne la journee avec l'estimation configurable.
          maxRouteMinutesByDate[date] = roundScore(workdayHours * 60)
          if (!timeConstraintSourceByDate[date]) {
            timeConstraintSourceByDate[date] = 'configured_defaults'
          }
        }
        if (Number.isFinite(breakMinutes) && breakMinutes >= 0) {
          breakMinutesByDate[date] = roundScore(breakMinutes)
        }
        if (Number.isFinite(depotLatitude) && Number.isFinite(depotLongitude)) {
          depotByDate[date] = {
            id: depotId || null,
            latitude: depotLatitude,
            longitude: depotLongitude
          }
        }
        if (timeConstraintSource) {
          timeConstraintSourceByDate[date] = timeConstraintSource
        }
      })

      return {
        code: item.code,
        label: item.label,
        available_dates: availability.availableDates,
        max_visits_by_date: maxVisitsByDate,
        min_ca_by_date: availability.minCaByDate,
        user_preferred_min_by_date: userPreferredMinByDate,
        user_preferred_max_by_date: userPreferredMaxByDate,
        recommended_min_by_date: recommendedMinByDate,
        recommended_max_by_date: recommendedMaxByDate,
        effective_target_min_by_date: effectiveTargetMinByDate,
        effective_target_max_by_date: effectiveTargetMaxByDate,
        hard_capacity_known_by_date: hardCapacityKnownByDate,
        adjustment_reason_by_date: adjustmentReasonByDate,
        max_load_units_by_date: maxLoadUnitsByDate,
        historical_soft_capacity_by_date: historicalSoftCapacityByDate,
        sales_activity_proxy_by_date: salesActivityProxyByDate,
        sales_proxy_source_by_date: salesProxySourceByDate,
        sales_proxy_confidence_by_date: salesProxyConfidenceByDate,
        recommended_capacity_by_date: recommendedCapacityByDate,
        hard_capacity_by_date: hardCapacityByDate,
        capacity_source_by_date: capacitySourceByDate,
        shift_start_time_by_date: shiftStartTimeByDate,
        shift_end_time_by_date: shiftEndTimeByDate,
        max_route_minutes_by_date: maxRouteMinutesByDate,
        break_minutes_by_date: breakMinutesByDate,
        depot_by_date: depotByDate,
        time_constraint_source_by_date: timeConstraintSourceByDate
      }
    })
    .filter(item => item.available_dates.length > 0))
  if (!commercials.length) {
    return {
      invalidResponse: {
        status: 'invalid_parameters',
        message: 'Aucun slot commercial disponible apres application des contraintes terrain.'
      }
    }
  }
  const resolvedMaxVisitsPerSlot = commercials.reduce((max, commercial) => {
    const commercialMax = Object.values(commercial.max_visits_by_date || {}).reduce(
      (maxValue, currentValue) => Math.max(maxValue, Number(currentValue || 0)),
      0
    )
    return Math.max(max, commercialMax)
  }, adjustedTargetMaxVisitsPerSlot)
  const totalConfiguredCapacity = commercials.reduce(
    (sum, item) => sum + Object.values(item.max_visits_by_date || {}).reduce((slotSum, value) => slotSum + Number(value || 0), 0),
    0
  )

  if (!planningClients.length) {
    return {
      startDate,
      planningMode,
      planningDays,
      planningHorizonDays: planningDays,
      visitFrequencyDays,
      coverageWindowDays: visitFrequencyDays,
      dailyMaxMode,
      requiredVisitsCount,
      capacityPrecheck,
      requestedManualMaxVisits,
      requestedUserMinVisits,
      requestedUserMaxVisits,
      normalizedUserMinVisits,
      normalizedUserMaxVisits,
      recommendedMaxVisitsPerSlot,
      adjustedTargetMaxVisitsPerSlot,
      resolvedMaxVisitsPerSlot,
      historyCacheHits: coverageHistoryCacheMetrics.hits,
      historyCacheMisses: coverageHistoryCacheMetrics.misses,
      historyBuildMs: Math.round(Number(coverageHistoryCacheMetrics.buildMs || 0)),
      historicalSoftCapacityTotal,
      salesActivityProxyTotal,
      capacityMode: capacityModeContext.capacityMode,
      timeCapacityKnown,
      operationalCapacityKnown,
      hardPhysicalCapacityTotal,
      hardPhysicalLimitedSlotsCount,
      maxHardPhysicalMaxVisitsPerSlot,
      minDailyCaPerCommercial,
      strictCa,
      allowCommercialReassignment,
      workingDaySelection,
      planningDaysList,
      selectedCommercials,
      clientScope,
      selectedClientIds,
      activeCommercials: commercials,
      totalSlots,
      totalConfiguredCapacity,
      theoreticalTotalSlots: planningDaysList.length * selectedCommercials.length,
      activeDaysCount: planningDaysList.length,
      selectedClientsCount: planningClients.length,
      targetCollectionAmount,
      recoveryEligibilityDiagnostic,
      dedupedClientResult,
      historyMatchDiagnostics,
      emptyResponse: buildCoveragePlannerEmptyResponse({
        startDate,
        planningMode,
        planningDays,
        planningHorizonDays: planningDays,
        visitFrequencyDays,
        coverageWindowDays: visitFrequencyDays,
        dailyMaxMode,
        requiredVisitsCount,
        capacityPrecheck,
        recommendedMaxVisitsPerSlot,
        adjustedTargetMaxVisitsPerSlot,
        resolvedMaxVisitsPerSlot,
        historyCacheHits: coverageHistoryCacheMetrics.hits,
        historyCacheMisses: coverageHistoryCacheMetrics.misses,
        historyBuildMs: Math.round(Number(coverageHistoryCacheMetrics.buildMs || 0)),
        capacityMode: capacityModeContext.capacityMode,
        timeCapacityKnown,
        operationalCapacityKnown,
        requestedUserMinVisits,
        requestedUserMaxVisits,
        normalizedUserMinVisits,
        normalizedUserMaxVisits,
        salesActivityProxyTotal,
        hardPhysicalLimitedSlotsCount,
        maxHardPhysicalMaxVisitsPerSlot,
        minDailyCaPerCommercial,
        strictCa,
        allowCommercialReassignment,
        workingDaySelection,
        planningDaysList,
        selectedCommercials,
        clientScope,
        selectedClientsCount: planningClients.length,
        targetCollectionAmount,
        recoveryEligibilityDiagnostic,
        totalSlots,
        totalConfiguredCapacity,
        dedupedClientResult,
        historyMatchDiagnostics
      })
    }
  }
  const purchasePredictionDistanceContext = buildDistanceMap(
    planningClients.map(client => ({
      nbr_client: client.client_code,
      latitude: client.latitude,
      longitude: client.longitude
    }))
  )
  if (precheckOnly) {
    return {
      startDate,
      planningMode,
      planningDays,
      planningHorizonDays: planningDays,
      visitFrequencyDays,
      coverageWindowDays: visitFrequencyDays,
      dailyMaxMode,
      requiredVisitsCount,
      capacityPrecheck,
      requestedManualMaxVisits,
      requestedUserMinVisits,
      requestedUserMaxVisits,
      normalizedUserMinVisits,
      normalizedUserMaxVisits,
      recommendedMaxVisitsPerSlot,
      adjustedTargetMaxVisitsPerSlot,
      resolvedMaxVisitsPerSlot,
      historyCacheHits: coverageHistoryCacheMetrics.hits,
      historyCacheMisses: coverageHistoryCacheMetrics.misses,
      historyBuildMs: Math.round(Number(coverageHistoryCacheMetrics.buildMs || 0)),
      historicalSoftCapacityTotal,
      salesActivityProxyTotal,
      capacityMode: capacityModeContext.capacityMode,
      timeCapacityKnown,
      operationalCapacityKnown,
      hardPhysicalCapacityTotal,
      hardPhysicalLimitedSlotsCount,
      maxHardPhysicalMaxVisitsPerSlot,
      minDailyCaPerCommercial,
      strictCa,
      allowCommercialReassignment,
      workingDaySelection,
      planningDaysList,
      selectedCommercials,
      clientScope,
      selectedClientIds,
      activeCommercials: commercials,
      totalSlots,
      totalConfiguredCapacity,
      theoreticalTotalSlots: planningDaysList.length * selectedCommercials.length,
      activeDaysCount: planningDaysList.length,
      selectedClientsCount: planningClients.length,
      targetCollectionAmount,
      recoveryEligibilityDiagnostic,
      dedupedClientResult,
      historyMatchDiagnostics,
      coverageConstraints
    }
  }
  const exactClientIds = planningClients.map(client => client.client_id)
  const exactClientCodes = planningClients.map(client => client.client_code)
  const purchasePredictionProfilesResult = isSalesCoverageMode && planningClients.length > 0
    ? await runCoveragePerfStage(perfTracker, 'load_purchase_predictions', async () => loadCoveragePurchasePredictionProfilesImpl({
        clientRows: planningClients.map(client => ({
          client_id: client.client_id,
          client_code: client.client_code,
          nom: client.nom,
          latitude: client.latitude,
          longitude: client.longitude
        })),
        planningDates: isSalesCoverageMode ? planningDaysList.map(day => day.date) : [],
        referenceDate: startDate,
        fetchPredictionsForDate: async ({ date }) => {
          if (!isSalesCoverageMode) {
            return null
          }
          const { response } = await fetchLoggedAiPredictionsImpl(
            { date },
            {
              sourceContext: 'coverage_purchase_profiles',
              sourceMode: 'coverage',
              requestContext: {
                date_reference: startDate,
                prediction_date: date
              },
              cacheContext: {
                activeClientIds: exactClientIds,
                exactClientCodes,
                modelVersion: process.env.AI_MODEL_VERSION || 'unknown',
                datasetCutoff: process.env.AI_DATASET_CUTOFF || '',
                scoreVersion: process.env.AI_SCORE_VERSION || 'computePriorityScore-v2-deterministic',
                requestContext: {
                  planning_mode: planningMode,
                  prediction_date: date
                }
              }
            }
          )
          return response?.data || null
        },
        scorePredictionCandidate: ({ clientRow, rawPrediction, predictionPayloadMeta }) => {
          if (!isSalesCoverageMode) {
            return 0
          }
          const distanceKm = purchasePredictionDistanceContext.distanceMap.get(String(clientRow.client_code || '').trim()) || 0
          return computePriorityScore(
            Number(rawPrediction?.chiffre || 0) || 0,
            Number(predictionPayloadMeta?.maxPredictedValue || 0) || 0,
            Number(rawPrediction?.prob_achat || 0) || 0,
            Number(rawPrediction?.habit_score || 0) || 0,
            Number(rawPrediction?.recency_score || 0) || 0,
            distanceKm,
            purchasePredictionDistanceContext.maxDistance || 0
          )
        },
        logger: console,
        concurrency: COVERAGE_AI_CONCURRENCY
      }))
    : { profiles: [] }
  const recoveryProfileByClientId = new Map(
    (Array.isArray(eligibleRecoveryProfiles) ? eligibleRecoveryProfiles : [])
      .map(profile => [String(profile?.client_id || '').trim(), profile])
      .filter(entry => entry[0])
  )
  const purchasePredictionProfileByClientId = new Map(
    (Array.isArray(purchasePredictionProfilesResult?.profiles) ? purchasePredictionProfilesResult.profiles : [])
      .map(profile => [String(profile?.client_id || '').trim(), profile])
      .filter(entry => entry[0])
  )
  const activeCommercialCodes = commercials.map(item => item.code)
  const commercialGeoByCode = buildCoverageCommercialGeoByCode(activeCommercialCodes, clients)
  const optimizerPayload = await runCoveragePerfStage(perfTracker, 'build_client_payload', async () => ({
    planning_mode: planningMode,
    planning_start_date: startDate,
    planning_days: planningDays,
    planning_horizon_days: planningDays,
    visit_frequency_days: visitFrequencyDays,
    coverage_window_days: visitFrequencyDays,
    ...(isSalesCoverageMode ? {} : { target_collection_amount: targetCollectionAmount }),
    daily_max_mode: dailyMaxMode,
    strict_ca: strictCa,
    default_max_visits_per_slot: adjustedTargetMaxVisitsPerSlot,
    user_min_visits_per_slot: normalizedUserMinVisits,
    user_max_visits_per_slot: normalizedUserMaxVisits,
    min_daily_ca_per_commercial: roundScore(minDailyCaPerCommercial),
    allow_commercial_reassignment: allowCommercialReassignment,
    working_days: workingDaySelection,
    capacity_mode: capacityModeContext.capacityMode,
    time_capacity_known: timeCapacityKnown,
    time_capacity_basis: timeCapacityKnown ? 'commercial_constraints' : 'configured_defaults',
    travel_speed_kmh: travelSpeedKmh,
    assumed_service_minutes: visitServiceMinutes,
    operational_capacity_known: operationalCapacityKnown,
    depot: SHARED_DEPOT_ORIGIN,
    commercials,
    commercial_geo_by_code: commercialGeoByCode,
    clients: planningClients.map(client => {
      const purchasePredictionContext = isSalesCoverageMode
        ? purchasePredictionProfileByClientId.get(String(client.client_id || '').trim()) || null
        : null
      const predictedCaContext = isSalesCoverageMode
        ? (
            purchasePredictionContext?.purchase_prediction_known
              ? {
                  predicted_ca: purchasePredictionContext.expected_order_value,
                  predicted_ca_known: purchasePredictionContext.expected_order_value != null,
                  predicted_ca_source: purchasePredictionContext.purchase_prediction_source || 'dashboard_fetchLoggedAiPredictions'
                }
              : resolveCoveragePredictedCa(client.history_metrics)
          )
        : {
            predicted_ca: null,
            predicted_ca_known: false,
            predicted_ca_source: null
          }
      const recoveryProfileForClient = isSalesCoverageMode
        ? null
        : (recoveryProfileByClientId.get(String(client.client_id || '').trim()) || null)
      const recoveryContext = buildCoverageRecoveryPayloadFields(recoveryProfileForClient)
      // En recouvrement, le commercial habituel fiable vient des BL du client
      // (clients.user_code est souvent vide), calculé par loadRecoveryProfiles.
      const historicalCommercialCode = String(
        recoveryProfileForClient?.legacy?.dominant_commercial_code ||
        client.historical_commercial_code ||
        client.resolved_commercial_code ||
        client.user_code ||
        ''
      ).trim()
      const clientRestriction = resolveCoverageClientRestriction({
        clientId: client.client_id,
        constraintEntry: coverageConstraints.client_restrictions?.[String(client.client_id || '').trim()],
        historicalCommercialCode,
        activeCommercialCodes,
        allowCommercialReassignment
      })

      return {
        client_id: String(client.client_id || '').trim(),
        client_code: String(client.client_code || client.nbr_client || '').trim(),
        client_name: String(client.nom || client.client_code || client.nbr_client || '').trim(),
        address: String(client.adresse || '').trim() || null,
        latitude: Number.isFinite(Number(client.latitude)) ? Number(client.latitude) : null,
        longitude: Number.isFinite(Number(client.longitude)) ? Number(client.longitude) : null,
        historical_commercial_code: historicalCommercialCode,
        allowed_commercial_codes: clientRestriction.allowed_commercial_codes,
        user_code: String(client.user_code || '').trim() || null,
        delegation: String(client.delegation || '').trim() || null,
        routing_code: String(client.routing_code || '').trim() || null,
        region: String(client.region || '').trim() || null,
        commercial_zone: buildCoverageCommercialZoneLabel(client),
        predicted_ca: predictedCaContext.predicted_ca == null
          ? null
          : roundScore(Math.max(0, Number(predictedCaContext.predicted_ca))),
        predicted_ca_source: predictedCaContext.predicted_ca_source,
        predicted_ca_known: predictedCaContext.predicted_ca_known,
        predicted_load_units: roundScore(
          Math.max(
            0.1,
            Number(client.history_metrics?.avg_load_units_hist || 0) || 1
          )
        ),
        service_minutes: clientRestriction.service_minutes == null
          ? null
          : roundScore(Math.max(0, Number(clientRestriction.service_minutes))),
        service_minutes_known: clientRestriction.service_minutes != null && Number.isFinite(Number(clientRestriction.service_minutes)),
        estimated_stop_minutes_by_commercial_date: {
          ...(clientRestriction.estimated_stop_minutes_by_commercial_date || {})
        },
        recovery_total_balance: recoveryContext.recovery_total_balance,
        recovery_total_credit_balance: recoveryContext.recovery_total_credit_balance,
        recovery_due_amount: recoveryContext.recovery_due_amount,
        recovery_due_credit_balance: recoveryContext.recovery_due_credit_balance,
        recovery_days_past_due: recoveryContext.recovery_days_past_due,
        recovery_usual_payment_amount: recoveryContext.recovery_usual_payment_amount,
        recovery_payment_cadence_available: recoveryContext.recovery_payment_cadence_available,
        recovery_payment_cadence_days: recoveryContext.recovery_payment_cadence_days,
        recovery_invoice_due_date: recoveryContext.recovery_invoice_due_date,
        recovery_cadence_expected_payment_date: recoveryContext.recovery_cadence_expected_payment_date,
        recovery_expected_next_payment_date: recoveryContext.recovery_expected_next_payment_date,
        recovery_expected_next_payment_date_source: recoveryContext.recovery_expected_next_payment_date_source,
        recovery_days_since_expected_payment: recoveryContext.recovery_days_since_expected_payment,
        recovery_missed_payment_cycles: recoveryContext.recovery_missed_payment_cycles,
        recovery_payment_behavior_score: recoveryContext.recovery_payment_behavior_score,
        recovery_expected_collection_amount: recoveryContext.recovery_expected_collection_amount,
        recovery_expected_collection_today: recoveryContext.recovery_expected_collection_today,
        recovery_expected_collection_confidence: recoveryContext.recovery_expected_collection_confidence,
        recovery_expected_collection_reason: recoveryContext.recovery_expected_collection_reason,
        recovery_remaining_balance_after_expected_payment: recoveryContext.recovery_remaining_balance_after_expected_payment,
        recovery_priority_score: recoveryContext.recovery_priority_score,
        recovery_has_impaye: recoveryContext.recovery_has_impaye,
        recovery_data_known: recoveryContext.recovery_data_known,
        recovery_source: recoveryContext.recovery_source,
        purchase_prediction_score: isSalesCoverageMode ? (purchasePredictionContext?.purchase_prediction_score ?? null) : null,
        predicted_purchase_date: isSalesCoverageMode ? (purchasePredictionContext?.predicted_purchase_date ?? null) : null,
        purchase_days_until_prediction: isSalesCoverageMode ? (purchasePredictionContext?.purchase_days_until_prediction ?? null) : null,
        recommended_quantity: isSalesCoverageMode ? (purchasePredictionContext?.recommended_quantity ?? null) : null,
        expected_order_value: isSalesCoverageMode ? (purchasePredictionContext?.expected_order_value ?? null) : null,
        predicted_products: isSalesCoverageMode && Array.isArray(purchasePredictionContext?.predicted_products)
          ? purchasePredictionContext.predicted_products.map(item => ({
              name: String(item?.name || '').trim(),
              quantity: roundScore(Math.max(0, Number(item?.quantity || 0) || 0))
            })).filter(item => item.name && item.quantity > 0)
          : [],
        purchase_prediction_known: isSalesCoverageMode && Boolean(purchasePredictionContext?.purchase_prediction_known),
        purchase_prediction_source: isSalesCoverageMode ? (purchasePredictionContext?.purchase_prediction_source ?? null) : null,
        last_real_visit_date: client.last_real_visit_date || null,
        visit_frequency_days: visitFrequencyDays,
        is_mandatory: true
      }
    })
  }))
  assertCoverageConstraintPayload(optimizerPayload)

  return {
    startDate,
    planningMode,
    planningDays,
    planningHorizonDays: planningDays,
    visitFrequencyDays,
    coverageWindowDays: visitFrequencyDays,
    dailyMaxMode,
    requiredVisitsCount,
    capacityPrecheck,
    requestedManualMaxVisits,
    requestedUserMinVisits,
    requestedUserMaxVisits,
    normalizedUserMinVisits,
    normalizedUserMaxVisits,
    recommendedMaxVisitsPerSlot,
    adjustedTargetMaxVisitsPerSlot,
    resolvedMaxVisitsPerSlot,
    historyCacheHits: coverageHistoryCacheMetrics.hits,
    historyCacheMisses: coverageHistoryCacheMetrics.misses,
    historyBuildMs: Math.round(Number(coverageHistoryCacheMetrics.buildMs || 0)),
    historicalSoftCapacityTotal,
    salesActivityProxyTotal,
    capacityMode: capacityModeContext.capacityMode,
    timeCapacityKnown,
    operationalCapacityKnown,
    timeCapacityBasis: timeCapacityKnown ? 'commercial_constraints' : 'configured_defaults',
    workdayHours,
    visitServiceMinutes,
    travelSpeedKmh,
    hardPhysicalCapacityTotal,
    hardPhysicalLimitedSlotsCount,
    maxHardPhysicalMaxVisitsPerSlot,
    minDailyCaPerCommercial,
    strictCa,
    allowCommercialReassignment,
    workingDaySelection,
    planningDaysList,
    selectedCommercials,
    clientScope,
    selectedClientIds,
    activeCommercials: commercials,
    totalSlots,
    totalConfiguredCapacity,
    theoreticalTotalSlots: planningDaysList.length * selectedCommercials.length,
    activeDaysCount: planningDaysList.length,
    selectedClientsCount: planningClients.length,
    targetCollectionAmount,
    recoveryEligibilityDiagnostic,
    dedupedClientResult,
    historyMatchDiagnostics,
    coverageConstraints,
    optimizerPayload
  }
}

function parseCommercialSelection(rawValue) {
  if (Array.isArray(rawValue)) {
    return rawValue.map(value => String(value || '').trim()).filter(Boolean)
  }

  if (!rawValue) return []

  return String(rawValue)
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
}

function isStrictIsoDateOnly(value) {
  const rawValue = String(value || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rawValue)) {
    return false
  }

  const [year, month, day] = rawValue.split('-').map(Number)
  const parsed = new Date(year, month - 1, day)
  parsed.setHours(0, 0, 0, 0)
  return (
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day
  )
}

function parseIntegerLikeForNextBestVisitHttp(value) {
  const rawValue = String(value ?? '').trim()
  if (rawValue === '') {
    return { empty: true, valid: true, value: null }
  }

  if (!/^-?\d+$/.test(rawValue)) {
    return { empty: false, valid: false, value: null }
  }

  return {
    empty: false,
    valid: true,
    value: Number.parseInt(rawValue, 10)
  }
}

async function validateNextBestVisitHttpRequest(rawBody = {}, dependencyOverrides = {}) {
  const fetchCommercialOptionsImpl = typeof dependencyOverrides.fetchCommercialOptions === 'function'
    ? dependencyOverrides.fetchCommercialOptions
    : fetchCommercialOptions
  const todayIso = String(
    dependencyOverrides.todayIso ||
    businessTodayIso()
  ).trim()
  const startDate = String(rawBody.start_date ?? rawBody.planning_start_date ?? '').trim()

  if (!isStrictIsoDateOnly(startDate)) {
    return {
      valid: false,
      message: 'La date de debut du plan de tournees ventes est invalide.'
    }
  }

  if (startDate < todayIso) {
    return {
      valid: false,
      message: 'La date de debut du plan de tournees ventes ne peut pas etre dans le passe.'
    }
  }

  const planningDays = parseIntegerLikeForNextBestVisitHttp(
    rawBody.planning_horizon_days ?? rawBody.period_days ?? rawBody.planning_days
  )
  if (!planningDays.valid || planningDays.value < 1 || planningDays.value > 60) {
    return {
      valid: false,
      message: 'La periode du plan de tournees ventes doit etre comprise entre 1 et 60 jours.'
    }
  }

  const minClients = parseIntegerLikeForNextBestVisitHttp(
    rawBody.minimum_clients ?? rawBody.min_clients ?? rawBody.min_visits
  )
  if (!minClients.valid || (!minClients.empty && minClients.value < 0)) {
    return {
      valid: false,
      message: 'La charge cible par commercial et par jour ne peut pas etre negative.'
    }
  }

  const maxClients = parseIntegerLikeForNextBestVisitHttp(
    rawBody.maximum_clients ?? rawBody.max_clients ?? rawBody.max_visits
  )
  if (!maxClients.valid || (!maxClients.empty && maxClients.value < 0)) {
    return {
      valid: false,
      message: 'Le maximum par commercial et par jour ne peut pas etre negatif.'
    }
  }

  const hasStrictMaximum = !maxClients.empty && maxClients.value > 0
  if (
    normalizeDailyMaxMode(rawBody.daily_max_mode) === DAILY_MAX_MODE_STRICT &&
    hasStrictMaximum &&
    Number(minClients.value || 0) > Number(maxClients.value || 0)
  ) {
    return {
      valid: false,
      message: 'En mode maximum strict, la charge cible ne peut pas depasser le maximum renseigne.'
    }
  }

  const selectedCommercialCodes = parseCommercialSelection(
    rawBody.commercials ??
    rawBody.commercial_codes ??
    rawBody.commercial ??
    rawBody.commercial_code
  )

  if (!selectedCommercialCodes.length) {
    return {
      valid: false,
      message: 'Selectionne au moins un commercial pour generer le plan de tournees ventes.'
    }
  }

  const allCommercials = await fetchCommercialOptionsImpl()
  const validCommercialCodes = new Set(
    (Array.isArray(allCommercials) ? allCommercials : [])
      .map(item => String(item?.value || '').trim())
      .filter(Boolean)
  )
  const unknownCommercialCodes = [...new Set(
    selectedCommercialCodes.filter(code => !validCommercialCodes.has(code))
  )]

  if (unknownCommercialCodes.length) {
    return {
      valid: false,
      message: `Codes commerciaux introuvables : ${unknownCommercialCodes.join(', ')}.`
    }
  }

  return {
    valid: true,
    normalizedBody: {
      ...rawBody,
      start_date: startDate,
      commercial_codes: selectedCommercialCodes,
      commercials: selectedCommercialCodes,
      commercial: selectedCommercialCodes.length === 1 ? selectedCommercialCodes[0] : null
    }
  }
}

function normalizeSingleSalesV2BlockPayload(rawBody = {}) {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {}
  const nestedBlocks = Array.isArray(body.blocks) ? body.blocks.filter(block => block && typeof block === 'object') : []

  if (nestedBlocks.length > 1) {
    const error = new Error('Un seul bloc Sales V2 (commercial + date) peut etre valide a la fois.')
    error.statusCode = 400
    throw error
  }

  const baseBlock = body.block && typeof body.block === 'object'
    ? body.block
    : (nestedBlocks[0] || body)
  const dateCandidate = String(body.date ?? baseBlock.date ?? '').trim()
  const commercialCode = String(body.commercial_code ?? baseBlock.commercial_code ?? '').trim()
  const commercialLabel = String(
    body.commercial_label ??
    baseBlock.commercial_label ??
    baseBlock.commercial_name ??
    `Commercial ${commercialCode}`
  ).trim()
  const clients = Array.isArray(baseBlock.clients)
    ? baseBlock.clients
    : (Array.isArray(body.clients) ? body.clients : [])

  if (!isStrictIsoDateOnly(dateCandidate)) {
    const error = new Error('La date du bloc Sales V2 est invalide.')
    error.statusCode = 400
    throw error
  }

  if (!commercialCode) {
    const error = new Error('Le commercial du bloc Sales V2 est obligatoire.')
    error.statusCode = 400
    throw error
  }

  if (!clients.length) {
    const error = new Error('Le bloc Sales V2 ne contient aucune visite a valider.')
    error.statusCode = 400
    throw error
  }

  return {
    date: formatLocalDate(parseLocalDate(dateCandidate)),
    dayLabel: String(body.day_label ?? baseBlock.day_label ?? '').trim() || null,
    commercialCode,
    commercialLabel: commercialLabel || `Commercial ${commercialCode}`,
    routeCode: String(body.route_code ?? baseBlock.route_code ?? '').trim(),
    depotCode: String(body.depot_code ?? baseBlock.depot_code ?? '').trim(),
    depotName: String(body.depot_name ?? baseBlock.depot_name ?? '').trim(),
    slotId: String(baseBlock.slot_id ?? body.slot_id ?? `${dateCandidate}::${commercialCode}`).trim(),
    clients
  }
}

function buildSalesV2ValidationSeeds(blockPayload) {
  const stops = []

  blockPayload.clients.forEach((client, index) => {
    const clientCode = normalizeExactClientCode(client?.client_code ?? client?.nbr_client)

    if (!clientCode) {
      const error = new Error(`La visite #${index + 1} du bloc Sales V2 n'a pas de client_code exploitable.`)
      error.statusCode = 400
      throw error
    }

    stops.push({
      client_id: normalizeClientId(client?.client_id ?? client?.id ?? client?.client_unique_key),
      client_code: clientCode,
      client_name: String(client?.client_name ?? client?.nom ?? '').trim(),
      adresse: String(client?.adresse ?? '').trim(),
      latitude: Number.isFinite(Number(client?.latitude)) ? String(Number(client.latitude)) : null,
      longitude: Number.isFinite(Number(client?.longitude)) ? String(Number(client.longitude)) : null,
      rang: Number.isFinite(Number(client?.rang)) && Number(client.rang) > 0 ? Number(client.rang) : index + 1
    })
  })

  return {
    stops
  }
}

async function validateSalesV2BlockRequest(blockPayload, dependencyOverrides = {}) {
  const fetchCommercialOptionsImpl = typeof dependencyOverrides.fetchCommercialOptions === 'function'
    ? dependencyOverrides.fetchCommercialOptions
    : fetchCommercialOptions
  const todayIso = String(
    dependencyOverrides.todayIso ||
    businessTodayIso()
  ).trim()

  if (blockPayload.date < todayIso) {
    const error = new Error('La date du bloc Sales V2 ne peut pas etre dans le passe.')
    error.statusCode = 400
    throw error
  }

  const allCommercials = await fetchCommercialOptionsImpl()
  const activeCommercialCodes = new Set(
    (Array.isArray(allCommercials) ? allCommercials : [])
      .map(item => String(item?.value || '').trim())
      .filter(Boolean)
  )

  if (!activeCommercialCodes.has(blockPayload.commercialCode)) {
    const error = new Error(`Le commercial du bloc Sales V2 est introuvable ou inactif: ${blockPayload.commercialCode}.`)
    error.statusCode = 400
    throw error
  }
}

function buildSalesV2ValidationVisits(blockPayload, normalizedStops) {
  const visits = normalizedStops.map((stop, index) => {
    const client = blockPayload.clients[index] && typeof blockPayload.clients[index] === 'object'
      ? blockPayload.clients[index]
      : {}

    return buildPlannedVisitMetadata({
      ...client,
      client_id: stop.client_id,
      client_code: stop.client_code,
      assigned_slot_id: blockPayload.slotId,
      assigned_date: blockPayload.date,
      planned_date: blockPayload.date,
      candidate_date: blockPayload.date,
      commercial_code: blockPayload.commercialCode
    })
  })

  const plannedVisitIds = visits.map(visit => visit.planned_visit_id)
  if (new Set(plannedVisitIds).size !== plannedVisitIds.length) {
    const error = new Error('Le bloc Sales V2 contient des visites dupliquees pour un meme commercial et une meme date.')
    error.statusCode = 400
    throw error
  }

  return visits
}

async function validateNextBestVisitBlockPlan(rawBody = {}, dependencyOverrides = {}) {
  const blockPayload = normalizeSingleSalesV2BlockPayload(rawBody)
  const {
    stops
  } = buildSalesV2ValidationSeeds(blockPayload)
  const ensureCoverageSupportTablesImpl = typeof dependencyOverrides.ensureCoverageSupportTables === 'function'
    ? dependencyOverrides.ensureCoverageSupportTables
    : ensureCoverageSupportTables
  const ensureValidatedTourneeIdentityColumnsImpl = typeof dependencyOverrides.ensureValidatedTourneeIdentityColumns === 'function'
    ? dependencyOverrides.ensureValidatedTourneeIdentityColumns
    : ensureValidatedTourneeIdentityColumns
  const withTransactionImpl = typeof dependencyOverrides.withTransaction === 'function'
    ? dependencyOverrides.withTransaction
    : withTransaction
  const queryAsyncImpl = typeof dependencyOverrides.queryAsync === 'function'
    ? dependencyOverrides.queryAsync
    : queryAsync
  const replacePendingSalesVisitFeedbackForTourneeImpl = typeof dependencyOverrides.replacePendingSalesVisitFeedbackForTournee === 'function'
    ? dependencyOverrides.replacePendingSalesVisitFeedbackForTournee
    : replacePendingSalesVisitFeedbackForTournee
  const replaceOrCreateValidatedTourHeaderImpl = typeof dependencyOverrides.replaceOrCreateValidatedTourHeader === 'function'
    ? dependencyOverrides.replaceOrCreateValidatedTourHeader
    : replaceOrCreateValidatedTourHeader

  await validateSalesV2BlockRequest(blockPayload, dependencyOverrides)
  await ensureCoverageSupportTablesImpl()
  await ensureValidatedTourneeIdentityColumnsImpl()

  const normalizedStops = await validateAndResolveValidatedTourneeStops(stops, {
    queryExecutor: queryAsyncImpl
  })
  const visits = buildSalesV2ValidationVisits(blockPayload, normalizedStops)
  const validationCode = buildValidatedTourneeCode('sales-v2', blockPayload.date, blockPayload.commercialCode)
  const persisted = await withTransactionImpl(async connection => {
    await ensureValidatedTourneeIdentityColumnsImpl(connection)
    const txQueryAsync = async (sql, params = []) => queryAsyncImpl(sql, params, connection)

    const tourHeader = await replaceOrCreateValidatedTourHeaderImpl(txQueryAsync, {
      tourneeCode: validationCode,
      commercialCode: blockPayload.commercialCode,
      tourType: 'sales_v2',
      plannedDate: blockPayload.date,
      routeCode: blockPayload.routeCode || blockPayload.commercialCode,
      depotCode: blockPayload.depotCode || null,
      clientsCount: normalizedStops.length
    })

    const persistedTournee = await replaceValidatedTourneeRowsInTransaction({
      selectedDate: blockPayload.date,
      dayLabel: blockPayload.dayLabel,
      commercialCode: blockPayload.commercialCode,
      commercialLabel: blockPayload.commercialLabel,
      routeCode: blockPayload.routeCode,
      depotCode: blockPayload.depotCode,
      depotName: blockPayload.depotName,
      normalizedStops,
      frequence: 'sales_v2',
      categorieCode: 'sales_v2',
      typeClient: 'sales_v2_plan',
      codePrefix: 'sales-v2',
      connection,
      queryExecutor: txQueryAsync,
      validationCode: tourHeader.tourneeCode
    })

    const feedbackResult = await replacePendingSalesVisitFeedbackForTourneeImpl(txQueryAsync, {
      tournee_code: persistedTournee.validationCode,
      visits
    })

    return {
      tourHeader,
      persistedTournee,
      feedbackResult
    }
  }, { logPrefix: 'SALES_V2_VALIDATE' })

  return {
    status: 'success',
    message: `Le bloc Sales V2 du ${blockPayload.date} pour ${blockPayload.commercialLabel} a ete valide.`,
    saved_rows: normalizedStops.length,
    feedback_rows: persisted.feedbackResult.savedRows,
    tournee_code: persisted.persistedTournee.validationCode,
    tournee_status: 'validated',
    replaced_tournee_code: persisted.tourHeader.replacedTourneeCode,
    commercial_code: blockPayload.commercialCode,
    date: blockPayload.date
  }
}

async function handleNextBestVisitValidationRoute(req, res, dependencyOverrides = {}) {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}
  const fetchCommercialOptionsImpl = typeof dependencyOverrides.fetchCommercialOptions === 'function'
    ? dependencyOverrides.fetchCommercialOptions
    : fetchCommercialOptions
  const todayIso = String(
    dependencyOverrides.todayIso ||
    req?.app?.locals?.todayIsoForTests ||
    businessTodayIso()
  ).trim()

  try {
    const result = await validateNextBestVisitBlockPlan(rawBody, {
      ...dependencyOverrides,
      fetchCommercialOptions: fetchCommercialOptionsImpl,
      todayIso
    })
    return res.json(result)
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur validation bloc next-best-visits:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la validation du bloc Sales V2.'
    })
  }
}

function parseClientSelection(rawValue) {
  if (Array.isArray(rawValue)) {
    return [...new Set(
      rawValue
        .map(value => String(value || '').trim())
        .filter(Boolean)
    )]
  }

  if (!rawValue) return []

  return [...new Set(
    String(rawValue)
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
  )]
}

function buildInClause(column, values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { sql: '', params: [] }
  }

  const placeholders = values.map(() => '?').join(', ')
  return {
    sql: ` AND ${column} IN (${placeholders})`,
    params: [...values]
  }
}

function buildOptionalInClause(column, values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { clause: '', params: [] }
  }

  const placeholders = values.map(() => '?').join(', ')
  return {
    clause: `${column} IN (${placeholders})`,
    params: [...values]
  }
}

function buildCoverageHistoryNormalizedCodeExpression(column) {
  return `COALESCE(NULLIF(TRIM(LEADING '0' FROM TRIM(${column})), ''), '0')`
}

function buildCoverageHistoryFilter({
  exactColumn,
  normalizedColumn,
  exactCodes = [],
  normalizedCodes = []
}) {
  const clauses = []
  const params = []
  const exactFilter = buildOptionalInClause(exactColumn, exactCodes)
  const normalizedFilter = buildOptionalInClause(normalizedColumn, normalizedCodes)

  if (exactFilter.clause) {
    clauses.push(exactFilter.clause)
    params.push(...exactFilter.params)
  }
  if (normalizedFilter.clause) {
    clauses.push(normalizedFilter.clause)
    params.push(...normalizedFilter.params)
  }

  return {
    sql: clauses.length ? ` AND (${clauses.join(' OR ')})` : '',
    params
  }
}

function createCoverageHistoryDiagnostics() {
  return {
    exact_match: 0,
    unique_normalized_match: 0,
    ambiguous_match: 0,
    no_match: 0,
    ambiguous_match_keys: new Set(),
    no_match_keys: new Set()
  }
}

function recordCoverageHistoryResolution(diagnostics, match) {
  if (!diagnostics || !match?.status) return

  if (match.status === 'exact_match') diagnostics.exact_match += 1
  else if (match.status === 'unique_normalized_match') diagnostics.unique_normalized_match += 1
  else if (match.status === 'ambiguous_match') {
    diagnostics.ambiguous_match += 1
    diagnostics.ambiguous_match_keys.add(
      `${match.normalized_code || ''}::${match.exact_code || ''}`
    )
  } else if (match.status === 'no_match') {
    diagnostics.no_match += 1
    diagnostics.no_match_keys.add(match.exact_code || '')
  }
}

function buildCoverageHistoryDiagnosticsResponse(diagnostics, activeIndexes) {
  return {
    resolution_counts: {
      exact_match: Number(diagnostics?.exact_match || 0),
      unique_normalized_match: Number(diagnostics?.unique_normalized_match || 0),
      ambiguous_match: Number(diagnostics?.ambiguous_match || 0),
      no_match: Number(diagnostics?.no_match || 0)
    },
    ambiguous_match_rows: diagnostics?.ambiguous_match_keys?.size || 0,
    no_match_rows: diagnostics?.no_match_keys?.size || 0,
    ambiguous_normalized_codes: Array.isArray(activeIndexes?.ambiguousNormalizedCodes)
      ? activeIndexes.ambiguousNormalizedCodes
      : []
  }
}

function buildCoverageCommercialZoneLabel(client = {}) {
  const explicitDashboardLabel = String(client.commercia_zone || '').trim()
  if (explicitDashboardLabel) {
    return explicitDashboardLabel
  }

  const userCode = String(
    client.user_code ||
    client.commercial_code ||
    client.historical_commercial_code ||
    client.resolved_commercial_code ||
    ''
  ).trim()
  const delegation = String(client.delegation || '').trim()
  if (userCode || delegation) {
    return `Comm ${userCode || '-'} - ${delegation || 'Zone inconnue'}`
  }

  const zoneLikeLabel = String(
    client.commercial_zone ||
    client.zone_comm ||
    client.routing_code ||
    client.region ||
    ''
  ).trim()
  if (zoneLikeLabel) {
    return zoneLikeLabel
  }

  return userCode || 'Non disponible'
}

// Repere geographique/zone par commercial, derive du repertoire clients deja charge.
// Sert uniquement a expliquer l'affectation (raison "meme zone" / "plus proche"),
// jamais a contraindre la selection.
function buildCoverageCommercialGeoByCode(commercialCodes = [], clients = []) {
  const wanted = new Set(
    (Array.isArray(commercialCodes) ? commercialCodes : [])
      .map(code => String(code || '').trim())
      .filter(Boolean)
  )
  if (!wanted.size) return {}

  const accumulator = new Map()
  ;(Array.isArray(clients) ? clients : []).forEach(client => {
    const code = String(
      client.user_code ||
      client.historical_commercial_code ||
      client.resolved_commercial_code ||
      client.commercial_code ||
      ''
    ).trim()
    if (!code || !wanted.has(code)) return

    const entry = accumulator.get(code) || {
      delegationCounts: new Map(),
      regionCounts: new Map(),
      latSum: 0,
      lonSum: 0,
      coordCount: 0
    }
    const delegation = String(client.delegation || '').trim()
    if (delegation) {
      entry.delegationCounts.set(delegation, (entry.delegationCounts.get(delegation) || 0) + 1)
    }
    const region = String(client.region || '').trim()
    if (region) {
      entry.regionCounts.set(region, (entry.regionCounts.get(region) || 0) + 1)
    }
    const latitude = Number(client.latitude)
    const longitude = Number(client.longitude)
    if (Number.isFinite(latitude) && Number.isFinite(longitude) && (latitude !== 0 || longitude !== 0)) {
      entry.latSum += latitude
      entry.lonSum += longitude
      entry.coordCount += 1
    }
    accumulator.set(code, entry)
  })

  const mostFrequent = countsMap => {
    let bestKey = null
    let bestCount = -1
    ;[...countsMap.entries()]
      .sort((left, right) => right[1] - left[1] || String(left[0]).localeCompare(String(right[0])))
      .forEach(([key, count]) => {
        if (count > bestCount) {
          bestCount = count
          bestKey = key
        }
      })
    return bestKey
  }

  const result = {}
  accumulator.forEach((entry, code) => {
    const delegation = mostFrequent(entry.delegationCounts)
    const region = mostFrequent(entry.regionCounts)
    result[code] = {
      // delegation est souvent vide -> on retombe sur la region pour la raison "meme zone".
      zone: delegation || region,
      delegation,
      region,
      ref_latitude: entry.coordCount > 0 ? roundScore(entry.latSum / entry.coordCount) : null,
      ref_longitude: entry.coordCount > 0 ? roundScore(entry.lonSum / entry.coordCount) : null
    }
  })
  return result
}

function shouldReplaceCoverageHistoryEntry(previousEntry, nextDate, nextRank) {
  if (!previousEntry) return true
  const previousDate = String(previousEntry.activity_date || '')
  const candidateDate = String(nextDate || '')
  if (candidateDate > previousDate) return true
  if (candidateDate < previousDate) return false
  return Number(nextRank || 0) > Number(previousEntry.activity_rank || 0)
}

async function buildCoverageClientHistorySnapshot(activeClients = [], startDate = null, options = {}) {
  const cacheKey = buildCoverageHistoryCacheKey({
    name: 'buildCoverageClientHistorySnapshot',
    startDate,
    historyWindowDays: COVERAGE_HISTORY_WINDOW_DAYS,
    documentFilters: COVERAGE_HISTORY_FILTERS_CLIENT_HISTORY,
    activeClientIds: (Array.isArray(activeClients) ? activeClients : []).map(client => client?.client_id),
    database: DB_CONFIG.database,
    logicalSchemaVersion: COVERAGE_HISTORY_SCHEMA_VERSION,
    sqlVersion: 'client_history_snapshot_sql_v3',
    codeVersion: COVERAGE_HISTORY_CODE_VERSION,
    dataVersion: COVERAGE_DATA_VERSION,
    ...(options.historySourceRevision ? { extraContext: { source_revision: options.historySourceRevision } } : {})
  })

  return coverageHistoryCache.getOrCreate({
    key: cacheKey,
    type: 'client_history',
    metrics: options.cacheMetrics,
    bypass: Boolean(options.historyCacheBypass),
    build: async () => {
      return runCoveragePerfStage(options.perfTracker, 'load_client_history', async () => {
        const activeIndexes = buildActiveClientIndexes(activeClients)
        const exactCodes = activeIndexes.activeClients
          .map(client => normalizeExactClientCode(client.client_code))
          .filter(Boolean)
        const normalizedCodes = [...new Set(
          activeIndexes.activeClients
            .map(client => normalizeHistoricalClientCode(client.client_code))
            .filter(Boolean)
        )]

        if (!exactCodes.length) {
          return {
            activeIndexes,
            latestVisitCommercialByClientId: new Map(),
            latestDocCommercialByClientId: new Map(),
            lastVisitDateByClientId: new Map(),
            historyMetricsByClientId: new Map(),
            diagnostics: buildCoverageHistoryDiagnosticsResponse(
              createCoverageHistoryDiagnostics(),
              activeIndexes
            )
          }
        }

        const visitHistoryFilter = buildCoverageHistoryFilter({
          exactColumn: 'TRIM(v.client_code)',
          normalizedColumn: buildCoverageHistoryNormalizedCodeExpression('v.client_code'),
          exactCodes,
          normalizedCodes
        })
        const docHistoryFilter = buildCoverageHistoryFilter({
          exactColumn: 'TRIM(e.client_code)',
          normalizedColumn: buildCoverageHistoryNormalizedCodeExpression('e.client_code'),
          exactCodes,
          normalizedCodes
        })

      const queryPromises = [
        queryAsync(
          `
            SELECT
              TRIM(v.client_code) AS historical_client_code,
              TRIM(v.commercial_code) AS commercial_code,
              DATE(v.check_in_at) AS activity_date,
              v.id AS activity_rank
            FROM client_visits v
            WHERE v.validation_status = 'validated'
              AND v.check_in_at IS NOT NULL
              AND TRIM(COALESCE(v.client_code, '')) <> ''
              AND TRIM(COALESCE(v.commercial_code, '')) <> ''
              ${visitHistoryFilter.sql}
          `,
          visitHistoryFilter.params
        ),
        queryAsync(
          `
            SELECT
              TRIM(e.client_code) AS historical_client_code,
              COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) AS commercial_code,
              DATE(e.date) AS activity_date,
              e.code AS activity_rank
            FROM entetecommercials e
            WHERE e.deleted_at IS NULL
              AND e.type IN ('facture', 'bl', 'blf')
              AND TRIM(COALESCE(e.client_code, '')) <> ''
              AND COALESCE(NULLIF(TRIM(e.commercial_code), ''), NULLIF(TRIM(e.user_code), '')) IS NOT NULL
              ${docHistoryFilter.sql}
          `,
          docHistoryFilter.params
        ),
        queryAsync(
          `
            SELECT
              TRIM(v.client_code) AS historical_client_code,
              MAX(DATE(v.check_in_at)) AS last_real_visit_date
            FROM client_visits v
            WHERE v.validation_status = 'validated'
              AND v.check_in_at IS NOT NULL
              AND TRIM(COALESCE(v.client_code, '')) <> ''
              ${visitHistoryFilter.sql}
            GROUP BY TRIM(v.client_code)
          `,
          visitHistoryFilter.params
        )
      ]

      if (startDate) {
        // La table `doc_quantities` est bornee a la MEME fenetre (type + non annule + 365 j)
        // que la requete externe : tout document exclu ici l'est aussi dehors, donc son
        // `total_quantity` n'etait de toute facon jamais utilise. Resultat identique, mais on
        // n'agrege plus toute la table `lignecommercials` (all-time -> 365 j).
        queryPromises.push(queryAsync(
          `
            SELECT
              doc_totals.historical_client_code,
              AVG(doc_totals.doc_net) AS avg_ca_hist,
              AVG(doc_totals.doc_quantity) AS avg_load_units_hist
            FROM (
              SELECT
                TRIM(e.client_code) AS historical_client_code,
                CAST(COALESCE(e.net_a_payer, '0') AS DECIMAL(15,3)) AS doc_net,
                COALESCE(SUM(CAST(COALESCE(l.quantite, '0') AS DECIMAL(15,3))), 0) AS doc_quantity
              FROM entetecommercials e
              LEFT JOIN lignecommercials l ON l.entetecommercial_code = e.code
              WHERE e.deleted_at IS NULL
                AND e.type IN ('facture', 'bl', 'blf')
                AND ${buildCoverageNonCancelledDocumentSqlCondition('e.annule')}
                AND DATE(e.date) <= ?
                AND DATE(e.date) >= DATE_SUB(?, INTERVAL ${COVERAGE_HISTORY_METRICS_WINDOW_DAYS} DAY)
                AND TRIM(COALESCE(e.client_code, '')) <> ''
                ${docHistoryFilter.sql}
              GROUP BY e.id
            ) doc_totals
            GROUP BY doc_totals.historical_client_code
          `,
          [startDate, startDate, ...docHistoryFilter.params]
        ))
      }

      const [visitCommercialRows, docCommercialRows, lastVisitRows, historicalMetricRows = []] = await Promise.all(queryPromises)
      const latestVisitCommercialByClientId = new Map()
      const latestDocCommercialByClientId = new Map()
      const lastVisitDateByClientId = new Map()
      const historyMetricsByClientId = new Map()
      const diagnostics = createCoverageHistoryDiagnostics()

      const applyCommercialActivity = (rows, targetMap) => {
        ;(rows || []).forEach(row => {
          const match = resolveHistoricalClientMatch(row.historical_client_code, activeIndexes)
          recordCoverageHistoryResolution(diagnostics, match)
          if (!['exact_match', 'unique_normalized_match'].includes(match.status)) return

          const clientId = normalizeClientId(match.client_id)
          const commercialCode = normalizeExactClientCode(row.commercial_code)
          const activityDate = normalizeDateOnly(row.activity_date)
          if (!clientId || !commercialCode || !activityDate) return

          if (shouldReplaceCoverageHistoryEntry(targetMap.get(clientId), activityDate, row.activity_rank)) {
            targetMap.set(clientId, {
              commercial_code: commercialCode,
              activity_date: activityDate,
              activity_rank: row.activity_rank
            })
          }
        })
      }

      applyCommercialActivity(visitCommercialRows, latestVisitCommercialByClientId)
      applyCommercialActivity(docCommercialRows, latestDocCommercialByClientId)

      ;(lastVisitRows || []).forEach(row => {
        const match = resolveHistoricalClientMatch(row.historical_client_code, activeIndexes)
        recordCoverageHistoryResolution(diagnostics, match)
        if (!['exact_match', 'unique_normalized_match'].includes(match.status)) return

        const clientId = normalizeClientId(match.client_id)
        const lastRealVisitDate = normalizeDateOnly(row.last_real_visit_date)
        if (!clientId || !lastRealVisitDate) return

        const previousDate = normalizeDateOnly(lastVisitDateByClientId.get(clientId))
        if (!previousDate || lastRealVisitDate > previousDate) {
          lastVisitDateByClientId.set(clientId, lastRealVisitDate)
        }
      })

      ;(historicalMetricRows || []).forEach(row => {
        const match = resolveHistoricalClientMatch(row.historical_client_code, activeIndexes)
        recordCoverageHistoryResolution(diagnostics, match)
        if (!['exact_match', 'unique_normalized_match'].includes(match.status)) return

        const clientId = normalizeClientId(match.client_id)
        if (!clientId) return

        const existing = historyMetricsByClientId.get(clientId) || {
          avg_ca_hist_sum: 0,
          avg_ca_hist_count: 0,
          avg_load_units_hist_sum: 0,
          avg_load_units_hist_count: 0
        }

        const avgCaHist = Number(row.avg_ca_hist || 0)
        const avgLoadUnitsHist = Number(row.avg_load_units_hist || 0)
        if (Number.isFinite(avgCaHist)) {
          existing.avg_ca_hist_sum += avgCaHist
          existing.avg_ca_hist_count += 1
        }
        if (Number.isFinite(avgLoadUnitsHist)) {
          existing.avg_load_units_hist_sum += avgLoadUnitsHist
          existing.avg_load_units_hist_count += 1
        }
        historyMetricsByClientId.set(clientId, existing)
      })

      historyMetricsByClientId.forEach((value, clientId) => {
        historyMetricsByClientId.set(clientId, {
          avg_ca_hist: value.avg_ca_hist_count > 0
            ? value.avg_ca_hist_sum / value.avg_ca_hist_count
            : 0,
          avg_load_units_hist: value.avg_load_units_hist_count > 0
            ? value.avg_load_units_hist_sum / value.avg_load_units_hist_count
            : 0
        })
      })

        return {
          activeIndexes,
          latestVisitCommercialByClientId,
          latestDocCommercialByClientId,
          lastVisitDateByClientId,
          historyMetricsByClientId,
          diagnostics: buildCoverageHistoryDiagnosticsResponse(diagnostics, activeIndexes)
        }
      })
    }
  })
}

async function fetchCoverageActiveClients({
  selectedCommercialCodes = [],
  selectedClientIds = [],
  startDate = null,
  allCommercialsSelected = false,
  clientScope = null,
  cacheMetrics = null,
  perfTracker = null,
  historySourceRevision = null,
  historyCacheBypass = false
} = {}) {
  const rawClients = await runCoveragePerfStage(perfTracker, 'load_active_clients', async () => queryAsync(`
    SELECT
      c.id AS client_id,
      c.code AS client_code,
      c.nom,
      c.user_code,
      c.routing_code,
      c.delegation,
      c.region,
      c.potentiel,
      c.delai_paiement,
      c.adresse_facturation AS adresse,
      c.latitude,
      c.longitude
    FROM clients c
    WHERE c.deleted_at IS NULL
      AND c.isactif = '1'
    ORDER BY c.nom, c.code
  `))

  const dedupedClientResult = dedupeCoverageClientRows(rawClients || [])
  const historySnapshot = await buildCoverageClientHistorySnapshot(
    dedupedClientResult.rows,
    startDate,
    {
      cacheMetrics, perfTracker, historyCacheBypass,
      historySourceRevision: historySourceRevision
        ? `${historySourceRevision}:${computeStableObjectHash(rawClients)}`
        : null
    }
  )
  const selectedClientIdSet = new Set(
    (Array.isArray(selectedClientIds) ? selectedClientIds : [])
      .map(value => normalizeClientId(value))
      .filter(Boolean)
  )
  const selectedCommercialSet = new Set(
    (Array.isArray(selectedCommercialCodes) ? selectedCommercialCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )
  const resolvedClientScope = clientScope && typeof clientScope === 'object'
    ? clientScope
    : resolveCoverageClientScope({
        selectedCommercialCodes: [...selectedCommercialSet],
        selectedClientIds: [...selectedClientIdSet],
        availableCommercialCodes: allCommercialsSelected ? [...selectedCommercialSet] : []
      })

  const clients = filterCoverageClientsByScope(
    historySnapshot.activeIndexes.activeClients
    .map(client => {
      const clientId = normalizeClientId(client.client_id)
      const clientCode = normalizeExactClientCode(client.client_code || client.nbr_client)
      const resolvedCommercialCode = normalizeExactClientCode(client.user_code) ||
        normalizeExactClientCode(historySnapshot.latestVisitCommercialByClientId.get(clientId)?.commercial_code) ||
        normalizeExactClientCode(historySnapshot.latestDocCommercialByClientId.get(clientId)?.commercial_code)

      return {
        ...client,
        client_id: clientId,
        client_code: clientCode,
        nbr_client: clientCode,
        resolved_commercial_code: resolvedCommercialCode,
        historical_commercial_code: resolvedCommercialCode,
        last_real_visit_date: historySnapshot.lastVisitDateByClientId.get(clientId) || null,
        history_metrics: historySnapshot.historyMetricsByClientId.get(clientId) || null
      }
    }),
    resolvedClientScope
  )

  return {
    clients,
    dedupedClientResult,
    historySnapshot
  }
}

async function fetchCoverageConstraintClientIds({
  selectedCommercialCodes = [],
  selectedClientIds = [],
  allCommercialsSelected = false,
  clientScope = null
} = {}) {
  const selectedClientIdSet = new Set(
    (Array.isArray(selectedClientIds) ? selectedClientIds : [])
      .map(value => normalizeClientId(value))
      .filter(Boolean)
  )
  const selectedCommercialSet = new Set(
    (Array.isArray(selectedCommercialCodes) ? selectedCommercialCodes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )
  const resolvedClientScope = clientScope && typeof clientScope === 'object'
    ? clientScope
    : resolveCoverageClientScope({
        selectedCommercialCodes: [...selectedCommercialSet],
        selectedClientIds: [...selectedClientIdSet],
        availableCommercialCodes: allCommercialsSelected ? [...selectedCommercialSet] : []
      })
  const rows = await queryAsync(`
      SELECT
        c.id AS client_id,
        c.user_code
      FROM clients c
      WHERE c.deleted_at IS NULL
        AND c.isactif = '1'
      ORDER BY c.id ASC
    `)

  return (rows || [])
    .map(row => ({
      client_id: normalizeClientId(row.client_id),
      user_code: String(row.user_code || '').trim()
    }))
    .filter(row => row.client_id)
    .filter(row => (
      resolvedClientScope.selectedClientIdSet.size === 0 || resolvedClientScope.selectedClientIdSet.has(row.client_id)
    ))
    .filter(row => (
      !resolvedClientScope.commercialFilterApplied ||
      resolvedClientScope.selectedCommercialSet.has(row.user_code)
    ))
    .map(row => row.client_id)
}

function extractNumericCapacityHint(rawValue) {
  const normalized = String(rawValue || '').trim().toLowerCase()
  if (!normalized) return null

  // A depot/routing code often contains digits that are identifiers, not truck capacity.
  // Only treat a value as a capacity hint when the text explicitly looks like a capacity field.
  if (!/(cap|capac|charge|chargement|qte|qty|quant|unit|unite|u\b|palette|pal)/.test(normalized)) {
    return null
  }

  const matches = normalized.match(/\d+(?:[.,]\d+)?/g)
  if (!matches || matches.length === 0) return null

  const rawNumber = String(matches[matches.length - 1] || '').replace(',', '.')
  const parsed = Number(rawNumber)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return parsed
}

function computeQuantile(sortedValues, percentile) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0
  if (sortedValues.length === 1) return Number(sortedValues[0] || 0)

  const safePercentile = clamp(Number(percentile || 0), 0, 1)
  const position = (sortedValues.length - 1) * safePercentile
  const lowerIndex = Math.floor(position)
  const upperIndex = Math.ceil(position)
  const lowerValue = Number(sortedValues[lowerIndex] || 0)
  const upperValue = Number(sortedValues[upperIndex] || 0)

  if (lowerIndex === upperIndex) return lowerValue

  const weight = position - lowerIndex
  return lowerValue + ((upperValue - lowerValue) * weight)
}

function summarizeNumericSeries(values) {
  const normalized = (Array.isArray(values) ? values : [])
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b)

  if (normalized.length === 0) {
    return {
      count: 0,
      min: 0,
      max: 0,
      avg: 0,
      p50: 0,
      p75: 0,
      p90: 0
    }
  }

  const total = normalized.reduce((sum, value) => sum + value, 0)

  return {
    count: normalized.length,
    min: normalized[0],
    max: normalized[normalized.length - 1],
    avg: total / normalized.length,
    p50: computeQuantile(normalized, 0.5),
    p75: computeQuantile(normalized, 0.75),
    p90: computeQuantile(normalized, 0.9)
  }
}

function deriveClientCapacityFromStats(stats) {
  if (!stats || !stats.count) return null

  const base = Math.max(
    Number(stats.p75 || 0),
    Number(stats.p90 || 0) * 0.95,
    Number(stats.avg || 0) * 1.05,
    stats.count < 4 ? Number(stats.max || 0) : 0
  )

  return Math.max(1, Math.round(clamp(base, 1, 250)))
}

function deriveLoadUnitsPerClientFromStats(stats) {
  if (!stats || !stats.count) return null

  const base = Math.max(
    Number(stats.p75 || 0),
    Number(stats.avg || 0),
    stats.count < 4 ? Number(stats.max || 0) : 0
  )

  if (!(base > 0)) return null
  return roundScore(Math.max(0.25, base))
}

function deriveTruckCapacityFromStats(stats, routeCapacityHint = null) {
  const safeRouteHint = Number(routeCapacityHint || 0)
  let derived = 0

  if (stats && stats.count) {
    derived = Math.max(
      Number(stats.p75 || 0) * 1.05,
      Number(stats.p90 || 0) * 0.95,
      Number(stats.avg || 0) * 1.10,
      stats.count < 4 ? Number(stats.max || 0) : 0
    )
  }

  if (Number.isFinite(safeRouteHint) && safeRouteHint > 0) {
    derived = derived > 0
      ? Math.min(safeRouteHint, Math.max(derived, safeRouteHint * 0.6))
      : safeRouteHint
  }

  if (!(derived > 0)) return null
  return Math.max(1, Math.round(derived))
}

function deriveCapacitySignalConfidence(stats, sourceMode = COVERAGE_CAPACITY_MODE_SALES_PROXY) {
  const count = Number(stats?.count || 0)

  if (sourceMode === COVERAGE_CAPACITY_MODE_VALIDATED_VISIT) {
    if (count >= 60) return 'high'
    if (count >= 20) return 'medium'
    return 'low'
  }

  if (count >= 20) return 'medium'
  return 'low'
}

function countCapacityProfileActiveDays(profiles) {
  let total = 0

  ;(profiles instanceof Map ? [...profiles.values()] : []).forEach(profile => {
    total += Number(profile?.overall?.count || 0)
  })

  return total
}

function resolveCoverageCapacityMode({ visitProfiles, salesProfiles }) {
  const validatedVisitActiveDays = countCapacityProfileActiveDays(visitProfiles)
  if (validatedVisitActiveDays >= COVERAGE_VALIDATED_VISIT_MIN_ACTIVE_DAYS) {
    return {
      capacityMode: COVERAGE_CAPACITY_MODE_VALIDATED_VISIT,
      operationalCapacityKnown: true,
      validatedVisitActiveDays
    }
  }

  const salesActiveDays = countCapacityProfileActiveDays(salesProfiles)
  if (salesActiveDays > 0) {
    return {
      capacityMode: COVERAGE_CAPACITY_MODE_SALES_PROXY,
      operationalCapacityKnown: false,
      validatedVisitActiveDays
    }
  }

  return {
    capacityMode: COVERAGE_CAPACITY_MODE_UNKNOWN,
    operationalCapacityKnown: false,
    validatedVisitActiveDays
  }
}

function buildCommercialCapacityProfiles(activityRows, routeHintRows, sourceMode = COVERAGE_CAPACITY_MODE_SALES_PROXY) {
  const profiles = new Map()
  const routeHintsByCommercial = new Map()

  ;(routeHintRows || []).forEach(row => {
    const commercialCode = String(row.commercial_code || '').trim()
    if (!commercialCode) return

    const routeHint = extractNumericCapacityHint(row.depot_code)
    if (!Number.isFinite(routeHint) || routeHint <= 0) return

    if (!routeHintsByCommercial.has(commercialCode)) {
      routeHintsByCommercial.set(commercialCode, new Map())
    }

    const weight = Math.max(1, Number(row.nb_clients || 0))
    const commercialHints = routeHintsByCommercial.get(commercialCode)
    commercialHints.set(routeHint, (commercialHints.get(routeHint) || 0) + weight)
  })

  routeHintsByCommercial.forEach((_, commercialCode) => {
    if (!profiles.has(commercialCode)) {
      profiles.set(commercialCode, {
        commercial_code: commercialCode,
        overall: {
          clientSamples: [],
          loadSamples: [],
          loadPerClientSamples: []
        },
        byDayIndex: new Map()
      })
    }
  })

  ;(activityRows || []).forEach(row => {
    const commercialCode = String(row.commercial_code || '').trim()
    if (!commercialCode) return

    if (!profiles.has(commercialCode)) {
      profiles.set(commercialCode, {
        commercial_code: commercialCode,
        overall: {
          clientSamples: [],
          loadSamples: [],
          loadPerClientSamples: []
        },
        byDayIndex: new Map()
      })
    }

    const profile = profiles.get(commercialCode)
    const dayIndex = Number(row.day_index)
    const uniqueClients = Number(row.unique_clients || 0)
    const effectiveLoad = Math.max(
      0,
      Number(row.loading_quantity || 0),
      Number(row.total_quantity || 0)
    )

    profile.overall.clientSamples.push(uniqueClients)
    profile.overall.loadSamples.push(effectiveLoad)
    if (uniqueClients > 0 && effectiveLoad > 0) {
      profile.overall.loadPerClientSamples.push(effectiveLoad / uniqueClients)
    }

    if (!profile.byDayIndex.has(dayIndex)) {
      profile.byDayIndex.set(dayIndex, {
        clientSamples: [],
        loadSamples: [],
        loadPerClientSamples: []
      })
    }

    const dayProfile = profile.byDayIndex.get(dayIndex)
    dayProfile.clientSamples.push(uniqueClients)
    dayProfile.loadSamples.push(effectiveLoad)
    if (uniqueClients > 0 && effectiveLoad > 0) {
      dayProfile.loadPerClientSamples.push(effectiveLoad / uniqueClients)
    }
  })

  profiles.forEach((profile, commercialCode) => {
    const weightedHints = routeHintsByCommercial.get(commercialCode)
    const routeCapacityHint = weightedHints
      ? [...weightedHints.entries()]
          .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))[0]?.[0] || null
      : null

    const overallClientStats = summarizeNumericSeries(profile.overall.clientSamples)
    const overallLoadStats = summarizeNumericSeries(profile.overall.loadSamples)
    const overallLoadPerClientStats = summarizeNumericSeries(profile.overall.loadPerClientSamples)

    profile.overall = {
      ...overallClientStats,
      client_capacity_limit: deriveClientCapacityFromStats(overallClientStats),
      load_capacity_units: deriveTruckCapacityFromStats(overallLoadStats, routeCapacityHint),
      load_units_per_client: deriveLoadUnitsPerClientFromStats(overallLoadPerClientStats),
      route_capacity_hint: routeCapacityHint,
      capacity_signal_mode: sourceMode,
      confidence: deriveCapacitySignalConfidence(overallClientStats, sourceMode)
    }

    profile.byDayIndex.forEach((dayProfile, dayIndex) => {
      const clientStats = summarizeNumericSeries(dayProfile.clientSamples)
      const loadStats = summarizeNumericSeries(dayProfile.loadSamples)
      const loadPerClientStats = summarizeNumericSeries(dayProfile.loadPerClientSamples)
      profile.byDayIndex.set(dayIndex, {
        ...clientStats,
        client_capacity_limit: deriveClientCapacityFromStats(clientStats) || profile.overall.client_capacity_limit,
        load_capacity_units: deriveTruckCapacityFromStats(loadStats, routeCapacityHint) || profile.overall.load_capacity_units,
        load_units_per_client: deriveLoadUnitsPerClientFromStats(loadPerClientStats) || profile.overall.load_units_per_client,
        route_capacity_hint: routeCapacityHint,
        capacity_signal_mode: sourceMode,
        confidence: deriveCapacitySignalConfidence(clientStats, sourceMode)
      })
    })
  })

  return profiles
}

function computeCoverageHistoricalFallbackCapacity(capacityProfiles, adjustedTargetMaxVisits = 1) {
  const samples = []

  ;(capacityProfiles instanceof Map ? [...capacityProfiles.values()] : []).forEach(profile => {
    const overallCapacity = Number(profile?.overall?.client_capacity_limit || 0)
    if (Number.isFinite(overallCapacity) && overallCapacity > 0) {
      samples.push(overallCapacity)
    }

    if (profile?.byDayIndex instanceof Map) {
      profile.byDayIndex.forEach(dayProfile => {
        const dayCapacity = Number(dayProfile?.client_capacity_limit || 0)
        if (Number.isFinite(dayCapacity) && dayCapacity > 0) {
          samples.push(dayCapacity)
        }
      })
    }
  })

  if (!samples.length) {
    return Math.max(1, Number(adjustedTargetMaxVisits || 1) || 1)
  }

  const stats = summarizeNumericSeries(samples)
  const fallback = Number(stats.p50 || stats.avg || adjustedTargetMaxVisits || 1)
  return Math.max(1, Math.round(clamp(fallback, 1, 250)))
}

function resolveCommercialCapacityForDay(profile, dayIndex, requestedMaxVisitsOrOptions) {
  const options = (
    requestedMaxVisitsOrOptions &&
    typeof requestedMaxVisitsOrOptions === 'object' &&
    !Array.isArray(requestedMaxVisitsOrOptions)
  )
    ? requestedMaxVisitsOrOptions
    : { requestedMaxVisits: requestedMaxVisitsOrOptions }
  const requestedLimit = Math.max(1, Number(options.requestedMaxVisits || 1))
  const fallbackHistoricalCapacity = Math.max(1, Number(options.fallbackHistoricalCapacity || 1))
  const adjustedTargetLimit = Math.max(
    requestedLimit,
    Number(options.adjustedTargetMaxVisits || requestedLimit)
  )
  const dayProfile = profile?.byDayIndex?.get(dayIndex) || null
  const overallProfile = profile?.overall || null
  const sourceMode = String(
    dayProfile?.capacity_signal_mode ||
    overallProfile?.capacity_signal_mode ||
    COVERAGE_CAPACITY_MODE_UNKNOWN
  ).trim() || COVERAGE_CAPACITY_MODE_UNKNOWN

  const resolvedHistoricalClientCapacity = Number(
    dayProfile?.client_capacity_limit ||
    overallProfile?.client_capacity_limit ||
    0
  )
  const resolvedHistoricalTruckCapacity = Number(
    dayProfile?.load_capacity_units ||
    overallProfile?.load_capacity_units ||
    0
  )
  const resolvedLoadUnitsPerClient = Number(
    dayProfile?.load_units_per_client ||
    overallProfile?.load_units_per_client ||
    0
  )
  const historicalClientCapacity = Number.isFinite(resolvedHistoricalClientCapacity) && resolvedHistoricalClientCapacity > 0
    ? resolvedHistoricalClientCapacity
    : null
  const capacity = resolveCoverageSlotCapacity({
    requestedMaxVisits: requestedLimit,
    adjustedTargetMaxVisits: adjustedTargetLimit,
    historicalClientCapacity,
    historicalLoadUnits: Number.isFinite(resolvedHistoricalTruckCapacity) && resolvedHistoricalTruckCapacity > 0
      ? resolvedHistoricalTruckCapacity
      : null,
    historicalLoadUnitsPerClient: Number.isFinite(resolvedLoadUnitsPerClient) && resolvedLoadUnitsPerClient > 0
      ? resolvedLoadUnitsPerClient
      : null,
    hardMaxVisits: options.hardMaxVisits,
    hardMaxLoadUnits: options.hardMaxLoadUnits
  })
  const recommendedSoftCandidates = [
    historicalClientCapacity,
    capacity.historicalTruckBoundSoftMaxVisits,
    fallbackHistoricalCapacity
  ].filter(value => Number.isFinite(Number(value)) && Number(value) > 0)
  const historicalSoftCapacity = recommendedSoftCandidates.length
    ? Math.max(1, Math.round(Math.min(...recommendedSoftCandidates)))
    : Math.max(1, requestedLimit)
  const recommendedCapacity = capacity.hardPhysicalMaxVisits != null
    ? Math.max(1, Math.min(historicalSoftCapacity, Number(capacity.hardPhysicalMaxVisits || historicalSoftCapacity)))
    : historicalSoftCapacity
  const prefix = sourceMode === COVERAGE_CAPACITY_MODE_VALIDATED_VISIT ? 'validated_visit' : 'sales_history'
  const historicalSource = dayProfile?.client_capacity_limit
    ? `commercial_weekday_${prefix}`
    : (overallProfile?.client_capacity_limit
        ? `commercial_overall_${prefix}`
        : (fallbackHistoricalCapacity > 0
            ? `global_${prefix}_fallback`
            : 'adjusted_target_fallback'))

  return {
    maxClients: capacity.maxClients,
    requestedMaxClients: requestedLimit,
    adjustedTargetMaxClients: capacity.adjustedTargetMaxVisits,
    historicalClientCapacity,
    historicalSoftCapacity,
    recommendedCapacity,
    historicalSoftMaxClients: capacity.historicalSoftMaxVisits,
    maxLoadUnits: capacity.maxLoadUnits,
    clientSource: capacity.clientCapacitySource,
    truckSource: capacity.truckCapacitySource,
    routeCapacityHint: overallProfile?.route_capacity_hint || null,
    truckBoundClientCapacity: capacity.hardPhysicalMaxVisits,
    historicalTruckBoundClientCapacity: capacity.historicalTruckBoundSoftMaxVisits,
    hardPhysicalMaxVisits: capacity.hardPhysicalMaxVisits,
    hardCapacity: capacity.hardPhysicalMaxVisits,
    hasOperationalCapacitySignal: capacity.hasHistoricalCapacitySignal,
    hasHardPhysicalCapacity: capacity.hasHardPhysicalLimit,
    loadUnitsPerClient: capacity.loadUnitsPerClient != null
      ? roundScore(capacity.loadUnitsPerClient)
      : null,
    capacityMode: sourceMode,
    capacityConfidence: String(dayProfile?.confidence || overallProfile?.confidence || 'low').trim().toLowerCase() || 'low',
    historicalCapacitySource: historicalSource,
    capacitySource: historicalSource
  }
}

function deriveFallbackProbability(visitsHist, daysSinceLastVisit, periodDays) {
  const visitSignal = clamp((Number(visitsHist || 0) / 24) * 100, 6, 70)
  const urgencySignal = clamp((Number(daysSinceLastVisit || 0) / Math.max(periodDays, 1)) * 55, 0, 55)
  return roundScore(clamp((visitSignal * 0.65) + urgencySignal, 5, 85))
}

function deriveFallbackHabitScore(visitsHist) {
  return roundScore(clamp((Number(visitsHist || 0) / 40) * 100, 5, 100))
}

function deriveFallbackRecencyScore(daysSinceLastVisit, periodDays) {
  return roundScore(clamp((Number(daysSinceLastVisit || 0) / Math.max(periodDays, 1)) * 100, 0, 100))
}

function buildValidatedTourneeCode(prefix, date, commercialCode) {
  const safeDate = String(date || '').replace(/[^0-9]/g, '')
  const safeCommercial = String(commercialCode || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'unknown'
  const safePrefix = String(prefix || 'tournee').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'tournee'
  return `${safePrefix}-${safeDate}-${safeCommercial}`
}

function buildCoverageValidationCode(date, commercialCode) {
  return buildValidatedTourneeCode('coverage', date, commercialCode)
}

function normalizeValidatedStops(stops) {
  return (Array.isArray(stops) ? stops : [])
    .map((stop, index) => ({
      client_id: normalizeClientId(stop.client_id ?? stop.id ?? stop.client_unique_key),
      client_code: normalizeExactClientCode(stop.client_code || stop.nbr_client),
      client_name: String(stop.client_name || stop.nom || '').trim(),
      adresse: String(stop.adresse || '').trim(),
      latitude: Number.isFinite(Number(stop.latitude)) ? String(Number(stop.latitude)) : null,
      longitude: Number.isFinite(Number(stop.longitude)) ? String(Number(stop.longitude)) : null,
      rang: Number.isFinite(Number(stop.rang)) && Number(stop.rang) > 0 ? Number(stop.rang) : index + 1
    }))
    .filter(stop => stop.client_id || stop.client_code)
}

async function resolveValidatedStopsWithClientIdentity(stops, options = {}) {
  const connection = options && typeof options === 'object' ? (options.connection || null) : null
  const queryExecutor = options && typeof options === 'object' && typeof options.queryExecutor === 'function'
    ? options.queryExecutor
    : queryAsync
  const normalizedStops = normalizeValidatedStops(stops)
  const exactCodes = [...new Set(
    normalizedStops
      .filter(stop => stop.client_code)
      .map(stop => stop.client_code)
      .filter(Boolean)
  )]

  if (exactCodes.length > 0) {
    const codeFilter = buildInClause('c.code', exactCodes)
    const clientRows = await queryExecutor(
      `
        SELECT
          c.id AS client_id,
          c.code AS client_code
        FROM clients c
        WHERE c.deleted_at IS NULL
          AND c.isactif = '1'
          ${codeFilter.sql}
      `,
      codeFilter.params,
      connection
    )
    const clientIdentityByCode = new Map(
      (clientRows || []).map(row => [
        normalizeExactClientCode(row.client_code),
        {
          client_id: normalizeClientId(row.client_id),
          client_code: normalizeExactClientCode(row.client_code)
        }
      ])
    )

    normalizedStops.forEach(stop => {
      if (!stop.client_code) {
        stop.client_id = ''
        return
      }

      const resolvedIdentity = clientIdentityByCode.get(stop.client_code) || null
      if (!resolvedIdentity) {
        stop.client_id = ''
        return
      }

      stop.client_id = resolvedIdentity.client_id || ''
      stop.client_code = resolvedIdentity.client_code || stop.client_code
    })
  }

  const missingClientIdentity = normalizedStops
    .filter(stop => !stop.client_id)
    .map(stop => ({
      client_code: stop.client_code,
      client_name: stop.client_name
    }))

  const duplicateClientIds = []
  const seenClientIds = new Set()
  normalizedStops.forEach(stop => {
    if (!stop.client_id) return
    if (seenClientIds.has(stop.client_id)) {
      duplicateClientIds.push(stop.client_id)
      return
    }
    seenClientIds.add(stop.client_id)
  })

  return {
    stops: normalizedStops,
    missingClientIdentity,
    duplicateClientIds: [...new Set(duplicateClientIds)]
  }
}

async function ensureValidatedTourneeIdentityColumns(connection = null) {
  await ensureTableColumn('tournees', 'client_id', 'BIGINT UNSIGNED DEFAULT NULL', connection)
  await ensureTableIndex('tournees', 'tournees_client_id_idx', 'INDEX `tournees_client_id_idx` (`client_id`)', connection)
  // Instantane fige du plan de recouvrement (montants attendus + score) au moment de la
  // validation, pour la consultation ulterieure sans regeneration.
  await ensureTableColumn('tournees', 'recovery_snapshot', 'TEXT DEFAULT NULL', connection)
}

function buildValidatedLoadingCode(date, commercialCode) {
  return buildValidatedTourneeCode('prechargement', date, commercialCode)
}

function normalizeProductLookupKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim()
}

function normalizeLoadingProducts(products) {
  return (Array.isArray(products) ? products : [])
    .map((item, index) => {
      const nom = String(
        item?.nom ||
        item?.name ||
        item?.produit_nom ||
        item?.produit_code ||
        ''
      ).trim()
      const quantiteBrute = Number.parseFloat(String(
        item?.quantite ??
        item?.quantity ??
        item?.qte ??
        item?.qte_reco ??
        0
      ).replace(',', '.'))

      return {
        nom,
        quantite: Number.isFinite(quantiteBrute) ? Number(quantiteBrute.toFixed(3)) : 0,
        ordre: index + 1
      }
    })
    .filter(item => item.nom && item.quantite > 0)
}

async function resolveMovementSoussocieteCode({ commercialCode = '', depotCode = '' } = {}) {
  return null
}

async function validateAndResolveValidatedTourneeStops(stops, options = {}) {
  const resolvedStops = await resolveValidatedStopsWithClientIdentity(stops, options)
  const normalizedStops = resolvedStops.stops

  if (!normalizedStops.length) {
    const error = new Error('Aucun client valide a enregistrer pour cette tournee.')
    error.statusCode = 400
    throw error
  }

  if (resolvedStops.missingClientIdentity.length > 0) {
    const missingCodes = resolvedStops.missingClientIdentity
      .map(item => item.client_code || item.client_name || 'client_sans_id')
      .join(', ')
    const error = new Error(`Impossible de relier certains clients a un client_id actif: ${missingCodes}.`)
    error.statusCode = 400
    throw error
  }

  if (resolvedStops.duplicateClientIds.length > 0) {
    const error = new Error(`Des doublons client_id ont ete detectes dans la tournee: ${resolvedStops.duplicateClientIds.join(', ')}.`)
    error.statusCode = 400
    throw error
  }

  return normalizedStops
}

async function replaceValidatedTourneeRowsInTransaction({
  selectedDate,
  dayLabel,
  commercialCode,
  commercialLabel,
  routeCode,
  depotCode,
  depotName,
  normalizedStops,
  frequence,
  categorieCode,
  typeClient,
  codePrefix,
  connection,
  queryExecutor = queryAsync,
  validationCode: validationCodeOverride = null
}) {
  const resolvedDayLabel = resolveFrenchDayLabel(selectedDate, dayLabel)
  const validationCode = validationCodeOverride || buildValidatedTourneeCode(codePrefix, selectedDate, commercialCode)
  const routingCode = routeCode || commercialCode || 'plan-ia'
  const depotValue = depotCode || depotName || null
  const tourneeLabel = `${commercialLabel} - ${selectedDate}`

  await queryExecutor(
    `DELETE FROM tournees
     WHERE deleted_at IS NULL
       AND frequence = ?
       AND code_layer = ?
       AND date_debut = ?
       AND date_fin = ?`,
    [frequence, commercialCode, selectedDate, selectedDate],
    connection
  )

  for (const stop of normalizedStops) {
    const coordinates = stop.latitude != null && stop.longitude != null
      ? JSON.stringify({ latitude: Number(stop.latitude), longitude: Number(stop.longitude) })
      : null

    await queryExecutor(
      `INSERT INTO tournees (
        code,
        libelle,
        layer,
        coordinates,
        code_jour,
        client_id,
        client_code,
        routing_code,
        depot_code,
        frequence,
        dates,
        actif,
        actif_client,
        date_debut,
        date_fin,
        rang,
        categorie_code,
        type_layer,
        code_layer,
        couleur,
        type_client,
        rs_client_code,
        latitude,
        longitude,
        adresse,
        activite,
        client,
        icon,
        couleur_icon,
        image
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, 'tournee', ?, NULL, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL)`,
      [
        validationCode,
        tourneeLabel,
        coordinates,
        resolvedDayLabel,
        stop.client_id || null,
        stop.client_code,
        routingCode,
        depotValue,
        frequence,
        selectedDate,
        selectedDate,
        selectedDate,
        stop.rang,
        categorieCode,
        commercialCode,
        typeClient,
        stop.client_code,
        stop.latitude,
        stop.longitude,
        stop.adresse || null,
        stop.client_name || null
      ],
      connection
    )
  }

  return {
    validationCode,
    routingCode,
    depotValue,
    tourneeLabel
  }
}

async function fetchValidatedSalesTours(filters = {}, queryExecutor = queryAsync) {
  const headers = await listValidatedTourHeaders(queryExecutor, {
    date: filters.date,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    commercialCode: filters.commercialCode,
    tourneeCode: filters.tourneeCode,
    tourType: 'sales_v2',
    pageLimit: filters.pageLimit,
    pageOffset: filters.pageOffset
  })

  return headers.map(header => ({
    tournee_code: header.tourneeCode,
    date: header.date,
    commercial_code: header.commercialCode,
    route_code: header.routeCode,
    depot_code: header.depotCode,
    clients_count: header.clientsCount,
    status: header.status,
    started_at: header.startedAt,
    completed_at: header.completedAt
  }))
}

async function fetchValidatedSalesTourDetail(tourneeCode, queryExecutor = queryAsync) {
  const normalizedCode = String(tourneeCode || '').trim()
  if (!normalizedCode) {
    const error = new Error('Le code de tournee est requis.')
    error.statusCode = 400
    throw error
  }

  const tourHeader = await loadValidatedTourHeaderByCode(queryExecutor, normalizedCode)
  if (!tourHeader) {
    const error = new Error(`Aucune tournee validee trouvee pour le code ${normalizedCode}.`)
    error.statusCode = 404
    throw error
  }

  const stopRows = await queryExecutor(
    `
      SELECT
        client_code,
        client_id,
        client AS client_name,
        adresse,
        latitude,
        longitude,
        rang,
        date_debut AS tour_date,
        code_layer AS commercial_code,
        routing_code AS route_code,
        depot_code
      FROM tournees
      WHERE deleted_at IS NULL
        AND frequence = 'sales_v2'
        AND code = ?
      ORDER BY rang ASC, client_code ASC
    `,
    [normalizedCode]
  )

  const feedbackRecords = await loadSalesVisitFeedbackRecordsByTourneeCode(queryExecutor, normalizedCode)
  const feedbackByClientCode = new Map(
    feedbackRecords.map(record => [String(record.client_code || '').trim(), record])
  )

  const stops = (Array.isArray(stopRows) ? stopRows : []).map((row, index) => {
    const clientCode = String(row.client_code || '').trim()
    const feedback = feedbackByClientCode.get(clientCode) || null
    const snapshot = feedback && feedback.prediction_snapshot ? feedback.prediction_snapshot : null

    return {
      rang: Number(row.rang) || index + 1,
      client_id: row.client_id == null ? null : String(row.client_id),
      client_code: clientCode,
      client_name: String(row.client_name || clientCode || `Client ${index + 1}`).trim(),
      adresse: row.adresse == null ? null : String(row.adresse),
      latitude: row.latitude == null ? null : Number(row.latitude),
      longitude: row.longitude == null ? null : Number(row.longitude),
      planned_visit_id: feedback ? feedback.planned_visit_id : null,
      assigned_slot_id: feedback ? feedback.assigned_slot_id : null,
      commercial_code: (feedback && feedback.commercial_code) || String(row.commercial_code || ''),
      planned_date: (feedback && feedback.planned_date) || normalizeDateOnly(row.tour_date),
      execution_status: (feedback && feedback.execution_status) || 'pending',
      purchase_made: feedback ? feedback.purchase_made : null,
      actual_ca: feedback ? feedback.actual_ca : null,
      actual_quantity: feedback ? feedback.actual_quantity : null,
      note: feedback ? feedback.note : null,
      predicted_ca: snapshot ? snapshot.predicted_ca ?? null : null,
      predicted_ca_if_buy: snapshot ? snapshot.predicted_ca_if_buy ?? null : null,
      recommended_quantity: snapshot ? snapshot.recommended_quantity ?? null : null,
      predicted_quantity_if_buy: snapshot ? snapshot.predicted_quantity_if_buy ?? null : null,
      purchase_probability: snapshot ? snapshot.purchase_probability ?? null : null,
      portfolio_status: snapshot ? snapshot.portfolio_status ?? null : null,
      basket_prediction_source: snapshot ? snapshot.basket_prediction_source ?? null : null,
      recommended_products: snapshot && Array.isArray(snapshot.recommended_products) ? snapshot.recommended_products : [],
      prediction_snapshot: snapshot
    }
  })

  return {
    tournee_code: tourHeader.tourneeCode,
    date: tourHeader.date,
    commercial_code: tourHeader.commercialCode,
    route_code: tourHeader.routeCode,
    depot_code: tourHeader.depotCode,
    status: tourHeader.status,
    started_at: tourHeader.startedAt,
    completed_at: tourHeader.completedAt,
    clients_count: stops.length,
    stops
  }
}

async function resolveLoadingProductDefinition(productName, cache = new Map(), connection = null) {
  const lookupKey = String(productName || '').trim()
  const normalizedLookupKey = normalizeProductLookupKey(lookupKey)

  if (!lookupKey) {
    return null
  }

  if (cache.has(lookupKey)) {
    return cache.get(lookupKey)
  }

  const productSelect = `
    SELECT
      code,
      prix_achat_ht,
      prix_achat_ttc,
      prix_ht,
      prix_ttc,
      tva,
      chargement,
      qte_stock,
      updated_at,
      sousfamille_code,
      famille_code,
      libelle,
      description,
      details
    FROM produits
    WHERE %ACTIF_CONDITION%
      AND %FIELD_CONDITION%
    ORDER BY
      CASE WHEN chargement = 1 THEN 0 ELSE 1 END ASC,
      qte_stock DESC,
      updated_at DESC,
      code ASC
    LIMIT %LIMIT_VALUE%
  `

  const exactFields = ['code', 'sousfamille_code', 'famille_code', 'libelle', 'description', 'details']
  const activeConditions = ['actif = 1', '1 = 1']
  let resolved = null

  exactSearch:
  for (const activeCondition of activeConditions) {
    for (const field of exactFields) {
      const sql = productSelect
        .replace('%ACTIF_CONDITION%', activeCondition)
        .replace('%FIELD_CONDITION%', `${field} = ?`)
        .replace('%LIMIT_VALUE%', '1')

      const rows = await queryAsync(sql, [lookupKey], connection)
      if (rows.length > 0) {
        resolved = rows[0]
        break exactSearch
      }
    }
  }

  if (!resolved && normalizedLookupKey) {
    const likePattern = `%${lookupKey}%`
    const sql = productSelect
      .replace('%ACTIF_CONDITION%', 'actif = 1')
      .replace('%FIELD_CONDITION%', '(code LIKE ? OR sousfamille_code LIKE ? OR famille_code LIKE ? OR libelle LIKE ? OR description LIKE ? OR details LIKE ?)')
      .replace('%LIMIT_VALUE%', '50')

    const rows = await queryAsync(sql, Array(6).fill(likePattern), connection)
    const scoredRows = rows
      .map(row => {
        const ranks = [
          ['code', 0],
          ['sousfamille_code', 1],
          ['famille_code', 2],
          ['libelle', 3],
          ['description', 4],
          ['details', 5]
        ]

        let bestRank = Number.POSITIVE_INFINITY
        for (const [field, rank] of ranks) {
          const candidateValue = normalizeProductLookupKey(row[field])
          if (!candidateValue) continue

          if (candidateValue === normalizedLookupKey) {
            bestRank = Math.min(bestRank, rank)
          } else if (
            candidateValue.includes(normalizedLookupKey) ||
            normalizedLookupKey.includes(candidateValue)
          ) {
            bestRank = Math.min(bestRank, rank + 10)
          }
        }

        return {
          row,
          bestRank
        }
      })
      .filter(item => Number.isFinite(item.bestRank))
      .sort((a, b) => {
        if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank
        if (Number(a.row.chargement || 0) !== Number(b.row.chargement || 0)) {
          return Number(b.row.chargement || 0) - Number(a.row.chargement || 0)
        }
        if (Number(a.row.qte_stock || 0) !== Number(b.row.qte_stock || 0)) {
          return Number(b.row.qte_stock || 0) - Number(a.row.qte_stock || 0)
        }
        return String(a.row.code || '').localeCompare(String(b.row.code || ''))
      })

    resolved = scoredRows[0]?.row || null
  }

  cache.set(lookupKey, resolved || null)
  return resolved || null
}

async function replaceValidatedLoadingPrediction({
  date,
  commercialCode,
  depotCode,
  loadingProducts,
  logPrefix = 'PLAN_VALIDATE',
  connection = null
}) {
  const selectedDate = formatLocalDate(parseLocalDate(date))
  const loadingCode = buildValidatedLoadingCode(selectedDate, commercialCode)
  const normalizedProducts = normalizeLoadingProducts(loadingProducts)
  const movementDate = `${selectedDate} 00:00:00`
  const candidateDepotCode = String(depotCode || '').trim() || null
  // `mouvements.depot_code` porte une FK vers `depots.code` : certaines routes ont un
  // `routings.depot_code` orphelin (ne correspond a aucune ligne dans `depots`, donnee
  // incoherente en amont) -- l'utiliser tel quel declenche "Cannot add or update a child
  // row". On verifie donc son existence avant de l'utiliser, sinon on retombe sur NULL
  // (colonne nullable) plutot que de faire echouer toute la validation du plan.
  let mouvementDepotCode = candidateDepotCode
  if (candidateDepotCode) {
    const depotExistsRows = await queryAsync('SELECT code FROM depots WHERE code = ? LIMIT 1', [candidateDepotCode], connection)
    if (!depotExistsRows.length) {
      console.warn(`[${logPrefix}] depot_code "${candidateDepotCode}" absent de la table depots, mouvement enregistre sans depot_code.`)
      mouvementDepotCode = null
    }
  }
  const soussocieteCode = await resolveMovementSoussocieteCode({
    commercialCode,
    depotCode: mouvementDepotCode
  })
  const magasinierCode = String(process.env.PRECHARGEMENT_MAGASINIER_CODE || 'nomadis').trim() || null
  const resolutionCache = new Map()
  const createdAt = new Date()

  await queryAsync(
    `DELETE FROM mouvements
     WHERE deleted_at IS NULL
       AND type = 'pre-chargement'
       AND from_dash = 1
       AND commercial_code = ?
       AND DATE(date) = ?
       AND (numero = ? OR group_cmd_code = ?)`,
    [commercialCode, selectedDate, loadingCode, loadingCode],
    connection
  )

  if (!normalizedProducts.length) {
    console.log(`[${logPrefix}] Aucun pre-chargement IA a enregistrer pour date=${selectedDate} commercial=${commercialCode}`)
    return {
      savedRows: 0,
      movementCode: loadingCode
    }
  }

  let savedRows = 0
  for (const product of normalizedProducts) {
    const definition = await resolveLoadingProductDefinition(product.nom, resolutionCache, connection)

    if (!definition?.code) {
      // La prediction de chargement raisonne par sous-famille (ex. "LES CONSERVES"), pas par
      // article precis : aucun produit ne porte forcement ce nom exact. Avant, ce cas faisait
      // echouer TOUTE la validation du plan (erreur 400) pour une simple ligne de pre-chargement
      // indicative -- on la saute desormais avec un avertissement, sans bloquer la validation.
      console.warn(`[${logPrefix}] Produit de chargement introuvable pour la prediction "${product.nom}", ligne ignoree.`)
      continue
    }

    const quantite = Number(product.quantite)
    const prixAchatHt = Number.isFinite(Number(definition.prix_achat_ht)) ? Number(definition.prix_achat_ht) : 0
    const prixAchatTtc = Number.isFinite(Number(definition.prix_achat_ttc)) ? Number(definition.prix_achat_ttc) : 0
    const prixHt = Number.isFinite(Number(definition.prix_ht)) ? Number(definition.prix_ht) : null
    const prixTtc = Number.isFinite(Number(definition.prix_ttc)) ? Number(definition.prix_ttc) : null
    const tauxTva = Number.isFinite(Number(definition.tva)) ? Number(definition.tva) : null
    const pTva = prixHt != null && prixTtc != null
      ? Number(((prixTtc - prixHt) * quantite).toFixed(3))
      : null

    await queryAsync(
      `INSERT INTO mouvements (
        magasinier_code,
        depot_code,
        commercial_code,
        soussociete_code,
        produit_code,
        prix_achat_ht,
        prix_achat_ttc,
        quantite,
        qte_demande,
        prix_ht,
        prix_ttc,
        p_tva,
        taux_tva,
        remise,
        type,
        type_chargement,
        from_stock,
        from_stock_ri,
        from_dash,
        numero,
        group_cmd_code,
        configuration,
        etat,
        date,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pre-chargement', NULL, 1, 0, 1, ?, ?, ?, NULL, ?, ?, ?)`,
      [
        magasinierCode,
        mouvementDepotCode,
        commercialCode,
        soussocieteCode,
        definition.code,
        prixAchatHt,
        prixAchatTtc,
        quantite,
        quantite,
        prixHt,
        prixTtc,
        pTva,
        tauxTva,
        loadingCode,
        loadingCode,
        product.nom,
        movementDate,
        createdAt,
        createdAt
      ],
      connection
    )
    savedRows += 1
  }

  console.log(`[${logPrefix}] Pre-chargement IA enregistre -> code=${loadingCode} rows=${savedRows}/${normalizedProducts.length}`)

  return {
    savedRows,
    movementCode: loadingCode
  }
}

async function saveValidatedTourneePlan({
  date,
  dayLabel,
  commercialCode,
  commercialLabel,
  routeCode,
  depotCode,
  depotName,
  stops,
  frequence,
  categorieCode,
  typeClient,
  codePrefix,
  predictionRunCode = null,
  loadingProducts = null,
  logPrefix = 'PLAN_VALIDATE'
}, dependencyOverrides = {}) {
  const queryExecutor = typeof dependencyOverrides.queryAsync === 'function'
    ? dependencyOverrides.queryAsync
    : queryAsync
  const ensureMovementSupportTablesImpl = typeof dependencyOverrides.ensureMovementSupportTables === 'function'
    ? dependencyOverrides.ensureMovementSupportTables
    : ensureMovementSupportTables
  const ensureValidatedTourneeIdentityColumnsImpl = typeof dependencyOverrides.ensureValidatedTourneeIdentityColumns === 'function'
    ? dependencyOverrides.ensureValidatedTourneeIdentityColumns
    : ensureValidatedTourneeIdentityColumns
  const withTransactionImpl = typeof dependencyOverrides.withTransaction === 'function'
    ? dependencyOverrides.withTransaction
    : withTransaction
  const replaceValidatedLoadingPredictionImpl = typeof dependencyOverrides.replaceValidatedLoadingPrediction === 'function'
    ? dependencyOverrides.replaceValidatedLoadingPrediction
    : replaceValidatedLoadingPrediction
  const replaceValidatedTourneeRowsInTransactionImpl = typeof dependencyOverrides.replaceValidatedTourneeRowsInTransaction === 'function'
    ? dependencyOverrides.replaceValidatedTourneeRowsInTransaction
    : replaceValidatedTourneeRowsInTransaction

  const selectedDate = formatLocalDate(parseLocalDate(date))

  if (!commercialCode) {
    const error = new Error('Commercial manquant pour la validation de la tournee.')
    error.statusCode = 400
    throw error
  }

  const normalizedStops = await validateAndResolveValidatedTourneeStops(stops, {
    queryExecutor
  })

  console.log(`[${logPrefix}] Debut validation -> date=${selectedDate} commercial=${commercialCode} stops=${normalizedStops.length}`)

  try {
    await ensureMovementSupportTablesImpl()
    await ensureValidatedTourneeIdentityColumnsImpl()

    const loadingResult = await withTransactionImpl(async connection => {
      await ensureValidatedTourneeIdentityColumnsImpl(connection)
      const persistedTournee = await replaceValidatedTourneeRowsInTransactionImpl({
        selectedDate,
        dayLabel,
        commercialCode,
        commercialLabel,
        routeCode,
        depotCode,
        depotName,
        normalizedStops,
        frequence,
        categorieCode,
        typeClient,
        codePrefix,
        connection,
        queryExecutor
      })

      // Important : ne PAS reutiliser persistedTournee.depotValue ici -- ce champ retombe
      // sur le NOM du depot (depotName) quand aucun code n'est resolu (route sans depot
      // rattache), et ce nom n'existe pas dans `depots.code`. Contrairement a
      // `tournees.depot_code` (simple libelle, sans contrainte), `mouvements.depot_code`
      // porte une FK vers `depots` : lui passer un nom au lieu d'un vrai code declenche
      // "Cannot add or update a child row: a foreign key constraint fails". Le vrai
      // depotCode (colonne nullable) est le seul candidat sur -- vide, on laisse NULL.
      return Array.isArray(loadingProducts)
        ? replaceValidatedLoadingPredictionImpl({
          date: selectedDate,
          commercialCode,
          depotCode,
          loadingProducts,
          logPrefix,
          connection
        })
        : { savedRows: 0, movementCode: null }
    }, { logPrefix })

    const validationCode = buildValidatedTourneeCode(codePrefix, selectedDate, commercialCode)
    const routingCode = routeCode || commercialCode || 'plan-ia'
    const depotValue = depotCode || depotName || null

    console.log(`[${logPrefix}] Succes -> code=${validationCode} rows=${normalizedStops.length}`)

    let feedbackResult = {
      savedRows: 0,
      predictedRows: 0,
      selectedRows: normalizedStops.length,
      unmatchedSelectedRows: 0,
      skipped: true,
      reason: 'missing_prediction_run_code'
    }

    try {
      feedbackResult = await recordPredictionValidationFeedback({
        predictionRunCode,
        feedbackDate: selectedDate,
        commercialCode,
        routeCode: routingCode,
        depotCode: depotValue,
        validationCode,
        stops: normalizedStops,
        logPrefix
      })
    } catch (feedbackError) {
      console.warn(`[${logPrefix}] Feedback prediction non enregistre: ${feedbackError.message}`)
      feedbackResult = {
        savedRows: 0,
        predictedRows: 0,
        selectedRows: normalizedStops.length,
        unmatchedSelectedRows: 0,
        skipped: true,
        reason: 'feedback_logging_error'
      }
    }

    let reconciliationResult = {
      requestedRows: 0,
      checkedRows: 0,
      purchasedRows: 0,
      zeroSaleRows: 0,
      skippedRows: 0,
      sourceSalesRows: 0,
      skipped: true,
      reason: 'feedback_not_available'
    }

    if (!feedbackResult.skipped && String(predictionRunCode || '').trim()) {
      try {
        reconciliationResult = await reconcilePredictionFeedbackActualSales({
          runCode: predictionRunCode,
          feedbackDate: selectedDate,
          onlyPending: false,
          logPrefix: `${logPrefix}_ACTUAL`
        })
      } catch (reconciliationError) {
        console.warn(`[${logPrefix}] Reconciliation ventes non terminee: ${reconciliationError.message}`)
        reconciliationResult = {
          requestedRows: 0,
          checkedRows: 0,
          purchasedRows: 0,
          zeroSaleRows: 0,
          skippedRows: 0,
          sourceSalesRows: 0,
          skipped: true,
          reason: 'reconciliation_error'
        }
      }
    }

    const loadingMessage = loadingResult.savedRows > 0
      ? ` Le pre-chargement IA (${loadingResult.savedRows} produit${loadingResult.savedRows > 1 ? 's' : ''}) a aussi ete enregistre.`
      : ''

    return {
      status: 'success',
      message: `La tournee finale du ${selectedDate} pour ${commercialLabel} a ete enregistree.${loadingMessage}`,
      saved_rows: normalizedStops.length,
      saved_loading_rows: loadingResult.savedRows,
      loading_code: loadingResult.movementCode,
      tournee_code: validationCode,
      prediction_run_code: String(predictionRunCode || '').trim() || null,
      prediction_feedback_rows: feedbackResult.savedRows,
      prediction_feedback_skipped: Boolean(feedbackResult.skipped),
      prediction_feedback_reason: feedbackResult.reason,
      prediction_feedback_unmatched_selected_rows: feedbackResult.unmatchedSelectedRows,
      prediction_actual_checked_rows: reconciliationResult.checkedRows,
      prediction_actual_purchase_rows: reconciliationResult.purchasedRows,
      prediction_actual_zero_rows: reconciliationResult.zeroSaleRows,
      prediction_actual_skipped_rows: reconciliationResult.skippedRows,
      prediction_actual_reconcile_skipped: Boolean(reconciliationResult.skipped),
      prediction_actual_reconcile_reason: reconciliationResult.reason
    }
  } catch (error) {
    throw error
  }
}

// Referentiel des tournees de recouvrement validees (dans la table `tournees`, pas de
// systeme parallele). Distinct de la couverture de vente pour pouvoir consulter plus tard
// uniquement les tournees de recouvrement.
const RECOVERY_VALIDATED_TOUR_FREQUENCE = 'recouvrement_ia'
const RECOVERY_VALIDATED_TOUR_CATEGORIE = 'recovery_ia'
const RECOVERY_VALIDATED_TOUR_TYPE_CLIENT = 'recovery_plan'
const RECOVERY_VALIDATED_TOUR_CODE_PREFIX = 'recouvrement'

// Tournees vente validees depuis le "Dashboard actuel" (mode_tournee=vente,
// /api/tournees/plan/validate) : meme table `tournees`, distinguees par ce `frequence`.
const DASHBOARD_SALES_VALIDATED_TOUR_FREQUENCE = 'plan_route_vente'

function isRecoveryCoveragePlanningMode(rawValue) {
  return String(rawValue || '').trim().toLowerCase() === 'recovery_coverage'
}

function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Fige le plan de recouvrement valide : montants attendus + score par client, ordre de
// visite, total collecte, statut min/max. Stocke le meme JSON sur chaque ligne de la
// tournee (colonne tournees.recovery_snapshot).
function buildValidatedRecoverySnapshot({
  stops = [],
  planRelaxed = false,
  minRelaxedReason = null,
  resultStatus = null,
  maxClients = null,
  minClients = null
} = {}) {
  const clients = (Array.isArray(stops) ? stops : []).map((stop, index) => {
    const expectedToday = toFiniteOrNull(
      stop?.recovery_expected_collection_today ?? stop?.expected_collection_amount ?? stop?.recovery_expected_collection_amount
    )
    return {
      client_code: String(stop?.client_code ?? '').trim(),
      client_id: stop?.client_id == null ? null : String(stop.client_id),
      rang: Number(stop?.rang) || index + 1,
      // Montant PREVU aujourd'hui fige (estimation). null = non estimable.
      expected_collection_today: expectedToday,
      // Alias retro-compatible.
      expected_collection_amount: expectedToday,
      expected_collection_confidence: stop?.recovery_expected_collection_confidence
        ?? stop?.expected_collection_confidence ?? 'not_estimable',
      expected_collection_reason: stop?.recovery_expected_collection_reason
        ?? stop?.expected_collection_reason ?? 'insufficient_payment_history',
      remaining_balance_after_expected_payment: toFiniteOrNull(
        stop?.recovery_remaining_balance_after_expected_payment ?? stop?.remaining_balance_after_expected_payment
      ),
      usual_payment_amount: toFiniteOrNull(stop?.recovery_usual_payment_amount ?? stop?.usual_payment_amount),
      recovery_priority_score: toFiniteOrNull(
        stop?.recovery_priority_score ?? stop?.score_ia ?? stop?.priority_score
      ),
      score_components: (stop?.score_components && typeof stop.score_components === 'object')
        ? stop.score_components
        : null,
      total_balance: toFiniteOrNull(stop?.recovery_total_balance ?? stop?.total_balance),
      due_amount: toFiniteOrNull(stop?.recovery_due_amount ?? stop?.due_amount),
      days_overdue: toFiniteOrNull(stop?.recovery_days_past_due ?? stop?.days_overdue),
      payment_cadence_days: toFiniteOrNull(stop?.recovery_payment_cadence_days ?? stop?.payment_cadence_days),
      expected_next_payment_date: stop?.recovery_expected_next_payment_date ?? stop?.expected_next_payment_date ?? null,
      days_since_expected_payment: toFiniteOrNull(
        stop?.recovery_days_since_expected_payment ?? stop?.days_since_expected_payment
      )
    }
  })

  const expectedCollectionTotal = Math.round(
    clients.reduce((sum, client) => sum + Math.max(0, client.expected_collection_today || 0), 0) * 100
  ) / 100

  return {
    schema_version: 1,
    frozen_at: new Date().toISOString(),
    result_status: resultStatus ? String(resultStatus).toUpperCase() : null,
    min_clients_input: toFiniteOrNull(minClients),
    max_clients_input: toFiniteOrNull(maxClients),
    min_relaxed: Boolean(planRelaxed),
    min_relaxed_reason: minRelaxedReason || null,
    expected_collection_total: expectedCollectionTotal,
    clients_count: clients.length,
    clients
  }
}

async function persistValidatedRecoverySnapshot({
  tourneeCode,
  stops = [],
  planRelaxed = false,
  minRelaxedReason = null,
  resultStatus = null,
  maxClients = null,
  minClients = null,
  queryExecutor = queryAsync,
  ensureColumns = ensureValidatedTourneeIdentityColumns
} = {}) {
  const normalizedCode = String(tourneeCode || '').trim()
  if (!normalizedCode) return false
  try {
    if (typeof ensureColumns === 'function') {
      await ensureColumns()
    }
    const snapshot = buildValidatedRecoverySnapshot({
      stops, planRelaxed, minRelaxedReason, resultStatus, maxClients, minClients
    })
    await queryExecutor(
      'UPDATE tournees SET recovery_snapshot = ? WHERE frequence = ? AND code = ?',
      [JSON.stringify(snapshot), RECOVERY_VALIDATED_TOUR_FREQUENCE, normalizedCode]
    )
    return true
  } catch (error) {
    console.warn('[RECOVERY_VALIDATE] Instantane du plan non enregistre:', error.message)
    return false
  }
}

function parseValidatedRecoverySnapshot(rawValue) {
  if (!rawValue) return null
  if (typeof rawValue === 'object') return rawValue
  try {
    const parsed = JSON.parse(String(rawValue))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (error) {
    return null
  }
}

async function handleCoveragePlanValidationRoute(req, res, dependencyOverrides = {}) {
  const payload = req.body && typeof req.body === 'object' ? req.body : {}
  const commercialCode = String(payload.commercial_code || '').trim()
  const commercialLabel = String(payload.commercial_label || `Commercial ${commercialCode}`).trim()
  const routeCode = String(payload.route_code || '').trim()
  const depotCode = String(payload.depot_code || '').trim()
  const depotName = String(payload.depot_name || '').trim()
  const stops = Array.isArray(payload.stops) ? payload.stops : []
  const isRecovery = isRecoveryCoveragePlanningMode(payload.planning_mode)

  // Un plan invalide / infaisable, un maximum dur depasse, un doublon ou un total incoherent
  // bloquent la validation AVANT toute ecriture. Un minimum relaxe (PARTIAL) n'est PAS
  // bloquant : le plan reste executable, la relaxation est stockee pour information.
  if (isRecovery) {
    const gate = assertRecoveryTourValidationAllowed({
      stops,
      maxClients: payload.max_clients ?? payload.maximum_clients,
      minClients: payload.min_clients ?? payload.minimum_clients,
      claimedExpectedCollectionTotal: payload.expected_collection_total ?? payload.plan_expected_collection_total ?? null
    })
    if (!gate.allowed) {
      return res.status(400).json({
        status: 'invalid_plan',
        error: gate.message,
        reason: gate.code
      })
    }
    if (parseBooleanFlag(payload.plan_infeasible, false) || String(payload.result_status || '').toUpperCase() === 'INFEASIBLE') {
      return res.status(400).json({
        status: 'invalid_plan',
        error: 'Un plan infaisable ne peut pas etre valide.',
        reason: 'plan_infeasible'
      })
    }
  }

  try {
    const result = await saveValidatedTourneePlan({
      date: payload.date,
      dayLabel: payload.day_label,
      commercialCode,
      commercialLabel,
      routeCode,
      depotCode,
      depotName,
      stops,
      frequence: isRecovery ? RECOVERY_VALIDATED_TOUR_FREQUENCE : 'couverture_ia',
      categorieCode: isRecovery ? RECOVERY_VALIDATED_TOUR_CATEGORIE : 'coverage_ia',
      typeClient: isRecovery ? RECOVERY_VALIDATED_TOUR_TYPE_CLIENT : 'coverage_plan',
      codePrefix: isRecovery ? RECOVERY_VALIDATED_TOUR_CODE_PREFIX : 'coverage',
      predictionRunCode: payload.prediction_run_code,
      logPrefix: isRecovery ? 'RECOVERY_VALIDATE' : 'COVERAGE_VALIDATE'
    }, dependencyOverrides)

    const recoveryQueryExecutor = typeof dependencyOverrides.queryAsync === 'function'
      ? dependencyOverrides.queryAsync
      : queryAsync

    let recoverySnapshotStored = false
    let recoveryLifecycleInitialized = false
    if (isRecovery && result?.tournee_code) {
      recoverySnapshotStored = await persistValidatedRecoverySnapshot({
        tourneeCode: result.tournee_code,
        stops,
        planRelaxed: parseBooleanFlag(payload.plan_relaxed ?? payload.min_relaxed, false),
        minRelaxedReason: payload.min_relaxed_reason || null,
        resultStatus: payload.result_status || null,
        maxClients: payload.max_clients ?? payload.maximum_clients ?? null,
        minClients: payload.min_clients ?? payload.minimum_clients ?? null,
        queryExecutor: recoveryQueryExecutor,
        ensureColumns: typeof dependencyOverrides.ensureValidatedTourneeIdentityColumns === 'function'
          ? dependencyOverrides.ensureValidatedTourneeIdentityColumns
          : ensureValidatedTourneeIdentityColumns
      })

      // Cycle de vie : la tournee validee est immediatement en PLANNED (consultable, aucune
      // confirmation supplementaire). On amorce un resultat OUTCOME_NOT_RECORDED par client.
      // "Valider" NE VAUT PAS paiement : aucune ligne `paiements` n'est ecrite ici.
      try {
        await ensureRecoveryLifecycleTables(recoveryQueryExecutor)
        await ensureRecoveryTourLifecycleRow(recoveryQueryExecutor, {
          tourneeCode: result.tournee_code,
          commercialCode,
          plannedDate: payload.date
        })
        await seedRecoveryVisitOutcomes(recoveryQueryExecutor, {
          tourneeCode: result.tournee_code,
          commercialCode,
          plannedDate: payload.date,
          stops
        })
        recoveryLifecycleInitialized = true
      } catch (lifecycleError) {
        console.warn('[RECOVERY_VALIDATE] Cycle de vie non initialise:', lifecycleError.message)
      }
    }

    return res.json({
      ...result,
      planning_mode: isRecovery ? 'recovery_coverage' : 'sales_coverage',
      recovery_snapshot_stored: recoverySnapshotStored,
      recovery_lifecycle_initialized: recoveryLifecycleInitialized,
      recovery_tour_status: recoveryLifecycleInitialized ? 'PLANNED' : null,
      // Rappel explicite : la validation ne represente aucun encaissement.
      payment_recorded: false
    })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('[COVERAGE_VALIDATE] Erreur validation plan de route:', error.message)
    return res.status(statusCode).json({ error: error.message || "Impossible d'enregistrer la tournee finale." })
  }
}

// Liste des tournees de recouvrement validees (regroupees par code de tournee) avec
// filtres date / commercial / code. Lecture directe de la table `tournees`.
async function fetchValidatedRecoveryTours(filters = {}, queryExecutor = queryAsync) {
  const whereClauses = ['t.deleted_at IS NULL', 't.frequence = ?']
  const params = [RECOVERY_VALIDATED_TOUR_FREQUENCE]

  const dates = normalizeConsultationDates(filters)
  if (dates.date) {
    whereClauses.push('t.date_debut = ?')
    params.push(dates.date)
  }
  if (dates.dateFrom) {
    whereClauses.push('t.date_debut >= ? AND t.date_debut <= ?')
    params.push(dates.dateFrom, dates.dateTo)
  }
  const normalizedCommercial = String(filters.commercialCode || '').trim()
  if (normalizedCommercial) {
    whereClauses.push('t.code_layer = ?')
    params.push(normalizedCommercial)
  }
  const normalizedCode = String(filters.tourneeCode || '').trim()
  if (normalizedCode) {
    whereClauses.push('t.code LIKE ?')
    params.push(`%${normalizedCode}%`)
  }

  const rows = await queryExecutor(
    `
      SELECT
        t.code AS tournee_code,
        MAX(t.code_layer) AS commercial_code,
        MAX(t.routing_code) AS route_code,
        MAX(t.depot_code) AS depot_code,
        MAX(t.libelle) AS libelle,
        MIN(t.date_debut) AS planned_date,
        MAX(t.code_jour) AS day_label,
        COUNT(*) AS clients_count,
        MAX(t.id) AS last_row_id
      FROM tournees t
      WHERE ${whereClauses.join(' AND ')}
      GROUP BY t.code
      ORDER BY planned_date DESC, commercial_code ASC, t.code ASC
      LIMIT ? OFFSET ?
    `,
    [...params, filters.pageLimit || 200, filters.pageOffset || 0]
  )

  const summaries = (Array.isArray(rows) ? rows : []).map(row => ({
    tournee_code: String(row.tournee_code || '').trim(),
    date: normalizeDateOnly(row.planned_date),
    commercial_code: row.commercial_code == null ? null : String(row.commercial_code).trim(),
    route_code: row.route_code == null ? null : String(row.route_code).trim(),
    depot_code: row.depot_code == null ? null : String(row.depot_code).trim(),
    day_label: row.day_label == null ? null : String(row.day_label).trim(),
    libelle: row.libelle == null ? null : String(row.libelle).trim(),
    clients_count: Number(row.clients_count || 0),
    // Cycle de vie : PLANNED tant que le commercial n'a pas demarre la tournee.
    status: 'PLANNED'
  }))

  for (const summary of summaries) {
    try {
      const lifecycle = await loadRecoveryTourLifecycle(queryExecutor, summary.tournee_code)
      if (lifecycle?.status) summary.status = lifecycle.status
    } catch (error) {
      // Table de cycle de vie pas encore creee : on reste sur PLANNED.
    }
  }

  return summaries
}

// Detail d'une tournee de recouvrement validee : clients dans l'ordre de visite valide
// (`rang` preserve).
async function fetchValidatedRecoveryTourDetail(tourneeCode, queryExecutor = queryAsync) {
  const normalizedCode = String(tourneeCode || '').trim()
  if (!normalizedCode) {
    const error = new Error('Le code de tournee est requis.')
    error.statusCode = 400
    throw error
  }

  let snapshotColumnAvailable = true
  let stopRows
  try {
    stopRows = await queryExecutor(
      `
        SELECT
          client_code,
          client_id,
          client AS client_name,
          adresse,
          latitude,
          longitude,
          rang,
          date_debut AS tour_date,
          code_layer AS commercial_code,
          routing_code AS route_code,
          depot_code,
          libelle,
          code_jour AS day_label,
          recovery_snapshot
        FROM tournees
        WHERE deleted_at IS NULL
          AND frequence = ?
          AND code = ?
        ORDER BY rang ASC, client_code ASC
      `,
      [RECOVERY_VALIDATED_TOUR_FREQUENCE, normalizedCode]
    )
  } catch (error) {
    // Colonne recovery_snapshot pas encore creee : on relit sans, la consultation reste
    // possible sans l'instantane fige.
    snapshotColumnAvailable = false
    stopRows = await queryExecutor(
      `
        SELECT
          client_code, client_id, client AS client_name, adresse, latitude, longitude, rang,
          date_debut AS tour_date, code_layer AS commercial_code, routing_code AS route_code,
          depot_code, libelle, code_jour AS day_label
        FROM tournees
        WHERE deleted_at IS NULL AND frequence = ? AND code = ?
        ORDER BY rang ASC, client_code ASC
      `,
      [RECOVERY_VALIDATED_TOUR_FREQUENCE, normalizedCode]
    )
  }

  const rows = Array.isArray(stopRows) ? stopRows : []
  if (rows.length === 0) {
    const error = new Error(`Aucune tournee de recouvrement validee trouvee pour le code ${normalizedCode}.`)
    error.statusCode = 404
    throw error
  }

  const snapshot = snapshotColumnAvailable
    ? parseValidatedRecoverySnapshot(rows.map(row => row.recovery_snapshot).find(Boolean))
    : null
  const snapshotByClientCode = new Map(
    (Array.isArray(snapshot?.clients) ? snapshot.clients : [])
      .map(client => [String(client?.client_code ?? '').trim(), client])
      .filter(([code]) => code)
  )

  // Consultation = plan FIGE : on ne regenere pas, on ne reordonne pas. `rang` du plan
  // valide et instantane financier tel quel.
  const stops = rows.map((row, index) => {
    const clientCode = String(row.client_code || '').trim()
    const frozen = snapshotByClientCode.get(clientCode) || null
    return {
      rang: Number(row.rang) || index + 1,
      client_id: row.client_id == null ? null : String(row.client_id),
      client_code: clientCode,
      client_name: String(row.client_name || row.client_code || `Client ${index + 1}`).trim(),
      adresse: row.adresse == null ? null : String(row.adresse),
      latitude: row.latitude == null ? null : Number(row.latitude),
      longitude: row.longitude == null ? null : Number(row.longitude),
      // Instantane financier fige tel quel (aucun recalcul).
      expected_collection_today: frozen ? frozen.expected_collection_today ?? frozen.expected_collection_amount ?? null : null,
      expected_collection_amount: frozen ? frozen.expected_collection_today ?? frozen.expected_collection_amount ?? null : null,
      expected_collection_confidence: frozen ? frozen.expected_collection_confidence ?? 'not_estimable' : null,
      expected_collection_reason: frozen ? frozen.expected_collection_reason ?? 'insufficient_payment_history' : null,
      remaining_balance_after_expected_payment: frozen ? frozen.remaining_balance_after_expected_payment ?? null : null,
      usual_payment_amount: frozen ? frozen.usual_payment_amount ?? null : null,
      recovery_priority_score: frozen ? frozen.recovery_priority_score ?? null : null,
      score_components: frozen ? frozen.score_components ?? null : null,
      total_balance: frozen ? frozen.total_balance ?? null : null,
      total_credit_balance: frozen ? frozen.total_balance ?? null : null,
      due_amount: frozen ? frozen.due_amount ?? null : null,
      due_credit_balance: frozen ? frozen.due_amount ?? null : null,
      days_overdue: frozen ? frozen.days_overdue ?? null : null,
      payment_cadence_days: frozen ? frozen.payment_cadence_days ?? null : null,
      expected_next_payment_date: frozen ? frozen.expected_next_payment_date ?? null : null,
      days_since_expected_payment: frozen ? frozen.days_since_expected_payment ?? null : null
    }
  })

  // Cycle de vie + resultats REELS de visite (persistes). La consultation NE recalcule
  // aucun paiement : elle affiche ce que le commercial a enregistre.
  let lifecycleStatus = 'PLANNED'
  let lifecycleRow = null
  let outcomeByClientCode = new Map()
  try {
    lifecycleRow = await loadRecoveryTourLifecycle(queryExecutor, normalizedCode)
    if (lifecycleRow?.status) lifecycleStatus = lifecycleRow.status
    const outcomeRows = await loadRecoveryVisitOutcomes(queryExecutor, normalizedCode)
    outcomeByClientCode = new Map(outcomeRows.map(row => [row.client_code, row]))
  } catch (error) {
    // Tables de cycle de vie pas encore creees : consultation en lecture seule figee.
  }

  stops.forEach(stop => {
    const outcome = outcomeByClientCode.get(stop.client_code) || null
    const plannedCollection = outcome?.planned_collection_amount
      ?? stop.expected_collection_today
      ?? null
    const frozenTotalBalance = outcome?.frozen_total_balance ?? stop.total_balance ?? null
    stop.planned_collection = plannedCollection
    stop.visit_outcome = outcome?.outcome ?? OUTCOME_NOT_RECORDED
    stop.amount_paid = outcome?.amount_paid ?? null
    stop.remaining_balance = stop.visit_outcome === OUTCOME_NOT_RECORDED
      ? frozenTotalBalance
      : outcome?.remaining_balance ?? frozenTotalBalance
    stop.next_follow_up_date = outcome?.next_follow_up_date ?? null
    stop.promised_date = outcome?.promised_date ?? null
    stop.return_reason = outcome?.return_reason
      ?? (outcome ? null : 'visite_sans_resultat_enregistre')
    stop.active_in_recovery = outcome ? outcome.active_in_recovery : true
    stop.removed_from_tour = outcome ? outcome.removed_from_tour : false
    stop.outcome_note = outcome?.note ?? null
    stop.visit_date_actual = outcome?.visit_date_actual ?? null
    // "Reviendra au prochain plan ?" : oui tant que le solde n'est pas regle.
    stop.will_return_to_next_plan = stop.active_in_recovery && !stop.removed_from_tour
  })

  const clientsPendingOutcome = stops
    .filter(stop => !stop.removed_from_tour && stop.visit_outcome === OUTCOME_NOT_RECORDED)
    .map(stop => stop.client_code)

  const first = rows[0]
  const routeCode = first.route_code == null ? null : String(first.route_code).trim()
  const commercialCode = first.commercial_code == null ? null : String(first.commercial_code).trim()
  // Comme pour les tournees vente : la consultation resout la position du depot pour que le
  // front affiche le point de depart (et l'avertissement "position par defaut" si besoin).
  let depotOrigin = null
  try {
    depotOrigin = await resolveDepotOrigin(routeCode || null, commercialCode || null)
  } catch (error) {
    depotOrigin = null
  }
  return {
    tournee_code: normalizedCode,
    date: normalizeDateOnly(first.tour_date),
    day_label: first.day_label == null ? null : String(first.day_label).trim(),
    commercial_code: commercialCode,
    route_code: routeCode,
    depot_code: first.depot_code == null ? null : String(first.depot_code).trim(),
    depot_origin: depotOrigin,
    libelle: first.libelle == null ? null : String(first.libelle).trim(),
    clients_count: stops.length,
    frozen_snapshot_available: Boolean(snapshot),
    result_status: snapshot?.result_status || null,
    min_relaxed: Boolean(snapshot?.min_relaxed),
    min_relaxed_reason: snapshot?.min_relaxed_reason || null,
    min_clients_input: snapshot?.min_clients_input ?? null,
    max_clients_input: snapshot?.max_clients_input ?? null,
    expected_collection_total: snapshot?.expected_collection_total ?? null,
    // Cycle de vie de la tournee.
    lifecycle_status: lifecycleStatus,
    started_at: lifecycleRow?.startedAt ?? null,
    completed_at: lifecycleRow?.completedAt ?? null,
    completed_with_missing_outcomes: Boolean(lifecycleRow?.completedWithMissingOutcomes),
    outcomes_recorded_count: stops.filter(stop => stop.visit_outcome !== OUTCOME_NOT_RECORDED).length,
    clients_pending_outcome: clientsPendingOutcome,
    can_complete: lifecycleStatus !== 'COMPLETED' && clientsPendingOutcome.length === 0,
    stops
  }
}

// Liste des tournees vente validees depuis le "Dashboard actuel" (consultation ulterieure).
async function fetchDashboardSalesValidatedTours(filters = {}, queryExecutor = queryAsync) {
  const whereClauses = ['t.deleted_at IS NULL', 't.frequence = ?']
  const params = [DASHBOARD_SALES_VALIDATED_TOUR_FREQUENCE]

  const dates = normalizeConsultationDates(filters)
  if (dates.date) {
    whereClauses.push('t.date_debut = ?')
    params.push(dates.date)
  }
  if (dates.dateFrom) {
    whereClauses.push('t.date_debut >= ? AND t.date_debut <= ?')
    params.push(dates.dateFrom, dates.dateTo)
  }
  const normalizedCommercial = String(filters.commercialCode || '').trim()
  if (normalizedCommercial) {
    whereClauses.push('t.code_layer = ?')
    params.push(normalizedCommercial)
  }
  const normalizedCode = String(filters.tourneeCode || '').trim()
  if (normalizedCode) {
    whereClauses.push('t.code LIKE ?')
    params.push(`%${normalizedCode}%`)
  }

  const rows = await queryExecutor(
    `
      SELECT
        t.code AS tournee_code,
        MAX(t.code_layer) AS commercial_code,
        MAX(t.routing_code) AS route_code,
        MAX(t.depot_code) AS depot_code,
        MAX(t.libelle) AS libelle,
        MIN(t.date_debut) AS planned_date,
        MAX(t.code_jour) AS day_label,
        COUNT(*) AS clients_count,
        MAX(t.id) AS last_row_id
      FROM tournees t
      WHERE ${whereClauses.join(' AND ')}
      GROUP BY t.code
      ORDER BY planned_date DESC, commercial_code ASC, t.code ASC
      LIMIT ? OFFSET ?
    `,
    [...params, filters.pageLimit || 200, filters.pageOffset || 0]
  )

  const summaries = (Array.isArray(rows) ? rows : []).map(row => ({
    tournee_code: String(row.tournee_code || '').trim(),
    date: normalizeDateOnly(row.planned_date),
    commercial_code: row.commercial_code == null ? null : String(row.commercial_code).trim(),
    route_code: row.route_code == null ? null : String(row.route_code).trim(),
    depot_code: row.depot_code == null ? null : String(row.depot_code).trim(),
    day_label: row.day_label == null ? null : String(row.day_label).trim(),
    libelle: row.libelle == null ? null : String(row.libelle).trim(),
    clients_count: Number(row.clients_count || 0),
    status: 'PLANNED'
  }))

  for (const summary of summaries) {
    try {
      const lifecycle = await loadDashboardSalesTourLifecycle(queryExecutor, summary.tournee_code)
      if (lifecycle?.status) summary.status = lifecycle.status
    } catch (error) {
      // Table de cycle de vie pas encore creee : on reste sur PLANNED.
    }
  }

  return summaries
}

// Detail d'une tournee vente validee : clients dans l'ordre de visite valide (`rang`), avec
// les predictions figees a la validation et le resultat reel saisi sur le terrain.
async function fetchDashboardSalesValidatedTourDetail(tourneeCode, queryExecutor = queryAsync) {
  const normalizedCode = String(tourneeCode || '').trim()
  if (!normalizedCode) {
    const error = new Error('Le code de tournee est requis.')
    error.statusCode = 400
    throw error
  }

  const stopRows = await queryExecutor(
    `
      SELECT
        client_code,
        client_id,
        client AS client_name,
        adresse,
        latitude,
        longitude,
        rang,
        date_debut AS tour_date,
        code_layer AS commercial_code,
        routing_code AS route_code,
        depot_code,
        libelle,
        code_jour AS day_label
      FROM tournees
      WHERE deleted_at IS NULL
        AND frequence = ?
        AND code = ?
      ORDER BY rang ASC, client_code ASC
    `,
    [DASHBOARD_SALES_VALIDATED_TOUR_FREQUENCE, normalizedCode]
  )

  const rows = Array.isArray(stopRows) ? stopRows : []
  if (rows.length === 0) {
    const error = new Error(`Aucune tournee vente validee trouvee pour le code ${normalizedCode}.`)
    error.statusCode = 404
    throw error
  }

  let outcomeByClientCode = new Map()
  let lifecycleRow = null
  let lifecycleStatus = 'PLANNED'
  try {
    await ensureDashboardSalesLifecycleTables(queryExecutor)
    lifecycleRow = await loadDashboardSalesTourLifecycle(queryExecutor, normalizedCode)
    if (!lifecycleRow) {
      // Tournee validee avant l'introduction de ce suivi (aucun cycle de vie/predictions
      // figees a l'epoque) : on comble retroactivement en PLANNED pour que la consultation,
      // la saisie de resultat et le cycle de vie restent utilisables sur les anciennes tournees.
      const first = rows[0] || {}
      await ensureDashboardSalesTourLifecycleRow(queryExecutor, {
        tourneeCode: normalizedCode,
        commercialCode: first.commercial_code == null ? null : String(first.commercial_code).trim(),
        plannedDate: normalizeDateOnly(first.tour_date)
      })
      await seedDashboardSalesVisitOutcomes(queryExecutor, {
        tourneeCode: normalizedCode,
        commercialCode: first.commercial_code == null ? null : String(first.commercial_code).trim(),
        plannedDate: normalizeDateOnly(first.tour_date),
        stops: rows
      })
      lifecycleRow = await loadDashboardSalesTourLifecycle(queryExecutor, normalizedCode)
    }
    if (lifecycleRow?.status) lifecycleStatus = lifecycleRow.status
    const outcomeRows = await loadDashboardSalesVisitOutcomes(queryExecutor, normalizedCode)
    outcomeByClientCode = new Map(outcomeRows.map(row => [row.client_code, row]))
  } catch (error) {
    // Tables de cycle de vie pas encore creees : consultation en lecture seule figee.
  }

  const stops = rows.map((row, index) => {
    const clientCode = String(row.client_code || '').trim()
    const outcome = outcomeByClientCode.get(clientCode) || null
    return {
      rang: Number(row.rang) || index + 1,
      client_id: row.client_id == null ? null : String(row.client_id),
      client_code: clientCode,
      client_name: String(row.client_name || row.client_code || `Client ${index + 1}`).trim(),
      adresse: row.adresse == null ? null : String(row.adresse),
      latitude: row.latitude == null ? null : Number(row.latitude),
      longitude: row.longitude == null ? null : Number(row.longitude),
      predicted_ca: outcome?.predicted_ca ?? null,
      predicted_qte: outcome?.predicted_qte ?? null,
      prob_achat: outcome?.prob_achat ?? null,
      score_ia: outcome?.score_ia ?? null,
      execution_status: outcome?.execution_status ?? 'pending',
      purchase_made: outcome?.purchase_made ?? null,
      actual_ca: outcome?.actual_ca ?? null,
      actual_quantity: outcome?.actual_quantity ?? null,
      no_purchase_reason: outcome?.no_purchase_reason ?? null,
      non_visit_reason: outcome?.non_visit_reason ?? null,
      outcome_note: outcome?.note ?? null,
      visit_date_actual: outcome?.visit_date_actual ?? null
    }
  })

  const clientsPendingOutcome = stops
    .filter(stop => stop.execution_status === 'pending')
    .map(stop => stop.client_code)

  const first = rows[0]
  return {
    tournee_code: normalizedCode,
    date: normalizeDateOnly(first.tour_date),
    day_label: first.day_label == null ? null : String(first.day_label).trim(),
    commercial_code: first.commercial_code == null ? null : String(first.commercial_code).trim(),
    route_code: first.route_code == null ? null : String(first.route_code).trim(),
    depot_code: first.depot_code == null ? null : String(first.depot_code).trim(),
    libelle: first.libelle == null ? null : String(first.libelle).trim(),
    clients_count: stops.length,
    lifecycle_status: lifecycleStatus,
    started_at: lifecycleRow?.startedAt ?? null,
    completed_at: lifecycleRow?.completedAt ?? null,
    completed_with_missing_outcomes: Boolean(lifecycleRow?.completedWithMissingOutcomes),
    outcomes_recorded_count: stops.filter(stop => stop.execution_status !== 'pending').length,
    clients_pending_outcome: clientsPendingOutcome,
    can_complete: lifecycleStatus !== 'COMPLETED' && clientsPendingOutcome.length === 0,
    stops
  }
}

function computeCoveragePriorityScore({
  predictedCa,
  maxPredictedCa,
  probability,
  habitScore,
  recencyScore,
  distanceKm,
  maxDistanceKm,
  daysSinceLastVisit,
  periodDays,
  repetitionIndex = 0
}) {
  const urgencyRecency = Math.max(
    Number(recencyScore || 0),
    clamp((Number(daysSinceLastVisit || 0) / Math.max(periodDays, 1)) * 100, 0, 100)
  )
  const baseScore = computePriorityScore(
    Number(predictedCa || 0),
    Number(maxPredictedCa || 0),
    Number(probability || 0),
    Number(habitScore || 0),
    urgencyRecency,
    Number(distanceKm || 0),
    Number(maxDistanceKm || 0)
  )

  return roundScore(clamp(baseScore - (repetitionIndex * 7), 0, 100))
}

function buildCoverageQuickProfiles(clients, historiqueByClient, startDate, periodDays) {
  return (Array.isArray(clients) ? clients : []).map(client => {
    const hist = getClientMapValue(historiqueByClient, client.nbr_client) || {}
    const visitsHist = Number(hist.visits_hist || 0)
    const avgCaHist = Number(hist.avg_ca_hist || 0)
    const ca90d = Number(hist.ca_90d || 0)
    const daysSinceLastVisit = diffDays(hist.last_visit_date, startDate) ?? periodDays
    const fallbackBaseCa = Math.max(25, avgCaHist, ca90d > 0 ? ca90d / 6 : 0)
    const criticalThresholdDays = Math.max(1, Number(periodDays || 14))
    const isCriticalCoverage = Number(daysSinceLastVisit || 0) >= criticalThresholdDays

    return {
      nbr_client: client.nbr_client,
      predicted_ca: fallbackBaseCa,
      probability: deriveFallbackProbability(visitsHist, daysSinceLastVisit, periodDays),
      habit_score: deriveFallbackHabitScore(visitsHist),
      recency_score: deriveFallbackRecencyScore(daysSinceLastVisit, periodDays),
      visits_hist: visitsHist,
      days_since_last_visit: daysSinceLastVisit,
      is_critical_coverage: isCriticalCoverage
    }
  })
}

function buildCoveragePlanFailure({
  availableSlots,
  eligibleSlotCount = 0,
  strictEligibleCapacity = 0,
  bestHistoricalBlockCapacity = 0,
  requestedMinVisits = 1,
  requestedMaxVisits = 1,
  effectiveMinVisits = requestedMinVisits,
  effectiveMaxVisits = requestedMaxVisits,
  planningMode = 'strict',
  usedRelaxedFallback = false,
  strictFallbackReasonCode = null,
  strictFallbackReason = null,
  infeasibleReasonCode,
  infeasibleReason
}) {
  const recommendedMinVisits = Math.max(1, Math.min(requestedMinVisits, bestHistoricalBlockCapacity || requestedMinVisits || 1))
  const recommendedMaxVisits = Math.max(
    recommendedMinVisits,
    Math.min(requestedMaxVisits, Math.max(bestHistoricalBlockCapacity || recommendedMinVisits, recommendedMinVisits))
  )

  return {
    slots: [],
    totalClientCapacity: 0,
    totalTruckCapacityUnits: 0,
    totalAvailableSlots: availableSlots.length,
    eligibleSlotCount,
    strictEligibleCapacity,
    targetVisits: 0,
    selectedSlotCount: 0,
    fullCoveragePossible: false,
    bestHistoricalBlockCapacity,
    planningMode,
    usedRelaxedFallback,
    requestedMinVisits,
    requestedMaxVisits,
    effectiveMinVisits,
    effectiveMaxVisits,
    strictFallbackReasonCode,
    strictFallbackReason,
    recommendedMinVisits,
    recommendedMaxVisits,
    infeasibleReasonCode,
    infeasibleReason
  }
}

function cloneCoverageSlots(availableSlots, safeMinVisits) {
  return availableSlots.map(slot => ({
    ...slot,
    tournees: [],
    total_predicted_ca: 0,
    total_score: 0,
    total_reco_units: 0,
    uniqueClients: new Set(),
    target_size: 0,
    min_size: safeMinVisits,
    strict_limits: true
  }))
}

function buildStrictCoverageSlotPlan(availableSlots, desiredVisitCount, safeMinVisits, safeMaxVisits, config = {}) {
  const bestHistoricalBlockCapacity = Number(config.bestHistoricalBlockCapacity || 0)
  const requestedMinVisits = Number(config.requestedMinVisits || safeMinVisits)
  const requestedMaxVisits = Number(config.requestedMaxVisits || safeMaxVisits)
  const workingSlots = cloneCoverageSlots(availableSlots, safeMinVisits)
  const eligibleSlots = workingSlots.filter(slot => Number(slot.max_size || 0) >= safeMinVisits)
  const strictEligibleCapacity = eligibleSlots.reduce((sum, slot) => sum + Number(slot.max_size || 0), 0)

  if (eligibleSlots.length === 0) {
    return buildCoveragePlanFailure({
      availableSlots: workingSlots,
      eligibleSlotCount: 0,
      strictEligibleCapacity,
      bestHistoricalBlockCapacity,
      requestedMinVisits,
      requestedMaxVisits,
      effectiveMinVisits: safeMinVisits,
      effectiveMaxVisits: safeMaxVisits,
      infeasibleReasonCode: 'min_block_capacity_unreachable',
      infeasibleReason: `Aucun block historique n'atteint le minimum strict de ${safeMinVisits} client(s) sur la periode choisie.`
    })
  }

  if (desiredVisitCount < safeMinVisits) {
    return buildCoveragePlanFailure({
      availableSlots: workingSlots,
      eligibleSlotCount: eligibleSlots.length,
      strictEligibleCapacity,
      bestHistoricalBlockCapacity,
      requestedMinVisits,
      requestedMaxVisits,
      effectiveMinVisits: safeMinVisits,
      effectiveMaxVisits: safeMaxVisits,
      infeasibleReasonCode: 'total_demand_below_min_block',
      infeasibleReason: `La demande totale (${desiredVisitCount}) est inferieure au minimum strict requis pour un seul block (${safeMinVisits}).`
    })
  }

  const rankedEligibleSlots = eligibleSlots
    .slice()
    .sort((a, b) => {
      if (Number(b.max_size || 0) !== Number(a.max_size || 0)) {
        return Number(b.max_size || 0) - Number(a.max_size || 0)
      }
      return Number(a.slot_order || 0) - Number(b.slot_order || 0)
    })

  const prefixCapacities = [0]
  rankedEligibleSlots.forEach(slot => {
    prefixCapacities.push(prefixCapacities[prefixCapacities.length - 1] + Number(slot.max_size || 0))
  })

  const cappedDesiredVisits = Math.min(desiredVisitCount, prefixCapacities[prefixCapacities.length - 1])
  let bestPlan = null

  for (let slotCount = 1; slotCount <= rankedEligibleSlots.length; slotCount += 1) {
    const minRequiredVisits = slotCount * safeMinVisits
    if (minRequiredVisits > cappedDesiredVisits) break

    const maxAssignableVisits = Math.min(prefixCapacities[slotCount], cappedDesiredVisits)
    if (maxAssignableVisits < minRequiredVisits) continue

    if (
      !bestPlan ||
      maxAssignableVisits > bestPlan.targetVisits ||
      (maxAssignableVisits === bestPlan.targetVisits && slotCount < bestPlan.slotCount)
    ) {
      bestPlan = {
        slotCount,
        targetVisits: maxAssignableVisits
      }
    }
  }

  if (!bestPlan || bestPlan.targetVisits < safeMinVisits) {
    return buildCoveragePlanFailure({
      availableSlots: workingSlots,
      eligibleSlotCount: eligibleSlots.length,
      strictEligibleCapacity,
      bestHistoricalBlockCapacity,
      requestedMinVisits,
      requestedMaxVisits,
      effectiveMinVisits: safeMinVisits,
      effectiveMaxVisits: safeMaxVisits,
      infeasibleReasonCode: 'strict_blocks_impossible',
      infeasibleReason: `Impossible de former des blocks stricts entre ${safeMinVisits} et ${safeMaxVisits} client(s) avec les capacites historiques disponibles.`
    })
  }

  const chosenSlots = rankedEligibleSlots
    .slice(0, bestPlan.slotCount)
    .sort((a, b) => Number(a.slot_order || 0) - Number(b.slot_order || 0))

  chosenSlots.forEach(slot => {
    slot.target_size = safeMinVisits
    slot.min_size = safeMinVisits
    slot.strict_limits = true
  })

  let remainder = Math.max(0, bestPlan.targetVisits - (bestPlan.slotCount * safeMinVisits))
  const slotDistributionOrder = chosenSlots
    .map((slot, index) => ({ slot, index }))
    .sort((a, b) => {
      const spareA = Number(a.slot.max_size || 0) - Number(a.slot.target_size || 0)
      const spareB = Number(b.slot.max_size || 0) - Number(b.slot.target_size || 0)
      if (spareB !== spareA) return spareB - spareA
      return a.index - b.index
    })

  while (remainder > 0) {
    let progressed = false
    for (const entry of slotDistributionOrder) {
      if (entry.slot.target_size >= Number(entry.slot.max_size || 0)) continue
      entry.slot.target_size += 1
      remainder -= 1
      progressed = true
      if (remainder <= 0) break
    }
    if (!progressed) break
  }

  const totalClientCapacity = chosenSlots.reduce((sum, slot) => sum + Number(slot.max_size || 0), 0)
  const totalTruckCapacityUnits = chosenSlots.reduce((sum, slot) => {
    const loadUnits = Number(slot.max_load_units || 0)
    return sum + (Number.isFinite(loadUnits) ? loadUnits : 0)
  }, 0)
  const targetVisits = chosenSlots.reduce((sum, slot) => sum + Number(slot.target_size || 0), 0)

  return {
    slots: chosenSlots,
    totalClientCapacity,
    totalTruckCapacityUnits,
    totalAvailableSlots: workingSlots.length,
    eligibleSlotCount: eligibleSlots.length,
    strictEligibleCapacity,
    targetVisits,
    selectedSlotCount: chosenSlots.length,
    fullCoveragePossible: targetVisits >= desiredVisitCount,
    bestHistoricalBlockCapacity,
    planningMode: 'strict',
    usedRelaxedFallback: false,
    requestedMinVisits,
    requestedMaxVisits,
    effectiveMinVisits: safeMinVisits,
    effectiveMaxVisits: safeMaxVisits,
    strictFallbackReasonCode: null,
    strictFallbackReason: null,
    recommendedMinVisits: safeMinVisits,
    recommendedMaxVisits: safeMaxVisits,
    infeasibleReasonCode: null,
    infeasibleReason: null
  }
}

function buildClosestCoverageSlotPlan(availableSlots, desiredVisitCount, config = {}) {
  const safeMinVisits = Math.max(1, Number(config.safeMinVisits || 1))
  const safeMaxVisits = Math.max(safeMinVisits, Number(config.safeMaxVisits || safeMinVisits))
  const bestHistoricalBlockCapacity = Number(config.bestHistoricalBlockCapacity || 0)
  const strictReferencePlan = config.strictReferencePlan || config.strictFailure || null
  const positiveCapacityMax = availableSlots.reduce((max, slot) => Math.max(max, Number(slot.max_size || 0)), 0)
  const highestCandidateMin = Math.max(1, Math.min(safeMinVisits, positiveCapacityMax || safeMinVisits))

  if (desiredVisitCount <= 0 || positiveCapacityMax <= 0) {
    return buildCoveragePlanFailure({
      availableSlots,
      eligibleSlotCount: Number(config.strictEligibleSlotCount || 0),
      strictEligibleCapacity: Number(config.strictEligibleCapacity || 0),
      bestHistoricalBlockCapacity,
      requestedMinVisits: safeMinVisits,
      requestedMaxVisits: safeMaxVisits,
      effectiveMinVisits: highestCandidateMin,
      effectiveMaxVisits: safeMaxVisits,
      planningMode: 'relaxed',
      usedRelaxedFallback: true,
      strictFallbackReasonCode: strictReferencePlan?.infeasibleReasonCode || null,
      strictFallbackReason: strictReferencePlan?.infeasibleReason || null,
      infeasibleReasonCode: desiredVisitCount <= 0 ? 'no_relaxed_visits_to_assign' : 'no_positive_capacity_slots',
      infeasibleReason: desiredVisitCount <= 0
        ? "La demande client est nulle apres application des capacites reelles."
        : "Aucune capacite historique positive n'a ete detectee pour generer un plan approche."
    })
  }

  let bestPlan = null

  for (let candidateMin = highestCandidateMin; candidateMin >= 1; candidateMin -= 1) {
    const candidatePlan = buildStrictCoverageSlotPlan(
      availableSlots,
      desiredVisitCount,
      candidateMin,
      safeMaxVisits,
      {
        bestHistoricalBlockCapacity,
        requestedMinVisits: safeMinVisits,
        requestedMaxVisits: safeMaxVisits
      }
    )

    if (!candidatePlan.slots.length || Number(candidatePlan.targetVisits || 0) <= 0) {
      continue
    }

    const candidateVisits = Number(candidatePlan.targetVisits || 0)
    const bestVisits = Number(bestPlan?.targetVisits || 0)
    const candidateMinDistance = Math.abs(safeMinVisits - candidateMin)
    const bestMinDistance = Math.abs(safeMinVisits - Number(bestPlan?.effectiveMinVisits || safeMinVisits))

    const candidateIsBetter = !bestPlan
      || candidateVisits > bestVisits
      || (
        candidateVisits === bestVisits
        && (
          candidateMinDistance < bestMinDistance
          || (
            candidateMinDistance === bestMinDistance
            && Number(candidatePlan.selectedSlotCount || 0) < Number(bestPlan.selectedSlotCount || Number.POSITIVE_INFINITY)
          )
        )
      )

    if (candidateIsBetter) {
      bestPlan = candidatePlan
    }
  }

  if (bestPlan) {
    const effectiveMinVisits = Math.max(1, Number(bestPlan.effectiveMinVisits || highestCandidateMin))
    const usedRelaxedFallback = effectiveMinVisits !== safeMinVisits
    const finalSlots = usedRelaxedFallback
      ? bestPlan.slots.map(slot => ({
          ...slot,
          strict_limits: false
        }))
      : bestPlan.slots
    const achievableMax = finalSlots.reduce((max, slot) => Math.max(max, Number(slot.max_size || 0)), effectiveMinVisits)
    const recommendedMaxVisits = Math.max(effectiveMinVisits, Math.min(safeMaxVisits, achievableMax || safeMaxVisits))

    let strictFallbackReasonCode = null
    let strictFallbackReason = null

    if (usedRelaxedFallback) {
      const strictVisits = Number(strictReferencePlan?.targetVisits || 0)
      if (strictVisits > 0) {
        strictFallbackReasonCode = 'strict_coverage_too_low'
        strictFallbackReason = `Avec la plage stricte ${safeMinVisits}-${safeMaxVisits}, le moteur ne pouvait couvrir qu'environ ${strictVisits} client(s) sur ${desiredVisitCount} pendant cette periode. Pour maximiser la couverture, le minimum a ete abaisse a ${effectiveMinVisits}.`
      } else {
        strictFallbackReasonCode = strictReferencePlan?.infeasibleReasonCode || bestPlan.infeasibleReasonCode || 'strict_constraints_unreachable'
        strictFallbackReason = strictReferencePlan?.infeasibleReason || bestPlan.infeasibleReason || `La plage stricte ${safeMinVisits}-${safeMaxVisits} n'etait pas exploitable sur cette periode.`
      }
    }

    return {
      ...bestPlan,
      slots: finalSlots,
      planningMode: usedRelaxedFallback ? 'relaxed' : 'strict',
      usedRelaxedFallback,
      requestedMinVisits: safeMinVisits,
      requestedMaxVisits: safeMaxVisits,
      effectiveMinVisits,
      effectiveMaxVisits: recommendedMaxVisits,
      strictFallbackReasonCode,
      strictFallbackReason,
      recommendedMinVisits: effectiveMinVisits,
      recommendedMaxVisits,
      infeasibleReasonCode: null,
      infeasibleReason: null
    }
  }

  return buildCoveragePlanFailure({
    availableSlots,
    eligibleSlotCount: Number(config.strictEligibleSlotCount || 0),
    strictEligibleCapacity: Number(config.strictEligibleCapacity || 0),
    bestHistoricalBlockCapacity,
    requestedMinVisits: safeMinVisits,
    requestedMaxVisits: safeMaxVisits,
    effectiveMinVisits: highestCandidateMin,
    effectiveMaxVisits: safeMaxVisits,
    planningMode: 'relaxed',
    usedRelaxedFallback: true,
    strictFallbackReasonCode: strictReferencePlan?.infeasibleReasonCode || null,
    strictFallbackReason: strictReferencePlan?.infeasibleReason || null,
    infeasibleReasonCode: 'closest_plan_unreachable',
    infeasibleReason: "Le moteur n'a pas trouve de plan approche exploitable avec les capacites historiques disponibles."
  })
}

function buildCoverageFirstSlotPlan(availableSlots, desiredVisitCount, config = {}) {
  const safeMinVisits = Math.max(1, Number(config.safeMinVisits || 1))
  const safeMaxVisits = Math.max(safeMinVisits, Number(config.safeMaxVisits || safeMinVisits))
  const bestHistoricalBlockCapacity = Number(config.bestHistoricalBlockCapacity || 0)
  const strictReferencePlan = config.strictReferencePlan || null
  const workingSlots = cloneCoverageSlots(availableSlots, safeMinVisits)
  const activeSlots = workingSlots.filter(slot => Number(slot.max_size || 0) > 0)
  const strictEligibleSlotCount = activeSlots.filter(slot => Number(slot.max_size || 0) >= safeMinVisits).length
  const strictEligibleCapacity = activeSlots
    .filter(slot => Number(slot.max_size || 0) >= safeMinVisits)
    .reduce((sum, slot) => sum + Number(slot.max_size || 0), 0)

  if (desiredVisitCount <= 0) {
    return buildCoveragePlanFailure({
      availableSlots: workingSlots,
      eligibleSlotCount: strictEligibleSlotCount,
      strictEligibleCapacity,
      bestHistoricalBlockCapacity,
      requestedMinVisits: safeMinVisits,
      requestedMaxVisits: safeMaxVisits,
      effectiveMinVisits: safeMinVisits,
      effectiveMaxVisits: safeMaxVisits,
      planningMode: 'coverage_first',
      usedRelaxedFallback: true,
      strictFallbackReasonCode: strictReferencePlan?.infeasibleReasonCode || null,
      strictFallbackReason: strictReferencePlan?.infeasibleReason || null,
      infeasibleReasonCode: 'no_relaxed_visits_to_assign',
      infeasibleReason: "La demande client est nulle apres application des capacites reelles."
    })
  }

  if (!activeSlots.length) {
    return buildCoveragePlanFailure({
      availableSlots: workingSlots,
      eligibleSlotCount: strictEligibleSlotCount,
      strictEligibleCapacity,
      bestHistoricalBlockCapacity,
      requestedMinVisits: safeMinVisits,
      requestedMaxVisits: safeMaxVisits,
      effectiveMinVisits: safeMinVisits,
      effectiveMaxVisits: safeMaxVisits,
      planningMode: 'coverage_first',
      usedRelaxedFallback: true,
      strictFallbackReasonCode: strictReferencePlan?.infeasibleReasonCode || null,
      strictFallbackReason: strictReferencePlan?.infeasibleReason || null,
      infeasibleReasonCode: 'no_positive_capacity_slots',
      infeasibleReason: "Aucune capacite historique positive n'a ete detectee pour generer un plan approche."
    })
  }

  const totalClientCapacity = activeSlots.reduce((sum, slot) => sum + Number(slot.max_size || 0), 0)
  const totalTruckCapacityUnits = activeSlots.reduce((sum, slot) => {
    const loadUnits = Number(slot.max_load_units || 0)
    return sum + (Number.isFinite(loadUnits) ? loadUnits : 0)
  }, 0)
  const targetVisits = Math.min(Math.max(0, Number(desiredVisitCount || 0)), totalClientCapacity)

  activeSlots.forEach(slot => {
    slot.target_size = 0
    slot.min_size = safeMinVisits
    slot.strict_limits = false
  })

  let remainingVisits = targetVisits
  let remainingSlots = activeSlots
    .slice()
    .sort((a, b) => Number(a.slot_order || 0) - Number(b.slot_order || 0))

  while (remainingVisits > 0 && remainingSlots.length > 0) {
    const idealShare = Math.max(1, Math.ceil(remainingVisits / remainingSlots.length))
    let distributedThisRound = 0

    remainingSlots.forEach(slot => {
      if (remainingVisits <= 0) return

      const slotCapacity = Math.max(0, Number(slot.max_size || 0))
      const slotRemainingCapacity = Math.max(0, slotCapacity - Number(slot.target_size || 0))
      if (slotRemainingCapacity <= 0) return

      const allocation = Math.min(slotRemainingCapacity, idealShare, remainingVisits)
      if (allocation <= 0) return

      slot.target_size += allocation
      remainingVisits -= allocation
      distributedThisRound += allocation
    })

    if (distributedThisRound <= 0) {
      break
    }

    remainingSlots = remainingSlots.filter(slot => Number(slot.target_size || 0) < Number(slot.max_size || 0))
  }

  const targetedSlots = activeSlots.filter(slot => Number(slot.target_size || 0) > 0)
  const actualTargetSizes = targetedSlots.map(slot => Number(slot.target_size || 0)).filter(value => value > 0)
  const effectiveMinVisits = actualTargetSizes.length ? Math.min(...actualTargetSizes) : 1
  const effectiveMaxVisits = actualTargetSizes.length ? Math.max(...actualTargetSizes) : safeMaxVisits
  const fullCoveragePossible = totalClientCapacity >= desiredVisitCount
  const requestedRangeSatisfied = targetedSlots.length > 0 && targetedSlots.every(slot => (
    Number(slot.target_size || 0) >= safeMinVisits &&
    Number(slot.target_size || 0) <= safeMaxVisits
  ))
  const capacityAverageNeeded = targetedSlots.length > 0
    ? Math.ceil(Math.max(1, Number(desiredVisitCount || 0)) / targetedSlots.length)
    : safeMaxVisits
  const usedRelaxedFallback = !fullCoveragePossible || !requestedRangeSatisfied

  let strictFallbackReasonCode = null
  let strictFallbackReason = null

  if (!fullCoveragePossible) {
    strictFallbackReasonCode = 'hard_capacity_limit'
    strictFallbackReason = `La capacite totale reelle sur cette periode est d'environ ${totalClientCapacity} client(s), donc les ${desiredVisitCount} client(s) actifs ne peuvent pas tous etre couverts sans depasser les limites reelles clients/camion.`
  } else if (capacityAverageNeeded > safeMaxVisits) {
    strictFallbackReasonCode = 'requested_max_too_low_for_full_coverage'
    strictFallbackReason = `Pour couvrir ${desiredVisitCount} client(s) sur ${targetedSlots.length} block(s), il faut en moyenne ${capacityAverageNeeded} client(s) par block. Le max saisi (${safeMaxVisits}) est donc trop bas pour une couverture complete sur cette periode.`
  } else if (effectiveMinVisits < safeMinVisits) {
    strictFallbackReasonCode = 'requested_min_too_high_for_real_slots'
    strictFallbackReason = `La couverture complete force certains block(s) a descendre sous le minimum saisi (${safeMinVisits}) pour pouvoir utiliser toute la periode disponible sans perdre de clients.`
  } else if (strictReferencePlan?.strictFallbackReason) {
    strictFallbackReasonCode = strictReferencePlan.strictFallbackReasonCode || null
    strictFallbackReason = strictReferencePlan.strictFallbackReason
  }

  return {
    slots: targetedSlots,
    totalClientCapacity,
    totalTruckCapacityUnits,
    totalAvailableSlots: workingSlots.length,
    eligibleSlotCount: strictEligibleSlotCount,
    strictEligibleCapacity,
    targetVisits,
    selectedSlotCount: targetedSlots.length,
    fullCoveragePossible,
    bestHistoricalBlockCapacity,
    planningMode: 'coverage_first',
    usedRelaxedFallback,
    requestedMinVisits: safeMinVisits,
    requestedMaxVisits: safeMaxVisits,
    effectiveMinVisits,
    effectiveMaxVisits,
    strictFallbackReasonCode,
    strictFallbackReason,
    recommendedMinVisits: Math.max(1, Math.min(safeMinVisits, effectiveMinVisits)),
    recommendedMaxVisits: Math.max(safeMaxVisits, Math.min(Math.max(effectiveMaxVisits, capacityAverageNeeded), Math.max(bestHistoricalBlockCapacity || 0, effectiveMaxVisits, capacityAverageNeeded))),
    infeasibleReasonCode: null,
    infeasibleReason: null
  }
}

function createBlockSlots(workingDays, commercials, totalVisits, minVisits, maxVisits, capacityProfiles = new Map(), options = {}) {
  const allowRelaxedFallback = Boolean(options.allowRelaxedFallback)
  const availableSlots = []
  const safeMinVisits = Math.max(1, Number(minVisits || 1))
  const safeMaxVisits = Math.max(safeMinVisits, Number(maxVisits || safeMinVisits))
  let slotOrder = 0

  workingDays.forEach(day => {
    commercials.forEach(commercial => {
      const commercialCode = String(commercial.value || '').trim()
      const capacity = resolveCommercialCapacityForDay(
        capacityProfiles.get(commercialCode) || null,
        day.dayIndex,
        safeMaxVisits
      )

      availableSlots.push({
        id: `${day.date}::${commercialCode}`,
        date: day.date,
        day_label: day.label,
        day_index: day.dayIndex,
        proposed_commercial: commercialCode,
        proposed_commercial_label: commercial.label,
        tournees: [],
        total_predicted_ca: 0,
        total_score: 0,
        total_reco_units: 0,
        uniqueClients: new Set(),
        target_size: 0,
        min_size: safeMinVisits,
        max_size: capacity.maxClients,
        requested_max_size: capacity.requestedMaxClients,
        historical_client_capacity: capacity.historicalClientCapacity,
        max_load_units: capacity.maxLoadUnits,
        client_capacity_source: capacity.clientSource,
        truck_capacity_source: capacity.truckSource,
        route_capacity_hint: capacity.routeCapacityHint,
        truck_bound_client_capacity: capacity.truckBoundClientCapacity,
        load_units_per_client: capacity.loadUnitsPerClient,
        strict_limits: true,
        slot_order: slotOrder++
      })
    })
  })

  const bestHistoricalBlockCapacity = availableSlots.reduce(
    (max, slot) => Math.max(max, Number(slot.max_size || 0)),
    0
  )
  const desiredVisitCount = Math.max(0, Number(totalVisits || 0))

  if (availableSlots.length === 0) {
    return buildCoveragePlanFailure({
      availableSlots,
      bestHistoricalBlockCapacity,
      requestedMinVisits: safeMinVisits,
      requestedMaxVisits: safeMaxVisits,
      infeasibleReasonCode: 'no_slots_available',
      infeasibleReason: "Aucun block disponible n'a ete construit sur la periode choisie."
    })
  }

  const strictPlan = buildStrictCoverageSlotPlan(
    availableSlots,
    desiredVisitCount,
    safeMinVisits,
    safeMaxVisits,
    {
      bestHistoricalBlockCapacity,
      requestedMinVisits: safeMinVisits,
      requestedMaxVisits: safeMaxVisits
    }
  )

  if (!allowRelaxedFallback) {
    return strictPlan
  }

  const bestCoveragePlan = buildCoverageFirstSlotPlan(availableSlots, desiredVisitCount, {
    safeMinVisits,
    safeMaxVisits,
    bestHistoricalBlockCapacity,
    strictEligibleSlotCount: Number(strictPlan.eligibleSlotCount || 0),
    strictEligibleCapacity: Number(strictPlan.strictEligibleCapacity || 0),
    strictReferencePlan: strictPlan
  })

  if (bestCoveragePlan.slots.length && Number(bestCoveragePlan.targetVisits || 0) > 0) {
    return bestCoveragePlan
  }

  return strictPlan
}

function resolveSlotClientLimit(slot, options = {}) {
  const useCapacityLimit = Boolean(options.useCapacityLimit)
  const preferredLimit = useCapacityLimit
    ? Number(slot.max_size || slot.target_size || 0)
    : Number(slot.target_size || slot.max_size || 0)
  return Math.max(0, preferredLimit)
}

function resolveCoveragePlanningUnits(slot, entry, slotSignal = null) {
  const plannedUnits = Number(
    entry?.planned_load_units_per_client ||
    entry?.ia_qte_reco ||
    entry?.qte_reco ||
    0
  )
  const historicalUnits = Number(slot?.load_units_per_client || 0)
  const entryHistoricalUnits = Number(entry?.historical_load_units_per_client || 0)
  const effectiveHistoricalUnits = plannedUnits > 0
    ? plannedUnits
    : (entryHistoricalUnits > 0
        ? entryHistoricalUnits
        : (historicalUnits > 0 ? historicalUnits : 0))

  if (effectiveHistoricalUnits > 0) {
    return Math.max(1, Math.ceil(effectiveHistoricalUnits))
  }

  return 1
}

function buildAssignedCoverageClientRow(entry, slot, scoringContext = {}) {
  const slotSignal = entry.slot_predictions?.[slot.id] || null
  const assignedPredictedCa = roundScore(Number(slotSignal?.weighted_predicted_ca || entry.predicted_ca || 0))
  const assignedIaQteReco = Math.max(1, Math.round(Number(slotSignal?.weighted_qte || entry.ia_qte_reco || entry.qte_reco || 1)))
  const assignedQteReco = resolveCoveragePlanningUnits(slot, entry, slotSignal)
  const assignedProducts = slotSignal?.details && typeof slotSignal.details === 'object'
    ? Object.entries(slotSignal.details)
        .map(([nom, quantite]) => ({ nom, quantite }))
        .sort((a, b) => Number(b.quantite || 0) - Number(a.quantite || 0))
    : entry.produits
  const assignedScoreIa = slotSignal
    ? computeCoveragePriorityScore({
        predictedCa: assignedPredictedCa,
        maxPredictedCa: scoringContext.maxPredictedCa,
        probability: slotSignal.probability ?? entry.probability,
        habitScore: slotSignal.habit_score ?? entry.habit_score,
        recencyScore: slotSignal.recency_score ?? entry.recency_score,
        distanceKm: entry.distance_km,
        maxDistanceKm: scoringContext.maxDistanceKm,
        daysSinceLastVisit: entry.days_since_last_visit,
        periodDays: scoringContext.periodDays,
        repetitionIndex: entry.repetition_index
      })
    : entry.score_ia

  return {
    nbr_client: entry.nbr_client,
    canonical_client_key: entry.canonical_client_key,
    chiffre_brut: assignedPredictedCa,
    chiffre: `${Number(assignedPredictedCa || 0).toFixed(1)} TND`,
    score_ia: assignedScoreIa,
    qte_reco: assignedQteReco,
    ia_qte_reco: assignedIaQteReco,
    vente_reelle: 0,
    details: {
      agro: Math.max(0, Math.round(assignedQteReco * 0.45)),
      chips: Math.max(0, Math.round(assignedQteReco * 0.35)),
      bur: Math.max(0, Math.round(assignedQteReco * 0.20))
    },
    produits: assignedProducts,
    prob_achat: Number(slotSignal?.probability ?? entry.probability),
    habit_score: Number(slotSignal?.habit_score ?? entry.habit_score),
    recency_score: Number(slotSignal?.recency_score ?? entry.recency_score),
    commercial_affinity_score: Number(slotSignal?.assignment_prob || entry.commercial_affinity_score || 0),
    distance_km: entry.distance_km,
    date_jour: slot.date,
    commercia_zone: entry.commercia_zone,
    region: entry.region,
    recouvrement: 0,
    nom: entry.nom,
    adresse: entry.adresse,
    latitude: entry.latitude,
    longitude: entry.longitude,
    repetition_index: entry.repetition_index,
    zone_comm: entry.commercia_zone
  }
}

function applyCoverageVisitToSlot(slot, entry, scoringContext = {}) {
  const clientRow = buildAssignedCoverageClientRow(entry, slot, scoringContext)
  slot.tournees.push(clientRow)
  slot.uniqueClients.add(entry.canonical_client_key)
  slot.total_predicted_ca += Number(clientRow.chiffre_brut || 0)
  slot.total_score += Number(clientRow.score_ia || 0)
  slot.total_reco_units += Number(clientRow.qte_reco || 0)
  return clientRow
}

function removeCoverageVisitFromSlot(slot, clientRow) {
  const rowIndex = slot.tournees.findIndex(row => row === clientRow || row.canonical_client_key === clientRow.canonical_client_key)
  if (rowIndex >= 0) {
    slot.tournees.splice(rowIndex, 1)
  }
  slot.uniqueClients.delete(clientRow.canonical_client_key)
  slot.total_predicted_ca = Math.max(0, Number(slot.total_predicted_ca || 0) - Number(clientRow.chiffre_brut || 0))
  slot.total_score = Math.max(0, Number(slot.total_score || 0) - Number(clientRow.score_ia || 0))
  slot.total_reco_units = Math.max(0, Number(slot.total_reco_units || 0) - Number(clientRow.qte_reco || 0))
}

function canPlaceCoverageVisitInSlot(slot, visit, options = {}) {
  if (!slot || !visit) return false

  const slotLimit = resolveSlotClientLimit(slot, options)
  if (slot.uniqueClients.has(visit.canonical_client_key)) return false
  if (slot.tournees.length >= slotLimit) return false

  const slotSignal = visit.slot_predictions?.[slot.id] || null
  const projectedUnits = resolveCoveragePlanningUnits(slot, visit, slotSignal)
  if (Number.isFinite(Number(slot.max_load_units)) && Number(slot.max_load_units) > 0) {
    const nextLoad = Number(slot.total_reco_units || 0) + projectedUnits
    if (nextLoad > Number(slot.max_load_units)) {
      return false
    }
  }

  return true
}

function tryRepairCoverageVisitByRebalancing(slots, visitEntry, visitEntryByKey, scoringContext = {}, cursorRef = { current: 0 }, diagnostics = null, options = {}) {
  const candidateSlots = Array.isArray(slots)
    ? slots.slice().sort((a, b) => Number(a.slot_order || 0) - Number(b.slot_order || 0))
    : []

  for (const targetSlot of candidateSlots) {
    if (!targetSlot || targetSlot.uniqueClients.has(visitEntry.canonical_client_key)) {
      continue
    }

    const targetSlotSignal = visitEntry.slot_predictions?.[targetSlot.id] || null
    const projectedUnits = resolveCoveragePlanningUnits(targetSlot, visitEntry, targetSlotSignal)
    const donorRows = targetSlot.tournees
      .slice()
      .sort((a, b) => (
        Number(b.qte_reco || 0) - Number(a.qte_reco || 0)
      ) || (
        Number(a.score_ia || 0) - Number(b.score_ia || 0)
      ))

    for (const donorRow of donorRows) {
      const donorEntry = visitEntryByKey.get(String(donorRow.canonical_client_key || '').trim())
      if (!donorEntry) continue

      const alternativeSlots = candidateSlots.filter(slot => slot.id !== targetSlot.id)
      const recipientSlot = pickBestSlotForVisit(
        alternativeSlots,
        donorEntry,
        cursorRef,
        diagnostics,
        { useCapacityLimit: true, dailyCaTarget: Number(options.dailyCaTarget || 0) }
      )

      if (!recipientSlot) {
        continue
      }

      const slotLimit = resolveSlotClientLimit(targetSlot, { useCapacityLimit: true })
      const nextClientCount = Math.max(0, targetSlot.tournees.length - 1) + 1
      if (nextClientCount > slotLimit) {
        continue
      }

      if (Number.isFinite(Number(targetSlot.max_load_units)) && Number(targetSlot.max_load_units) > 0) {
        const nextLoad = Math.max(0, Number(targetSlot.total_reco_units || 0) - Number(donorRow.qte_reco || 0)) + projectedUnits
        if (nextLoad > Number(targetSlot.max_load_units)) {
          continue
        }
      }

      removeCoverageVisitFromSlot(targetSlot, donorRow)
      applyCoverageVisitToSlot(recipientSlot, donorEntry, scoringContext)
      recipientSlot.target_size = Math.max(Number(recipientSlot.target_size || 0), recipientSlot.tournees.length)
      applyCoverageVisitToSlot(targetSlot, visitEntry, scoringContext)
      targetSlot.target_size = Math.max(Number(targetSlot.target_size || 0), targetSlot.tournees.length)

      return {
        repaired: true,
        targetSlotId: targetSlot.id,
        recipientSlotId: recipientSlot.id,
        movedClientKey: donorEntry.canonical_client_key
      }
    }
  }

  return {
    repaired: false,
    targetSlotId: null,
    recipientSlotId: null,
    movedClientKey: null
  }
}

function repairUnassignedCoverageVisits(slots, unassignedClientKeys, visitEntryByKey, scoringContext = {}, options = {}) {
  const allSlots = Array.isArray(slots)
    ? slots.slice().sort((a, b) => Number(a.slot_order || 0) - Number(b.slot_order || 0))
    : []
  const remainingClientKeys = Array.isArray(unassignedClientKeys) ? unassignedClientKeys : []
  const diagnostics = { clientCapacityBlocks: 0, truckCapacityBlocks: 0 }
  const cursorRef = { current: 0 }
  const repairedAssignments = []
  const stillUnassignedKeys = []
  let rebalancedRepairs = 0

  const rankedEntries = remainingClientKeys
    .map(clientKey => visitEntryByKey.get(String(clientKey || '').trim()) || null)
    .filter(Boolean)
    .sort((a, b) => {
      if (Number(Boolean(b.is_critical_coverage)) !== Number(Boolean(a.is_critical_coverage))) {
        return Number(Boolean(b.is_critical_coverage)) - Number(Boolean(a.is_critical_coverage))
      }
      if (Number(b.coverage_gap_days || 0) !== Number(a.coverage_gap_days || 0)) {
        return Number(b.coverage_gap_days || 0) - Number(a.coverage_gap_days || 0)
      }
      if (Number(b.score_ia || 0) !== Number(a.score_ia || 0)) {
        return Number(b.score_ia || 0) - Number(a.score_ia || 0)
      }
      return Number(b.predicted_ca || 0) - Number(a.predicted_ca || 0)
    })

  rankedEntries.forEach(entry => {
    const slotPredictionMap = entry.slot_predictions && typeof entry.slot_predictions === 'object'
      ? entry.slot_predictions
      : {}
    const preferredSlots = Object.keys(slotPredictionMap).length
      ? allSlots.filter(slot => Boolean(slotPredictionMap[slot.id]))
      : allSlots

    const recipientSlot = pickBestSlotForVisit(
      preferredSlots.length ? preferredSlots : allSlots,
      entry,
      cursorRef,
      diagnostics,
      { useCapacityLimit: true, dailyCaTarget: Number(options.dailyCaTarget || 0) }
    )

    if (!recipientSlot) {
      const rebalanceResult = tryRepairCoverageVisitByRebalancing(
        preferredSlots.length ? preferredSlots : allSlots,
        entry,
        visitEntryByKey,
        scoringContext,
        cursorRef,
        diagnostics,
        { dailyCaTarget: Number(options.dailyCaTarget || 0) }
      )

      if (!rebalanceResult.repaired) {
        stillUnassignedKeys.push(entry.canonical_client_key)
        return
      }

      rebalancedRepairs += 1
      repairedAssignments.push({
        slot_id: rebalanceResult.targetSlotId,
        client_key: entry.canonical_client_key
      })
      return
    }

    applyCoverageVisitToSlot(recipientSlot, entry, scoringContext)
    recipientSlot.target_size = Math.max(Number(recipientSlot.target_size || 0), recipientSlot.tournees.length)
    repairedAssignments.push({
      slot_id: recipientSlot.id,
      client_key: entry.canonical_client_key
    })
  })

  return {
    repairedVisits: repairedAssignments.length,
    rebalancedRepairs,
    repairedAssignments,
    remainingUnassignedKeys: stillUnassignedKeys,
    diagnostics
  }
}

function compactUnderfilledCoverageSlots(slots, visitEntryByKey, scoringContext = {}, options = {}) {
  if (options.coverageFirst) {
    return {
      movedVisits: 0,
      deferredVisits: 0,
      dissolvedSlots: 0,
      diagnostics: { clientCapacityBlocks: 0, truckCapacityBlocks: 0 }
    }
  }

  const dailyCaTarget = Math.max(0, Number(options.dailyCaTarget || 0))
  const candidates = (Array.isArray(slots) ? slots : [])
    .filter(slot => slot.tournees.length > 0)
    .slice()
    .sort((a, b) => {
      const minA = Math.max(1, Number(a.min_size || 1))
      const minB = Math.max(1, Number(b.min_size || 1))
      const underfilledA = Number(a.tournees.length || 0) < minA ? 1 : 0
      const underfilledB = Number(b.tournees.length || 0) < minB ? 1 : 0
      if (underfilledB !== underfilledA) return underfilledB - underfilledA

      const caMissA = dailyCaTarget > 0 ? Math.max(0, dailyCaTarget - Number(a.total_predicted_ca || 0)) : 0
      const caMissB = dailyCaTarget > 0 ? Math.max(0, dailyCaTarget - Number(b.total_predicted_ca || 0)) : 0
      if (caMissB !== caMissA) return caMissB - caMissA

      return Number(a.tournees.length || 0) - Number(b.tournees.length || 0)
    })

  if (!candidates.length) {
    return {
      movedVisits: 0,
      deferredVisits: 0,
      dissolvedSlots: 0
    }
  }

  const cursorRef = { current: 0 }
  const diagnostics = { clientCapacityBlocks: 0, truckCapacityBlocks: 0 }
  let movedVisits = 0
  let deferredVisits = 0
  let dissolvedSlots = 0

  for (const donorSlot of candidates) {
    const minimumSize = Math.max(1, Number(donorSlot.min_size || 1))
    const underfilled = donorSlot.tournees.length < minimumSize
    const belowDailyCa = dailyCaTarget > 0 && Number(donorSlot.total_predicted_ca || 0) < dailyCaTarget

    if (donorSlot.tournees.length === 0 || (!underfilled && !belowDailyCa)) {
      continue
    }

    const donorVisits = donorSlot.tournees
      .slice()
      .sort((a, b) => {
        if (Number(a.qte_reco || 0) !== Number(b.qte_reco || 0)) {
          return Number(a.qte_reco || 0) - Number(b.qte_reco || 0)
        }
        return Number(a.score_ia || 0) - Number(b.score_ia || 0)
      })

    for (const clientRow of donorVisits) {
      if (!donorSlot.tournees.some(row => row.canonical_client_key === clientRow.canonical_client_key)) {
        continue
      }

      const visitEntry = visitEntryByKey.get(clientRow.canonical_client_key) || null
      if (!visitEntry) {
        continue
      }

      const recipientSlots = slots.filter(slot => (
        slot.id !== donorSlot.id &&
        slot.tournees.length > 0
      ))

      const recipientSlot = pickBestSlotForVisit(
        recipientSlots,
        visitEntry,
        cursorRef,
        diagnostics,
        { useCapacityLimit: true, dailyCaTarget }
      )

      if (!recipientSlot) {
        continue
      }

      removeCoverageVisitFromSlot(donorSlot, clientRow)
      applyCoverageVisitToSlot(recipientSlot, visitEntry, scoringContext)
      movedVisits += 1
    }

    const donorStillUnderfilled = donorSlot.tournees.length > 0 && donorSlot.tournees.length < minimumSize
    const donorStillBelowDailyCa = donorSlot.tournees.length > 0 && dailyCaTarget > 0 && Number(donorSlot.total_predicted_ca || 0) < dailyCaTarget

    if (donorStillUnderfilled || donorStillBelowDailyCa) {
      deferredVisits += donorSlot.tournees.length
      donorSlot.tournees = []
      donorSlot.uniqueClients.clear()
      donorSlot.total_predicted_ca = 0
      donorSlot.total_score = 0
      donorSlot.total_reco_units = 0
      dissolvedSlots += 1
    } else if (donorSlot.tournees.length === 0) {
      dissolvedSlots += 1
    }
  }

  return {
    movedVisits,
    deferredVisits,
    dissolvedSlots,
    diagnostics
  }
}

function pickBestSlotForVisit(slots, visit, cursorRef, diagnostics = null, options = {}) {
  if (!slots.length) return null

  const totalSlots = slots.length
  const preferredCommercial = String(visit.proposed_commercial || '').trim()
  const preferredSlotId = String(visit.recommended_slot_id || '').trim()
  const clientKey = visit.canonical_client_key
  const dailyCaTarget = Math.max(0, Number(options.dailyCaTarget || 0))

  const scoreSlot = (slot, index) => {
    const slotSignal = visit.slot_predictions?.[slot.id] || null
    const mlAffinity = clamp(Number(slotSignal?.assignment_prob || 0), 0, 100)
    const mlPredictedCa = Math.max(0, Number(slotSignal?.weighted_predicted_ca || slotSignal?.predicted_ca || 0))
    const projectedUnits = resolveCoveragePlanningUnits(slot, visit, slotSignal)
    const sameCommercial = preferredCommercial && slot.proposed_commercial === preferredCommercial ? 6 : 0
    const recommendedSlotBonus = preferredSlotId && slot.id === preferredSlotId ? 12 : 0
    const slotLimit = resolveSlotClientLimit(slot, options)
    const remainingCapacity = Math.max(0, slotLimit - slot.tournees.length)
    const remainingTruckUnits = Number.isFinite(Number(slot.max_load_units))
      ? Math.max(0, Number(slot.max_load_units) - Number(slot.total_reco_units || 0))
      : projectedUnits
    const truckRoomBonus = Math.min(remainingTruckUnits, projectedUnits * 2) * 0.02
    const loadPenalty = slot.tournees.length * 2
    const cursorBonus = ((index - cursorRef.current + totalSlots) % totalSlots) === 0 ? 4 : 0
    const consolidationBonus = Boolean(options.useCapacityLimit)
      ? slot.tournees.length * 0.75
      : 0
    const currentCa = Number(slot.total_predicted_ca || 0)
    const caGap = dailyCaTarget > 0 ? Math.max(0, dailyCaTarget - currentCa) : 0
    const caTargetBonus = dailyCaTarget > 0 && caGap > 0
      ? Math.min(caGap, mlPredictedCa) * 0.03
      : 0
    const criticalCoverageBonus = visit.is_critical_coverage ? 22 : 0
    const softTarget = Math.max(0, Number(slot.target_size || 0))
    const softTargetGap = softTarget > 0 ? Math.max(0, softTarget - slot.tournees.length) : 0
    const softTargetBonus = softTarget > 0
      ? (softTargetGap > 0 ? softTargetGap * 2.25 : Math.max(-8, (softTarget - slot.tournees.length) * 1.25))
      : 0
    return (mlAffinity * 0.45) + (mlPredictedCa * 0.02) + sameCommercial + recommendedSlotBonus + (remainingCapacity * 3) + truckRoomBonus - loadPenalty + cursorBonus + consolidationBonus + caTargetBonus + criticalCoverageBonus + softTargetBonus
  }

  let bestIndex = -1
  let bestScore = Number.NEGATIVE_INFINITY
  let blockedByClientCapacity = 0
  let blockedByTruckCapacity = 0

  for (let i = 0; i < totalSlots; i += 1) {
    const index = (cursorRef.current + i) % totalSlots
    const slot = slots[index]
    const slotLimit = resolveSlotClientLimit(slot, options)
    if (slot.uniqueClients.has(clientKey)) continue
    if (slot.tournees.length >= slotLimit) {
      blockedByClientCapacity += 1
      continue
    }

    const slotSignal = visit.slot_predictions?.[slot.id] || null
    const projectedUnits = resolveCoveragePlanningUnits(slot, visit, slotSignal)
    if (Number.isFinite(Number(slot.max_load_units)) && Number(slot.max_load_units) > 0) {
      const nextLoad = Number(slot.total_reco_units || 0) + projectedUnits
      if (nextLoad > Number(slot.max_load_units)) {
        blockedByTruckCapacity += 1
        continue
      }
    }

    const currentScore = scoreSlot(slot, index)
    if (currentScore > bestScore) {
      bestScore = currentScore
      bestIndex = index
    }
  }

  if (bestIndex < 0) {
    if (diagnostics) {
      diagnostics.clientCapacityBlocks += blockedByClientCapacity > 0 ? 1 : 0
      diagnostics.truckCapacityBlocks += blockedByTruckCapacity > 0 ? 1 : 0
    }
    return null
  }

  cursorRef.current = (bestIndex + 1) % totalSlots
  return slots[bestIndex]
}

function finalizeCoverageBlock(slot, depotOrigin) {
  const tournees = slot.tournees
    .sort((a, b) => (b.score_ia - a.score_ia) || (b.chiffre_brut - a.chiffre_brut))
    .map((row, index) => ({
      ...row,
      date_jour: slot.date,
      jour_label: slot.day_label,
      ordre_theorique: index + 1
    }))

  const produitsTotaux = {}
  tournees.forEach(row => {
    if (row.produits && row.produits.length > 0) {
      row.produits.forEach(produit => {
        const nom = String(produit.nom || '').trim()
        if (!nom) return
        if (!produitsTotaux[nom]) {
          produitsTotaux[nom] = 0
        }
        produitsTotaux[nom] += Number(produit.quantite || 0)
      })
    }
  })

  const detailsProduits = Object.entries(produitsTotaux)
    .map(([nom, quantite]) => ({ nom, quantite: roundScore(quantite) }))
    .sort((a, b) => b.quantite - a.quantite)

  const chargeTotale = {
    agro: tournees.reduce((sum, row) => sum + Number(row.details?.agro || 0), 0),
    chips: tournees.reduce((sum, row) => sum + Number(row.details?.chips || 0), 0),
    bureautique: tournees.reduce((sum, row) => sum + Number(row.details?.bur || 0), 0),
    detailsProduits
  }

  const itineraire = tournees.map((row, index) => `${index + 1}. ${row.nom} (${row.nbr_client}) - ${row.adresse || 'Adresse non specifiee'}`)
  const itineraire_geo = tournees.map((row, index) => ({
    step: index + 1,
    client_code: row.nbr_client,
    nom: row.nom,
    adresse: row.adresse || 'Adresse non specifiee',
    latitude: row.latitude != null ? Number(row.latitude) : null,
    longitude: row.longitude != null ? Number(row.longitude) : null,
    score_ia: row.score_ia,
    qte_reco: row.qte_reco
  }))

  return {
    id: slot.id,
    date: slot.date,
    day_label: slot.day_label,
    proposed_commercial: slot.proposed_commercial,
    proposed_commercial_label: slot.proposed_commercial_label,
    prediction_run_code: String(slot.prediction_run_code || '').trim() || null,
    clients_count: tournees.length,
    predicted_ca: roundScore(slot.total_predicted_ca),
    average_score: tournees.length ? roundScore(slot.total_score / tournees.length) : 0,
    capacity: {
      planned_clients: tournees.length,
      target_clients: Number(slot.target_size || 0),
      min_clients: Number(slot.min_size || 0),
      max_clients: Number(slot.max_size || slot.target_size || 0),
      historical_max_clients: Number(slot.historical_client_capacity || 0),
      strict_limits: Boolean(slot.strict_limits),
      planned_truck_units: roundScore(Number(slot.total_reco_units || 0)),
      max_truck_units: Number.isFinite(Number(slot.max_load_units)) ? roundScore(Number(slot.max_load_units)) : null,
      client_capacity_source: slot.client_capacity_source,
      truck_capacity_source: slot.truck_capacity_source,
      route_capacity_hint: slot.route_capacity_hint,
      truck_bound_client_capacity: Number(slot.truck_bound_client_capacity || 0) || null,
      load_units_per_client: Number(slot.load_units_per_client || 0) || null,
      planned_route_minutes: Number.isFinite(Number(slot.planned_route_minutes)) ? roundScore(Number(slot.planned_route_minutes)) : null,
      estimated_route_minutes: Number.isFinite(Number(slot.estimated_route_minutes)) ? roundScore(Number(slot.estimated_route_minutes)) : null,
      max_route_minutes: Number.isFinite(Number(slot.max_route_minutes)) && Number(slot.max_route_minutes) > 0 ? roundScore(Number(slot.max_route_minutes)) : null,
      route_duration_overflow: Number.isFinite(Number(slot.route_duration_overflow)) ? roundScore(Number(slot.route_duration_overflow)) : 0
    },
    detail: {
      tournees,
      total: tournees.length,
      jourSelectionne: slot.date,
      chargeTotale,
      itineraire,
      itineraire_geo,
      depot_origin: depotOrigin
    }
  }
}

function formatRetrainComparison(candidate = {}) {
  const current = candidate?.current_model || {}
  const next = candidate?.candidate_model || {}
  const format = (value, digits) => (Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : 'n/a')
  const lines = [
    ['AUC achat', current.purchase_probability?.auc, next.purchase_probability?.auc, 3],
    ['MAE CA', current.ca_if_buy?.mae, next.ca_if_buy?.mae, 1],
    ['MAE quantite', current.quantity_if_buy?.mae, next.quantity_if_buy?.mae, 1]
  ]
  return lines
    .map(([label, before, after, digits]) => `${label} : ${format(before, digits)} -> ${format(after, digits)}`)
    .join(' | ')
}

// Le bouton "Forcer un reentrainement IA" passe par la meme porte que l'apprentissage
// automatique : train_auto.py produit un candidat, promu SEULEMENT s'il bat la production
// sur les ventes recentes. Jamais d'ecriture directe des .pkl de production.
async function runManualTraining(res) {
  try {
    const result = await startFullModelRetrain({
      queryAsync,
      baseDir: __dirname,
      trigger: 'manual',
      ...buildPredictionServiceHooks()
    })
    const comparison = result.candidate ? formatRetrainComparison(result.candidate) : null
    const message = comparison ? `${result.message}\n${comparison}` : result.message
    console.log(`Reentrainement manuel IA : ${result.status}. ${message || ''}`)

    if (result.status === 'failed') {
      if (result.error) console.error(result.error)
      return res.status(500).json({
        status: 'error',
        outcome: result.status,
        message: result.message || "Le reentrainement manuel a echoue. L'application continue d'utiliser le dernier modele valide.",
        error: result.error || null
      })
    }

    return res.json({
      status: 'success',
      outcome: result.status,
      message,
      comparison,
      evaluation: result.evaluation || null
    })
  } catch (error) {
    console.error(`Erreur reentrainement manuel IA : ${error.message}`)
    return res.status(500).json({
      status: 'error',
      message: "Le reentrainement manuel a echoue. L'application continue d'utiliser le dernier modele valide."
    })
  }
}

app.post('/api/train-ia', requireManager, (req, res) => {
  console.log("Lancement d'un reentrainement manuel IA...")
  runManualTraining(res)
})

app.post('/api/ia/prediction-feedback/reconcile', async (req, res) => {
  const payload = req.body || {}
  const runCode = String(payload.run_code || payload.prediction_run_code || req.query.run_code || '').trim() || null
  const feedbackDate = String(payload.feedback_date || req.query.feedback_date || '').trim() || null
  const dateFrom = String(payload.date_from || req.query.date_from || '').trim() || null
  const dateTo = String(payload.date_to || req.query.date_to || '').trim() || null
  const rawOnlyPending = payload.only_pending ?? req.query.only_pending
  const onlyPending = rawOnlyPending == null
    ? true
    : !['0', 'false', 'non', 'no'].includes(String(rawOnlyPending).trim().toLowerCase())

  try {
    const result = await reconcilePredictionFeedbackActualSales({
      runCode,
      feedbackDate,
      dateFrom,
      dateTo,
      onlyPending,
      logPrefix: 'PREDICTION_RECONCILE_API'
    })

    return res.json({
      status: 'success',
      message: result.skipped
        ? 'Aucune ligne feedback eligible a reconcilier pour le moment.'
        : `${result.checkedRows} ligne(s) feedback ont ete rapprochees avec les ventes reelles.`,
      filters: {
        run_code: runCode,
        feedback_date: feedbackDate,
        date_from: dateFrom,
        date_to: dateTo,
        only_pending: onlyPending
      },
      ...result
    })
  } catch (error) {
    console.error('[PREDICTION_RECONCILE_API] Erreur reconciliation feedback:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Impossible de rapprocher les feedbacks IA avec les ventes reelles.'
    })
  }
})

const planDraftService = createPlanDraftService(queryAsync, { withTransaction })
const { createSalesDraftEditingService } = require('./sales_draft_editing_service')
const salesDraftEditingService = createSalesDraftEditingService({
  query: queryAsync, withTransaction, draftService: planDraftService,
  fetchCommercialOptions: () => fetchCommercialOptions({ fresh: true }),
  loadConstraints: (params, connection) => loadCoverageConstraints(params, {
    queryAsync: (sql, values) => queryAsync(sql, values, connection), database: DB_CONFIG.database
  }),
  buildLoadingPrediction: nextBestVisitService.__testables.buildLoadingPredictionForBlock,
  ensureValidationTables: async () => {
    await ensureCoverageSupportTables()
    await ensureValidatedTourneeIdentityColumns()
  },
  validateBlock: (body, connection) => validateNextBestVisitBlockPlan(body, {
    queryAsync: (sql, params, tx) => queryAsync(sql, params, tx || connection),
    withTransaction: operation => operation(connection),
    ensureCoverageSupportTables: async () => {},
    ensureValidatedTourneeIdentityColumns: async () => {},
    fetchCommercialOptions: () => fetchCommercialOptions({ fresh: true })
  })
})

app.post('/api/tournees/drafts/:draftCode/reassign', requireManager, async (req, res) => {
  try {
    return res.json(await salesDraftEditingService.reassign(req.params.draftCode, req.body || {}, req.user.code))
  } catch (error) {
    return res.status(error.statusCode || 500).json({ status: 'error', message: error.message })
  }
})

app.get('/api/tournees/history/sales', async (req, res) => {
  try {
    const result = await historicalSalesReport(queryAsync, {
      date: req.query.date, dateFrom: req.query.date_from, dateTo: req.query.date_to,
      commercialCode: req.query.commercial_code
    })
    return res.json(result)
  } catch (error) {
    return res.status(error.statusCode || 500).json({ status: 'error', message: error.message })
  }
})

app.get('/api/tournees/drafts', async (req, res) => {
  try {
    const result = await planDraftService.list({
      mode: req.query.mode, date: req.query.date, dateFrom: req.query.date_from,
      dateTo: req.query.date_to, commercialCode: req.query.commercial_code, tourneeCode: req.query.tournee_code
    }, req.query)
    return res.json({ status: 'success', ...result })
  } catch (error) {
    return res.status(error.statusCode || 500).json({ status: 'error', message: error.message })
  }
})

app.get('/api/tournees/drafts/:draftCode', async (req, res) => {
  try {
    const draft = await planDraftService.detail(req.params.draftCode)
    return res.json({ status: 'success', draft })
  } catch (error) {
    return res.status(error.statusCode || 500).json({ status: 'error', message: error.message })
  }
})

app.get('/api/tournees/options', async (req, res) => {
  try {
    const [routeRows, commerciaux, activeClientRows, commercialRouteRows, produitRows] = await Promise.all([
      queryAsync(`
        SELECT DISTINCT TRIM(routing_code) AS route
        FROM clients
        WHERE deleted_at IS NULL
          AND isactif = '1'
          AND routing_code IS NOT NULL
          AND TRIM(routing_code) != ''
        ORDER BY route
      `),
      fetchCommercialOptions(),
      queryAsync(`
        SELECT COUNT(DISTINCT id) AS active_clients_count
        FROM clients
        WHERE deleted_at IS NULL
          AND isactif = '1'
      `),
      // Repartition ROUTE x COMMERCIAL reelle (nombre de clients actifs par couple) : sert
      // a proposer/auto-selectionner la route qui correspond vraiment au commercial choisi,
      // au lieu de laisser un couple route/commercial incompatible renvoyer silencieusement
      // une liste vide (les deux filtres sont combines en ET cote /api/tournees/plan).
      queryAsync(`
        SELECT TRIM(user_code) AS commercial_code, TRIM(routing_code) AS route, COUNT(*) AS clients_count
        FROM clients
        WHERE deleted_at IS NULL
          AND isactif = '1'
          AND routing_code IS NOT NULL AND TRIM(routing_code) != ''
          AND user_code IS NOT NULL AND TRIM(user_code) != ''
        GROUP BY TRIM(user_code), TRIM(routing_code)
        ORDER BY commercial_code ASC, clients_count DESC
      `),
      // Catalogue produits actifs : alimente le select "Produit" du panier reellement
      // achete (le commercial choisit dans la liste au lieu de retaper le nom a la main ;
      // "Autre / nouveau produit" reste possible en saisie libre cote front).
      queryAsync(`
        SELECT code, libelle
        FROM produits
        WHERE actif = 1
        ORDER BY libelle ASC
      `)
    ])

    const commercialRoutes = {}
    for (const row of (commercialRouteRows || [])) {
      const commercialCode = String(row?.commercial_code || '').trim()
      const route = String(row?.route || '').trim()
      const count = Number(row?.clients_count || 0)
      if (!commercialCode || !route) continue
      if (!commercialRoutes[commercialCode]) commercialRoutes[commercialCode] = []
      commercialRoutes[commercialCode].push({ value: route, label: `Route ${route}`, clients_count: count })
    }
    // Deja trie par clients_count DESC via la requete SQL : le premier de chaque liste est
    // la route dominante (= route reelle) du commercial.
    const defaultRouteByCommercial = {}
    for (const [commercialCode, routes] of Object.entries(commercialRoutes)) {
      if (routes[0]) defaultRouteByCommercial[commercialCode] = routes[0].value
    }

    res.json({
      routes: (routeRows || []).map(row => {
        const route = String(row?.route || '').trim()
        return {
          value: route,
          label: `Route ${route}`
        }
      }).filter(option => option.value),
      commerciaux,
      // Pour chaque commercial : les routes ou il a reellement des clients actifs, triees
      // par nombre de clients desc. `default_route_by_commercial[code]` = la route dominante.
      commercial_routes: commercialRoutes,
      default_route_by_commercial: defaultRouteByCommercial,
      active_clients_count: Number(activeClientRows?.[0]?.active_clients_count || 0),
      produits: (produitRows || []).map(row => ({
        code: String(row?.code || '').trim(),
        label: String(row?.libelle || '').trim() || String(row?.code || '').trim()
      })).filter(option => option.code),
      coverage_defaults: {
        coverage_window_days: DEFAULT_COVERAGE_WINDOW_DAYS,
        daily_max_mode: DEFAULT_DAILY_MAX_MODE
      },
      next_best_visit_defaults: {
        objective_mode: 'balanced',
        respect_availability: 'flexible',
        minimum_confidence: 0,
        daily_max_mode: DEFAULT_DAILY_MAX_MODE
      }
    })
  } catch (error) {
    console.error('Erreur SQL options tournees:', error.message)
    res.status(500).json({ error: 'Erreur SQL options tournees' })
  }
})

app.post('/api/tournees/coverage-plan/validate', requireManager, async (req, res) => {
  return handleCoveragePlanValidationRoute(req, res)
})

// Consultation des tournees de recouvrement validees (apres validation d'une tournee de
// recouvrement, le commercial peut la retrouver plus tard).
app.get('/api/tournees/recovery-coverage/validated-tours', async (req, res) => {
  try {
    const result = await listTourPage([filters => fetchValidatedRecoveryTours(filters)], {
      date: req.query?.date,
      dateFrom: req.query?.date_from,
      dateTo: req.query?.date_to,
      commercialCode: req.query?.commercial_code,
      tourneeCode: req.query?.tournee_code
    }, req.query)
    return res.json({ status: 'success', ...result })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur lecture tournees de recouvrement validees:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture des tournees de recouvrement validees.'
    })
  }
})

app.get('/api/tournees/recovery-coverage/validated-tours/:tourneeCode', async (req, res) => {
  try {
    const tour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode)
    return res.json({ status: 'success', tour })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur lecture detail tournee de recouvrement validee:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture du detail de la tournee de recouvrement validee.'
    })
  }
})

function recoveryLifecycleErrorResponse(res, error, fallbackMessage) {
  const statusCode = error.statusCode || 500
  console.error('[RECOVERY_LIFECYCLE]', error.message)
  return res.status(statusCode).json({
    status: 'error',
    message: error.message || fallbackMessage
  })
}

// PLANNED -> IN_PROGRESS : le commercial demarre la tournee. Aucun paiement implique.
app.post('/api/tournees/recovery-coverage/validated-tours/:tourneeCode/start', requireManager, async (req, res) => {
  try {
    await ensureRecoveryLifecycleTables(queryAsync)
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const lifecycle = await startRecoveryTour(queryAsync, req.params?.tourneeCode, commercialCode)
    const tour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode)
    return res.json({ status: 'success', lifecycle, tour })
  } catch (error) {
    return recoveryLifecycleErrorResponse(res, error, 'Impossible de demarrer la tournee de recouvrement.')
  }
})

// IN_PROGRESS -> COMPLETED : autorise uniquement si chaque client garde a un resultat reel.
// `force=1` cloture quand meme, les clients sans resultat restant OUTCOME_NOT_RECORDED
// (jamais consideres comme recouvres).
app.post('/api/tournees/recovery-coverage/validated-tours/:tourneeCode/complete', async (req, res) => {
  try {
    await ensureRecoveryLifecycleTables(queryAsync)
    // La cloture se fait sur le terrain : le commercial qui a fait la tournee peut la
    // cloturer lui-meme (y compris "terminer quand meme"). Le manager peut toujours agir,
    // pour n'importe quelle tournee (suivi).
    if (req.user.role === 'commercial') {
      const ownedTour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode).catch(() => null)
      if (!isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
        return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
      }
    }
    const force = parseBooleanFlag(req.query?.force ?? req.body?.force, false)
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const result = await completeRecoveryTour(queryAsync, req.params?.tourneeCode, { force, commercialCode })
    const tour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode)
    return res.json({
      status: 'success',
      lifecycle: result.lifecycle,
      pending_clients: result.pendingClients,
      tour
    })
  } catch (error) {
    return recoveryLifecycleErrorResponse(res, error, 'Impossible de terminer la tournee de recouvrement.')
  }
})

// Enregistre le resultat REEL de la visite d'un client. Le frontend envoie le resultat, le
// backend le persiste. N'ecrit jamais dans `paiements`.
app.put('/api/tournees/recovery-coverage/validated-tours/:tourneeCode/clients/:clientCode/outcome', async (req, res) => {
  try {
    await ensureRecoveryLifecycleTables(queryAsync)
    // Saisie terrain reservee au commercial : c'est lui qui a fait la visite, le resultat
    // doit venir de lui (pas du manager, qui n'a qu'un role de suivi/consultation ici) --
    // et uniquement sur SA PROPRE tournee.
    if (req.user.role !== 'commercial') {
      return res.status(403).json({ status: 'error', message: 'Reserve au commercial de cette tournee (le responsable ne fait que le suivi).' })
    }
    const ownedTour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode)
    if (!isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
      return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const result = await recordRecoveryVisitOutcome(queryAsync, {
      tourneeCode: req.params?.tourneeCode,
      clientCode: req.params?.clientCode,
      commercialCode: String(body.commercial_code || '').trim() || null,
      outcome: body.outcome ?? body.visit_outcome,
      amount_collected: body.amount_collected ?? body.amount_paid,
      promised_date: body.promised_date,
      next_follow_up_date: body.next_follow_up_date ?? body.follow_up_date ?? body.date_prochaine_visite,
      note: body.note,
      visit_date_actual: body.visit_date_actual,
      delai_paiement: body.delai_paiement
    })
    const tour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode)
    return res.json({
      status: 'success',
      outcome: result.outcome,
      lifecycle: result.lifecycle,
      payment_recorded_in_paiements: false,
      tour
    })
  } catch (error) {
    return recoveryLifecycleErrorResponse(res, error, "Impossible d'enregistrer le resultat de visite.")
  }
})

// Retire un client de la tournee active (avant ou pendant l'execution).
app.post('/api/tournees/recovery-coverage/validated-tours/:tourneeCode/clients/:clientCode/remove', async (req, res) => {
  try {
    await ensureRecoveryLifecycleTables(queryAsync)
    // Execution terrain, meme regle que l'enregistrement de resultat : le commercial ne
    // peut agir que sur SA propre tournee, le manager peut agir pour n'importe qui (suivi).
    if (req.user.role === 'commercial') {
      const ownedTour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode).catch(() => null)
      if (!isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
        return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
      }
    }
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const outcome = await removeRecoveryTourClient(queryAsync, req.params?.tourneeCode, req.params?.clientCode, commercialCode)
    const tour = await fetchValidatedRecoveryTourDetail(req.params?.tourneeCode)
    return res.json({ status: 'success', outcome, tour })
  } catch (error) {
    return recoveryLifecycleErrorResponse(res, error, 'Impossible de retirer le client de la tournee.')
  }
})

app.post('/api/tournees/plan/validate', requireManager, async (req, res) => {
  const payload = req.body || {}
  const commercialCode = String(payload.commercial_code || '').trim()
  const commercialLabel = String(payload.commercial_label || `Commercial ${commercialCode}`).trim()
  const routeCode = String(payload.route_code || '').trim()
  const depotCode = String(payload.depot_code || '').trim()
  const depotName = String(payload.depot_name || '').trim()
  const stops = payload.stops
  const modeTournee = String(payload.mode_tournee || 'vente').trim() === 'recouvrement' ? 'recouvrement' : 'vente'
  const loadingProducts = Array.isArray(payload.loading_products) ? payload.loading_products : null

  try {
    const result = await saveValidatedTourneePlan({
      date: payload.date,
      dayLabel: payload.day_label,
      commercialCode,
      commercialLabel,
      routeCode,
      depotCode,
      depotName,
      stops,
      frequence: modeTournee === 'recouvrement' ? RECOVERY_VALIDATED_TOUR_FREQUENCE : 'plan_route_vente',
      categorieCode: modeTournee === 'recouvrement' ? RECOVERY_VALIDATED_TOUR_CATEGORIE : 'plan_route_vente',
      typeClient: modeTournee === 'recouvrement' ? RECOVERY_VALIDATED_TOUR_TYPE_CLIENT : 'route_plan_vente',
      codePrefix: modeTournee === 'recouvrement' ? RECOVERY_VALIDATED_TOUR_CODE_PREFIX : 'vente',
      predictionRunCode: payload.prediction_run_code,
      loadingProducts: modeTournee === 'recouvrement' ? null : loadingProducts,
      logPrefix: 'ROUTE_PLAN_VALIDATE'
    })

    // Amorce le suivi terrain (consultation + resultat reel + comparaison IA) pour le
    // "Dashboard actuel" vente.
    if (modeTournee === 'vente' && result?.tournee_code) {
      try {
        const plannedDate = formatLocalDate(parseLocalDate(payload.date))
        await ensureDashboardSalesLifecycleTables(queryAsync)
        await ensureDashboardSalesTourLifecycleRow(queryAsync, {
          tourneeCode: result.tournee_code,
          commercialCode,
          plannedDate
        })
        await seedDashboardSalesVisitOutcomes(queryAsync, {
          tourneeCode: result.tournee_code,
          commercialCode,
          plannedDate,
          stops: Array.isArray(stops) ? stops : []
        })
      } catch (seedError) {
        console.warn('[ROUTE_PLAN_VALIDATE] Suivi dashboard vente non initialise:', seedError.message)
      }
    }

    // Recouvrement : meme pool de tournees, meme cycle de vie et meme consultation que
    // "Plan de Recouvrement" (CoveragePlanner / CoverageValidatedToursPanel). Une tournee
    // de recouvrement pour un commercial+jour donne est unique, quelle que soit l'interface
    // utilisee pour la valider (le meme tournee_code deterministe est reutilise).
    if (modeTournee === 'recouvrement' && result?.tournee_code) {
      try {
        const plannedDate = formatLocalDate(parseLocalDate(payload.date))
        await ensureRecoveryLifecycleTables(queryAsync)
        await ensureRecoveryTourLifecycleRow(queryAsync, {
          tourneeCode: result.tournee_code,
          commercialCode,
          plannedDate
        })
        await seedRecoveryVisitOutcomes(queryAsync, {
          tourneeCode: result.tournee_code,
          commercialCode,
          plannedDate,
          stops: Array.isArray(stops) ? stops : []
        })
        await persistValidatedRecoverySnapshot({
          tourneeCode: result.tournee_code,
          stops: Array.isArray(stops) ? stops : []
        })
      } catch (seedError) {
        console.warn('[ROUTE_PLAN_VALIDATE] Suivi recouvrement non initialise:', seedError.message)
      }
    }

    return res.json(result)
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('[ROUTE_PLAN_VALIDATE] Erreur validation plan de route:', error.message)
    return res.status(statusCode).json({ error: error.message || "Impossible d'enregistrer la tournee finale." })
  }
})

// Consultation des tournees vente validees depuis le "Dashboard actuel" (apres validation,
// le commercial peut la retrouver, saisir le resultat reel par client, puis la cloturer).
app.get('/api/tournees/dashboard-sales/validated-tours', async (req, res) => {
  try {
    const result = await listTourPage([filters => fetchDashboardSalesValidatedTours(filters)], {
      date: req.query?.date,
      dateFrom: req.query?.date_from,
      dateTo: req.query?.date_to,
      commercialCode: req.query?.commercial_code,
      tourneeCode: req.query?.tournee_code
    }, req.query)
    return res.json({ status: 'success', ...result })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur lecture tournees vente validees (dashboard):', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture des tournees vente validees.'
    })
  }
})

app.get('/api/tournees/dashboard-sales/validated-tours/:tourneeCode', async (req, res) => {
  try {
    const tour = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode)
    return res.json({ status: 'success', tour })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur lecture detail tournee vente validee (dashboard):', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture du detail de la tournee vente validee.'
    })
  }
})

function dashboardSalesLifecycleErrorResponse(res, error, fallbackMessage) {
  const statusCode = error.statusCode || 500
  console.error('[DASHBOARD_SALES_LIFECYCLE]', error.message)
  return res.status(statusCode).json({
    status: 'error',
    message: error.message || fallbackMessage
  })
}

app.post('/api/tournees/dashboard-sales/validated-tours/:tourneeCode/start', requireManager, async (req, res) => {
  try {
    await ensureDashboardSalesLifecycleTables(queryAsync)
    // Comble retroactivement le cycle de vie pour une tournee validee avant ce suivi.
    await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode).catch(() => null)
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const lifecycle = await startDashboardSalesTour(queryAsync, req.params?.tourneeCode, commercialCode)
    const tour = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode)
    return res.json({ status: 'success', lifecycle, tour })
  } catch (error) {
    return dashboardSalesLifecycleErrorResponse(res, error, 'Impossible de demarrer la tournee vente.')
  }
})

app.put('/api/tournees/dashboard-sales/validated-tours/:tourneeCode/clients/:clientCode/outcome', async (req, res) => {
  try {
    await ensureDashboardSalesLifecycleTables(queryAsync)
    // Comble retroactivement le cycle de vie pour une tournee validee avant ce suivi.
    const ownedTour = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode).catch(() => null)
    // Saisie terrain reservee au commercial : c'est lui qui a fait la visite, le resultat
    // doit venir de lui (pas du manager, qui n'a qu'un role de suivi/consultation ici) --
    // et uniquement sur SA PROPRE tournee.
    if (req.user.role !== 'commercial') {
      return res.status(403).json({ status: 'error', message: 'Reserve au commercial de cette tournee (le responsable ne fait que le suivi).' })
    }
    if (!isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
      return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const result = await recordDashboardSalesVisitOutcome(queryAsync, {
      tourneeCode: req.params?.tourneeCode,
      clientCode: req.params?.clientCode,
      commercialCode: String(body.commercial_code || '').trim() || null,
      execution_status: body.execution_status,
      purchase_made: body.purchase_made,
      actual_ca: body.actual_ca,
      actual_quantity: body.actual_quantity,
      no_purchase_reason: body.no_purchase_reason,
      non_visit_reason: body.non_visit_reason,
      note: body.note,
      visit_date_actual: body.visit_date_actual
    })

    // Meilleur effort : si un feedback IA existe pour ce client/cette tournee, la saisie
    // terrain (plus fiable que le rapprochement ERP automatique) met a jour l'achat reel.
    try {
      if (result.outcome?.execution_status === 'visited' && result.outcome.purchase_made !== null) {
        await queryAsync(
          `UPDATE ia_prediction_feedback
           SET actual_purchase_flag = ?, actual_sale_amount = ?, actual_sale_qty = ?, actual_checked_at = CURRENT_TIMESTAMP
           WHERE final_tournee_code = ? AND client_code = ?`,
          [
            result.outcome.purchase_made ? 1 : 0,
            result.outcome.actual_ca,
            result.outcome.actual_quantity,
            req.params?.tourneeCode,
            req.params?.clientCode
          ]
        )
      }
    } catch (feedbackError) {
      console.warn('[DASHBOARD_SALES_LIFECYCLE] Mise a jour ia_prediction_feedback ignoree:', feedbackError.message)
    }

    const tour = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode)
    return res.json({ status: 'success', outcome: result.outcome, lifecycle: result.lifecycle, tour })
  } catch (error) {
    return dashboardSalesLifecycleErrorResponse(res, error, "Impossible d'enregistrer le resultat de visite.")
  }
})

app.post('/api/tournees/dashboard-sales/validated-tours/:tourneeCode/complete', async (req, res) => {
  try {
    await ensureDashboardSalesLifecycleTables(queryAsync)
    // Comble retroactivement le cycle de vie pour une tournee validee avant ce suivi.
    const ownedTour = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode).catch(() => null)
    // La validation finale se fait sur le terrain : le commercial qui a fait la tournee
    // peut la cloturer lui-meme (y compris "terminer quand meme"). Le manager peut
    // toujours agir, pour n'importe quelle tournee.
    if (req.user.role === 'commercial' && !isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
      return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
    }
    const force = parseBooleanFlag(req.query?.force ?? req.body?.force, false)
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const result = await completeDashboardSalesTour(queryAsync, req.params?.tourneeCode, { force, commercialCode })

    // Rattrapage best-effort : reconcilie automatiquement contre les ventes ERP les clients
    // non saisis manuellement (le feedback existe si prediction_run_code etait renseigne).
    try {
      const tourForReconcile = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode)
      if (tourForReconcile?.date) {
        await reconcilePredictionFeedbackActualSales({
          feedbackDate: tourForReconcile.date,
          onlyPending: true,
          logPrefix: 'DASHBOARD_SALES_COMPLETE_RECONCILE'
        })
      }
    } catch (reconcileError) {
      console.warn('[DASHBOARD_SALES_LIFECYCLE] Reconciliation ventes ignoree:', reconcileError.message)
    }

    const tour = await fetchDashboardSalesValidatedTourDetail(req.params?.tourneeCode)
    return res.json({
      status: 'success',
      lifecycle: result.lifecycle,
      pending_clients: result.pendingClients,
      tour
    })
  } catch (error) {
    return dashboardSalesLifecycleErrorResponse(res, error, 'Impossible de terminer la tournee vente.')
  }
})

app.get('/api/tournees/dashboard-sales/validated-tours/:tourneeCode/comparison', async (req, res) => {
  try {
    const normalizedCode = String(req.params?.tourneeCode || '').trim()
    await ensureDashboardSalesLifecycleTables(queryAsync)
    const outcomes = await loadDashboardSalesVisitOutcomes(queryAsync, normalizedCode)
    if (!outcomes.length) {
      return res.status(404).json({
        status: 'error',
        message: `Aucune tournee vente validee trouvee pour le code ${normalizedCode}.`
      })
    }
    const comparison = buildDashboardSalesTourComparison(outcomes)
    return res.json({ status: 'success', tournee_code: normalizedCode, ...comparison })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur comparaison prevision/reel dashboard vente:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le calcul de la comparaison prevision/reel.'
    })
  }
})

// Supprime (soft-delete) une tournee vente TERMINEE de la liste de consultation. Ne touche
// jamais une tournee encore Planifiee/En cours (retrait volontaire uniquement, jamais un
// nettoyage silencieux d'un plan actif).
app.post('/api/tournees/dashboard-sales/validated-tours/:tourneeCode/delete', requireManager, async (req, res) => {
  try {
    const normalizedCode = String(req.params?.tourneeCode || '').trim()
    if (!normalizedCode) {
      return res.status(400).json({ status: 'error', message: 'Le code de tournee est requis.' })
    }
    await ensureDashboardSalesLifecycleTables(queryAsync)
    const lifecycle = await loadDashboardSalesTourLifecycle(queryAsync, normalizedCode)
    // Absence de ligne de cycle de vie = tournee validee avant ce suivi (donc jamais
    // "terminee" au sens de ce cycle) : on bloque par defaut, jamais uniquement quand un
    // statut explicite PLANNED/IN_PROGRESS est trouve.
    if (!lifecycle || lifecycle.status !== 'COMPLETED') {
      return res.status(409).json({
        status: 'error',
        message: `La tournee ${normalizedCode} n'est pas terminee : seule une tournee terminee peut etre supprimee de la liste.`
      })
    }

    const result = await queryAsync(
      `UPDATE tournees SET deleted_at = CURRENT_TIMESTAMP
       WHERE deleted_at IS NULL AND frequence = ? AND code = ?`,
      [DASHBOARD_SALES_VALIDATED_TOUR_FREQUENCE, normalizedCode]
    )
    if (!result?.affectedRows) {
      return res.status(404).json({
        status: 'error',
        message: `Aucune tournee vente validee trouvee pour le code ${normalizedCode}.`
      })
    }

    return res.json({ status: 'success', message: `Tournee ${normalizedCode} supprimee de la liste.` })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur suppression tournee vente validee (dashboard):', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la suppression de la tournee.'
    })
  }
})

// ---------------------------------------------------------------------------
// Tournees vente validees UNIFIEES : une tournee validee depuis le dashboard OU
// depuis le plan de tournee V2 est visible et pilotable via ces routes, avec un
// champ `source_engine` ('dashboard' | 'plan_v2'). Aucune migration de tables :
// la facade sales_tour_lifecycle_service lit les deux piles existantes.
// ---------------------------------------------------------------------------
const unifiedSalesTourDeps = () => ({
  queryAsync,
  resolveDepotOrigin,
  fetchDashboardSalesValidatedTours,
  fetchValidatedSalesTours,
  fetchDashboardSalesValidatedTourDetail,
  fetchValidatedSalesTourDetail,
  startDashboardSalesTour,
  markValidatedTourInProgress,
  recordDashboardSalesVisitOutcome,
  upsertSalesVisitFeedback,
  completeDashboardSalesTour,
  completeValidatedTour,
  ensureDashboardSalesLifecycleTables,
  loadDashboardSalesTourLifecycle,
  loadDashboardSalesVisitOutcomes,
  buildDashboardSalesTourComparison,
  loadValidatedTourHeaderByCode,
  loadSalesVisitFeedbackRecordsByTourneeCode,
  buildValidatedTourComparison
})

function unifiedSalesTourError(res, error, fallbackMessage) {
  const statusCode = error.statusCode || 500
  console.error('[SALES_UNIFIED_TOURS]', error.message)
  return res.status(statusCode).json({ status: 'error', message: error.message || fallbackMessage })
}

app.get('/api/tournees/sales/validated-tours', async (req, res) => {
  try {
    const result = await listTourPage([filters => unifiedSalesTours.listUnifiedSalesValidatedTours(unifiedSalesTourDeps(), filters)], {
      date: req.query?.date,
      dateFrom: req.query?.date_from,
      dateTo: req.query?.date_to,
      commercialCode: req.query?.commercial_code,
      tourneeCode: req.query?.tournee_code,
      sourceEngine: req.query?.source_engine
    }, req.query)
    return res.json({ status: 'success', ...result })
  } catch (error) {
    return unifiedSalesTourError(res, error, 'Erreur inattendue pendant la lecture des tournees vente validees.')
  }
})

app.get('/api/tournees/sales/validated-tours/:tourneeCode', async (req, res) => {
  try {
    const tour = await unifiedSalesTours.getUnifiedSalesValidatedTourDetail(unifiedSalesTourDeps(), req.params?.tourneeCode)
    return res.json({ status: 'success', tour })
  } catch (error) {
    return unifiedSalesTourError(res, error, 'Erreur inattendue pendant la lecture du detail de la tournee vente validee.')
  }
})

app.post('/api/tournees/sales/validated-tours/:tourneeCode/start', requireManager, async (req, res) => {
  try {
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const result = await unifiedSalesTours.startUnifiedSalesTour(unifiedSalesTourDeps(), req.params?.tourneeCode, commercialCode)
    const tour = await unifiedSalesTours.getUnifiedSalesValidatedTourDetail(unifiedSalesTourDeps(), req.params?.tourneeCode)
    return res.json({ status: 'success', ...result, tour })
  } catch (error) {
    return unifiedSalesTourError(res, error, 'Impossible de demarrer la tournee vente.')
  }
})

app.put('/api/tournees/sales/validated-tours/:tourneeCode/clients/:clientCode/outcome', async (req, res) => {
  try {
    // Saisie terrain reservee au commercial : c'est lui qui a fait la visite, le resultat
    // doit venir de lui (pas du manager, qui n'a qu'un role de suivi/consultation ici) --
    // et uniquement sur SA PROPRE tournee.
    if (req.user.role !== 'commercial') {
      return res.status(403).json({ status: 'error', message: 'Reserve au commercial de cette tournee (le responsable ne fait que le suivi).' })
    }
    const ownedTour = await unifiedSalesTours.getUnifiedSalesValidatedTourDetail(unifiedSalesTourDeps(), req.params?.tourneeCode).catch(() => null)
    if (!isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
      return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const result = await unifiedSalesTours.recordUnifiedSalesVisitOutcome(unifiedSalesTourDeps(), {
      tourneeCode: req.params?.tourneeCode,
      clientCode: req.params?.clientCode,
      commercialCode: String(body.commercial_code || '').trim() || null,
      execution_status: body.execution_status,
      purchase_made: body.purchase_made,
      actual_ca: body.actual_ca,
      actual_quantity: body.actual_quantity,
      no_purchase_reason: body.no_purchase_reason,
      non_visit_reason: body.non_visit_reason,
      note: body.note,
      visit_date_actual: body.visit_date_actual
    })
    const tour = await unifiedSalesTours.getUnifiedSalesValidatedTourDetail(unifiedSalesTourDeps(), req.params?.tourneeCode)
    return res.json({ status: 'success', ...result, tour })
  } catch (error) {
    return unifiedSalesTourError(res, error, "Impossible d'enregistrer le resultat de visite.")
  }
})

app.post('/api/tournees/sales/validated-tours/:tourneeCode/complete', async (req, res) => {
  try {
    // La validation finale se fait sur le terrain : le commercial qui a fait la tournee
    // peut la cloturer lui-meme (le plan a deja ete valide par le responsable en amont).
    // Le manager peut toujours agir, pour n'importe quelle tournee.
    if (req.user.role === 'commercial') {
      const ownedTour = await unifiedSalesTours.getUnifiedSalesValidatedTourDetail(unifiedSalesTourDeps(), req.params?.tourneeCode).catch(() => null)
      if (!isAuthorizedForCommercial(req.user, ownedTour?.commercial_code)) {
        return res.status(403).json({ status: 'error', message: 'Cette tournee ne vous appartient pas.' })
      }
    }
    const force = parseBooleanFlag(req.query?.force ?? req.body?.force, false)
    const commercialCode = String(req.body?.commercial_code || '').trim() || null
    const result = await unifiedSalesTours.completeUnifiedSalesTour(unifiedSalesTourDeps(), req.params?.tourneeCode, { force, commercialCode })
    const tour = await unifiedSalesTours.getUnifiedSalesValidatedTourDetail(unifiedSalesTourDeps(), req.params?.tourneeCode)
    return res.json({ status: 'success', ...result, tour })
  } catch (error) {
    return unifiedSalesTourError(res, error, 'Impossible de cloturer la tournee vente.')
  }
})

app.get('/api/tournees/sales/validated-tours/:tourneeCode/comparison', async (req, res) => {
  try {
    const comparison = await unifiedSalesTours.getUnifiedSalesTourComparison(unifiedSalesTourDeps(), req.params?.tourneeCode)
    return res.json({ status: 'success', ...comparison })
  } catch (error) {
    return unifiedSalesTourError(res, error, 'Erreur inattendue pendant le calcul de la comparaison prevision/reel.')
  }
})

app.post('/api/tournees/sales/validated-tours/:tourneeCode/delete', requireManager, async (req, res) => {
  try {
    const result = await unifiedSalesTours.deleteUnifiedSalesTour(unifiedSalesTourDeps(), req.params?.tourneeCode)
    return res.json({ status: 'success', ...result })
  } catch (error) {
    return unifiedSalesTourError(res, error, 'Erreur inattendue pendant la suppression de la tournee.')
  }
})

async function generateCoveragePlanResponse(rawBody = {}, dependencyOverrides = {}, runtimeOptions = {}) {
  const perfTracker = runtimeOptions.perfTracker || createCoveragePerfTracker()
  const totalStartedAt = runtimeOptions.totalStartedAt || Date.now()
  const buildPlanningContextImpl = typeof dependencyOverrides.buildCoveragePlanningContext === 'function'
    ? dependencyOverrides.buildCoveragePlanningContext
    : buildCoveragePlanningContext
  const fetchCoveragePlanImpl = typeof dependencyOverrides.fetchOrToolsCoveragePlan === 'function'
    ? dependencyOverrides.fetchOrToolsCoveragePlan
    : fetchOrToolsCoveragePlan
  const computeFunctionalHashImpl = typeof dependencyOverrides.computeCoverageFunctionalResultHash === 'function'
    ? dependencyOverrides.computeCoverageFunctionalResultHash
    : computeCoverageFunctionalResultHash
  const computeObjectHashImpl = typeof dependencyOverrides.computeStableObjectHash === 'function'
    ? dependencyOverrides.computeStableObjectHash
    : computeStableObjectHash

  const isRecoveryRequest = resolveCoveragePlanningMode(rawBody.planning_mode) === COVERAGE_PLANNING_MODE_RECOVERY
  let recoverySourceRevision = null
  if (isRecoveryRequest && (buildPlanningContextImpl === buildCoveragePlanningContext || dependencyOverrides.loadRecoverySourceRevision)) {
    try {
      recoverySourceRevision = await runCoveragePerfStage(perfTracker, 'read_recovery_source_revision', () =>
        (dependencyOverrides.loadRecoverySourceRevision || loadRecoverySourceRevision)(queryAsync))
    } catch (error) {
      console.warn('[RECOVERY_PLAN_CACHE] Source revision unavailable; all recovery caches bypassed.')
    }
  }
  const planningContext = await buildPlanningContextImpl(rawBody, {}, {
    perfTracker, recoverySourceRevision,
    historyCacheBypass: isRecoveryRequest && !recoverySourceRevision,
    strictFinancialReads: true
  })
  if (planningContext.invalidResponse) {
    perfTracker.mark('total', totalStartedAt)
    return {
      statusCode: 200,
      payload: planningContext.invalidResponse
    }
  }
  if (planningContext.emptyResponse) {
    perfTracker.mark('total', totalStartedAt)
    return {
      statusCode: 200,
      payload: planningContext.emptyResponse
    }
  }

  const optimizerPayload = {
    ...planningContext.optimizerPayload,
    strict_ca: planningContext.strictCa || planningContext.minDailyCaPerCommercial > 0,
    include_feasibility_analysis: true
  }
  const optimizerCacheResult = await runCoveragePerfStage(perfTracker, 'load_recovery_optimizer_cache', () =>
    (dependencyOverrides.recoveryOptimizerCache || recoveryOptimizerCache).getOrCreate({
      payload: optimizerPayload,
      sourceRevision: recoverySourceRevision,
      enabled: isRecoveryRequest && !isCoveragePerfDebugEnabled() &&
        !parseBooleanEnv(process.env.RECOVERY_PLAN_CACHE_DISABLED, false) && !runtimeOptions.disableRecoveryCache &&
        !parseBooleanFlag(rawBody.force_refresh, false),
      build: async () => {
        const response = await runCoveragePerfStage(perfTracker, 'call_python', () => fetchCoveragePlanImpl(optimizerPayload))
        const data = response?.data || {}
        if (data.status === 'success') assertCoverageConstraintResult(optimizerPayload, data)
        return data
      }
    }))
  const optimizerResponse = { data: optimizerCacheResult.value }
  const optimizerResult = optimizerResponse?.data && typeof optimizerResponse.data === 'object'
    ? optimizerResponse.data
    : {}
  if (['hit', 'shared'].includes(optimizerCacheResult.status)) {
    optimizerResult.meta = { ...(optimizerResult.meta || {}), performance: perfTracker.toMeta() }
  } else {
    perfTracker.merge(optimizerResult?.meta?.performance?.stages || [])
  }
  if (isRecoveryRequest) {
    optimizerResult.meta = {
      ...(optimizerResult.meta || {}),
      recovery_plan_cache: { status: optimizerCacheResult.status, age_ms: optimizerCacheResult.ageMs },
      financial_reference_date: planningContext.startDate,
      monetary_precision: 3
    }
  }
  const analysisResult = optimizerResult?.analysis && typeof optimizerResult.analysis === 'object'
    ? optimizerResult.analysis
    : {}
  const blockingReasons = buildCoverageBlockingReasons({
    analysisResult,
    planningContext
  })
  const hardReason = String(analysisResult.reason || '').trim()
  if (hardReason === 'no_available_slots') {
    perfTracker.mark('total', totalStartedAt)
    const capacityPrecheck = buildCoverageCapacityPrecheck(planningContext)
    const recoveryCollectionTargetContext = planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
      ? normalizeRecoveryCollectionTargetContext(
          planningContext,
          optimizerResult?.functional_metadata?.collection_target_context || analysisResult?.collection_target_context || null,
          Number(planningContext?.targetCollectionAmount || 0) > 0
            ? {
                selected_estimated_collection_amount: 0,
                estimated_remaining_amount: planningContext.targetCollectionAmount,
                is_target_reached: false,
                stop_reason: 'target_unreachable'
              }
            : {}
        )
      : null
    return {
      statusCode: 200,
      payload: {
        status: 'infeasible',
        reason: hardReason,
        summary: {
          planning_start_date: planningContext.startDate,
          planning_end_date: planningContext.planningDaysList[planningContext.planningDaysList.length - 1]?.date || planningContext.startDate,
          planning_horizon_days: planningContext.planningHorizonDays || planningContext.planningDays,
          coverage_window_days: planningContext.coverageWindowDays || planningContext.visitFrequencyDays,
          daily_max_mode: planningContext.dailyMaxMode || DEFAULT_DAILY_MAX_MODE,
          clients_to_cover: Number(analysisResult?.feasibility?.clients_to_cover || 0),
          unique_clients_covered: 0,
          missing_clients_count: Number(analysisResult?.feasibility?.clients_to_cover || 0),
          duplicate_clients_count: 0,
          total_visits: 0,
          total_slots: planningContext.totalSlots,
          used_slots: 0,
          unused_slots: planningContext.totalSlots,
          total_capacity: planningContext.totalConfiguredCapacity,
          required_average_per_slot: Number(analysisResult?.feasibility?.required_average_per_slot || 0),
          required_minimum_max_per_slot: Number(analysisResult?.feasibility?.required_minimum_max_per_slot || 0),
          total_predicted_ca: 0,
          total_ca_shortfall: 0,
          solver_status: 'SKIPPED_AFTER_ANALYSIS',
          strict_capacity: capacityPrecheck.strict_capacity,
          required_visits_count: capacityPrecheck.required_visits_count,
          available_slots_count: capacityPrecheck.available_slots_count,
          capacity_deficit: capacityPrecheck.capacity_deficit,
          minimum_required_average: capacityPrecheck.minimum_required_average,
          minimum_required_peak_estimate: capacityPrecheck.minimum_required_peak_estimate,
          coverage_guarantee_status: resolveCoverageGuaranteeStatus()
        },
        blocks: [],
        diagnostics: {
          capacity_issues: [],
          commercial_capacity_issues: [],
          deadline_issues: [],
          ca_issues: [],
          invalid_gps_clients: [],
          input_duplicate_clients_removed: [],
          ...(planningContext?.recoveryEligibilityDiagnostic
            ? {
                recovery_eligibility: {
                  population_before_filtering: Number(planningContext.recoveryEligibilityDiagnostic.population_before_filtering || 0),
                  eligible_count: Number(planningContext.recoveryEligibilityDiagnostic.eligible_count || 0),
                  excluded_count: Number(planningContext.recoveryEligibilityDiagnostic.excluded_count || 0),
                  reasonCounts: {
                    ...(planningContext.recoveryEligibilityDiagnostic.reasonCounts || {})
                  }
                },
                recovery_score: RECOVERY_SCORE_DESCRIPTOR
              }
            : {})
        },
        depot: SHARED_DEPOT_ORIGIN,
        analysis: analysisResult,
        client_scope: buildCoverageClientScopePayload(
          planningContext?.clientScope,
          capacityPrecheck.active_clients_count
        ),
        capacity_precheck: capacityPrecheck,
        request_context: buildCoverageRequestContext(planningContext, false),
        ...(planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
          ? (() => {
              const integrity = buildRecoveryPlanIntegrityReport({
                blocks: [],
                summary: {},
                planningContext,
                eligibilityDiagnostic: planningContext?.recoveryEligibilityDiagnostic || null
              })
              integrity.result_status = 'INFEASIBLE'
              integrity.validatable = false
              integrity.blocking_reasons = [
                ...integrity.blocking_reasons,
                { code: 'no_available_slot', message: 'Aucun creneau disponible pour planifier la tournee.' }
              ]
              return { plan_integrity: integrity, result_status: 'INFEASIBLE', plan_validatable: false }
            })()
          : {}),
        ...(recoveryCollectionTargetContext
          ? { collection_target_context: recoveryCollectionTargetContext }
          : {}),
        message: blockingReasons.length
          ? blockingReasons.map(item => item.title).join(' - ')
          : `Le plan de couverture n'est pas realisable sur cette periode. ${buildCoverageSingleVisitDisclaimer(planningContext)}`
      }
    }
  }

  assertCoverageConstraintResult(optimizerPayload, optimizerResult)

  const baseResponsePayload = await runCoveragePerfStage(perfTracker, 'serialize_response', async () => {
    const decoratedBlocks = decorateCoverageBlocks(optimizerResult?.blocks, planningContext, optimizerPayload?.clients)
    const decoratedSummary = decorateCoverageSummary(optimizerResult?.summary || {}, planningContext, decoratedBlocks)
    const optimizerDiagnostics = optimizerResult?.diagnostics && typeof optimizerResult.diagnostics === 'object'
      ? optimizerResult.diagnostics
      : {}
    const recoveryCollectionTargetContext = planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
      ? normalizeRecoveryCollectionTargetContext(
          planningContext,
          optimizerResult?.functional_metadata?.collection_target_context || analysisResult?.collection_target_context || null
        )
      : null
    // Validation d'integrite post-optimisation : max strict, min relaxe explicite, total
    // collecte recalcule a partir des blocks finaux. Recouvrement uniquement.
    const recoveryPlanIntegrity = planningContext?.planningMode === COVERAGE_PLANNING_MODE_RECOVERY
      ? buildRecoveryPlanIntegrityReport({
          blocks: decoratedBlocks,
          summary: decoratedSummary,
          planningContext,
          eligibilityDiagnostic: planningContext?.recoveryEligibilityDiagnostic || null
        })
      : null
    if (recoveryPlanIntegrity) {
      decoratedSummary.expected_collection_total = recoveryPlanIntegrity.global_expected_collection_total
      decoratedSummary.expected_collection_total_recomputed_from_final_blocks = true
      decoratedSummary.plan_result_status = recoveryPlanIntegrity.result_status
      decoratedSummary.plan_validatable = recoveryPlanIntegrity.validatable
      decoratedSummary.min_status = recoveryPlanIntegrity.min_status
    }
    return {
      ...optimizerResult,
      summary: decoratedSummary,
      blocks: decoratedBlocks,
      ...(recoveryPlanIntegrity
        ? {
            plan_integrity: recoveryPlanIntegrity,
            result_status: recoveryPlanIntegrity.result_status,
            plan_validatable: recoveryPlanIntegrity.validatable
          }
        : {}),
      diagnostics: {
        ...optimizerDiagnostics,
        ...(planningContext?.recoveryEligibilityDiagnostic
          ? {
              recovery_eligibility: {
                population_before_filtering: Number(planningContext.recoveryEligibilityDiagnostic.population_before_filtering || 0),
                eligible_count: Number(planningContext.recoveryEligibilityDiagnostic.eligible_count || 0),
                excluded_count: Number(planningContext.recoveryEligibilityDiagnostic.excluded_count || 0),
                reasonCounts: {
                  ...(planningContext.recoveryEligibilityDiagnostic.reasonCounts || {})
                }
              },
              recovery_score: RECOVERY_SCORE_DESCRIPTOR
            }
          : {})
      },
      depot: SHARED_DEPOT_ORIGIN,
      analysis: analysisResult,
      client_scope: buildCoverageClientScopePayload(
        planningContext?.clientScope,
        planningContext?.capacityPrecheck?.active_clients_count || planningContext?.selectedClientsCount || 0
      ),
      capacity_precheck: buildCoverageCapacityPrecheck(planningContext),
      request_context: buildCoverageRequestContext(planningContext, optimizerPayload.strict_ca),
      ...(recoveryCollectionTargetContext
        ? { collection_target_context: recoveryCollectionTargetContext }
        : {}),
      message: buildCoverageResponseMessage(optimizerResult, planningContext, decoratedSummary, decoratedBlocks)
    }
  })
  perfTracker.mark('total', totalStartedAt)
  const payload = !isCoveragePerfDebugEnabled()
    ? baseResponsePayload
    : {
        ...(function () {
          const optimizerMeta = optimizerResult?.meta && typeof optimizerResult.meta === 'object'
            ? optimizerResult.meta
            : {}
          if (optimizerMeta.input_fingerprints && typeof optimizerMeta.input_fingerprints === 'object') {
            const fingerprints = optimizerMeta.input_fingerprints
            console.log(
              `[COVERAGE_INPUT] request_params_hash=${String(fingerprints.request_params_hash || '')} ` +
              `clients_snapshot_hash=${String(fingerprints.clients_snapshot_hash || '')} ` +
              `slots_hash=${String(fingerprints.slots_hash || '')} ` +
              `constraints_hash=${String(fingerprints.constraints_hash || '')} ` +
              `predictions_hash=${String(fingerprints.predictions_hash || '')} ` +
              `history_profiles_hash=${String(fingerprints.history_profiles_hash || '')} ` +
              `input_candidate_pairs_snapshot_hash=${String(fingerprints.input_candidate_pairs_snapshot_hash || '')} ` +
              `functional_input_hash=${String(fingerprints.functional_input_hash || '')}`
            )
          }
          if (optimizerMeta.greedy_trace && typeof optimizerMeta.greedy_trace === 'object') {
            const trace = optimizerMeta.greedy_trace
            console.log(
              `[COVERAGE_GREEDY_TRACE] greedy_candidate_order_hash=${String(trace.greedy_candidate_order_hash || '')} ` +
              `client_priority_order_hash=${String(trace.client_priority_order_hash || '')} ` +
              `candidate_order_by_client_hash=${String(trace.candidate_order_by_client_hash || '')} ` +
              `initial_capacities_hash=${String(trace.initial_capacities_hash || '')} ` +
              `assignment_decisions_hash=${String(trace.assignment_decisions_hash || '')} ` +
              `assignments_before_postprocess_hash=${String(trace.assignments_before_postprocess_hash || '')} ` +
              `assignments_after_postprocess_hash=${String(trace.assignments_after_postprocess_hash || '')} ` +
              `canonical_functional_result_hash=${String(trace.canonical_functional_result_hash || '')}`
            )
          }
          const nodePythonPayloadHash = computeObjectHashImpl(optimizerResponse?.data && typeof optimizerResponse.data === 'object' ? optimizerResponse.data : {})
          const nodeResultBeforeEnrichmentHash = computeObjectHashImpl(optimizerResult)
          const nodeResultAfterEnrichmentHash = computeObjectHashImpl(baseResponsePayload)
          const canonicalFunctionalResultHash = computeFunctionalHashImpl(baseResponsePayload)
          console.log(
            `[COVERAGE_RESULT] node_python_payload_hash=${nodePythonPayloadHash} ` +
            `node_result_before_enrichment_hash=${nodeResultBeforeEnrichmentHash} ` +
            `node_result_after_enrichment_hash=${nodeResultAfterEnrichmentHash} ` +
            `canonical_functional_result_hash=${canonicalFunctionalResultHash}`
          )
          return {
            ...baseResponsePayload,
            meta: {
              ...(baseResponsePayload.meta && typeof baseResponsePayload.meta === 'object' ? baseResponsePayload.meta : {}),
              performance: perfTracker.toMeta(),
              result_hashes: {
                ...(
                  baseResponsePayload.meta?.result_hashes && typeof baseResponsePayload.meta.result_hashes === 'object'
                    ? baseResponsePayload.meta.result_hashes
                    : {}
                ),
                node_python_payload_hash: nodePythonPayloadHash,
                node_result_before_enrichment_hash: nodeResultBeforeEnrichmentHash,
                node_result_after_enrichment_hash: nodeResultAfterEnrichmentHash,
                canonical_functional_result_hash: canonicalFunctionalResultHash
              }
            }
          }
        })()
      }

  return {
    statusCode: 200,
    payload
  }
}

async function handleCoverageCapacityPrecheck(req, res) {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    const planningContext = await buildCoverageCapacityPrecheckContext(rawBody)
    if (planningContext.invalidResponse) {
      return res.json(planningContext.invalidResponse)
    }
    if (planningContext.emptyResponse) {
      return res.json({
        ...buildCoveragePrecheckResponse(planningContext),
        status: 'ready',
        message: planningContext.emptyResponse.message
      })
    }

    return res.json(buildCoveragePrecheckResponse(planningContext))
  } catch (error) {
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le precontrole de faisabilite coverage.'
    })
  }
}

app.post('/api/tournees/coverage-capacity-precheck', handleCoverageCapacityPrecheck)
app.post('/api/tournees/coverage-plan/precheck', handleCoverageCapacityPrecheck)

app.get('/api/tournees/next-best-visits/readiness', async (req, res) => {
  const planningStartDate = String(req.query?.start_date || '').trim() || null
  const historicalCutoffDate = String(req.query?.historical_cutoff_date || '').trim() || null

  try {
    const readiness = await getNextBestVisitReadiness({
      queryAsync,
      withTransaction,
      planningStartDate,
      historicalCutoffDate,
      autoTriggerRebuild: true,
      logger: console
    })
    return res.json(readiness)
  } catch (error) {
    console.error('Erreur readiness next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le readiness V2.'
    })
  }
})

app.post('/api/tournees/next-best-visits/readiness/retry', async (req, res) => {
  const planningStartDate = String(req.body?.start_date || '').trim() || null
  const historicalCutoffDate = String(req.body?.historical_cutoff_date || '').trim() || null

  try {
    const readiness = await getNextBestVisitReadiness({
      queryAsync,
      withTransaction,
      planningStartDate,
      historicalCutoffDate,
      autoTriggerRebuild: true,
      forceRetry: true,
      logger: console
    })
    return res.json(readiness)
  } catch (error) {
    console.error('Erreur retry readiness next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la relance du readiness V2.'
    })
  }
})

app.get('/api/tournees/next-best-visits/visit-feedback', async (req, res) => {
  const plannedVisitIds = Array.isArray(req.query?.planned_visit_ids)
    ? req.query.planned_visit_ids
    : (req.query?.planned_visit_ids ?? req.query?.planned_visit_id ?? [])

  try {
    const records = await fetchSalesVisitFeedbackRecords(queryAsync, {
      plannedVisitIds
    })

    return res.json({
      status: 'success',
      records,
      records_by_planned_visit_id: records.reduce((accumulator, record) => {
        if (record?.planned_visit_id) {
          accumulator[record.planned_visit_id] = record
        }
        return accumulator
      }, {})
    })
  } catch (error) {
    console.error('Erreur lecture feedback next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture du feedback V2.'
    })
  }
})

app.post('/api/tournees/next-best-visits/validate', requireManager, async (req, res) => {
  try {
    return res.json(await salesDraftEditingService.validate(req.body?.draft_code, req.body || {}))
  } catch (error) {
    return res.status(error.statusCode || 500).json({ status: 'error', message: error.message })
  }
})

app.put('/api/tournees/next-best-visits/visit-feedback/:plannedVisitId', async (req, res) => {
  const plannedVisitId = String(req.params?.plannedVisitId || '').trim() || null
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    // Execution terrain : les deux roles peuvent enregistrer, mais un commercial ne peut
    // le faire que sur SA PROPRE visite planifiee (le manager, lui, peut agir pour n'importe qui).
    if (req.user.role === 'commercial') {
      const [existing] = await fetchSalesVisitFeedbackRecords(queryAsync, { plannedVisitIds: [plannedVisitId] })
      if (!isAuthorizedForCommercial(req.user, existing?.commercial_code)) {
        return res.status(403).json({ status: 'error', message: 'Cette visite ne vous appartient pas.' })
      }
    }
    const record = await upsertSalesVisitFeedback(queryAsync, rawBody, plannedVisitId, {
      updateOnly: true
    })

    if (record?.tournee_code && String(record.execution_status || 'pending') !== 'pending') {
      try {
        await markValidatedTourInProgress(queryAsync, record.tournee_code)
      } catch (lifecycleError) {
        console.error('Erreur passage en cours d execution de la tournee validee:', lifecycleError.message)
      }
    }

    return res.json({
      status: 'success',
      record
    })
  } catch (error) {
    const statusCode = error.statusCode || (/required|must be/i.test(String(error.message || '')) ? 400 : 500)
    console.error('Erreur ecriture feedback next-best-visits:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la sauvegarde du feedback V2.'
    })
  }
})

app.get('/api/tournees/next-best-visits/validated-tours', async (req, res) => {
  try {
    const result = await listTourPage([filters => fetchValidatedSalesTours(filters)], {
      date: req.query?.date,
      dateFrom: req.query?.date_from,
      dateTo: req.query?.date_to,
      commercialCode: req.query?.commercial_code,
      tourneeCode: req.query?.tournee_code
    }, req.query)

    return res.json({
      status: 'success',
      ...result
    })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur lecture tournees validees Sales V2:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture des tournees validees.'
    })
  }
})

app.get('/api/tournees/next-best-visits/validated-tours/:tourneeCode', async (req, res) => {
  try {
    const tour = await fetchValidatedSalesTourDetail(req.params?.tourneeCode)
    return res.json({
      status: 'success',
      tour
    })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur lecture detail tournee validee Sales V2:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la lecture du detail de la tournee validee.'
    })
  }
})

app.post('/api/tournees/next-best-visits/validated-tours/:tourneeCode/complete', requireManager, async (req, res) => {
  try {
    const tour = await completeValidatedTour(queryAsync, req.params?.tourneeCode)
    return res.json({
      status: 'success',
      message: `La tournee ${tour.tourneeCode} est marquee terminee.`,
      tour
    })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur cloture tournee validee Sales V2:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la cloture de la tournee validee.'
    })
  }
})

app.get('/api/tournees/next-best-visits/validated-tours/:tourneeCode/comparison', async (req, res) => {
  try {
    const normalizedCode = String(req.params?.tourneeCode || '').trim()
    const tourHeader = await loadValidatedTourHeaderByCode(queryAsync, normalizedCode)
    if (!tourHeader) {
      return res.status(404).json({
        status: 'error',
        message: `Aucune tournee validee trouvee pour le code ${normalizedCode}.`
      })
    }

    const records = await loadSalesVisitFeedbackRecordsByTourneeCode(queryAsync, normalizedCode)
    const comparison = buildValidatedTourComparison(records)

    return res.json({
      status: 'success',
      tournee_code: tourHeader.tourneeCode,
      tournee_status: tourHeader.status,
      ...comparison
    })
  } catch (error) {
    const statusCode = error.statusCode || 500
    console.error('Erreur comparaison prevision/reel Sales V2:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le calcul de la comparaison prevision/reel.'
    })
  }
})

app.get('/api/tournees/next-best-visits/feedback/monitoring', async (req, res) => {
  try {
    const monitoring = await getSalesVisitFeedbackMonitoring(queryAsync, {
      start_date: req.query?.start_date,
      end_date: req.query?.end_date,
      commercial_codes: req.query?.commercial_codes
    })

    return res.json({
      status: 'success',
      ...monitoring
    })
  } catch (error) {
    const statusCode = /start_date|end_date/i.test(String(error.message || '')) ? 400 : 500
    console.error('Erreur monitoring feedback next-best-visits:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le monitoring V2.'
    })
  }
})

app.get('/api/tournees/next-best-visits/feedback/monitoring/details', async (req, res) => {
  try {
    const details = await getSalesVisitFeedbackMonitoringDetails(queryAsync, {
      start_date: req.query?.start_date,
      end_date: req.query?.end_date,
      commercial_codes: req.query?.commercial_codes
    })

    return res.json({
      status: 'success',
      ...details
    })
  } catch (error) {
    const statusCode = /start_date|end_date/i.test(String(error.message || '')) ? 400 : 500
    console.error('Erreur monitoring detail feedback next-best-visits:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le monitoring detail V2.'
    })
  }
})

app.get('/api/tournees/next-best-visits/learning/status', async (req, res) => {
  try {
    const status = await getSalesLearningStatus(queryAsync, {
      baseDir: __dirname,
      feedbackFilters: {
        start_date: req.query?.start_date,
        end_date: req.query?.end_date,
        commercial_codes: req.query?.commercial_codes
      }
    })

    return res.json({
      status: 'success',
      ...status
    })
  } catch (error) {
    const statusCode = /start_date|end_date/i.test(String(error.message || '')) ? 400 : 500
    console.error('Erreur statut learning next-best-visits:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le statut learning V2.'
    })
  }
})

app.post('/api/tournees/next-best-visits/learning/retrain-candidate', async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    const result = await retrainSalesLearningCandidate({
      queryAsync,
      baseDir: __dirname,
      feedbackFilters: {
        start_date: rawBody.start_date,
        end_date: rawBody.end_date,
        commercial_codes: rawBody.commercial_codes
      }
    })

    return res.json(result)
  } catch (error) {
    const statusCode = /start_date|end_date/i.test(String(error.message || '')) ? 400 : 500
    console.error('Erreur retrain candidat next-best-visits:', error.message)
    return res.status(statusCode).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le retrain candidat V2.'
    })
  }
})

app.post('/api/tournees/next-best-visits/learning/promote-candidate', async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    const result = await promoteSalesLearningCandidate({
      queryAsync,
      baseDir: __dirname,
      candidateVersion: rawBody.candidate_version,
      reloadPredictionService: reloadIaModelsFromFlask,
      fetchPredictionServiceStatus: fetchIaModelStatusFromFlask,
      invalidateModelDependentCaches: invalidateSalesLearningModelDependentCaches
    })

    return res.json(result)
  } catch (error) {
    console.error('Erreur promotion candidat next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la promotion du candidat V2.'
    })
  }
})

app.post('/api/tournees/next-best-visits/learning/rollback', async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    const result = await rollbackSalesLearningModel({
      queryAsync,
      baseDir: __dirname,
      rollbackTargetVersion: rawBody.model_version,
      reloadPredictionService: reloadIaModelsFromFlask,
      fetchPredictionServiceStatus: fetchIaModelStatusFromFlask,
      invalidateModelDependentCaches: invalidateSalesLearningModelDependentCaches
    })

    return res.json(result)
  } catch (error) {
    console.error('Erreur rollback modele next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le rollback du modele V2.'
    })
  }
})

app.post('/api/tournees/next-best-visits/learning/run-cycle', async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    const result = await runAutomaticSalesLearningCycle({
      force: Boolean(rawBody.force),
      trigger: Boolean(rawBody.force) ? 'manual_retry' : 'manual_check'
    })

    return res.json(result)
  } catch (error) {
    console.error('Erreur cycle automatique learning next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant le cycle learning V2.'
    })
  }
})

async function handleNextBestVisitRoute(req, res, dependencyOverrides = {}) {
  const httpStartedAt = Date.now()
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}
  const generateNextBestVisitPlanImpl = typeof dependencyOverrides.generateNextBestVisitPlan === 'function'
    ? dependencyOverrides.generateNextBestVisitPlan
    : generateNextBestVisitPlan
  const validateNextBestVisitHttpRequestImpl = typeof dependencyOverrides.validateNextBestVisitHttpRequest === 'function'
    ? dependencyOverrides.validateNextBestVisitHttpRequest
    : validateNextBestVisitHttpRequest
  const fetchCommercialOptionsImpl = typeof dependencyOverrides.fetchCommercialOptions === 'function'
    ? dependencyOverrides.fetchCommercialOptions
    : fetchCommercialOptions
  const todayIso = String(
    dependencyOverrides.todayIso ||
    req?.app?.locals?.todayIsoForTests ||
    businessTodayIso()
  ).trim()

  try {
    const validation = await validateNextBestVisitHttpRequestImpl(rawBody, {
      fetchCommercialOptions: fetchCommercialOptionsImpl,
      todayIso
    })

    if (!validation.valid) {
      return res.status(400).json({
        status: 'invalid_parameters',
        message: validation.message
      })
    }

    const payload = await generateNextBestVisitPlanImpl(validation.normalizedBody, {
      fetchCommercialOptions: fetchCommercialOptionsImpl,
      fetchCoverageActiveClients,
      loadCoverageConstraints: async params => loadCoverageConstraints(params, {
        queryAsync,
        database: DB_CONFIG.database
      }),
      fetchAiPredictionsForClientBatch,
      queryAsync,
      withTransaction,
      sharedDepotOrigin: SHARED_DEPOT_ORIGIN,
      loadPredictionReference: () => loadPredictionReference(__dirname)
    })

    const performance = payload?.meta?.performance && typeof payload.meta.performance === 'object'
      ? payload.meta.performance
      : { stages: [] }
    const stages = [
      ...(Array.isArray(performance.stages) ? performance.stages : []),
      {
        stage: 'total_http',
        duration_ms: Math.max(0, Date.now() - httpStartedAt)
      }
    ]
    const excludedFromCoverage = new Set(['total_service', 'total_http', 'load_or_build_cadence_profiles'])
    const totalHttpMs = stages
      .filter(stage => stage.stage === 'total_http')
      .reduce((sum, stage) => sum + Math.max(0, Math.round(Number(stage.duration_ms || 0))), 0)
    const explainedMs = stages
      .filter(stage => !excludedFromCoverage.has(stage.stage))
      .reduce((sum, stage) => sum + Math.max(0, Math.round(Number(stage.duration_ms || 0))), 0)
    const boundedExplainedMs = totalHttpMs > 0 ? Math.min(explainedMs, totalHttpMs) : explainedMs
    const responsePayload = {
      ...payload,
      meta: {
        ...(payload?.meta && typeof payload.meta === 'object' ? payload.meta : {}),
        performance: {
          ...performance,
          stages,
          unaccounted_time_ms: totalHttpMs > 0 ? Math.max(0, totalHttpMs - boundedExplainedMs) : 0,
          timing_coverage_rate: totalHttpMs > 0 ? Math.round((boundedExplainedMs / totalHttpMs) * 1000) / 10 : null
        }
      }
    }

    if (String(responsePayload?.status || '').startsWith('profile_snapshot_')) {
      return res.status(409).json(responsePayload)
    }

    if (String(responsePayload?.status || '').trim() === 'invalid_parameters') {
      return res.status(400).json(responsePayload)
    }

    return res.json(responsePayload)
  } catch (error) {
    console.error('Erreur V2 next-best-visits:', error.message)
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la generation V2.'
    })
  }
}

app.post('/api/tournees/next-best-visits', persistGeneratedDraft(planDraftService, 'sales_v2'), async (req, res) => {
  return handleNextBestVisitRoute(req, res)
})

registerNextBestVisitValidationLabRoutes(app, {
  env: process.env
})

app.post('/api/tournees/coverage-plan/analyze', async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}

  try {
    const planningContext = await buildCoveragePlanningContext(rawBody)
    if (planningContext.invalidResponse) {
      return res.json(planningContext.invalidResponse)
    }
    if (planningContext.emptyResponse) {
      return res.json({
        status: 'feasible',
        analysis: {
          clients_to_cover: 0,
          selected_commercials_count: planningContext.selectedCommercials.length,
          active_days_count: planningContext.activeDaysCount,
          theoretical_total_slots: planningContext.theoreticalTotalSlots,
          total_slots: planningContext.totalSlots,
          capacity_total: planningContext.totalConfiguredCapacity,
          required_average_per_slot: 0,
          user_max_capacity: planningContext.requestedUserMaxVisits,
          adjusted_target_max_capacity: planningContext.adjustedTargetMaxVisitsPerSlot,
          hard_physical_max_capacity: planningContext.maxHardPhysicalMaxVisitsPerSlot || null,
          recommended_max_capacity: planningContext.recommendedMaxVisitsPerSlot,
          resolved_max_capacity: planningContext.resolvedMaxVisitsPerSlot,
          capacity_mode: planningContext.capacityMode || COVERAGE_CAPACITY_MODE_UNKNOWN,
          operational_capacity_known: Boolean(planningContext.operationalCapacityKnown),
          sales_activity_proxy_total: Number(planningContext.salesActivityProxyTotal || 0),
          estimated_extra_commercial_days: null,
          manual_capacity_override: planningContext.requestedManualMaxVisits !== null,
          unavailable_slots_removed: Math.max(0, planningContext.theoreticalTotalSlots - planningContext.totalSlots),
          operational_status: 'unknown',
          operational_status_label: 'Capacite terrain non mesuree',
          status_label: 'capacite_terrain_non_mesuree',
          blocking_reasons: []
        },
        request_context: planningContext.emptyResponse.request_context,
        message: 'Aucun client actif a couvrir sur la periode analysee.'
      })
    }

    const analysisPayload = {
      ...planningContext.optimizerPayload,
      strict_ca: planningContext.strictCa || planningContext.minDailyCaPerCommercial > 0
    }
    const analysisResponse = await fetchOrToolsCoverageAnalysis(analysisPayload)
    const analysisResult = analysisResponse?.data && typeof analysisResponse.data === 'object'
      ? analysisResponse.data
      : {}
    const blockingReasons = buildCoverageBlockingReasons({
      analysisResult,
      planningContext
    })
    const adjustedMessage = 'Certains parametres ont ete ajustes afin d assurer la meilleure couverture possible.'
    const operational = analysisResult.operational && typeof analysisResult.operational === 'object'
      ? analysisResult.operational
      : {}
    const capacityMode = String(
      operational.capacity_mode ||
      planningContext.capacityMode ||
      COVERAGE_CAPACITY_MODE_UNKNOWN
    ).trim() || COVERAGE_CAPACITY_MODE_UNKNOWN
    const operationalCapacityKnown = Boolean(
      operational.operational_capacity_known ??
      planningContext.operationalCapacityKnown
    )
    const operationalMessage = !operationalCapacityKnown && capacityMode === COVERAGE_CAPACITY_MODE_SALES_PROXY
      ? 'Le plan couvre les clients et repartit la charge selon l activite de vente historique. La faisabilite terrain reste a confirmer, car les visites reelles, les durees et les temps de trajet ne sont pas encore mesures.'
      : (
        operational.status === 'under_tension' || operational.status === 'critical_overload'
      )
        ? 'La couverture complete necessite une charge superieure aux capacites historiques. Consultez les commerciaux surcharges ou augmentez la periode / les ressources.'
        : null

    return res.json({
      status: analysisResult.status || 'error',
      analysis: {
        clients_to_cover: Number(analysisResult?.feasibility?.clients_to_cover || 0),
        selected_commercials_count: planningContext.selectedCommercials.length,
        selected_clients_count: planningContext.selectedClientsCount || 0,
        active_days_count: planningContext.activeDaysCount,
        theoretical_total_slots: planningContext.theoreticalTotalSlots,
        total_slots: planningContext.totalSlots,
        capacity_total: planningContext.totalConfiguredCapacity,
        required_average_per_slot: Number(analysisResult?.feasibility?.required_average_per_slot || 0),
        user_max_capacity: planningContext.requestedUserMaxVisits,
        adjusted_target_max_capacity: planningContext.adjustedTargetMaxVisitsPerSlot,
        hard_physical_max_capacity: planningContext.maxHardPhysicalMaxVisitsPerSlot || null,
        recommended_max_capacity: planningContext.recommendedMaxVisitsPerSlot,
        resolved_max_capacity: planningContext.resolvedMaxVisitsPerSlot,
        capacity_mode: capacityMode,
        operational_capacity_known: operationalCapacityKnown,
        sales_activity_proxy_total: Number(operational.sales_activity_proxy_total || 0),
        required_to_sales_proxy_ratio: Number(operational.required_to_sales_proxy_ratio || 0),
        total_historical_capacity: Number(operational.total_historical_capacity || 0),
        total_required_clients: Number(operational.total_required_clients || 0),
        operational_capacity_gap: Number(operational.operational_capacity_gap || 0),
        required_capacity_multiplier: Number(operational.required_capacity_multiplier || 0),
        estimated_extra_slots_needed: operational.estimated_extra_slots_needed == null ? null : Number(operational.estimated_extra_slots_needed || 0),
        estimated_extra_commercial_days: operational.estimated_extra_commercial_days == null ? null : Number(operational.estimated_extra_commercial_days || 0),
        estimated_extra_commercial_days_needed: operational.estimated_extra_commercial_days == null ? null : Number(operational.estimated_extra_commercial_days || 0),
        operational_status: String(operational.status || 'unknown'),
        operational_status_label: String(operational.status_label || 'Capacite terrain non mesuree'),
        manual_capacity_override: planningContext.requestedManualMaxVisits !== null,
        unavailable_slots_removed: Math.max(0, planningContext.theoreticalTotalSlots - planningContext.totalSlots),
        status_label: !operationalCapacityKnown && capacityMode === COVERAGE_CAPACITY_MODE_SALES_PROXY
          ? 'capacite_terrain_non_mesuree'
          : analysisResult.status === 'feasible'
          ? String(operational.status_label || 'realisable_theoriquement').replaceAll(' ', '_').toLowerCase()
          : 'physiquement_impossible',
        blocking_reasons: blockingReasons,
        strict_ca_enabled: planningContext.strictCa
      },
      operational,
      request_context: buildCoverageRequestContext(planningContext, analysisPayload.strict_ca),
      message: blockingReasons.length
        ? blockingReasons.map(item => item.title).join(' - ')
        : operationalMessage
          ? operationalMessage
        : hasCoverageAdjustedParameters(planningContext)
          ? adjustedMessage
          : 'La configuration est realisable avec la capacite ajustee.'
    })
  } catch (error) {
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant l analyse de faisabilite coverage.'
    })
  }
})

app.get('/api/tournees/coverage-constraints/diagnostic', async (req, res) => {
  try {
    const rawInput = buildCoveragePlanInputFromQuery(req.query || {})
    const todayIso = businessTodayIso()
    const startDate = normalizeDateOnly(rawInput.start_date || rawInput.planning_start_date) || todayIso
    const planningDays = Math.max(1, Math.min(60, Number.parseInt(rawInput.planning_horizon_days ?? rawInput.period_days ?? rawInput.planning_days, 10) || 14))
    const workingDaySelection = parseWorkingDaySelection(rawInput.working_days)
    const planningDaysList = buildWorkingDays(startDate, planningDays)
      .filter(day => workingDaySelection.includes(day.dayIndex))

    if (!planningDaysList.length) {
      return res.status(400).json({
        error: 'Aucun jour travaille n est selectionne sur la periode demandee.'
      })
    }

    const allCommercials = await fetchCommercialOptions()
    const selectedCommercialCodes = parseCommercialSelection(rawInput.commercials)
    const selectedCommercials = selectedCommercialCodes.length
      ? allCommercials.filter(item => selectedCommercialCodes.includes(item.value))
      : allCommercials
    const allCommercialsSelected = (
      allCommercials.length > 0 &&
      selectedCommercials.length === allCommercials.length
    )

    if (!selectedCommercials.length) {
      return res.status(400).json({
        error: 'Aucun commercial actif disponible pour le diagnostic coverage.'
      })
    }

    const selectedClientIds = parseClientSelection(rawInput.clients ?? rawInput.client_ids ?? rawInput.client_codes)
    const clientIds = await fetchCoverageConstraintClientIds({
      selectedCommercialCodes: selectedCommercials.map(item => item.value),
      selectedClientIds,
      allCommercialsSelected
    })
    const endDate = planningDaysList[planningDaysList.length - 1]?.date || startDate
    const coverageConstraints = await loadCoverageConstraints({
      startDate,
      endDate,
      commercialCodes: selectedCommercials.map(item => item.value),
      clientIds
    }, {
      queryAsync,
      database: DB_CONFIG.database
    })

    return res.json(
      buildCoverageConstraintsDiagnosticResponse(coverageConstraints, {
        startDate,
        endDate,
        commercialsChecked: selectedCommercials.length,
        clientsChecked: clientIds.length
      })
    )
  } catch (error) {
    return res.status(500).json({
      error: error.message || 'Erreur inattendue pendant le diagnostic des contraintes coverage.'
    })
  }
})

app.post('/api/tournees/coverage-plan', persistGeneratedDraft(planDraftService, 'coverage'), async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {}
  const dateError = getPlanDateError({
    datePrecise: rawBody.start_date || rawBody.planning_start_date || businessTodayIso()
  })
  if (dateError) return res.status(400).json({ status: 'invalid_parameters', message: dateError })

  try {
    const result = await generateCoveragePlanResponse(rawBody)
    return res.status(result.statusCode || 200).json(result.payload)
  } catch (error) {
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur inattendue pendant la generation du plan de couverture.'
    })
  }
})

app.get('/api/tournees/coverage-plan', async (req, res) => {
  try {
    const proxyResponse = await axios.post(
      `http://127.0.0.1:${PORT}/api/tournees/coverage-plan`,
      buildCoveragePlanInputFromQuery(req.query),
      {
        timeout: 300000,
        headers: {
          'x-internal-coverage-proxy': '1'
        }
      }
    )
    return res.status(proxyResponse.status).json(proxyResponse.data)
  } catch (error) {
    if (error.response) {
      return res.status(error.response.status || 500).json(error.response.data)
    }
    return res.status(500).json({
      status: 'error',
      message: error.message || 'Erreur interne pendant le proxy coverage GET -> POST.'
    })
  }
})

const FUTURE_SALES_AI_UNAVAILABLE_MESSAGE = "Le plan de vente future est indisponible car le moteur IA n'a pas pu calculer les predictions."
const FUTURE_SALES_AI_TRANSPORT_MESSAGE = "Le plan de vente future est indisponible car le moteur IA est temporairement injoignable. Reessayez dans quelques instants."

function buildFutureSalesAiUnavailableMessage(aiPayload = null) {
  const upstreamMessage = typeof aiPayload?.message === 'string'
    ? aiPayload.message.trim()
    : ''

  if (upstreamMessage) {
    return `${FUTURE_SALES_AI_UNAVAILABLE_MESSAGE} ${upstreamMessage}`
  }

  return FUTURE_SALES_AI_UNAVAILABLE_MESSAGE
}

function buildFutureSalesAiUnavailableResponse(aiPayload = null) {
  const predictionRunCode = typeof aiPayload?.prediction_run_code === 'string' && aiPayload.prediction_run_code.trim()
    ? aiPayload.prediction_run_code.trim()
    : null
  const body = {
    status: 'error',
    message: buildFutureSalesAiUnavailableMessage(aiPayload)
  }

  if (predictionRunCode) {
    body.prediction_run_code = predictionRunCode
  }

  return {
    ok: false,
    statusCode: 503,
    body
  }
}

function buildFutureSalesAiTransportFailureResponse() {
  return {
    ok: false,
    statusCode: 503,
    body: {
      status: 'error',
      message: FUTURE_SALES_AI_TRANSPORT_MESSAGE
    }
  }
}

// Classe un libelle de produit / sous-famille dans agro / chips / bur avec les memes
// mots-cles que le rapprochement des ventes reelles (chemin "passe").
function classifySalesProductCategory(productName) {
  const upper = String(productName || '').toUpperCase()
  if (upper.includes('CHIPS') || upper.includes('SNACK') || upper.includes('CHAMALLOW') || upper.includes('BISCUIT')) {
    return 'chips'
  }
  if (upper.includes('BUR') || upper.includes('PAPIER')) {
    return 'bur'
  }
  return 'agro'
}

// Repartit une quantite totale entre agro / chips / bur d'apres la composition REELLE du
// panier predit (produits du client), et non un ratio fixe. Retombe sur 45/35/20 seulement
// si le panier ne porte aucun produit exploitable.
function splitPredictedBasketByCategory(produits = [], totalQuantity = 0) {
  const total = Math.max(0, Math.round(Number(totalQuantity) || 0))
  const list = Array.isArray(produits) ? produits : []
  const weights = { agro: 0, chips: 0, bur: 0 }
  let weightTotal = 0
  for (const produit of list) {
    const quantite = Math.max(0, Number(produit?.quantite) || 0)
    if (quantite <= 0) continue
    weights[classifySalesProductCategory(produit?.nom)] += quantite
    weightTotal += quantite
  }

  let source = 'predicted_basket'
  if (weightTotal <= 0) {
    weights.agro = 0.45
    weights.chips = 0.35
    weights.bur = 0.20
    weightTotal = 1
    source = 'flat_default_ratio'
  }

  const agro = Math.floor(total * (weights.agro / weightTotal))
  const chips = Math.floor(total * (weights.chips / weightTotal))
  let bur = Math.floor(total * (weights.bur / weightTotal))
  // Le reliquat d'arrondi va a la categorie dominante pour que la somme == total.
  const remainder = total - (agro + chips + bur)
  const split = { agro, chips, bur }
  if (remainder > 0) {
    const dominant = Object.entries(weights).sort((a, b) => b[1] - a[1])[0][0]
    split[dominant] += remainder
  }
  return { ...split, category_split_source: source }
}

function normalizePredictionBasketProducts(rawDetails) {
  if (!rawDetails || typeof rawDetails !== 'object' || Array.isArray(rawDetails)) {
    return []
  }

  return Object.entries(rawDetails)
    .map(([nom, quantite]) => {
      const normalizedName = String(nom || '').trim()
      const normalizedQuantity = roundScore(Number(quantite || 0))
      if (!normalizedName || !Number.isFinite(normalizedQuantity) || normalizedQuantity <= 0) {
        return null
      }
      return {
        nom: normalizedName,
        quantite: normalizedQuantity
      }
    })
    .filter(Boolean)
    .sort((a, b) => Number(b.quantite || 0) - Number(a.quantite || 0))
}

function buildSalesPredictionBasket(rawPrediction = null) {
  const produits = normalizePredictionBasketProducts(rawPrediction?.details)
  const totalQuantity = roundScore(
    produits.reduce((sum, produit) => sum + Number(produit.quantite || 0), 0)
  )

  return {
    produits,
    totalQuantity,
    details: Object.fromEntries(
      produits.map(produit => [produit.nom, produit.quantite])
    )
  }
}

function normalizeLoggedSalesPredictionEntry(rawPrediction = null) {
  if (!rawPrediction || typeof rawPrediction !== 'object' || Array.isArray(rawPrediction)) {
    return null
  }

  const basket = buildSalesPredictionBasket(rawPrediction)
  return {
    ...rawPrediction,
    qte: basket.totalQuantity,
    details: basket.details
  }
}

function normalizeLoggedSalesPredictions(predictions) {
  if (!predictions || typeof predictions !== 'object' || Array.isArray(predictions)) {
    return {}
  }

  return Object.entries(predictions).reduce((accumulator, [clientCode, rawPrediction]) => {
    const normalizedClientCode = String(clientCode || '').trim()
    const normalizedPrediction = normalizeLoggedSalesPredictionEntry(rawPrediction)
    if (normalizedClientCode && normalizedPrediction) {
      accumulator[normalizedClientCode] = normalizedPrediction
    }
    return accumulator
  }, {})
}

function normalizeFutureSalesAiResult(aiResponse) {
  const payload = aiResponse?.data ?? null

  if (!payload || payload.status !== 'success') {
    return buildFutureSalesAiUnavailableResponse(payload)
  }

  const predictions = payload.predictions && typeof payload.predictions === 'object' && !Array.isArray(payload.predictions)
    ? normalizeLoggedSalesPredictions(payload.predictions)
    : {}

  return {
    ok: true,
    predictions,
    predictionRunCode: typeof payload.prediction_run_code === 'string' && payload.prediction_run_code.trim()
      ? payload.prediction_run_code.trim()
      : null
  }
}

app.get('/api/tournees/plan', persistGeneratedDraft(planDraftService, 'dashboard'), async (req, res) => {
  // Reference apprise par le modele en production : meme score "x la moyenne" que le plan V2.
  const dashboardPredictionReference = loadPredictionReference(__dirname)
  const date_precise = req.query.date_precise || businessTodayIso()
  const date_debut = req.query.date_debut
  const date_fin = req.query.date_fin
  const commercial = req.query.commercial
  const route = req.query.route
  const modeTournee = req.query.mode_tournee === 'recouvrement' ? 'recouvrement' : 'vente'
  const parsedTopClients = parseInt(req.query.top_clients, 10)
  const topClients = Number.isFinite(parsedTopClients) && parsedTopClients > 0
    ? Math.max(1, parsedTopClients)
    : null
  const targetChiffre = Math.max(0, parseFloat(req.query.target_chiffre || '0') || 0)

  const useRange = Boolean(date_debut && date_fin)
  const dateReference = useRange ? date_fin : date_precise
  const datePrediction = useRange ? date_debut : date_precise

  const dateError = getPlanDateError({
    modeTournee,
    datePrecise: date_precise,
    dateDebut: date_debut,
    dateFin: date_fin
  })
  if (dateError) {
    return res.status(400).json({
      status: 'error',
      message: dateError
    })
  }

  const depotOrigin = await resolveDepotOrigin(route, commercial)

  // Le commercial est la selection AUTORITAIRE. Route et Commercial sont deux filtres
  // combines en ET : si la route demandee n'est pas la route REELLE (dominante) du
  // commercial selectionne (ex. Route 1 + commercial2, qui est en realite sur Route 2 a
  // 401 clients pres, la presence de 1 client isole sur Route 1 est du bruit, pas une
  // vraie affectation), on ne renvoie plus une liste quasi-vide en accusant l'IA -> on
  // abandonne le filtre route et on garde le commercial (source de verite), en le
  // signalant dans la reponse (route_filter_dropped / requested_route / effective_route /
  // dominant_route) pour que le front puisse realigner le select Route sur la vraie route
  // du commercial. On compare a la route DOMINANTE (pas juste "existe-t-il 1 client"),
  // pour ne pas se faire piloter par du bruit de donnees.
  // Un commercial peut avoir de vrais clients sur PLUSIEURS routes (pas juste du bruit) :
  // imposer route ET commercial en meme temps exclut alors une partie reelle de son
  // portefeuille quelle que soit la route choisie. Des qu'un commercial est selectionne,
  // Route devient donc purement informatif : on montre TOUS ses clients actifs, quelle que
  // soit leur route. Route ne filtre reellement que quand AUCUN commercial n'est choisi
  // (parcours par route, tous commerciaux confondus).
  let effectiveRoute = route
  let routeFilterDropped = false
  let dominantRoute = null
  if (route && commercial) {
    const routeCountRows = await queryAsync(
      `SELECT routing_code AS route, COUNT(*) AS c
       FROM clients
       WHERE deleted_at IS NULL AND isactif = '1' AND user_code = ?
         AND routing_code IS NOT NULL AND routing_code <> ''
       GROUP BY routing_code
       ORDER BY c DESC`,
      [commercial]
    )
    dominantRoute = resolveDominantRoute(routeCountRows)
    routeFilterDropped = true
    effectiveRoute = null
  }
  const routeFilterMeta = {
    requested_route: route || null,
    effective_route: effectiveRoute || null,
    dominant_route: dominantRoute,
    route_filter_dropped: routeFilterDropped
  }

  let sqlClients = `
    SELECT
      c.id AS client_id,
      c.code AS nbr_client,
      CAST(COALESCE(c.plafond_credit, '0') AS DECIMAL(15,3)) AS plafond,
      CAST(COALESCE(c.encours_actuelement, '0') AS DECIMAL(15,3)) AS encours_credit,
      CAST(COALESCE(c.delai_paiement, '0') AS DECIMAL(15,3)) AS delai_paiement,
      c.potentiel,
      ? AS date_jour, CONCAT('Comm ', COALESCE(c.user_code, '-'), ' - ', COALESCE(c.delegation, 'Zone inconnue')) AS commercia_zone,
      COALESCE(c.region, 'Non Definie') AS region,
      (CASE WHEN CAST(COALESCE(c.encours_actuelement, '0') AS DECIMAL) > 0 THEN 1 ELSE 0 END) AS recouvrement_reel,
      c.nom, c.adresse_facturation AS adresse,
      c.latitude AS latitude, c.longitude AS longitude
    FROM clients c
    WHERE c.deleted_at IS NULL AND c.isactif = '1'
  `
  const params = [dateReference]
  if (effectiveRoute) { sqlClients += ' AND c.routing_code = ?'; params.push(effectiveRoute) }
  if (commercial) { sqlClients += ' AND c.user_code = ?'; params.push(commercial) }

  queryDb(sqlClients, params, async (err, clients) => {
    if (err) return res.status(500).json({ error: err.message })
    const { distanceMap, maxDistance } = buildDistanceMap(clients)

    let iaAgro = 0
    let iaChips = 0
    let iaBur = 0
    let tourneesFormattees = []

    if (modeTournee === 'recouvrement') {
      try {
        let recoveryOutcomeAdjustments = null
        try {
          recoveryOutcomeAdjustments = await loadRecoveryOutcomeAdjustments(queryAsync, {
            clientCodes: clients.map(clientRow => clientRow.nbr_client ?? clientRow.client_code).filter(Boolean),
            referenceDate: dateReference
          })
        } catch (adjustmentError) {
          recoveryOutcomeAdjustments = null
        }

        const recoveryProfiles = await loadRecoveryProfiles({
          clientIds: clients.map(clientRow => clientRow.client_id),
          referenceDate: dateReference,
          connection: null,
          queryRows: getSharedCoverageRecoveryQueryRows(),
          clientRows: clients,
          outcomeAdjustmentsByClientCode: recoveryOutcomeAdjustments,
          logger: console
        })

        const recoveryBuild = buildRecoveryPlanRowsFromProfiles({
          profiles: recoveryProfiles,
          clients,
          distanceMap,
          maxDistanceKm: maxDistance
        })

        tourneesFormattees = recoveryBuild.rows

        // En recouvrement, le "seuil" saisi est un seuil d'ENCOURS (dette cumulee), pas un
        // objectif de collecte : on cumule donc encours_credit.
        // Sans "Nombre de clients" saisi, on plafonne a la capacite reelle du commercial
        // (meme source que le Plan de Recouvrement) : les N plus urgents sont retenus, le
        // reste est renvoye "a reporter" (suggestions_ajout).
        const recoveryCapacity = topClients
          ? { applied: false, reason: 'user_top_clients', max_clients: topClients }
          : await resolveDashboardRecoveryCapacity({
              commercialCode: commercial,
              startDate: useRange ? date_debut : dateReference,
              endDate: useRange ? date_fin : dateReference
            })
        const recoveryMaxClients = topClients || (recoveryCapacity.applied ? recoveryCapacity.max_clients : null)
        const recoverySelection = splitClientObjective(tourneesFormattees, recoveryMaxClients, targetChiffre, { accrualField: 'encours_credit' })
        tourneesFormattees = recoverySelection.selected
        return envoyerReponse(res, tourneesFormattees, dateReference, 0, 0, 0, depotOrigin, {
          mode: modeTournee,
          ...routeFilterMeta,
          recovery_filter_mode: recoveryBuild.recoveryFilterMode,
          recovery_history: summarizeRecoveryHistoryCoverage(recoveryProfiles),
          recovery_strict_count: recoveryBuild.strict_count,
          recovery_relaxed_count: recoveryBuild.relaxed_count,
          recovery_eligible_count: recoveryBuild.rows.length,
          recovery_capacity: {
            ...recoveryCapacity,
            deferred_count: recoverySelection.suggestions.length
          },
          suggestions_ajout: recoverySelection.suggestions
        })
      } catch (errRecouvrement) {
        return res.status(500).json({ error: errRecouvrement.message })
      }
    }

    const dueClients = await filterClientsByCadenceDueStatus({
      clients,
      targetDateIso: datePrediction,
      sourceContext: 'tournees_plan_future'
    })

    // Clients PRIORITAIRES du portefeuille (client regulier en retard sur son rythme, nouveau
    // client), projetes au jour de la tournee. Les credits ne sont pas ici : ils relevent de
    // la tournee de recouvrement. Ils entrent dans la tournee
    // meme s'ils ne sont pas "dus" selon la cadence ; l'IA les classe ensuite avec les autres
    // selon l'urgence (priorite = max(urgence, score IA)). Portefeuille indisponible : la
    // tournee reste celle de l'IA seule.
    const urgencyByCode = new Map()
    try {
      const portfolio = await clientPortfolioService.getPortfolio()
      const scopeCodes = new Set(clients.map(clientRow => String(clientRow.nbr_client || '').trim()))
      // On ne projette que d'aujourd'hui au jour de la tournee : si la base s'arrete avant
      // aujourd'hui, les jours manquants ne sont PAS des jours sans achat (on ne sait pas).
      const todayIso = businessTodayIso()
      const projectionStart = portfolio.reference > todayIso ? portfolio.reference : todayIso
      portfolio.rows.forEach(row => {
        if (!scopeCodes.has(row.code)) return
        // Tournee de VENTE : retard et nouveaux clients seulement, le credit releve du recouvrement.
        const urgency = computeVisitUrgency(projectPortfolioRowToDate(row, datePrediction, projectionStart), { includeCredit: false })
        if (urgency) urgencyByCode.set(row.code, urgency)
      })
    } catch (portfolioError) {
      console.warn('[PLAN] Portefeuille clients indisponible, tournee IA seule :', portfolioError.message)
    }
    const dueClientCodes = new Set((Array.isArray(dueClients) ? dueClients : []).map(row => String(row?.nbr_client || '').trim()))
    const urgentExtraClients = clients.filter(clientRow => {
      const code = String(clientRow.nbr_client || '').trim()
      return !dueClientCodes.has(code) && (urgencyByCode.get(code)?.score || 0) > 0
    })
    const planCandidates = [...(Array.isArray(dueClients) ? dueClients : []), ...urgentExtraClients]

    let aiPredictions = {}
    let predictionRunCode = null
    try {
      // Predictions limitees aux clients dus a la date demandee + clients prioritaires.
      const scopedClientCodes = planCandidates
        .map(row => String(row?.nbr_client || '').trim())
        .filter(Boolean)
      const { response: aiResponse, loggingResult } = await fetchLoggedAiPredictions(
        {
          date: datePrediction,
          client_codes: scopedClientCodes,
          // "Nombre de clients" saisi par l'utilisateur : sans ca, l'IA plafonne sa propre
          // selection a son estimation interne (~20 par defaut) et ignore silencieusement
          // ce que l'utilisateur a demande.
          ...(topClients ? { max_clients: topClients } : {})
        },
        {
          sourceContext: 'tournees_plan_future',
          sourceMode: modeTournee,
          requestRouteCode: route || null,
          requestCommercialCode: commercial || null,
          requestTopClients: topClients,
          requestTargetChiffre: targetChiffre,
          requestContext: {
            date_reference: dateReference,
            date_prediction: datePrediction,
            use_range: useRange,
            route_code: route || null,
            commercial_code: commercial || null
          }
        },
        {
          bypassPersistentCache: true
        }
      )
      const normalizedAiResult = normalizeFutureSalesAiResult(aiResponse)
      predictionRunCode = normalizedAiResult.predictionRunCode || loggingResult?.runCode || null

      if (!normalizedAiResult.ok) {
        if (predictionRunCode && !normalizedAiResult.body.prediction_run_code) {
          normalizedAiResult.body.prediction_run_code = predictionRunCode
        }
        return res.status(normalizedAiResult.statusCode).json(normalizedAiResult.body)
      }

      aiPredictions = normalizedAiResult.predictions
    } catch (error) {
      console.error('Serveur Python (api_ia.py) injoignable.', error)
      const transportFailure = buildFutureSalesAiTransportFailureResponse()
      return res.status(transportFailure.statusCode).json(transportFailure.body)
    }

    const maxPredFuture = clients.reduce((max, c) => {
      const clientCodeStr = String(c.nbr_client || '').trim()
      const iaData = aiPredictions[clientCodeStr]
      return Math.max(max, iaData ? (iaData.chiffre || 0) : 0)
    }, 0)

    const tousLesClients = planCandidates.map(c => {
      const clientCodeStr = String(c.nbr_client || '').trim()
      const iaData = aiPredictions[clientCodeStr]
      const urgency = urgencyByCode.get(clientCodeStr) || null
      const predictionBasket = buildSalesPredictionBasket(iaData)

      const probAchat = iaData ? (iaData.prob_achat || 0) : 0
      const habitScore = iaData ? (iaData.habit_score || 0) : 0
      const recencyScore = iaData ? (iaData.recency_score || 0) : 0
      const qteRecoIA = iaData ? predictionBasket.totalQuantity : 0
      const vnPreditIA = iaData ? iaData.chiffre : 0
      const caIfBuyIA = iaData ? (iaData.ca_if_buy || 0) : 0
      const distanceKm = distanceMap.get(String(c.nbr_client)) || 0
      // Score VENTE unifie (meme fonction que le plan de tournee V2), mode
      // "dashboard_today" = strictement les 2 composantes de l'ancien score.
      const scoreIA = iaData
        ? computeSalesVisitScore({
          predicted_ca: vnPreditIA,
          purchase_probability: probAchat,
          habit_score: habitScore,
          recency_score: recencyScore,
          distance_km: distanceKm
        }, { objectiveMode: 'dashboard_today', predictionReference: dashboardPredictionReference }).score
        : 0
      // La viabilite se juge sur le signal de prediction (proba/CA), PAS sur la capacite a
      // repartir une quantite en unites entieres par produit : un client avec une vraie
      // proba/CA predite mais dont la quantite arrondit a 0 (ou sans preference produit
      // connue) reste un client viable a visiter, juste sans panier detaille (cf
      // basket_allocation_status cote Python). Avant, il disparaissait entierement du
      // dashboard alors que le plan de tournee V2 le montrait.
      const isViable = iaData
        ? (
          isViablePurchaseProbability(probAchat, dashboardPredictionReference, 8) ||
          isLikelyExpectedCa(vnPreditIA, dashboardPredictionReference, 8) ||
          caIfBuyIA >= 35 ||
          qteRecoIA >= 1
        )
        : false

      const produits = predictionBasket.produits
      // Repartition agro/chips/bur d'apres la composition reelle du panier predit
      // (plus un ratio fixe 45/35/20).
      const categorySplit = splitPredictedBasketByCategory(produits, qteRecoIA)
      const clientAgro = categorySplit.agro
      const clientChips = categorySplit.chips
      const clientBur = categorySplit.bur

      return {
        client_id: c.client_id,
        nbr_client: c.nbr_client,
        chiffre_brut: vnPreditIA,
        chiffre: `${vnPreditIA.toFixed(1)} TND`,
        vente_reelle: 0,
        score_ia: scoreIA,
        qte_reco: qteRecoIA,
        details: { agro: clientAgro, chips: clientChips, bur: clientBur },
        category_split_source: categorySplit.category_split_source,
        produits,
        prob_achat: probAchat,
        ca_if_buy: caIfBuyIA,
        habit_score: habitScore,
        has_gps: hasValidClientGps(c),
        recency_score: recencyScore,
        distance_km: roundScore(distanceKm),
        date_jour: c.date_jour,
        commercia_zone: c.commercia_zone,
        region: c.region === 'GT' ? 'Grand Tunis' : c.region,
        recouvrement: c.recouvrement_reel,
        nom: c.nom,
        adresse: c.adresse || 'Adresse non specifiee',
        latitude: c.latitude,
        longitude: c.longitude,
        is_viable: isViable,
        // Priorite de visite = la plus forte entre l'urgence (portefeuille) et le score IA ;
        // score_ia reste le score du modele (enregistre pour l'apprentissage).
        priority_score: roundScore(Math.max(scoreIA, urgency?.score || 0)),
        priority_source: (urgency?.score || 0) > scoreIA ? 'urgence' : 'ia',
        urgency_status: urgency?.status || null,
        is_urgent: (urgency?.score || 0) > 0,
        visit_reasons: [
          ...(urgency?.reasons || []),
          ...(iaData && probAchat > 0 ? [`${Math.round(probAchat)} % de chances d'acheter (IA)`] : [])
        ],
        canonical_client_key: getClientUniqueKey(c) || getCanonicalClientKey(c.nbr_client)
      }
    }).filter(t => (t.chiffre_brut > 0 && t.is_viable) || t.is_urgent)

    // Le dashboard vente n'affiche pas les clients a quantite recommandee nulle
    // (front : dashboardRows.js, ni dans la liste, ni dans les totaux, ni dans le plan
    // valide). Ils ne doivent donc pas occuper une place du "Nombre de clients" demande :
    // avant, 30 demandes -> 30 renvoyes dont 7 a 0 unite, masques par le front -> 23
    // affiches. On ne garde que les lignes que le dashboard montre vraiment.
    tourneesFormattees = tousLesClients
      .filter(t => Number(t.qte_reco) > 0)
      .sort((a, b) => b.priority_score - a.priority_score || b.score_ia - a.score_ia)

    const futureSelection = splitClientObjective(tourneesFormattees, topClients, targetChiffre)
    tourneesFormattees = futureSelection.selected

    iaAgro = 0
    iaChips = 0
    iaBur = 0
    totalChiffre = 0

    tourneesFormattees.forEach(t => {
      iaAgro += t.details.agro
      iaChips += t.details.chips
      iaBur += t.details.bur
    })

    envoyerReponse(res, tourneesFormattees, dateReference, iaAgro, iaChips, iaBur, depotOrigin, {
      mode: modeTournee,
      ...routeFilterMeta,
      // Le dashboard ne montre que les clients dus a cette date (meme cadence que le plan
      // de tournee) : ces compteurs expliquent l'ecart avec le nombre total de clients du
      // portefeuille (route+commercial) si besoin de diagnostiquer.
      cadence_filter_applied: true,
      cadence_candidates_count: Array.isArray(clients) ? clients.length : 0,
      cadence_due_clients_count: Array.isArray(dueClients) ? dueClients.length : 0,
      urgent_clients_count: tourneesFormattees.filter(t => t.is_urgent).length,
      urgent_added_not_due_count: urgentExtraClients.length,
      suggestions_ajout: futureSelection.suggestions,
      prediction_run_code: predictionRunCode
    })
  })
})

function envoyerReponse(res, tournees, date_precise, agro, chips, bur, depotOrigin, extra = {}) {
  const produitsTotaux = {}
  tournees.forEach(t => {
    if (t.produits && t.produits.length > 0) {
      t.produits.forEach(p => {
        if (!produitsTotaux[p.nom]) {
          produitsTotaux[p.nom] = 0
        }
        produitsTotaux[p.nom] += p.quantite
      })
    }
  })

  const produitsMappes = Object.entries(produitsTotaux)
    .map(([nom, quantite]) => ({ nom, quantite }))
    .sort((a, b) => b.quantite - a.quantite)

  const chargeTotale = {
    agro,
    chips,
    bureautique: bur,
    detailsProduits: produitsMappes
  }

  const vraiePrecision = readCurrentIaPrecisionScore()

  const itineraire = tournees.map((r, idx) => `${idx + 1}. ${r.nom} (${r.nbr_client}) - ${r.adresse || 'Adresse non specifiee'}`)
  const itineraire_geo = tournees.map((r, idx) => ({
    step: idx + 1,
    client_id: r.client_id ?? null,
    client_code: r.nbr_client,
    nom: r.nom,
    adresse: r.adresse || 'Adresse non specifiee',
    latitude: r.latitude !== undefined && r.latitude !== null ? Number(r.latitude) : null,
    longitude: r.longitude !== undefined && r.longitude !== null ? Number(r.longitude) : null,
    score_ia: r.score_ia,
    qte_reco: r.qte_reco
  }))

  res.json({
    tournees,
    total: tournees.length,
    jourSelectionne: date_precise,
    chargeTotale,
    precision_ia: vraiePrecision,
    itineraire,
    itineraire_geo,
    depot_origin: depotOrigin,
    ...extra
  })
}

// Gestionnaire d'erreurs global : sans lui, une erreur de body-parser (payload trop
// volumineux, JSON invalide) ou toute exception non interceptee dans une route est
// renvoyee par Express en HTML, sans corps JSON -> le front n'a alors aucun message
// exploitable et affiche le message brut d'axios ("Request failed with status code X").
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err)

  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({
      status: 'error',
      message: 'La tournee est trop volumineuse pour etre enregistree en une seule fois. Reduisez le nombre de clients ou contactez un administrateur.'
    })
  }

  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ status: 'error', message: 'Requete invalide (JSON mal forme).' })
  }

  console.error('Erreur non geree:', err)
  res.status(err?.status || 500).json({ status: 'error', message: 'Erreur interne du serveur.' })
})

const PORT = process.env.PORT || 5000

module.exports = {
  app,
  __testables: {
    resolveDepotOrigin,
    buildCoverageCapacityPrecheckContext,
    buildCoverageCapacityPrecheck,
    buildCoveragePlanningContext,
    buildCoveragePrecheckResponse,
    validateNextBestVisitHttpRequest,
    validateNextBestVisitBlockPlan,
    handleNextBestVisitRoute,
    handleNextBestVisitValidationRoute,
    handleCoveragePlanValidationRoute,
    fetchAiPredictionsForClientBatch,
    generateNextBestVisitPlan,
    resolveCoverageClientScope,
    countCoverageActiveClientsLight,
    buildCoveragePlanInputFromQuery,
    buildCoveragePurchaseCacheKey,
    buildCoverageRecoveryQueryRows,
    buildCoverageRecoveryPayloadFields,
    buildCoverageRequestContext,
    normalizeRecoveryCollectionTargetContext,
    buildCanonicalCoverageFunctionalSnapshot,
    computeStableObjectHash,
    computeCoverageFunctionalResultHash,
    decorateCoverageBlocks,
    resolveDashboardRecoveryCapacity,
    decorateCoverageSummary,
    buildSalesV2ValidationSeeds,
    fetchCommercialOptions,
    fetchCoverageActiveClients,
    fetchLoggedAiPredictions,
    normalizeFutureSalesAiResult,
    buildFutureSalesAiTransportFailureResponse,
    buildSalesPredictionBasket,
    normalizeLoggedSalesPredictionEntry,
    normalizeLoggedSalesPredictions,
    computePriorityScore,
    resolveDominantRoute,
    resolveSalesCadenceDueStatus,
    filterClientsByCadenceDueStatus,
    SALES_SCORE_WEIGHTS,
    SALES_EXPECTED_CA_THRESHOLDS,
    classifySalesProductCategory,
    splitPredictedBasketByCategory,
    withTransaction,
    isV2ValidationLabEnabled,
    registerNextBestVisitValidationLabRoutes,
    replaceValidatedTourneeRowsInTransaction,
    validateAndResolveValidatedTourneeStops,
    fetchValidatedSalesTours,
    fetchValidatedSalesTourDetail,
    fetchValidatedRecoveryTours,
    fetchDashboardSalesValidatedTours,
    fetchValidatedRecoveryTourDetail,
    buildValidatedRecoverySnapshot,
    persistValidatedRecoverySnapshot,
    ensureRecoveryLifecycleTables,
    loadRecoveryTourLifecycle,
    loadRecoveryVisitOutcomes,
    startRecoveryTour,
    completeRecoveryTour,
    removeRecoveryTourClient,
    recordRecoveryVisitOutcome,
    loadRecoveryOutcomeAdjustments,
    seedRecoveryVisitOutcomes,
    ensureRecoveryTourLifecycleRow,
    buildRecoveryPlanIntegrityReport,
    assertRecoveryTourValidationAllowed,
    RECOVERY_VALIDATED_TOUR_FREQUENCE,
    replaceOrCreateValidatedTourHeader,
    loadValidatedTourHeaderByCode,
    loadValidatedTourHeaderByBusinessKey,
    listValidatedTourHeaders,
    markValidatedTourInProgress,
    completeValidatedTour,
    buildValidatedTourComparison,
    loadCoverageConstraintsForApi: params => loadCoverageConstraints(params, {
      queryAsync,
      sharedDepotOrigin: SHARED_DEPOT_ORIGIN,
      depotCoordsByCode: DEPOT_COORDS_BY_CODE
    }),
    queryAsync,
    generateCoveragePlanResponse,
    coveragePurchasePredictionCache,
    aiPredictionRequestCache,
    clearAiPredictionRequestCache: () => aiPredictionRequestCache.clear(),
    sharedDepotOrigin: SHARED_DEPOT_ORIGIN,
    closeOpenHandles: () => new Promise(resolve => {
      try {
        dbPool.end(() => resolve())
      } catch (error) {
        resolve()
      }
    })
  }
}

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`Serveur API pret sur http://localhost:${PORT}`)
    stockInsights.prewarm()
  })

  let shuttingDown = false
  const shutdown = signal => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n[${signal}] Arret propre du serveur Nomadis...`)

    const forceExit = setTimeout(() => {
      console.error('Arret force apres le delai de grace (10s).')
      process.exit(1)
    }, 10000)
    forceExit.unref()

    server.close(() => {
      try {
        dbPool.end(() => {
          console.log('Pool MySQL ferme. Arret termine.')
          process.exit(0)
        })
      } catch (error) {
        process.exit(0)
      }
    })
  }

  ;['SIGINT', 'SIGTERM'].forEach(signal => process.on(signal, () => shutdown(signal)))
}
