const test = require('node:test')
const assert = require('node:assert/strict')
const { listTourPage, compareTours, paginationOptions } = require('../tourPagination')
const { createPlanDraftService, persistGeneratedDraft, draftMetadata } = require('../plan_draft_service')
const { aggregateHistoricalSales, historicalSalesReport } = require('../historical_sales_service')
const { loadRecoveryOutcomeAdjustments } = require('../recovery_tour_lifecycle_service')

test('pagination unifiee: plus de 200 tournees par source sans omission ni doublon', async () => {
  const make = engine => Array.from({ length: 253 }, (_, i) => ({
    tournee_code: `${engine}-${String(i).padStart(4, '0')}`, source_engine: engine,
    commercial_code: i % 2 ? 'C01' : 'C02', date: '2026-01-01'
  })).sort(compareTours)
  const batches = [make('dashboard'), make('plan_v2')]
  const sources = batches.map(rows => async filters => rows.slice(filters.pageOffset, filters.pageOffset + filters.pageLimit))
  const all = []
  for (let page = 1; ; page++) {
    const result = await listTourPage(sources, {}, { page, page_size: 50 })
    all.push(...result.tours)
    if (!result.pagination.has_more) break
  }
  assert.equal(all.length, 506)
  assert.equal(new Set(all.map(row => row.tournee_code)).size, 506)
  assert.deepEqual(all, batches.flat().sort(compareTours))
  await assert.rejects(listTourPage([async () => { throw Error('database offline') }], {}), /database offline/)
  for (const page of ['bad', -1, 0]) assert.throws(() => paginationOptions({ page }), error => error.statusCode === 400)
})

function draftStore({ packetBytes = 1048576, failPart = false } = {}) {
  const rows = []
  const chunks = []
  const connectionToken = {}
  let transactions = 0
  const query = async (sql, params = [], connection) => {
    if (params.length) assert.ok(Buffer.byteLength(require('mysql2').format(sql, params)) < packetBytes)
    if (sql.startsWith('CREATE TABLE')) return {}
    if (sql.includes('@@max_allowed_packet')) return [{ packet_bytes: packetBytes }]
    if (sql.includes('INSERT INTO tour_plan_draft_chunks')) {
      assert.equal(connection, connectionToken)
      if (failPart && params[1] === 1) throw Error('chunk storage failed')
      chunks.push({ draft_code: params[0], part_index: params[1], data: params[2] })
      return {}
    }
    if (sql.includes('FROM tour_plan_draft_chunks')) return chunks.filter(row => row.draft_code === params[0])
    if (sql.startsWith('INSERT')) {
      rows.push({ draft_code: params[0], mode: params[1], source_engine: params[2], date_from: params[3], date_to: params[4], commercial_codes_json: params[5], request_json: params[6], snapshot_json: params[7] })
      return {}
    }
    if (sql.includes('WHERE draft_code = ?')) return rows.filter(row => row.draft_code === params[0])
    if (sql.includes('FROM tour_plan_drafts')) return rows.slice(params.at(-1), params.at(-1) + params.at(-2))
    throw Error('Unexpected query')
  }
  const withTransaction = async handler => {
    transactions++
    const rowCount = rows.length
    const chunkCount = chunks.length
    try { return await handler(connectionToken) } catch (error) {
      rows.splice(rowCount)
      chunks.splice(chunkCount)
      throw error
    }
  }
  return { rows, chunks, get transactions() { return transactions }, service: createPlanDraftService(query, { withTransaction }) }
}

test('brouillon: snapshot persistant et immuable pour les trois moteurs', async () => {
  const { service } = draftStore()
  for (const [engine, request, snapshot] of [
    ['dashboard', { date_precise: '2026-10-05', commercial: 'C01' }, { tournees: [{ nbr_client: '001', chiffre_brut: 12 }] }],
    ['coverage', { start_date: '2026-10-05', period_days: 3 }, { blocks: [{ date: '2026-10-06', commercial_code: 'C01', clients: [{ client_code: '002', expected_collection_today: 30 }] }] }],
    ['sales_v2', { start_date: '2026-10-05', period_days: 2 }, { blocks: [{ date: '2026-10-05', clients: [{ client_code: '003', predicted_ca: 45 }] }] }]
  ]) {
    const expected = JSON.parse(JSON.stringify(snapshot))
    const saved = await service.save(engine, request, snapshot)
    snapshot.changed_after_save = true
    const loaded = await service.detail(saved.draft_code)
    assert.deepEqual(loaded.snapshot, expected)
    assert.equal(loaded.status, 'DRAFT')
  }
  const first = await service.list({}, { page_size: 2 })
  const second = await service.list({}, { page_size: 2, page: 2 })
  assert.equal(first.drafts.length, 2)
  assert.equal(first.pagination.has_more, true)
  assert.equal(second.drafts.length, 1)
  assert.equal(second.pagination.has_more, false)
  assert.equal(draftMetadata('dashboard', {}, { tournees: [] }).mode, 'vente')
  assert.equal(draftMetadata('coverage', { planning_mode: 'sales_coverage' }, {}).mode, 'vente')
})

