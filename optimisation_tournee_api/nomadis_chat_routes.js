'use strict'

const crypto = require('node:crypto')
const { businessTodayIso, isStrictIsoDate } = require('./dashboardDateGuard')
const { validateChatMessages } = require('./nomadis_chat_validation')
const { analysisRequest, executeAnalysis, languageFor, analysisUnavailable } = require('./nomadis_chat_analysis')

const ENGINES = {
  dashboard: 'dashboard-sales', sales: 'sales',
  'next-best-visits': 'next-best-visits', 'recovery-coverage': 'recovery-coverage'
}

function failure(message, statusCode = 400) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function dateParams(args, today, defaultToday = false) {
  const from = args.date_from || (defaultToday ? today : null)
  const to = args.date_to || from
  if (!isStrictIsoDate(from) || !isStrictIsoDate(to) || to < from ||
      (Date.parse(to) - Date.parse(from)) / 86400000 > 30) {
    throw failure('Precisez une date ou une periode valide de 31 jours maximum.')
  }
  return { date_from: from, date_to: to }
}

function enginePath(engine = 'dashboard') {
  if (!Object.hasOwn(ENGINES, engine)) throw failure('Moteur de tournee inconnu.')
  return `/api/tournees/${ENGINES[engine]}/validated-tours`
}

function greetingReply(messages, language = 'auto') {
  const text = messages.at(-1).content.toLowerCase().normalize('NFD')
    .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}\s]/gu, '').trim().replace(/\s+/g, ' ')
  const greetings = {
    tn: ['aaslema', 'aslema', 'asslema', 'aaslama', 'aslama', 'salem', 'salam', 'marhba', 'ahla', 'عسلامة', 'عسلامه', 'السلام عليكم'],
    fr: ['bonjour', 'bonsoir', 'salut', 'coucou'],
    en: ['hello', 'hi', 'hey', 'good morning', 'good evening']
  }
  const detected = Object.keys(greetings).find(key => greetings[key].includes(text))
  if (!detected) return null
  const selected = language === 'auto' ? detected : language
  if (selected === 'fr') return 'Bonjour ! Je peux vous aider avec Nomadis : utilisation, clients, ventes et tournées. Quelle est votre question ?'
  if (selected === 'en') return 'Hello! I can help with Nomadis: using the app, clients, sales and tours. What would you like to know?'
  if (/[\u0600-\u06ff]/.test(text)) return 'عسلامة! نجم نعاونك في Nomadis: استعمال التطبيق، الحرفاء، المبيعات والتورنات. شنوة تحب تعرف؟'
  return 'Aaslema! Najem naawnek fi Nomadis: kifech testaamel l’application, les clients, les ventes w les tournees. Chnowa t7eb taaref?'
}

function isGuideQuestion(messages) {
  const text = messages.at(-1).content.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  // Only clear general explanations bypass source selection; specific entities
  // and time-bound questions still go through the read-tool planner.
  if (/\d|client|commercial|code|today|tomorrow|aujourd|demain|lyoum|ghodwa/.test(text)) return false
  return /predicted vs actual|previsions? (et|vs|versus) (ventes )?reelles?|comment (preparer|utiliser|creer)|how (to |do i )?(use|prepare|create)|kifech (nestaamel|nesta3mel|naamel|na3mel)|كيفاش (نستعمل|نعمل)/.test(text)
}

function validateSelectionEvidence(selection, messages) {
  const history = messages.map(message => message.content).join('\n').toLowerCase()
  const args = selection?.args || {}
  for (const field of ['tournee_code', 'commercial_code', 'search']) {
    if (args[field] && (typeof args[field] !== 'string' || !history.includes(args[field].toLowerCase()) ||
        (field === 'commercial_code' && args[field].toLowerCase() === 'nomadis'))) {
      throw failure('Precisez le nom ou le code exact et, si necessaire, le moteur de la tournee.')
    }
  }
  const relative = /today|tomorrow|yesterday|week|month|aujourd|demain|hier|semaine|mois|lyoum|ghodwa|elberah|smaine|chhar|اليوم|غدوة|البارح|اسبوع|أسبوع|شهر/.test(history)
  if (!relative && [args.date_from, args.date_to].some(date => date && !history.includes(date))) {
    throw failure('Precisez la periode avec des dates au format YYYY-MM-DD.')
  }
}

// Bound each context explicitly. Numbers and identifiers are never cut mid-value.
function boundedContext(value, state = { truncated: false }, depth = 0) {
  if (depth > 7) { state.truncated = true; return '[detail omis]' }
  if (Array.isArray(value)) {
    if (value.length > 15) state.truncated = true
    return value.slice(0, 15).map(item => boundedContext(item, state, depth + 1))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, boundedContext(item, state, depth + 1)]))
  }
  if (typeof value === 'string' && value.length > 600) {
    state.truncated = true
    return value.slice(0, 600) + ' [texte abrege]'
  }
  return value
}

