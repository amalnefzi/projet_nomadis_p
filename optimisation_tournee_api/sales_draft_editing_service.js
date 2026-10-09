const { businessTodayIso, isStrictIsoDate } = require('./dashboardDateGuard')

const CREATE_REVISIONS = `CREATE TABLE IF NOT EXISTS sales_draft_revisions (
  parent_code VARCHAR(64) NOT NULL PRIMARY KEY,
  child_code VARCHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (parent_code) REFERENCES tour_plan_drafts(draft_code),
  FOREIGN KEY (child_code) REFERENCES tour_plan_drafts(draft_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`
const CREATE_DAY_LOCKS = `CREATE TABLE IF NOT EXISTS sales_planning_day_locks (
  planned_date DATE NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`

function fail(message, statusCode = 409) {
  const error = new Error(message); error.statusCode = statusCode; throw error
}
const text = value => String(value ?? '').trim()
const finite = value => value == null || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null
const copy = value => JSON.parse(JSON.stringify(value))

function validateBlockConstraints(block, { constraints = {}, commercials = [], request = {} } = {}) {
  const code = text(block.commercial_code), date = text(block.date)
  if (!commercials.some(c => text(c.value) === code)) fail('Commercial cible inactif ou inconnu.', 400)
  const entry = constraints.commercials?.[code] || {}
  if ((entry.unavailable_dates || []).includes(date) ||
      (entry.available_dates?.length && !entry.available_dates.includes(date))) fail('Commercial indisponible ce jour.')
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  if (entry.working_days?.length && !entry.working_days.map(Number).includes(day)) fail('Commercial indisponible ce jour.')
  // maximum_allowed already includes the engine's strict/flexible capacity policy.
  const caps = [entry.hard_max_visits_by_date?.[date], block.maximum_allowed]
    .map(finite).filter(v => v != null && v > 0)
  if (caps.length && block.clients.length > Math.min(...caps)) fail('La capacite maximale du commercial serait depassee.')
  const ids = new Set(), codes = new Set()
  for (const client of block.clients) {
    const id = text(client.client_id), clientCode = text(client.client_code)
    if (!id || !clientCode || ids.has(id) || codes.has(clientCode)) fail('Identite client manquante ou visite en double.', 400)
    ids.add(id); codes.add(clientCode)
    const restriction = constraints.client_restrictions?.[id] || {}
    const allowed = restriction.allowed_commercial_codes || []
    if ((allowed.length && !allowed.includes(code)) || (restriction.denied_commercial_codes || []).includes(code)) {
      fail(`Le client ${clientCode} n'est pas compatible avec ce commercial.`)
    }
    if (Array.isArray(client.possible_commercial_codes) && !client.possible_commercial_codes.includes(code)) {
      fail(`Le commercial ne fait pas partie des affectations admises pour ${clientCode}.`)
    }
    if ((client.availability_status === 'explicit_unavailable' &&
        (request.respect_availability === 'strict' || client.manual_reassignment)) ||
        (restriction.unavailable_dates || []).includes(date)) fail(`Client ${clientCode} indisponible ce jour.`)
  }
}

function refreshBlock(block) {
  block.clients_count = block.clients.length
  const sum = key => block.clients.reduce((n, c) => n + (finite(c[key]) ?? 0), 0)
  block.predicted_ca = sum('predicted_ca')
  block.predicted_order_value_total = sum('expected_order_value')
  block.predicted_ca_known_total = block.predicted_ca
  block.predicted_ca_known_count = block.clients.filter(c => finite(c.predicted_ca) != null).length
  block.predicted_ca_unknown_count = block.clients_count - block.predicted_ca_known_count
  block.recommended_quantity_total = sum('recommended_quantity')
  block.purchase_prediction_known_count = block.clients.filter(c => c.purchase_prediction_known === true).length
  block.purchase_prediction_unknown_count = block.clients_count - block.purchase_prediction_known_count
  block.purchase_prediction_completeness = block.purchase_prediction_unknown_count === 0
  const target = finite(block.min_daily_ca_target)
  block.min_daily_ca_status = target == null ? 'unknown'
    : block.predicted_order_value_total >= target ? 'reached' : 'not_reached'
  // The original route no longer describes these stops. The UI recomputes OSRM.
  for (const key of ['estimated_distance_km', 'estimated_duration_minutes', 'total_estimated_minutes']) block[key] = null
  block.terrain_feasibility_status = 'not_confirmed'
  block.exceeds_workday = false
  block.route_time_breakdown = null
  block.time = { ...block.time, route_minutes_without_break: null, route_minutes_total: null,
    service_minutes_total: null, service_minutes_known_count: 0 }
  block.loading_prediction = null
  block.clients.forEach((c, i) => { c.rang = i + 1 })
}

