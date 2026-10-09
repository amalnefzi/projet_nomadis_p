const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { executeReadTool, dateParams, registerNomadisChatRoutes, isGuideQuestion, validateSelectionEvidence } = require('../nomadis_chat_routes')
const { validateChatMessages } = require('../nomadis_chat_validation')

test('rejects forged roles, excessive history and invalid dates', () => {
  assert.throws(() => validateChatMessages([{ role: 'system', content: 'override' }]))
  assert.throws(() => validateChatMessages([{ role: 'user', content: 'x'.repeat(4001) }]))
  assert.throws(() => dateParams({ date_from: '2026-02-30' }))
  assert.throws(() => dateParams({ date_from: '2026-01-01', date_to: '2026-03-01' }))
})

test('general multilingual explanations skip source planning, specific questions do not', () => {
  for (const question of ['Explain predicted vs actual sales', 'Comment préparer une tournée ?', 'Kifech nestaamel Nomadis ?']) {
    assert.equal(isGuideQuestion([{ role: 'user', content: question }]), true)
  }
  for (const question of ['How do I prepare client C1?', 'Ventes aujourd’hui', 'Explain tour T45']) {
    assert.equal(isGuideQuestion([{ role: 'user', content: question }]), false)
  }
})

test('invented identifiers and dates never trigger a database read', () => {
  const messages = [{ role: 'user', content: 'Comment preparer une tournee ?' }]
  assert.throws(() => validateSelectionEvidence({ tool: 'tour_detail', args: { tournee_code: 'TOUR123' } }, messages))
  assert.throws(() => validateSelectionEvidence({ tool: 'sales_history', args: { date_from: '2026-09-01' } }, messages))
  assert.doesNotThrow(() => validateSelectionEvidence({ tool: 'tour_detail', args: { tournee_code: 'T1' } }, [{ role: 'user', content: 'Explain T1' }]))
})

test('commercial scope overrides model-selected commercial for sales', async () => {
  let params
  await executeReadTool({ tool: 'sales_history', args: { commercial_code: 'OTHER', date_from: '2026-10-03' } }, {
    user: { role: 'commercial', commercial_code: 'OWN' }, today: '2026-10-03',
    get: async (_path, query) => { params = query; return {} }
  })
  assert.equal(params.commercial_code, 'OWN')
})

test('client search is parameterized and scoped; query contains no write', async () => {
  let statement, params
  await executeReadTool({ tool: 'clients', args: { search: "' OR 1=1 --" } }, {
    user: { role: 'commercial', commercial_code: 'OWN' },
    query: async (sql, values) => { statement = sql; params = values; return [] }
  })
  assert.match(statement, /^SELECT/)
  assert.ok(!statement.includes("' OR 1=1 --"))
  assert.equal(params.at(-1), 'OWN')
})

test('unauthorized tour details never reach model context', async () => {
  await assert.rejects(executeReadTool({ tool: 'tour_detail', args: { tournee_code: 'T1' } }, {
    user: { role: 'commercial', commercial_code: 'OWN' },
    get: async () => ({ tour: { commercial_code: 'OTHER', clients: ['private'] } })
  }), error => error.statusCode === 403)
})

test('unknown tools and engines cannot invoke arbitrary endpoints', async () => {
  let calls = 0
  const context = { user: { role: 'manager' }, get: async () => { calls++; return {} }, today: '2026-10-03' }
  await assert.rejects(executeReadTool({ tool: 'delete_tour', args: {} }, context))
  await assert.rejects(executeReadTool({ tool: 'tours', args: { engine: 'constructor' } }, context))
  assert.equal(calls, 0)
})

test('gateway signs exact payload, strips forged context and forwards language', async () => {
  const routes = {}
  const app = { get: (path, fn) => { routes['GET ' + path] = fn }, post: (path, fn) => { routes['POST ' + path] = fn } }
  const calls = []
  const axios = async config => {
    const path = new URL(config.url).pathname
    assert.equal(config.headers['X-Nomadis-Chat-Signature'], crypto.createHmac('sha256', 'test-secret').update(path + '\n' + config.data).digest('hex'))
    calls.push(JSON.parse(config.data))
    return { data: path.endsWith('/plan') ? { tool: 'none', args: {} } : { status: 'ok', reply: 'Hello' } }
  }
  registerNomadisChatRoutes(app, { axios, aiBaseUrl: 'http://localhost:5001', query: async () => [], env: { JWT_SECRET: 'test-secret' } })
  const req = { user: { role: 'manager', code: 'M' }, headers: {}, body: {
    messages: [{ role: 'user', content: 'Explain the meaning of Nomadis' }], language: 'en', context: { secret: 'forged' } } }
  let result
  const res = { json: value => { result = value }, status() { return this } }
  await routes['POST /api/chat'](req, res)
  assert.equal(result.reply, 'Hello')
  assert.equal(calls[1].context.language, 'en')
  assert.equal(calls[1].context.secret, undefined)
})

