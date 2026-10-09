// Opt-in integration verification. Uses synthetic clients and an isolated,
// uniquely named MySQL database. Copies table structures, never business rows.
// Run from optimisation_tournee_api with:
// node --preserve-symlinks --preserve-symlinks-main scripts/verify_sales_workflow_mysql.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
require('dotenv').config({ quiet: true })
const mysql = require('mysql2/promise')
const { createPlanDraftService } = require('../plan_draft_service')
const { createSalesDraftEditingService } = require('../sales_draft_editing_service')
const engine = require('../next_best_visit_engine')
const { buildSyntheticInputs } = require('../next_best_visit_validation_lab')
const { __testables: basket } = require('../next_best_visit_service')
const clone = value => JSON.parse(JSON.stringify(value))
const sourceDatabase = process.env.DB_NAME || 'dist_utic'
const verificationDatabase = `nomadis_verify_${crypto.randomBytes(8).toString('hex')}`
const config = { host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASS || '', connectTimeout: 5000 }
const report = { executed_at: new Date().toISOString(), data: 'synthetic',
  persistence: 'real_mysql_isolated_database', checks: [], cleaned_up: false }
const outputPath = path.resolve(__dirname, '../../docs/pfe/2026-10-08/verification_mysql.json')
let admin, pool, serverTestables, created = false
function pass(name) { report.checks.push({ name, status: 'passed' }); console.log(`PASS: ${name}`) }
const scalar = rows => Number(rows[0].count)