function moveVisit(snapshot, input, context) {
  const next = copy(snapshot)
  const blocks = next.blocks || []
  const source = blocks.find(b => text(b.slot_id) === text(input.source_slot_id))
  if (!source) fail('Bloc source introuvable.', 404)
  const targetCode = text(input.target_commercial_code)
  if (targetCode === text(source.commercial_code)) fail('Choisir un autre commercial.', 400)
  const target = blocks.find(b => b.date === source.date && text(b.commercial_code) === targetCode)
  // Initial scope: existing blocks, whose generation-time capacity is known.
  if (!target) fail('Choisir un bloc existant du meme jour.', 400)
  const clientIndex = source.clients.findIndex(c => text(c.client_id) === text(input.client_id))
  if (clientIndex < 0) fail('Cette visite ne se trouve plus dans le bloc source.')
  const client = source.clients[clientIndex]
  const sameDay = blocks.filter(b => b.date === source.date).flatMap(b => b.clients)
  if (sameDay.filter(c => text(c.client_id) === text(client.client_id) || text(c.client_code) === text(client.client_code)).length !== 1) {
    fail('Ce client figure plusieurs fois sur cette date.')
  }
  source.clients.splice(clientIndex, 1)
  const moved = { ...client, commercial_code: targetCode, commercial_label: target.commercial_label,
    assigned_slot_id: target.slot_id, assigned_date: target.date, planned_date: target.date, candidate_date: target.date,
    planned_visit_id: null, circuit_distance_km: null, historical_commercial_continuity: false,
    circuit_assignment_source: 'manual_reassignment', assignment_selection_policy: 'manager_reassignment',
    manual_reassignment: true, prediction_commercial_code: client.prediction_commercial_code || source.commercial_code }
  target.clients.push(moved)
  validateBlockConstraints(target, context)
  refreshBlock(source); refreshBlock(target)
  next.blocks = blocks.filter(b => b.clients.length)
  next.summary = { ...next.summary, load_by_commercial: {}, terrain_feasibility_status: 'not_confirmed',
    terrain_warnings: [...new Set([...(next.summary?.terrain_warnings || []), 'manual_reassignment_route_recalculation'])] }
  for (const b of next.blocks) next.summary.load_by_commercial[b.commercial_code] =
    (next.summary.load_by_commercial[b.commercial_code] || 0) + b.clients.length
  next.manual_adjustments = [...(next.manual_adjustments || []), {
    client_id: text(client.client_id), client_code: text(client.client_code), date: source.date,
    from_commercial: source.commercial_code, to_commercial: targetCode,
    reason: text(input.reason), actor: context.actor, changed_at: context.now,
    parent_draft_code: context.parentCode
  }]
  next.message = 'Affectation modifiee et brouillon sauvegarde. Previsions conservees du calcul initial ; itineraire a recalculer.'
  return next
}

