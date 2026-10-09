const test = require('node:test')
const assert = require('node:assert/strict')
const { createSalesDraftEditingService, moveVisit, validateBlockConstraints } = require('../sales_draft_editing_service')
const { createPlanDraftService } = require('../plan_draft_service')
const clone = value => JSON.parse(JSON.stringify(value))
const date = '2026-10-08'
const request = { start_date: date, max_clients: 2, commercial_codes: ['A', 'B'] }
const client = id => ({ client_id: String(id), client_code: `00${id}`, predicted_ca: 40,
  expected_order_value: 20, recommended_quantity: 3, purchase_prediction_known: true,
  possible_commercial_codes: ['A', 'B'], rang: 1, planned_visit_id: `old-${id}` })
function snapshot() {
  return { status: 'success', summary: { total_visits: 3 }, blocks: ['A', 'B'].map((code, i) => ({
    slot_id: `${date}::${code}`, date, commercial_code: code, commercial_label: code,
    maximum_allowed: 4, clients_count: i ? 1 : 2, min_daily_ca_target: 50,
    estimated_distance_km: 123, time: { route_minutes_total: 456 },
    clients: i ? [client(3)] : [client(1), { ...client(2), rang: 2 }]
  })) }
}
const input = { source_slot_id: `${date}::A`, client_id: '1', target_commercial_code: 'B', reason: 'Equilibrer la charge' }
const context = { request, commercials: [{ value: 'A' }, { value: 'B' }], constraints: {}, actor: 'manager', now: '2026-10-07T12:00:00Z', parentCode: 'parent' }

test('move preserves identity, forecasts and original snapshot; refreshes affected blocks and audit', () => {
  const original = snapshot(), before = clone(original)
  const result = moveVisit(original, input, context)
  assert.deepEqual(original, before)
  assert.deepEqual(result.blocks.map(b => b.clients_count), [1, 2])
  assert.equal(result.blocks[1].predicted_order_value_total, 40)
  assert.equal(result.blocks[1].predicted_ca, 80)
  assert.equal(result.blocks[1].min_daily_ca_status, 'not_reached')
  assert.equal(result.blocks[1].recommended_quantity_total, 6)
  const moved = result.blocks[1].clients[1]
  assert.equal(moved.client_code, '001')
  assert.equal(moved.predicted_ca, before.blocks[0].clients[0].predicted_ca)
  assert.equal(moved.planned_visit_id, null)
  assert.equal(moved.prediction_commercial_code, 'A')
  assert.equal(moved.commercial_code, 'B')
  const persistedVisit = require('../sales_visit_feedback_service').buildPlannedVisitMetadata(moved)
  assert.equal(persistedVisit.commercial_code, 'B')
  assert.equal(persistedVisit.prediction_snapshot.prediction_commercial_code, 'A')
  assert.equal(persistedVisit.prediction_snapshot.manual_reassignment, true)
  assert.equal(persistedVisit.prediction_snapshot.predicted_ca, 40)
  assert.notEqual(persistedVisit.planned_visit_id, before.blocks[0].clients[0].planned_visit_id)
  assert.deepEqual(result.blocks[1].clients.map(c => c.rang), [1, 2])
  assert.equal(result.blocks[0].estimated_distance_km, null)
  assert.equal(result.blocks[1].time.route_minutes_total, null)
  assert.equal(result.summary.total_visits, 3)
  assert.deepEqual(result.summary.load_by_commercial, { A: 1, B: 2 })
  assert.equal(result.manual_adjustments[0].reason, input.reason)
  assert.equal(result.manual_adjustments[0].actor, 'manager')
  assert.equal(result.manual_adjustments[0].parent_draft_code, 'parent')
  const again = moveVisit(result, { ...input, source_slot_id: `${date}::B`, target_commercial_code: 'A' }, context)
  assert.equal(again.blocks[0].clients[1].prediction_commercial_code, 'A')
})

test('empty source is removed and a visit cannot be duplicated', () => {
  const value = snapshot(); value.blocks[0].clients = [client(1)]
  assert.equal(moveVisit(value, input, context).blocks.length, 1)
  value.blocks[1].clients.push(client(1))
  assert.throws(() => moveVisit(value, input, context), /plusieurs fois/)
})

