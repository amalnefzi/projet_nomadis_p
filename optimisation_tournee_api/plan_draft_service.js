const crypto = require('node:crypto')
const { businessTodayIso, isStrictIsoDate } = require('./dashboardDateGuard')
const { normalizeConsultationDates } = require('./tourConsultationDates')
const { paginationOptions } = require('./tourPagination')

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS tour_plan_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  draft_code VARCHAR(64) NOT NULL UNIQUE,
  mode VARCHAR(20) NOT NULL,
  source_engine VARCHAR(32) NOT NULL,
  date_from DATE NOT NULL,
  date_to DATE NOT NULL,
  commercial_codes_json JSON NOT NULL,
  request_json JSON NOT NULL,
  snapshot_json JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_plan_drafts_dates (mode, date_from, date_to, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`

function planRows(payload = {}) {
  if (Array.isArray(payload.tournees)) return payload.tournees
  const blocks = payload.blocks || payload.plan?.blocks || []
  return blocks.flatMap(block => (block.clients || block.stops || []).map(client => ({
    ...client, planned_date: block.date || block.planned_date,
    commercial_code: block.commercial_code || block.commercial?.code || client.commercial_code
  })))
}

function draftMetadata(engine, request, payload) {
  const mode = engine === 'sales_v2' || (engine === 'dashboard' && request.mode_tournee !== 'recouvrement') || request.planning_mode === 'sales_coverage'
    ? 'vente' : 'recouvrement'
  const rows = planRows(payload)
  const dates = rows.map(row => row.planned_date || row.date_jour || row.assigned_date).filter(isStrictIsoDate).sort()
  const dateFrom = request.date_debut || request.date_precise || request.start_date || request.planning_start_date ||
    payload.summary?.planning_start_date || dates[0] || businessTodayIso()
  const horizon = Number(request.period_days || request.planning_horizon_days || request.planning_days || 1)
  const end = new Date(`${dateFrom}T00:00:00Z`)
  end.setUTCDate(end.getUTCDate() + Math.max(0, horizon - 1))
  const dateTo = request.date_fin || payload.summary?.planning_end_date ||
    [dates.at(-1), end.toISOString().slice(0, 10)].filter(Boolean).sort().at(-1)
  if (!isStrictIsoDate(dateFrom) || !isStrictIsoDate(dateTo) || dateTo < dateFrom) throw new Error('Dates du brouillon invalides.')
  const requestedCodes = request.commercial_codes || request.commercials || [request.commercial]
  const codes = [...new Set([
    ...(Array.isArray(requestedCodes) ? requestedCodes : [requestedCodes]),
    ...rows.map(row => row.commercial_code)
  ].filter(Boolean).map(String))]
  return { mode, dateFrom, dateTo, codes, clientsCount: rows.length }
}

function createPlanDraftService(query) {
  let ready
  const ensure = () => ready || (ready = query(CREATE_TABLE).catch(error => { ready = null; throw error }))
  async function save(engine, request, payload) {
    const meta = draftMetadata(engine, request, payload)
    await ensure()
    const code = `draft-${crypto.randomUUID()}`
    await query(`INSERT INTO tour_plan_drafts
      (draft_code, mode, source_engine, date_from, date_to, commercial_codes_json, request_json, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [code, meta.mode, engine, meta.dateFrom, meta.dateTo,
      JSON.stringify(meta.codes), JSON.stringify(request), JSON.stringify(payload)])
    return { draft_code: code, status: 'DRAFT', date_from: meta.dateFrom, date_to: meta.dateTo }
  }
  async function list(filters = {}, paging = {}) {
    const dates = normalizeConsultationDates(filters)
    const { page, pageSize, offset } = paginationOptions(paging)
    const conditions = []
    const params = []
    if (filters.mode) { conditions.push('mode = ?'); params.push(filters.mode) }
    const from = dates.date || dates.dateFrom
    const to = dates.date || dates.dateTo
    if (from) { conditions.push('date_from <= ? AND date_to >= ?'); params.push(to, from) }
    if (filters.commercialCode) {
      conditions.push('JSON_CONTAINS(commercial_codes_json, ?)')
      params.push(JSON.stringify(String(filters.commercialCode)))
    }
    if (filters.tourneeCode) { conditions.push('draft_code LIKE ?'); params.push(`%${filters.tourneeCode}%`) }
    await ensure()
    const rows = await query(`SELECT draft_code, mode, source_engine, DATE_FORMAT(date_from, '%Y-%m-%d') AS date_from, DATE_FORMAT(date_to, '%Y-%m-%d') AS date_to, created_at
      FROM tour_plan_drafts ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY date_from DESC, id DESC LIMIT ? OFFSET ?`, [...params, pageSize + 1, offset])
    return { drafts: rows.slice(0, pageSize), pagination: { page, page_size: pageSize, has_more: rows.length > pageSize } }
  }
  async function detail(code) {
    await ensure()
    const rows = await query("SELECT *, DATE_FORMAT(date_from, '%Y-%m-%d') AS date_from, DATE_FORMAT(date_to, '%Y-%m-%d') AS date_to FROM tour_plan_drafts WHERE draft_code = ?", [code])
    if (!rows[0]) { const error = new Error('Brouillon introuvable.'); error.statusCode = 404; throw error }
    const parse = value => typeof value === 'string' ? JSON.parse(value) : value
    const { request_json, snapshot_json, commercial_codes_json, ...row } = rows[0]
    return { ...row, commercial_codes: parse(commercial_codes_json), request: parse(request_json), snapshot: parse(snapshot_json), status: 'DRAFT' }
  }
  return { ensure, save, list, detail }
}

function persistGeneratedDraft(service, engine) {
  return (req, res, next) => {
    const send = res.json.bind(res)
    res.json = payload => {
      const hasPlan = Array.isArray(payload?.tournees) || Array.isArray(payload?.blocks) || Array.isArray(payload?.plan?.blocks)
      if (res.statusCode >= 300 || !payload || (payload.status && !['success', 'partial_success'].includes(payload.status)) || !hasPlan) {
        return send(payload)
      }
      const request = req.method === 'GET' ? req.query : req.body
      service.save(engine, request || {}, payload).then(draft => send({ ...payload, draft }), error => {
        res.status(500)
        send({ status: 'error', message: `Le plan n'a pas pu etre sauvegarde : ${error.message}` })
      })
      return res
    }
    next()
  }
}

module.exports = { createPlanDraftService, persistGeneratedDraft, planRows, draftMetadata, CREATE_TABLE }