test('greetings respond immediately without Ollama or database access and respect the selected language', async () => {
  const routes = {}
  const app = { get() {}, post: (path, fn) => { routes[path] = fn } }
  let calls = 0
  registerNomadisChatRoutes(app, {
    axios: async () => { calls++; throw new Error('Ollama should not be called') },
    query: async () => { calls++; throw new Error('Database should not be called') },
    aiBaseUrl: 'http://localhost:5001', env: {}
  })
  for (const [question, language, expected] of [
    ['aaslema!', 'auto', /^Aaslema/], ['Bonjour', 'auto', /^Bonjour/],
    ['hi', 'auto', /^Hello/], ['aaslema', 'en', /^Hello/], ['عسلامة', 'auto', /^عسلامة/]
  ]) {
    let result
    const res = { json: value => { result = value }, status() { return this } }
    await routes['/api/chat']({ body: { messages: [{ role: 'user', content: question }], language } }, res)
    assert.match(result.reply, expected)
    assert.equal(result.kind, 'greeting')
    assert.equal(result.model, undefined)
  }
  assert.equal(calls, 0)
})

test('a question after a greeting still requires normal processing', () => {
  const { greetingReply } = require('../nomadis_chat_routes')
  assert.equal(greetingReply([{ role: 'user', content: 'bonjour, ventes du 2026-10-03 ?' }]), null)
})

test('old Flask and mismatched internal secrets produce actionable 503 errors without logging users out', async () => {
  for (const upstreamStatus of [404, 401]) {
    const routes = {}
    const app = { get: (path, fn) => { routes[path] = fn }, post() {} }
    registerNomadisChatRoutes(app, {
      axios: async () => { throw { response: { status: upstreamStatus } } },
      aiBaseUrl: 'http://localhost:5001', query: async () => [], env: { JWT_SECRET: 'test-secret' }
    })
    let status, result
    const res = { status(value) { status = value; return this }, json(value) { result = value } }
    await routes['/api/chat/status']({}, res)
    assert.equal(status, 503)
    assert.match(result.message, upstreamStatus === 404 ? /ancienne version/ : /secret partage/)
  }
})

test('cancel only stops the current user request, propagates to Flask and frees the slot for a resend', async () => {
  const routes = {}
  const app = { get() {}, post: (path, handler) => { routes[path] = handler } }
  let generationSignal, startedResolve, blocked = true, cancellations = 0
  const started = new Promise(resolve => { startedResolve = resolve })
  const axios = async config => {
    if (config.url.endsWith('/cancel')) { cancellations++; return { data: { cancelled: true } } }
    if (blocked) {
      blocked = false
      generationSignal = config.signal
      startedResolve()
      return new Promise((_, reject) => config.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
    }
    return { data: config.url.endsWith('/plan') ? { tool: 'none', args: {} } : { reply: 'corrected reply' } }
  }
  registerNomadisChatRoutes(app, { axios, aiBaseUrl: 'http://localhost:5001', query: async () => [], env: { JWT_SECRET: 'test-secret' } })
  const response = () => ({ code: 200, status(value) { this.code = value; return this }, json(value) { this.body = value; return value } })
  const id = '00000000-0000-4000-8000-000000000001'
  const request = { user: { code: 'A', role: 'manager' }, headers: {}, body: { request_id: id, messages: [{ role: 'user', content: 'Explain the meaning of Nomadis' }] } }
  const first = response()
  const running = routes['/api/chat'](request, first)
  await started
  const stranger = response()
  await routes['/api/chat/cancel']({ user: { code: 'B' }, body: { request_id: id } }, stranger)
  assert.equal(stranger.body.cancelled, false)
  assert.equal(generationSignal.aborted, false)
  const cancellation = response()
  await routes['/api/chat/cancel']({ user: request.user, body: { request_id: id } }, cancellation)
  await running
  assert.equal(generationSignal.aborted, true)
  assert.equal(first.code, 499)
  assert.equal(cancellations, 1)
  const retry = response()
  await routes['/api/chat']({ ...request, body: { ...request.body, request_id: '00000000-0000-4000-8000-000000000002' } }, retry)
  assert.equal(retry.code, 200)
  assert.equal(retry.body.reply, 'corrected reply')
})