test('grand plan: compression sans perte sous la limite MySQL de 1 Mo', async () => {
  const { service, rows } = draftStore()
  const snapshot = { blocks: [{ date: '2026-10-05', commercial_code: 'C01', clients:
    Array.from({ length: 5768 }, (_, i) => ({ client_code: String(i), nom: 'Client été à Tunis',
      expected_collection_today: i / 10, detail: 'Historique de recouvrement '.repeat(20) })) }] }
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) > 1048576)
  const saved = await service.save('coverage', { start_date: '2026-10-05' }, snapshot)
  assert.ok(Buffer.byteLength(rows[0].snapshot_json) < 1048576)
  assert.equal(JSON.parse(rows[0].snapshot_json).__nomadis_draft_encoding, 'gzip-base64-v1')
  assert.deepEqual((await service.detail(saved.draft_code)).snapshot, snapshot)
})

test('sauvegarde: reconnexion apres acquittement perdu sans creer un second brouillon', async () => {
  const inserts = []
  const persisted = new Set()
  const service = createPlanDraftService(async (sql, params) => {
    if (sql.startsWith('CREATE TABLE')) return {}
    if (sql.includes('@@max_allowed_packet')) return [{ packet_bytes: 1048576 }]
    assert.match(sql, /ON DUPLICATE KEY UPDATE draft_code = draft_code/)
    inserts.push(params)
    persisted.add(params[0])
    if (inserts.length === 1) throw Object.assign(Error('read ECONNRESET'), { code: 'ECONNRESET' })
    return {}
  })
  const saved = await service.save('coverage', { start_date: '2026-10-05' }, { blocks: [] })
  assert.equal(inserts.length, 2)
  assert.deepEqual(inserts[0], inserts[1])
  assert.deepEqual([...persisted], [saved.draft_code])
})

test('vente: plan et requete volumineux reconstitues sans perte avec MySQL limite a 1 Mo', async () => {
  const store = draftStore()
  const snapshot = { blocks: [{ date: '2026-10-05', commercial_code: 'C01', clients:
    Array.from({ length: 5768 }, (_, i) => ({ client_code: String(i),
      prediction_snapshot: require('node:crypto').randomBytes(256).toString('hex') })) }] }
  const request = { start_date: '2026-10-05', details: require('node:crypto').randomBytes(800000).toString('hex') }
  const saved = await store.service.save('sales_v2', request, snapshot)
  assert.equal(store.transactions, 1)
  assert.ok(store.chunks.length > 2)
  assert.equal(JSON.parse(store.rows[0].snapshot_json).__nomadis_draft_encoding, 'gzip-base64-chunks-v1')
  const loaded = await store.service.detail(saved.draft_code)
  assert.deepEqual(loaded.snapshot, snapshot)
  assert.deepEqual(loaded.request, request)
  assert.equal((await store.service.list()).drafts.length, 1)
  store.chunks[0].data = 'corrupt'
  await assert.rejects(store.service.detail(saved.draft_code), /incomplet ou corrompu/)
})

test('echec de morceau: transaction annulee, aucun brouillon partiel visible', async () => {
  const store = draftStore({ packetBytes: 4096, failPart: true })
  const snapshot = { blocks: [], predictions: require('node:crypto').randomBytes(20000).toString('hex') }
  await assert.rejects(store.service.save('sales_v2', { start_date: '2026-10-05' }, snapshot), /chunk storage failed/)
  assert.equal(store.transactions, 1)
  assert.equal(store.rows.length, 0)
  assert.equal(store.chunks.length, 0)
  assert.equal((await store.service.list()).drafts.length, 0)
})

