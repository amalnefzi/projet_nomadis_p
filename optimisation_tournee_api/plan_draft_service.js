const crypto = require('node:crypto')
const { gzipSync, gunzipSync } = require('node:zlib')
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

const CREATE_CHUNKS_TABLE = `CREATE TABLE IF NOT EXISTS tour_plan_draft_chunks (
  draft_code VARCHAR(64) NOT NULL,
  part_index INT UNSIGNED NOT NULL,
  data MEDIUMTEXT CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (draft_code, part_index),
  CONSTRAINT fk_plan_draft_chunks FOREIGN KEY (draft_code)
    REFERENCES tour_plan_drafts (draft_code) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`

function querySize(sql, params) {
  return Buffer.byteLength(sql) + 32 + params.reduce((total, value) => {
    const text = String(value)
    return total + Buffer.byteLength(text) + (text.match(/[\0\b\t\n\r\x1a"'\\]/g) || []).length + 2
  }, 0)
}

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

function createPlanDraftService(query, { withTransaction } = {}) {
  let ready
  let packetLimit
  const retryConnection = async operation => {
    try { return await operation() } catch (error) {
      if (!['ECONNRESET', 'EPIPE', 'PROTOCOL_CONNECTION_LOST'].includes(error.code)) throw error
      return operation()
    }
  }
  const ensure = () => ready || (ready = retryConnection(async () => {
    await query(CREATE_TABLE)
    await query(CREATE_CHUNKS_TABLE)
  }).catch(error => { ready = null; throw error }))
  const getPacketLimit = () => packetLimit || (packetLimit = retryConnection(() => query('SELECT @@max_allowed_packet AS packet_bytes'))
    .then(rows => {
      const limit = Number(rows[0]?.packet_bytes)
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Limite MySQL max_allowed_packet invalide.')
      return limit
    }).catch(error => { packetLimit = null; throw error }))
  async function save(engine, request, payload, { connection = null } = {}) {
    const meta = draftMetadata(engine, request, payload)
    if (!connection) await ensure()
    const code = `draft-${crypto.randomUUID()}`
    const snapshotJson = JSON.stringify(payload)
    let storedSnapshot = snapshotJson
    if (Buffer.byteLength(snapshotJson) > 64 * 1024) {
      const compressed = JSON.stringify({
        __nomadis_draft_encoding: 'gzip-base64-v1',
        data: gzipSync(Buffer.from(snapshotJson)).toString('base64')
      })
      if (Buffer.byteLength(compressed) < Buffer.byteLength(snapshotJson)) storedSnapshot = compressed
    }
    const sql = `INSERT INTO tour_plan_drafts
      (draft_code, mode, source_engine, date_from, date_to, commercial_codes_json, request_json, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE draft_code = draft_code`
    const params = [code, meta.mode, engine, meta.dateFrom, meta.dateTo,
      JSON.stringify(meta.codes), JSON.stringify(request), storedSnapshot]
    // COM_QUERY includes the SQL, quoted strings and MySQL backslash escaping.
    const limit = await getPacketLimit()
    if (querySize(sql, params) >= limit) {
      // Store the complete request and snapshot together; either can be large.
      const data = gzipSync(Buffer.from(JSON.stringify({ request, snapshot: payload }))).toString('base64')
      const partSize = Math.min(512 * 1024, limit - 1024)
      if (partSize <= 0) throw new Error('La limite MySQL max_allowed_packet est trop faible pour sauvegarder un plan.')
      const parts = []
      for (let offset = 0; offset < data.length; offset += partSize) parts.push(data.slice(offset, offset + partSize))
      params[6] = '{}'
      params[7] = JSON.stringify({ __nomadis_draft_encoding: 'gzip-base64-chunks-v1',
        parts: parts.length, sha256: crypto.createHash('sha256').update(data).digest('hex') })
      if (querySize(sql, params) >= limit) throw new Error('Les metadonnees du plan depassent max_allowed_packet.')
      if (!connection && typeof withTransaction !== 'function') throw new Error('Une transaction est requise pour sauvegarder un grand plan.')
      // Commit the manifest and all parts together; failed saves remain invisible.
      const writeParts = async tx => {
        await query(sql, params, tx)
        for (let index = 0; index < parts.length; index++) {
          await query(`INSERT INTO tour_plan_draft_chunks (draft_code, part_index, data)
            VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE draft_code = draft_code`, [code, index, parts[index]], tx)
        }
      }
      if (connection) await writeParts(connection)
      else await retryConnection(() => withTransaction(writeParts))
    } else {
      // Reuse the same unique code: a lost acknowledgement must not create two drafts.
      if (connection) await query(sql, params, connection)
      else await retryConnection(() => query(sql, params))
    }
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
  async function detail(code, { connection = null } = {}) {
    if (!connection) await ensure()
    const rows = await query("SELECT *, DATE_FORMAT(date_from, '%Y-%m-%d') AS date_from, DATE_FORMAT(date_to, '%Y-%m-%d') AS date_to FROM tour_plan_drafts WHERE draft_code = ?", [code], connection)
    if (!rows[0]) { const error = new Error('Brouillon introuvable.'); error.statusCode = 404; throw error }
    const parse = value => typeof value === 'string' ? JSON.parse(value) : value
    const { request_json, snapshot_json, commercial_codes_json, ...row } = rows[0]
    const storedSnapshot = parse(snapshot_json)
    let request = parse(request_json)
    let snapshot = storedSnapshot?.__nomadis_draft_encoding === 'gzip-base64-v1'
      ? JSON.parse(gunzipSync(Buffer.from(storedSnapshot.data, 'base64')).toString('utf8'))
      : storedSnapshot
    if (storedSnapshot?.__nomadis_draft_encoding === 'gzip-base64-chunks-v1') {
      const parts = await query('SELECT part_index, data FROM tour_plan_draft_chunks WHERE draft_code = ? ORDER BY part_index', [code], connection)
      const data = parts.map(part => part.data).join('')
      if (parts.length !== storedSnapshot.parts || parts.some((part, index) => part.part_index !== index) ||
          crypto.createHash('sha256').update(data).digest('hex') !== storedSnapshot.sha256) {
        throw new Error('Le brouillon sauvegarde est incomplet ou corrompu.')
      }
      const bundle = JSON.parse(gunzipSync(Buffer.from(data, 'base64')).toString('utf8'))
      request = bundle.request
      snapshot = bundle.snapshot
    }
    return { ...row, commercial_codes: parse(commercial_codes_json), request, snapshot, status: 'DRAFT' }
  }
  return { ensure, prepare: async () => { await ensure(); await getPacketLimit() }, save, list, detail }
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

module.exports = { createPlanDraftService, persistGeneratedDraft, planRows, draftMetadata, CREATE_TABLE, CREATE_CHUNKS_TABLE }