async function main() {
  assert.match(verificationDatabase, /^nomadis_verify_[0-9a-f]{16}$/)
  assert.notEqual(verificationDatabase, sourceDatabase)
  admin = await mysql.createConnection(config)
  // No IF NOT EXISTS: a name collision must fail before we consider it ours.
  await admin.query(`CREATE DATABASE ${mysql.escapeId(verificationDatabase)} CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`)
  created = true
  for (const table of ['tournees', 'sales_v2_validated_tours', 'sales_v2_visit_feedback']) {
    await admin.query(`CREATE TABLE ${mysql.escapeId(verificationDatabase)}.${mysql.escapeId(table)} LIKE ${mysql.escapeId(sourceDatabase)}.${mysql.escapeId(table)}`)
  }
  pool = mysql.createPool({ ...config, database: verificationDatabase, connectionLimit: 5 })
  const query = async (sql, args = [], connection = null) => (await (connection || pool).query(sql, args))[0]
  const transaction = async operation => {
    const connection = await pool.getConnection()
    try { await connection.beginTransaction(); const result = await operation(connection); await connection.commit(); return result }
    catch (error) { await connection.rollback(); throw error }
    finally { connection.release() }
  }
  await query(`CREATE TABLE clients (id BIGINT UNSIGNED PRIMARY KEY, code VARCHAR(191) NOT NULL UNIQUE,
    isactif VARCHAR(1) NOT NULL DEFAULT '1', deleted_at DATETIME NULL) ENGINE=InnoDB`)
  const inputs = buildSyntheticInputs({ clientCount: 40, horizonDays: 7 })
  for (const c of inputs.clients) await query('INSERT INTO clients (id, code) VALUES (?, ?)', [c.client_id, c.client_code])
  const histories = new Map()
  for (const row of inputs.sales_history) {
    if (!histories.has(row.client_id)) histories.set(row.client_id, [])
    histories.get(row.client_id).push(row)
  }
  const request = { start_date: '2026-09-07', planning_horizon_days: 7, max_clients: 8,
    commercial_codes: inputs.commercials.map(c => c.value), objective_mode: 'balanced' }
  const plan = await engine.generateNextBestVisitPlanFromData({
    requestContext: engine.normalizeNextBestVisitRequest(request), clients: inputs.clients,
    selectedCommercials: inputs.commercials, coverageConstraints: inputs.commercial_constraints,
    salesHistoryByClientId: histories, visitHistoryByClientId: new Map(),
    predictionResolver: engine.buildPredictionResolverFromRecords(inputs.predictions), availabilitySignals: [],
    sharedDepotOrigin: { latitude: 36.8065, longitude: 10.1815, nom: 'Depot de verification' }
  })
  assert.ok(plan.blocks.length >= 2)
  assert.ok(plan.blocks.every(b => b.clients.length <= b.maximum_allowed))
  const visitKeys = plan.blocks.flatMap(b => b.clients.map(c => `${b.date}:${c.client_id}`))
  assert.equal(new Set(visitKeys).size, visitKeys.length)
  report.generated = { clients: inputs.clients.length, visits: visitKeys.length, blocks: plan.blocks.length,
    forecast_sum: plan.summary.predicted_ca_known_sum, fixed_test_date: request.start_date }
  pass('automatic_generation_capacity_and_unique_client_per_day')
  const source = plan.blocks.find(b => b.clients.length > 1 && plan.blocks.some(t =>
    t.date === b.date && t.commercial_code !== b.commercial_code && t.clients.length < t.maximum_allowed))
  assert.ok(source, 'Fixture needs two populated blocks on the same day with a spare place')
  const target = plan.blocks.find(b => b.date === source.date && b.commercial_code !== source.commercial_code && b.clients.length < b.maximum_allowed)
  const input = { source_slot_id: source.slot_id, client_id: source.clients[0].client_id,
    target_commercial_code: target.commercial_code, reason: 'Verification integration MySQL' }

  // Even incidental server startup queries must point to the isolated schema.
  process.env.DB_NAME = verificationDatabase
  process.env.SERVER_TOOLS_MODE = '1'
  process.env.NODE_ENV = 'test'
  serverTestables = require('../server').__testables
  const drafts = createPlanDraftService(query, { withTransaction: transaction })
  let failValidation = false
  const editing = createSalesDraftEditingService({ query, withTransaction: transaction, draftService: drafts,
    today: () => request.start_date,
    fetchCommercialOptions: async () => inputs.commercials,
    loadConstraints: async () => inputs.commercial_constraints,
    buildLoadingPrediction: basket.buildLoadingPredictionForBlock,
    ensureValidationTables: async () => {}, // exact production table structures cloned above
    validateBlock: (body, connection) => serverTestables.validateNextBestVisitBlockPlan(body, {
      queryAsync: async (sql, values) => {
        if (failValidation && sql.includes('INSERT INTO sales_v2_visit_feedback')) throw Error('injected_feedback_failure')
        return query(sql, values, connection)
      },
      withTransaction: operation => operation(connection),
      ensureCoverageSupportTables: async () => {}, ensureValidatedTourneeIdentityColumns: async () => {},
      fetchCommercialOptions: async () => inputs.commercials, todayIso: request.start_date
    })
  })
  await editing.prepare()
  const saved = await drafts.save('sales_v2', request, plan)
  assert.deepEqual((await drafts.detail(saved.draft_code)).snapshot, plan)
  pass('generated_draft_saved_and_reopened_without_loss')

  const revision = await editing.reassign(saved.draft_code, input, 'verification-manager')
  const revised = (await drafts.detail(revision.draft.draft_code)).snapshot
  assert.equal(revised.blocks.find(b => b.slot_id === source.slot_id).clients.length, source.clients.length - 1)
  assert.equal(revised.blocks.find(b => b.slot_id === target.slot_id).clients.length, target.clients.length + 1)
  assert.equal(revised.summary.predicted_ca_known_sum, plan.summary.predicted_ca_known_sum)
  assert.deepEqual((await drafts.detail(saved.draft_code)).snapshot, plan)
  await assert.rejects(editing.validate(saved.draft_code, { slot_id: source.slot_id }), /remplace/)
  pass('revision_persisted_parent_immutable_and_old_validation_rejected')

  // Inject failure after tour rows are inserted, before feedback: all must roll back.
  failValidation = true
  await assert.rejects(editing.validate(revision.draft.draft_code, { slot_id: target.slot_id }), /injected_feedback_failure/)
  for (const table of ['tournees', 'sales_v2_validated_tours', 'sales_v2_visit_feedback']) {
    assert.equal(scalar(await query(`SELECT COUNT(*) AS count FROM ${mysql.escapeId(table)}`)), 0)
  }
  failValidation = false
  pass('failed_validation_rolls_back_tours_headers_and_feedback_on_mysql')

  const validated = await editing.validate(revision.draft.draft_code, { slot_id: target.slot_id })
  assert.equal(validated.saved_rows, target.clients.length + 1)
  const persisted = await query('SELECT client_id, client_code, prediction_snapshot_json FROM sales_v2_visit_feedback WHERE tournee_code = ?', [validated.tournee_code])
  assert.equal(persisted.length, validated.saved_rows)
  const moved = persisted.find(c => String(c.client_id) === String(input.client_id))
  assert.ok(moved)
  assert.equal(moved.client_code, source.clients[0].client_code)
  const prediction = typeof moved.prediction_snapshot_json === 'string' ? JSON.parse(moved.prediction_snapshot_json) : moved.prediction_snapshot_json
  assert.equal(prediction.manual_reassignment, true)
  assert.equal(prediction.prediction_commercial_code, source.commercial_code)
  pass('canonical_validation_persists_tour_feedback_and_original_prediction_context')
  await assert.rejects(editing.reassign(revision.draft.draft_code, { ...input, client_id: source.clients[1].client_id }, 'verification-manager'), /deja valide/)
  pass('validated_block_cannot_be_reassigned')

  const independentDraft = await drafts.save('sales_v2', request, plan)
  await assert.rejects(editing.validate(independentDraft.draft_code, { slot_id: source.slot_id }), /autre tournee/)
  pass('independent_draft_cannot_duplicate_an_already_validated_client')

  // A different date isolates the actual concurrent-revision check from the
  // validated block above. Each request obtains its own pooled connection.
  const concurrentPlan = clone(plan)
  const laterDate = '2026-09-21'
  concurrentPlan.blocks = [clone(source), clone(target)].map(b => ({ ...b, date: laterDate, slot_id: `${laterDate}::${b.commercial_code}` }))
  const concurrentDraft = await drafts.save('sales_v2', { ...request, start_date: laterDate }, concurrentPlan)
  const concurrentEditing = createSalesDraftEditingService({ query, withTransaction: transaction, draftService: drafts,
    today: () => request.start_date, fetchCommercialOptions: async () => inputs.commercials,
    loadConstraints: async () => ({}), ensureValidationTables: async () => {}, validateBlock: async () => {} })
  await concurrentEditing.prepare()
  const simultaneous = await Promise.allSettled([1, 2].map(i => concurrentEditing.reassign(concurrentDraft.draft_code,
    { ...input, source_slot_id: `${laterDate}::${source.commercial_code}` }, `manager-${i}`)))
  assert.equal(simultaneous.filter(r => r.status === 'fulfilled').length, 1)
  const rejected = simultaneous.find(r => r.status === 'rejected')
  assert.match(rejected.reason.message, /remplace/)
  assert.equal(scalar(await query('SELECT COUNT(*) AS count FROM sales_draft_revisions WHERE parent_code = ?', [concurrentDraft.draft_code])), 1)
  pass('two_mysql_connections_create_exactly_one_revision')

  // Simultaneous validations with the same client in two different drafts.
  const conflictDate = '2026-09-22'
  const conflictClient = clone(source.clients[0])
  const both = await Promise.all([source, target].map(async b => {
    const snapshot = { ...clone(plan), blocks: [{ ...clone(b), date: conflictDate,
      slot_id: `${conflictDate}::${b.commercial_code}`, clients: [clone(conflictClient)], clients_count: 1 }] }
    return { code: (await drafts.save('sales_v2', { ...request, start_date: conflictDate }, snapshot)).draft_code,
      slot: snapshot.blocks[0].slot_id }
  }))
  const previousConstraints = inputs.commercial_constraints
  inputs.commercial_constraints = {}
  const validationRace = await Promise.allSettled(both.map(b => editing.validate(b.code, { slot_id: b.slot })))
  inputs.commercial_constraints = previousConstraints
  assert.equal(validationRace.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(validationRace.find(r => r.status === 'rejected').reason.message, /autre tournee/)
  assert.equal(scalar(await query('SELECT COUNT(*) AS count FROM sales_v2_visit_feedback WHERE planned_date = ?', [conflictDate])), 1)
  pass('concurrent_validations_cannot_assign_same_client_twice')
  report.status = 'passed'
}

(async () => {
  try { await main() }
  catch (error) { report.status = 'failed'; report.error = { code: error.code || error.name, message: error.message }; process.exitCode = 1; console.error(report.error) }
  finally {
    try {
      if (serverTestables) await serverTestables.closeOpenHandles()
      if (pool) await pool.end()
      if (created) {
        // Drop only the exact random database created by this execution.
        assert.match(verificationDatabase, /^nomadis_verify_[0-9a-f]{16}$/)
        assert.notEqual(verificationDatabase, sourceDatabase)
        await admin.query(`DROP DATABASE ${mysql.escapeId(verificationDatabase)}`)
        report.cleaned_up = true
      }
    } catch (error) { report.cleanup_error = error.code || error.message; report.status = 'failed'; process.exitCode = 1 }
    if (admin) await admin.end()
    fs.mkdirSync(path.dirname(outputPath), { recursive: true })
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify({ status: report.status, checks: report.checks.length, cleaned_up: report.cleaned_up, report: outputPath }))
  }
})()