test('sauvegarde: taille controlee avant INSERT et erreurs permanentes sans nouvelle tentative', async () => {
  let inserts = 0
  const tooSmall = createPlanDraftService(async sql => {
    if (sql.startsWith('CREATE TABLE')) return {}
    if (sql.includes('@@max_allowed_packet')) return [{ packet_bytes: 128 }]
    inserts++
  })
  await assert.rejects(tooSmall.save('coverage', { start_date: '2026-10-05' }, { blocks: [] }), /max_allowed_packet/)
  assert.equal(inserts, 0)
  const denied = createPlanDraftService(async sql => {
    if (sql.startsWith('CREATE TABLE')) return {}
    if (sql.includes('@@max_allowed_packet')) return [{ packet_bytes: 1048576 }]
    inserts++
    throw Object.assign(Error('access denied'), { code: 'ER_ACCESS_DENIED_ERROR' })
  })
  await assert.rejects(denied.save('coverage', { start_date: '2026-10-05' }, { blocks: [] }), /access denied/)
  assert.equal(inserts, 1)
})

test('generation: sauvegarde avant reponse, pas de brouillon pour une erreur, echec de stockage explicite', async () => {
  const invoke = async (service, payload, statusCode = 200) => new Promise(resolve => {
    const res = { statusCode, status(code) { this.statusCode = code; return this }, json(body) { resolve({ status: this.statusCode, body }) } }
    persistGeneratedDraft(service, 'dashboard')({ method: 'GET', query: { date_precise: '2026-10-05' } }, res, () => res.json(payload))
  })
  let saves = 0
  const service = { save: async () => { saves++; return { draft_code: 'D-1' } } }
  const result = await invoke(service, { tournees: [{ nbr_client: '001' }] })
  assert.equal(result.body.draft.draft_code, 'D-1')
  await invoke(service, { status: 'error' }, 400)
  assert.equal(saves, 1)
  const failed = await invoke({ save: async () => { throw Error('storage offline') } }, { tournees: [{ nbr_client: '001' }] })
  assert.equal(failed.status, 500)
  assert.match(failed.body.message, /sauvegarde/)
})

test('historique ventes: CA numerique compte une fois par document, quantites reelles exclusivement', async () => {
  const rows = [
    { client_code: '001', doc_code: 'BL1', net_a_payer: '100.125', product_code: 'P1', quantity: '2' },
    { client_code: '001', doc_code: 'BL1', net_a_payer: '100.125', product_code: 'P2', quantity: '3' },
    { client_code: '001', doc_code: 'BL2', net_a_payer: '20.500', product_code: 'P1', quantity: '1' }
  ]
  const aggregated = aggregateHistoricalSales(rows)
  assert.equal(aggregated[0].actual_ca, 120.625)
  assert.equal(aggregated[0].actual_quantity, 6)
  let calls = 0
  const report = await historicalSalesReport(async (sql, params) => {
    calls++
    assert.ok(sql.includes('DATE(e.date) BETWEEN ? AND ?'))
    assert.deepEqual(params, ['2020-01-01', '2020-01-03', '2020-01-03', 'C01'])
    return rows
  }, { dateFrom: '2020-01-01', dateTo: '2020-01-03', commercialCode: 'C01' })
  assert.equal(calls, 1)
  assert.equal(report.actual_ca_total, 120.625)
  assert.equal(report.kind, 'historical_actuals')
  assert.equal('predicted_ca' in report.clients[0], false)
})

test('historique recouvrement: lit le journal a la date demandee, ignore les visites et paiements futurs, sans ecriture', async () => {
  const calls = []
  const snapshot = { record: { visit_date_actual: '2026-09-09 10:00:00' }, effect: { outcome: 'PAID_PARTIALLY', amount_paid: 150, active_in_recovery: true } }
  const query = async (sql, params) => {
    calls.push(sql)
    if (sql.includes('FROM recovery_visit_outcome_log l')) {
      assert.deepEqual(params, ['001', '2026-09-10', '2026-09-10'])
      assert.ok(sql.includes('NOT EXISTS'))
      return [
        { id: 1, tournee_code: 'T1', client_code: '001', recorded_at: '2026-09-09', snapshot_json: JSON.stringify(snapshot) },
        { id: 2, tournee_code: 'T2', client_code: '001', recorded_at: '2026-09-09', snapshot_json: JSON.stringify({ ...snapshot, record: { visit_date_actual: '2026-09-12' } }) }
      ]
    }
    if (sql.includes('FROM paiements p')) return [
      { client_code: '001', pay_date: '2026-09-10', day_total: 100 },
      { client_code: '001', pay_date: '2026-09-12', day_total: 50 }
    ]
    throw Error('History must not read or write the mutable outcome table')
  }
  const result = await loadRecoveryOutcomeAdjustments(query, { clientCodes: ['001'], referenceDate: '2026-09-10', today: new Date('2026-10-03T12:00:00Z') })
  assert.equal(result.get('001').declared_unreconciled_amount, 50)
  assert.equal(result.get('001').last_visit_date, '2026-09-09')
  assert.equal(calls.some(sql => sql.startsWith('UPDATE')), false)
})