function createSalesDraftEditingService({ query, withTransaction, draftService, loadConstraints,
  fetchCommercialOptions, validateBlock, ensureValidationTables, buildLoadingPrediction = () => null, today = businessTodayIso }) {
  let ready
  const prepare = () => ready || (ready = (async () => {
    await draftService.prepare()
    await ensureValidationTables()
    await query(CREATE_REVISIONS); await query(CREATE_DAY_LOCKS)
  })().catch(e => { ready = null; throw e }))

  async function currentDraft(code, connection) {
    await query('SELECT draft_code FROM tour_plan_drafts WHERE draft_code = ? FOR UPDATE', [code], connection)
    const revisions = await query('SELECT child_code FROM sales_draft_revisions WHERE parent_code = ?', [code], connection)
    if (revisions.length) fail(`Ce brouillon a ete remplace. Ouvrir la revision ${revisions[0].child_code}.`)
    const draft = await draftService.detail(code, { connection })
    if (draft.source_engine !== 'sales_v2') fail('Seuls les brouillons Sales V2 sont modifiables.', 400)
    return draft
  }

  async function lockDate(date, connection) {
    await query('INSERT IGNORE INTO sales_planning_day_locks (planned_date) VALUES (?)', [date], connection)
    await query('SELECT planned_date FROM sales_planning_day_locks WHERE planned_date = ? FOR UPDATE', [date], connection)
  }

  async function assertNoValidatedBlocks(date, codes, connection) {
    const rows = await query(`SELECT tournee_code FROM sales_v2_validated_tours
      WHERE planned_date = ? AND commercial_code IN (${codes.map(() => '?').join(',')})
      AND tour_type = 'sales_v2' AND status IN ('validated', 'in_progress', 'completed') FOR UPDATE`,
    [date, ...codes], connection)
    if (rows.length) fail('Un bloc concerne est deja valide ou execute. La reaffectation est refusee.')
  }

  async function contextFor(draft, date, connection) {
    const codes = draft.commercial_codes || [...new Set(draft.snapshot.blocks.map(b => b.commercial_code))]
    const clients = draft.snapshot.blocks.filter(b => b.date === date).flatMap(b => b.clients)
    return {
      request: draft.request, commercials: await fetchCommercialOptions(),
      constraints: await loadConstraints({ startDate: date, endDate: date, commercialCodes: codes,
        clientIds: [...new Set(clients.map(c => text(c.client_id)))] }, connection)
    }
  }

  async function reassign(code, input, actor) {
    if (!text(input.reason) || text(input.reason).length > 500) fail('Un motif de 1 a 500 caracteres est requis.', 400)
    await prepare()
    const initial = await draftService.detail(code)
    const source = initial.snapshot?.blocks?.find(b => text(b.slot_id) === text(input.source_slot_id))
    if (!source || !isStrictIsoDate(source.date)) fail('Bloc source introuvable.', 404)
    if (source.date < today()) fail('Une visite passee ne peut pas etre reaffectee.', 400)
    return withTransaction(async connection => {
      await lockDate(source.date, connection)
      const draft = await currentDraft(code, connection)
      if (!(draft.commercial_codes || []).includes(text(input.target_commercial_code))) fail('Commercial hors du perimetre du plan.', 400)
      await assertNoValidatedBlocks(source.date, [source.commercial_code, text(input.target_commercial_code)], connection)
      const context = await contextFor(draft, source.date, connection)
      const snapshot = moveVisit(draft.snapshot, input, { ...context, actor: text(actor),
        now: new Date().toISOString(), parentCode: code })
      for (const block of snapshot.blocks) {
        if (block.date === source.date && [source.commercial_code, text(input.target_commercial_code)].includes(block.commercial_code)) {
          block.loading_prediction = buildLoadingPrediction(block)
        }
      }
      const revision = await draftService.save('sales_v2', draft.request, snapshot, { connection })
      await query('INSERT INTO sales_draft_revisions (parent_code, child_code) VALUES (?, ?)', [code, revision.draft_code], connection)
      return { ...snapshot, draft: revision }
    })
  }

  async function validate(code, input) {
    if (!text(code)) fail('Le brouillon sauvegarde est requis. Regenerer ou rouvrir le plan.', 400)
    await prepare()
    const initial = await draftService.detail(code)
    const slot = text(input.slot_id ?? input.block?.slot_id)
    const initialBlock = initial.snapshot?.blocks?.find(b => text(b.slot_id) === slot)
    if (!initialBlock || !initialBlock.clients?.length) fail('Bloc vide ou absent du brouillon.', 400)
    if (initialBlock.date < today()) fail('La date de validation est passee.', 400)
    return withTransaction(async connection => {
      await lockDate(initialBlock.date, connection)
      const draft = await currentDraft(code, connection)
      const block = copy(draft.snapshot.blocks.find(b => text(b.slot_id) === slot))
      const context = await contextFor(draft, block.date, connection)
      validateBlockConstraints(block, context)
      // Do not let validation of another draft silently recreate a transferred visit.
      const active = await query(`SELECT f.client_id, f.client_code FROM sales_v2_visit_feedback f
        JOIN sales_v2_validated_tours t ON t.tournee_code = f.tournee_code
        WHERE f.planned_date = ? AND f.commercial_code <> ? AND t.tour_type = 'sales_v2'
        AND t.status IN ('validated', 'in_progress', 'completed')`, [block.date, block.commercial_code], connection)
      const ids = new Set(active.map(c => text(c.client_id)).filter(Boolean))
      const codes = new Set(active.map(c => text(c.client_code)))
      if (block.clients.some(c => ids.has(text(c.client_id)) || codes.has(text(c.client_code)))) fail('Un client est deja affecte a une autre tournee validee ce jour.')
      // Only execution order comes from the UI. Identity and forecasts come from the snapshot.
      const requested = input.block?.clients
      if (Array.isArray(requested)) {
        const byId = new Map(requested.map(c => [text(c.client_id), c]))
        if (requested.length !== block.clients.length || byId.size !== block.clients.length ||
            block.clients.some(c => text(byId.get(text(c.client_id))?.client_code) !== text(c.client_code))) {
          fail('La liste des visites differe du brouillon sauvegarde.', 400)
        }
        const ranks = requested.map(c => Number(c.rang))
        if (new Set(ranks).size !== ranks.length || ranks.some(n => !Number.isInteger(n) || n < 1 || n > ranks.length)) {
          fail('Ordre des visites invalide.', 400)
        }
        for (const c of block.clients) c.rang = Number(byId.get(text(c.client_id)).rang)
      }
      return validateBlock({ block }, connection)
    })
  }
  return { reassign, validate, prepare }
}

module.exports = { createSalesDraftEditingService, moveVisit, validateBlockConstraints, CREATE_REVISIONS, CREATE_DAY_LOCKS }