test('reject incompatible, inactive, absent, full or unavailable targets without mutating the plan', () => {
  for (const [change, alteredContext, pattern] of [
    [s => { s.blocks[1].maximum_allowed = 1 }, context, /capacite/],
    [s => { s.blocks[0].clients[0].possible_commercial_codes = ['A'] }, context, /affectations admises/],
    [() => {}, { ...context, commercials: [{ value: 'A' }] }, /inactif/],
    [() => {}, { ...context, constraints: { commercials: { B: { unavailable_dates: [date] } } } }, /indisponible/],
    [() => {}, { ...context, constraints: { client_restrictions: { 1: { denied_commercial_codes: ['B'] } } } }, /compatible/],
    [s => { s.blocks[0].clients[0].availability_status = 'explicit_unavailable' }, context, /indisponible/],
    [s => { s.blocks[1].date = '2026-10-09' }, context, /meme jour/]
  ]) {
    const original = snapshot(); change(original); const before = clone(original)
    assert.throws(() => moveVisit(original, input, alteredContext), pattern)
    assert.deepEqual(original, before)
  }
})

test('validation retains the existing flexible capacity/availability policy but respects fresh hard capacity', () => {
  const block = snapshot().blocks[0]
  block.clients.push(client(4))
  block.clients[0].availability_status = 'explicit_unavailable'
  assert.doesNotThrow(() => validateBlockConstraints(block, context))
  assert.throws(() => validateBlockConstraints(block, { ...context, request: { respect_availability: 'strict' } }), /indisponible/)
  assert.throws(() => validateBlockConstraints(block, { ...context, constraints: { commercials: { A: { hard_max_visits_by_date: { [date]: 2 } } } } }), /capacite/)
})

// In-memory transactional adapter: checks transaction boundaries, rollback and
// business conflicts. It does not substitute for a MySQL concurrency load test.
function store({ failRevision = false, failValidation = false, failChunk = false, packetBytes = 1048576 } = {}) {
  let rows = [], chunks = [], revisions = [], headers = [], active = [], tail = Promise.resolve()
  const calls = [], tx = {}, validated = []
  let inside = false, transactions = 0
  const query = async (sql, params = [], connection) => {
    calls.push(sql)
    if (sql.startsWith('CREATE') || sql.includes('@@max_allowed_packet')) {
      assert.equal(inside, false, 'DDL/packet lookup must precede transaction')
      return sql.includes('@@max_allowed_packet') ? [{ packet_bytes: packetBytes }] : {}
    }
    if (inside) assert.equal(connection, tx, 'all work must use the existing transaction')
    if (sql.startsWith('INSERT INTO tour_plan_drafts')) {
      rows.push({ draft_code: params[0], mode: params[1], source_engine: params[2], date_from: params[3], date_to: params[4], commercial_codes_json: params[5], request_json: params[6], snapshot_json: params[7] }); return {}
    }
    if (sql.includes('INSERT INTO tour_plan_draft_chunks')) {
      if (failChunk && params[1] === 1) throw Error('chunk failure')
      chunks.push({ draft_code: params[0], part_index: params[1], data: params[2] }); return {}
    }
    if (sql.includes('FROM tour_plan_draft_chunks')) return chunks.filter(r => r.draft_code === params[0])
    if (sql.includes('FROM tour_plan_drafts')) return rows.filter(r => r.draft_code === params[0])
    if (sql.includes('INSERT INTO sales_draft_revisions')) {
      if (failRevision) throw Error('revision failure')
      assert.ok(!revisions.some(r => r.parent_code === params[0]))
      revisions.push({ parent_code: params[0], child_code: params[1] }); return {}
    }
    if (sql.includes('FROM sales_draft_revisions')) return revisions.filter(r => r.parent_code === params[0])
    if (sql.includes('sales_planning_day_locks')) return []
    if (sql.includes('FROM sales_v2_validated_tours')) return headers.filter(r => params.slice(1).includes(r.commercial_code))
    if (sql.includes('FROM sales_v2_visit_feedback')) return active.filter(r => r.commercial_code !== params[1])
    throw Error(`Unexpected SQL: ${sql}`)
  }
  const withTransaction = callback => {
    const operation = tail.then(async () => {
      const saved = clone({ rows, chunks, revisions, headers, active }); inside = true; transactions++
      try { return await callback(tx) } catch (e) {
        ({ rows, chunks, revisions, headers, active } = saved); throw e
      } finally { inside = false }
    })
    tail = operation.catch(() => {}); return operation
  }
  const draftService = createPlanDraftService(query, { withTransaction })
  const service = createSalesDraftEditingService({ query, withTransaction, draftService,
    today: () => '2026-10-07', ensureValidationTables: async () => assert.equal(inside, false),
    fetchCommercialOptions: async () => context.commercials,
    loadConstraints: async (_, connection) => { assert.equal(connection, tx); return {} },
    buildLoadingPrediction: b => ({ coverage: { planned_visits: b.clients.length } }),
    validateBlock: async (body, connection) => {
      assert.equal(connection, tx)
      headers.push({ commercial_code: body.block.commercial_code })
      if (failValidation) throw Error('validation failure')
      active.push(...body.block.clients.map(c => ({ ...c, commercial_code: body.block.commercial_code })))
      validated.push(body.block); return { status: 'success' }
    }
  })
  return { service, draftService, query, withTransaction, calls, validated,
    get rows() { return rows }, get chunks() { return chunks }, get revisions() { return revisions },
    get headers() { return headers }, get transactions() { return transactions } }
}