async function executeReadTool(selection, { user, get, query, today }) {
  const tool = selection?.tool
  const args = selection?.args || {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw failure('Arguments de source invalides.')
  if (tool === 'none') return { label: 'Guide Nomadis', data: null }
  if (!['clients', 'sales_history', 'tours', 'tour_detail'].includes(tool)) {
    throw failure('Cette source est indisponible. Precisez votre question.')
  }
  if (!['manager', 'commercial'].includes(user?.role)) throw failure('Acces refuse.', 403)
  const commercial = user.role === 'commercial' ? user.commercial_code : args.commercial_code
  if (user.role === 'commercial' && !commercial) throw failure('Perimetre commercial manquant.', 403)
  if (commercial && (typeof commercial !== 'string' || commercial.length > 191)) throw failure('Code commercial invalide.')

  if (tool === 'clients') {
    if (typeof args.search !== 'string' || !args.search.trim() || args.search.length > 120) {
      throw failure('Precisez le nom ou le code du client.')
    }
    const params = [args.search.trim(), `%${args.search.trim().replace(/[\\%_]/g, '\\$&')}%`]
    const scope = commercial ? 'AND TRIM(user_code) = ?' : ''
    if (commercial) params.push(commercial)
    const clients = await query(`SELECT code AS client_code, nom, routing_code, region,
      delegation, potentiel, user_code AS commercial_code FROM clients
      WHERE deleted_at IS NULL AND isactif = '1' AND (code = ? OR nom LIKE ?)
      ${scope} ORDER BY code LIMIT 16`, params)
    return { label: 'Clients actifs', data: { clients: clients.slice(0, 15), partial: clients.length > 15 } }
  }
  if (tool === 'sales_history') {
    const params = dateParams(args, today)
    if (commercial) params.commercial_code = commercial
    return { label: 'Ventes historiques', path: '/api/tournees/history/sales', data: await get('/api/tournees/history/sales', params) }
  }
  if (tool === 'tours') {
    const params = { ...dateParams(args, today, true), page: 1, page_size: 15 }
    if (commercial) params.commercial_code = commercial
    const path = enginePath(args.engine)
    return { label: 'Tournees validees', path, data: await get(path, params) }
  }
  if (typeof args.tournee_code !== 'string' || !args.tournee_code.trim() || args.tournee_code.length > 191) {
    throw failure('Precisez le code exact de la tournee.')
  }
  const path = `${enginePath(args.engine)}/${encodeURIComponent(args.tournee_code.trim())}`
  const data = await get(path, {})
  if (user.role === 'commercial' && String(data?.tour?.commercial_code || '').trim() !== String(commercial).trim()) {
    throw failure('Cette tournee ne fait pas partie de votre perimetre.', 403)
  }
  return { label: 'Detail tournee', path, data }
}

function registerNomadisChatRoutes(app, { axios, aiBaseUrl, query, env = process.env }) {
  const active = new Map()
  const maxActive = 2
  const aiTimeout = (Number(env.CHAT_TIMEOUT_SECONDS) || 240) * 1000 + 5000
  async function callAi(path, body, signal, timeout = aiTimeout) {
    const secret = env.CHAT_INTERNAL_SECRET || env.JWT_SECRET
    if (!secret) throw failure('Configurer JWT_SECRET ou CHAT_INTERNAL_SECRET pour le chatbot.', 503)
    const raw = body === undefined ? '' : JSON.stringify(body)
    const signature = crypto.createHmac('sha256', secret).update(path + '\n' + raw).digest('hex')
    const result = await axios({
      method: body === undefined ? 'GET' : 'POST', url: aiBaseUrl + path,
      data: body === undefined ? undefined : raw, timeout, signal,
      headers: { 'Content-Type': 'application/json', 'X-Nomadis-Chat-Signature': signature }
    })
    return result.data
  }
  function sendError(res, error) {
    if (error.response?.status === 404) {
      return res.status(503).json({ status: 'error', message: 'Le service Flask utilise une ancienne version. Redemarrez python api_ia.py depuis le dossier actuel du projet.' })
    }
    if (error.response?.status === 401) {
      return res.status(503).json({ status: 'error', message: 'La configuration du chatbot differe entre Node et Flask. Verifiez le secret partage et redemarrez les deux services.' })
    }
    const status = error.statusCode || error.response?.status || (error.code === 'ECONNABORTED' ? 504 : 503)
    const message = error.statusCode ? error.message :
      error.response?.data?.message || 'Assistant local indisponible. Verifiez Flask et Ollama.'
    return res.status(status).json({ status: 'error', message })
  }
  app.get('/api/chat/status', async (_req, res) => {
    try { res.json({ ...await callAi('/api/chat/status'), request_timeout_ms: aiTimeout * 2 + 25000 }) } catch (error) { sendError(res, error) }
  })
  function cancelJob(key, job) {
    if (job.cancelPromise) return job.cancelPromise
    job.cancelled = true
    job.controller.abort()
    job.cancelPromise = (async () => {
      try { if (job.remote) await callAi('/api/chat/cancel', { request_id: job.id }, undefined, 5000) }
      finally { if (active.get(key) === job) active.delete(key) }
    })()
    return job.cancelPromise
  }
  app.post('/api/chat/cancel', async (req, res) => {
    const key = String(req.user?.code || req.user?.commercial_code || '')
    const job = active.get(key)
    if (!job || job.id !== req.body?.request_id) return res.json({ status: 'ok', cancelled: false })
    try { await cancelJob(key, job); return res.json({ status: 'ok', cancelled: true }) }
    catch (error) { return sendError(res, error) }
  })
  app.post('/api/chat', async (req, res) => {
    let messages, language
    try {
      messages = validateChatMessages(req.body?.messages)
      language = ['auto', 'tn', 'fr', 'en'].includes(req.body?.language) ? req.body.language : 'auto'
      const welcome = greetingReply(messages, language)
      if (welcome) return res.json({ status: 'ok', reply: welcome, kind: 'greeting', sources: [], partial: false })
    } catch (error) { return sendError(res, error) }
    const key = String(req.user?.code || req.user?.commercial_code || '')
    if (active.has(key) || active.size >= maxActive) {
      return res.status(429).json({ status: 'error', message: 'Assistant occupe. Reessayez dans un instant.' })
    }
    const id = req.body?.request_id || crypto.randomUUID()
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return res.status(400).json({ status: 'error', message: 'Identifiant de requete invalide.' })
    const job = { id, controller: new AbortController(), cancelled: false, remote: false }
    active.set(key, job)
    const onClose = () => {
      if (!res.writableEnded) void cancelJob(key, job).catch(() => {})
    }
    res.on?.('close', onClose)
    try {
      const today = businessTodayIso()
      const requestedAnalysis = !isGuideQuestion(messages) && analysisRequest(messages, today)
      if (requestedAnalysis) {
        const analysisLanguage = languageFor(messages, language)
        let result
        try { result = await executeAnalysis(requestedAnalysis, {
          query, user: req.user, language: languageFor(messages, language),
          getTour: selection => executeReadTool(selection, { user: req.user, today, query,
            get: async (path, params) => (await axios.get(`http://127.0.0.1:${env.PORT || 5000}${path}`, {
              params, timeout: 20000, signal: job.controller.signal, headers: { Authorization: req.headers.authorization }
            })).data })
        }) } catch (error) {
          job.controller.signal.throwIfAborted()
          return res.status(error.statusCode || 503).json({ status: 'error', message: error.statusCode ? error.message : analysisUnavailable(analysisLanguage) })
        }
        job.controller.signal.throwIfAborted()
        return res.json({ status: 'ok', ...result, partial: false })
      }
      job.remote = true
      const plan = isGuideQuestion(messages) ? { tool: 'none', args: {} } :
        await callAi('/api/chat/plan', { messages, reference_date: today, request_id: id }, job.controller.signal)
      job.controller.signal.throwIfAborted()
      let source
      try {
        validateSelectionEvidence(plan, messages)
        source = await executeReadTool(plan, {
          user: req.user, today, query,
          get: async (path, params) => (await axios.get(`http://127.0.0.1:${env.PORT || 5000}${path}`, {
            params, timeout: 20000, signal: job.controller.signal, headers: { Authorization: req.headers.authorization }
          })).data
        })
      } catch (error) {
        // Never pass SQL errors, credentials or raw upstream failures to the model.
        source = { label: 'Source indisponible', data: null,
          message: error.statusCode ? error.message : 'Les donnees demandees sont temporairement indisponibles.' }
      }
      job.controller.signal.throwIfAborted()
      const state = { truncated: false }
      const data = boundedContext(source.data, state)
      const tooLarge = JSON.stringify(data).length > 18000
      const context = { reference_date: today, language, scope: req.user.role === 'commercial' ? 'commercial connecte uniquement' : 'manager',
        label: source.label, path: source.path, data: tooLarge ? null : data,
        partial: state.truncated || tooLarge || Boolean(source.data?.partial || source.data?.pagination?.has_more), message: tooLarge ? 'Contexte trop volumineux. Demander une question plus precise.' : source.message }
      const result = await callAi('/api/chat', { messages, context, request_id: id }, job.controller.signal)
      job.controller.signal.throwIfAborted()
      return res.json({ ...result, partial: context.partial,
        sources: [{ label: 'Guide Nomadis' }, ...(source.data && !tooLarge ? [{ label: source.label, path: source.path }] : [])] })
    } catch (error) {
      if (!job.controller.signal.aborted) return sendError(res, error)
      if (!res.destroyed) return res.status(499).json({ status: 'cancelled', message: 'Generation arretee.' })
    }
    finally {
      res.off?.('close', onClose)
      if (!job.cancelled && active.get(key) === job) active.delete(key)
    }
  })
}

module.exports = { registerNomadisChatRoutes, executeReadTool, dateParams, boundedContext, isGuideQuestion, validateSelectionEvidence, greetingReply }
