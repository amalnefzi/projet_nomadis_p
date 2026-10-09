const test = require('node:test')
const assert = require('node:assert/strict')
const { analysisRequest, salesComparison, tourAnalysis, executeAnalysis, languageFor, renderAnalysis } = require('../nomadis_chat_analysis')
const { registerNomadisChatRoutes } = require('../nomadis_chat_routes')
const question = content => [{ role: 'user', content }]

test('analytical questions route directly in French, English and Tunisian; usage questions remain guide questions', () => {
  for (const text of ['Analyse les ventes des 7 derniers jours', '3lech ventes na9sou ?', 'Analyze sales']) {
    const request = analysisRequest(question(text), '2026-10-04')
    assert.equal(request.kind, 'sales')
    assert.equal(request.from, '2026-09-27')
    assert.equal(request.to, '2026-10-03')
  }
  assert.equal(analysisRequest(question('Which clients should I visit?'), '2026-10-04').kind, 'priorities')
  assert.equal(analysisRequest(question('Comment utiliser Nomadis ?'), '2026-10-04'), null)
  assert.equal(languageFor(question('3lech ventes na9sou ?'), 'auto'), 'tn')
})

test('periods are explicit, bounded and calendar-valid', () => {
  assert.equal(analysisRequest(question('Analyse ventes du 2026-02-30'), '2026-10-04').kind, 'clarify')
  assert.equal(analysisRequest(question('Analyze sales last 60 days'), '2026-10-04').kind, 'clarify')
  assert.equal(analysisRequest(question('Analyze sales last 30 days'), '2026-10-04').from, '2026-09-04')
  assert.equal(analysisRequest(question('Ventes du mois dernier'), '2026-10-04').from, '2026-09-01')
  assert.equal(analysisRequest(question('Analyse tournée demain'), '2026-10-04').kind, 'clarify')
  assert.equal(analysisRequest(question('Analyze sales last week'), '2026-10-04').from, '2026-09-21')
  assert.equal(analysisRequest(question('Analyse ventes produit X'), '2026-10-04').message, 'unsupported')
  assert.equal(analysisRequest(question('Analyse ventes du 01/10/2026'), '2026-10-04').kind, 'clarify')
})

test('sales decline is decomposed across clients, including absent and newly purchasing clients', () => {
  const make = (clients, ca) => ({ date_from: '2026-10-01', date_to: '2026-10-03', clients: clients.map(([client_code, actual_ca]) => ({ client_code, actual_ca, documents_count: 1 })), actual_ca_total: ca })
  const data = salesComparison(make([['A', 20], ['B', 50], ['D', 10]], 80), make([['A', 80], ['B', 50], ['C', 30]], 160))
  assert.equal(data.delta, -80)
  assert.equal(data.change_pct, -50)
  assert.deepEqual(data.declining_clients.map(client => [client.client_code, client.delta]), [['A', -60], ['C', -30]])
  assert.equal(data.growing_clients[0].delta, 10)
  assert.equal(data.inactive_clients[0].client_code, 'C')
  assert.equal(data.inactive_count, 1)
  assert.equal(data.document_volume_effect + data.document_value_effect, data.delta)
  assert.match(renderAnalysis(data, 'sales', 'en'), /not proven causes/)
})

test('percentage is unknown when previous revenue is zero', () => {
  const empty = { clients: [], actual_ca_total: 0 }
  assert.equal(salesComparison(empty, empty).change_pct, null)
})

test('tour analysis compares only paired observed results and never treats missing actuals as zero', () => {
  const data = tourAnalysis({ tournee_code: 'T', stops: [
    { client_code: 'A', execution_status: 'visited', actual_ca: 80, predicted_ca: 100 },
    { client_code: 'B', execution_status: 'pending', actual_ca: null, predicted_ca: 200 },
    { client_code: 'C', execution_status: 'visited', actual_ca: 40, predicted_ca: null },
    { client_code: 'D', execution_status: 'visited', actual_ca: 0, predicted_ca: 50 }
  ] })
  assert.equal(data.pending, 1)
  assert.equal(data.actual_ca, 120)
  assert.equal(data.comparable_clients, 2)
  assert.equal(data.comparable_actual_ca, 80)
  assert.equal(data.comparable_predicted_ca, 150)
})

test('recovery tour compares recorded payments to matched targets, excluding unknown outcomes', () => {
  const data = tourAnalysis({ tournee_code: 'REC', stops: [
    { client_code: 'A', visit_outcome: 'PAID', amount_paid: 80, planned_collection: 100 },
    { client_code: 'B', visit_outcome: 'OUTCOME_NOT_RECORDED', amount_paid: null, planned_collection: 200 }
  ] }, 'recovery')
  assert.equal(data.actual_ca, 80)
  assert.equal(data.comparable_predicted_ca, 100)
  assert.equal(data.pending, 1)
  assert.match(renderAnalysis(data, 'tour', 'en'), /Recorded payments/)
  assert.equal(analysisRequest(question('Analyse tournee recouvrement REC'), '2026-10-04').code, 'REC')
})

test('commercial scope is forced for both periods, regardless of requested commercial', async () => {
  const calls = []
  await executeAnalysis({ kind: 'sales', from: '2026-10-01', to: '2026-10-03', commercial: 'OTHER' }, {
    user: { role: 'commercial', commercial_code: 'OWN' }, language: 'en',
    query: async (sql, params) => { calls.push({ sql, params }); return [] }
  })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.params.at(-1) === 'OWN'))
  assert.ok(calls.every(call => !call.params.includes('OTHER')))
  assert.deepEqual(calls[1].params.slice(0, 2), ['2026-09-28', '2026-09-30'])
})

test('ambiguous client search asks for a code instead of mixing clients', async () => {
  let calls = 0
  const result = await executeAnalysis({ kind: 'client', search: 'Same name' }, {
    user: { role: 'manager' }, language: 'en', query: async () => { calls++; return [{ client_code: 'A' }, { client_code: 'B' }] }
  })
  assert.equal(calls, 1)
  assert.equal(result.kind, 'clarification')
})

test('authenticated analytics uses database facts without depending on Ollama availability', async () => {
  const handlers = {}
  const app = { get() {}, post: (path, handler) => { handlers[path] = handler } }
  registerNomadisChatRoutes(app, { axios: async () => { throw new Error('Ollama must not be called') },
    aiBaseUrl: 'http://localhost:5001', query: async () => [], env: {} })
  let result
  const res = { json(value) { result = value }, status() { return this } }
  await handlers['/api/chat']({ user: { role: 'commercial', code: 'OWN', commercial_code: 'OWN' }, headers: {},
    body: { messages: question('Analyze sales from 2026-10-01 to 2026-10-03'), language: 'en' } }, res)
  assert.equal(result.kind, 'analysis')
  assert.equal(result.analysis.current.ca, 0)
  assert.equal(result.analysis.previous.from, '2026-09-28')
})