test('revision is persistent, atomic, immutable and rejects all operations on the superseded parent', async () => {
  const db = store(), original = snapshot()
  const parent = await db.draftService.save('sales_v2', request, original)
  const result = await db.service.reassign(parent.draft_code, input, 'manager')
  assert.deepEqual((await db.draftService.detail(parent.draft_code)).snapshot, original)
  assert.deepEqual((await db.draftService.detail(result.draft.draft_code)).snapshot.blocks, result.blocks)
  assert.equal(result.blocks[1].loading_prediction.coverage.planned_visits, 2)
  await assert.rejects(db.service.reassign(parent.draft_code, input, 'manager'), /remplace/)
  await assert.rejects(db.service.validate(parent.draft_code, { slot_id: input.source_slot_id }), /remplace/)
  assert.equal(db.rows.length, 2)
  assert.equal(db.revisions.length, 1)
})

test('failed revision insert rolls back the child snapshot', async () => {
  const db = store({ failRevision: true }), parent = await db.draftService.save('sales_v2', request, snapshot())
  await assert.rejects(db.service.reassign(parent.draft_code, input, 'manager'), /revision failure/)
  assert.equal(db.rows.length, 1); assert.equal(db.revisions.length, 0)
})

test('concurrent edits serialize and only one revision succeeds', async () => {
  const db = store(), parent = await db.draftService.save('sales_v2', request, snapshot())
  const results = await Promise.allSettled([db.service.reassign(parent.draft_code, input, 'one'), db.service.reassign(parent.draft_code, input, 'two')])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(results.find(r => r.status === 'rejected').reason.message, /remplace/)
  assert.equal(db.revisions.length, 1)
  assert.ok(db.calls.some(sql => /sales_planning_day_locks.*FOR UPDATE/.test(sql)))
})

test('validation trusts snapshot forecasts, accepts only a valid permutation and then blocks edits', async () => {
  const db = store(), original = snapshot(), parent = await db.draftService.save('sales_v2', request, original)
  const tampered = clone(original.blocks[0]); tampered.clients[0].predicted_ca = 999999
  tampered.clients[0].rang = 2; tampered.clients[1].rang = 1
  await db.service.validate(parent.draft_code, { block: tampered })
  assert.equal(db.validated[0].clients[0].predicted_ca, 40)
  assert.deepEqual(db.validated[0].clients.map(c => c.rang), [2, 1])
  await assert.rejects(db.service.reassign(parent.draft_code, input, 'manager'), /deja valide/)
  tampered.clients.pop()
  await assert.rejects(db.service.validate(parent.draft_code, { block: tampered }), /differe/)
  await assert.rejects(db.service.validate(null, {}), /brouillon sauvegarde/)
})

test('validation refuses a client already assigned in a different draft/commercial on that date', async () => {
  const db = store(), original = snapshot(), parent = await db.draftService.save('sales_v2', request, original)
  await db.service.validate(parent.draft_code, { slot_id: input.source_slot_id })
  original.blocks[1].clients = [client(1)]
  const another = await db.draftService.save('sales_v2', request, original)
  await assert.rejects(db.service.validate(another.draft_code, { slot_id: `${date}::B` }), /autre tournee/)
  assert.equal(db.validated.length, 1)
})

test('validation error rolls back its writes and leaves draft editable', async () => {
  const db = store({ failValidation: true }), parent = await db.draftService.save('sales_v2', request, snapshot())
  await assert.rejects(db.service.validate(parent.draft_code, { slot_id: input.source_slot_id }), /validation failure/)
  assert.equal(db.headers.length, 0)
  await db.service.reassign(parent.draft_code, input, 'manager')
})

test('external transaction saves and reads chunked drafts without nested transactions or DDL', async () => {
  const db = store({ packetBytes: 4096 }), original = snapshot()
  original.random = require('node:crypto').randomBytes(15000).toString('base64')
  await db.draftService.prepare()
  await db.withTransaction(async connection => {
    const saved = await db.draftService.save('sales_v2', request, original, { connection })
    assert.deepEqual((await db.draftService.detail(saved.draft_code, { connection })).snapshot, original)
  })
  assert.equal(db.transactions, 1); assert.ok(db.chunks.length > 1)
  const failing = store({ packetBytes: 4096, failChunk: true })
  await failing.draftService.prepare()
  await assert.rejects(failing.withTransaction(connection => failing.draftService.save('sales_v2', request, original, { connection })), /chunk failure/)
  assert.equal(failing.rows.length, 0); assert.equal(failing.chunks.length, 0)
})
