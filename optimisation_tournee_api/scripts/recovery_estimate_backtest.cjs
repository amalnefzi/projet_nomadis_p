'use strict'

// ---------------------------------------------------------------------------
// Backtest de l'estimation d'encaissement du recouvrement.
//
// Principe : on se place a une date passee T0, on calcule le profil de recouvrement
// tel qu'il aurait ete ce jour-la (loadRecoveryProfiles ne regarde que les documents
// et paiements <= T0), donc `expected_collection_today`. Puis on regarde ce que le
// client a REELLEMENT paye dans la fenetre (T0, T0 + horizon]. On compare.
//
// Sortie : MAE, biais (moyenne prevu - reel), taux de sur/sous-estimation, taux de
// "au moins un paiement", le tout global ET par niveau de confiance. C'est la seule
// facon de dire si l'estimation "chah" tant qu'il n'y a pas de vrais outcomes saisis.
//
// Usage :
//   node scripts/recovery_estimate_backtest.cjs
//   node scripts/recovery_estimate_backtest.cjs --t0=2026-06-30 --horizons=7,14,30 --limit=400
//   node scripts/recovery_estimate_backtest.cjs --t0=2026-05-31 --out=backtest.csv
// ---------------------------------------------------------------------------

const fs = require('node:fs')
const path = require('node:path')

const { __testables: server } = require('../server')
const { loadRecoveryProfiles } = require('../coverage_recovery_profiles')
const { queryAsync, buildCoverageRecoveryQueryRows, closeOpenHandles } = server

function parseArgs(argv = []) {
  const out = { t0: '2026-06-30', horizons: [7, 14, 30], limit: 400, outFile: null }
  for (const arg of argv) {
    const [k, v = ''] = String(arg || '').split('=', 2)
    if (k === '--t0') out.t0 = v.trim()
    else if (k === '--horizons') out.horizons = v.split(',').map(x => Number.parseInt(x, 10)).filter(n => n > 0)
    else if (k === '--limit') out.limit = Math.max(0, Number.parseInt(v, 10) || 0)
    else if (k === '--out') out.outFile = v.trim()
  }
  return out
}

function round2(v) { return Math.round((Number(v) || 0) * 100) / 100 }
function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// Clients qui, a T0, ont au moins un BL et au moins 2 paiements avant T0 : le
// perimetre ou une estimation est censee etre produite.
async function fetchCandidateClients(t0, limit) {
  const limitClause = limit > 0 ? `LIMIT ${limit}` : ''
  return queryAsync(
    `SELECT c.id AS client_id, TRIM(c.code) AS client_code, c.nom
     FROM clients c
     WHERE c.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM entetecommercials e
                   WHERE e.deleted_at IS NULL AND TRIM(e.client_code) = TRIM(c.code)
                     AND LOWER(TRIM(COALESCE(e.type,''))) IN ('bl','blf') AND DATE(e.date) <= ?)
       AND (SELECT COUNT(DISTINCT DATE(p.date)) FROM paiements p
            WHERE p.deleted_at IS NULL AND TRIM(p.client_code) = TRIM(c.code)
              AND CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) > 0
              AND (p.codeAnnulation IS NULL OR TRIM(p.codeAnnulation) = '')
              AND DATE(p.date) <= ?) >= 2
     ORDER BY c.id
     ${limitClause}`,
    [t0, t0]
  )
}

// Encaissement reel par client dans (T0, T0+H] : montant - credit (part reellement encaissee).
async function fetchActualCollected(clientCodes, fromExclusive, toInclusive) {
  if (clientCodes.length === 0) return new Map()
  const ph = clientCodes.map(() => '?').join(', ')
  const rows = await queryAsync(
    `SELECT TRIM(p.client_code) AS client_code,
            CAST(COALESCE(SUM(CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) - CAST(COALESCE(p.credit,'0') AS DECIMAL(15,3))),0) AS DECIMAL(15,3)) AS collected,
            COUNT(*) AS n_payments
     FROM paiements p
     WHERE p.deleted_at IS NULL
       AND CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) > 0
       AND (p.codeAnnulation IS NULL OR TRIM(p.codeAnnulation) = '')
       AND DATE(p.date) > ? AND DATE(p.date) <= ?
       AND TRIM(p.client_code) IN (${ph})
     GROUP BY TRIM(p.client_code)`,
    [fromExclusive, toInclusive, ...clientCodes]
  )
  const m = new Map()
  for (const r of rows) m.set(String(r.client_code).trim(), { collected: Math.max(0, Number(r.collected) || 0), n: Number(r.n_payments) || 0 })
  return m
}

function summarize(records) {
  if (records.length === 0) return null
  const n = records.length
  const absErr = records.map(r => Math.abs(r.estimate - r.actual))
  const bias = records.reduce((s, r) => s + (r.estimate - r.actual), 0) / n
  const mae = absErr.reduce((s, v) => s + v, 0) / n
  const sorted = [...absErr].sort((a, b) => a - b)
  const medAe = sorted[Math.floor(n / 2)]
  const overEst = records.filter(r => r.estimate > r.actual + 1).length
  const underEst = records.filter(r => r.estimate < r.actual - 1).length
  const paidSomething = records.filter(r => r.actual > 1).length
  const within20pct = records.filter(r => {
    const denom = Math.max(r.actual, r.estimate, 1)
    return Math.abs(r.estimate - r.actual) / denom <= 0.2
  }).length
  const sumEst = records.reduce((s, r) => s + r.estimate, 0)
  const sumAct = records.reduce((s, r) => s + r.actual, 0)
  return {
    n,
    mae: round2(mae),
    median_abs_err: round2(medAe),
    bias: round2(bias),
    over_estimate_rate: round2(overEst / n),
    under_estimate_rate: round2(underEst / n),
    paid_something_rate: round2(paidSomething / n),
    within_20pct_rate: round2(within20pct / n),
    sum_estimate: round2(sumEst),
    sum_actual: round2(sumAct),
    portfolio_ratio: round2(sumAct > 0 ? sumEst / sumAct : 0)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const clients = await fetchCandidateClients(args.t0, args.limit)
  if (clients.length === 0) { process.stdout.write('Aucun client candidat.\n'); return }

  const profiles = await loadRecoveryProfiles({
    clientIds: clients.map(c => String(c.client_id)),
    referenceDate: args.t0,
    queryRows: buildCoverageRecoveryQueryRows(queryAsync),
    logger: { error: () => {} }
  })

  const nomByCode = new Map(clients.map(c => [String(c.client_code).trim(), c.nom]))
  const codes = [...new Set(profiles.map(p => String(p.client_code).trim()).filter(Boolean))]
  const maxH = Math.max(...args.horizons)
  const actualByHorizon = new Map()
  for (const h of args.horizons) {
    actualByHorizon.set(h, await fetchActualCollected(codes, args.t0, addDays(args.t0, h)))
  }

  // On garde les clients avec une dette echue a T0 (le perimetre du recouvrement).
  const eligible = profiles.filter(p => Number(p?.legacy?.effective_due_balance || 0) > 0)

  process.stdout.write('\n=== Backtest estimation d\'encaissement ===\n')
  process.stdout.write(`T0 (date de calcul)        : ${args.t0}\n`)
  process.stdout.write(`Clients candidats          : ${clients.length}\n`)
  process.stdout.write(`Avec dette echue a T0      : ${eligible.length}\n`)
  const estimable = eligible.filter(p => p?.recovery?.expected_collection_today != null)
  process.stdout.write(`Estimation produite        : ${estimable.length}  (non estimable : ${eligible.length - estimable.length})\n`)

  const csvRows = []

  for (const h of args.horizons) {
    const act = actualByHorizon.get(h)
    const records = estimable.map(p => {
      const code = String(p.client_code).trim()
      const a = act.get(code) || { collected: 0, n: 0 }
      return {
        client_code: code,
        nom: nomByCode.get(code) || '',
        due: round2(Number(p?.legacy?.effective_due_balance || 0)),
        usual: round2(Number(p?.payment_behavior?.usual_payment_amount || 0)),
        estimate: round2(Number(p?.recovery?.expected_collection_today || 0)),
        confidence: p?.recovery?.expected_collection_confidence || 'unknown',
        reason: p?.recovery?.expected_collection_reason || '',
        actual: round2(a.collected),
        horizon: h
      }
    })

    process.stdout.write(`\n--- Horizon ${h} jours ---\n`)
    const overall = summarize(records)
    process.stdout.write(`GLOBAL   ${JSON.stringify(overall)}\n`)
    for (const conf of ['high', 'medium', 'low', 'not_estimable']) {
      const sub = summarize(records.filter(r => r.confidence === conf))
      if (sub) process.stdout.write(`  ${conf.padEnd(13)} ${JSON.stringify(sub)}\n`)
    }
    // L'estimation est un montant "SI le client paie" : on la juge aussi sur les seuls
    // clients qui ont effectivement paye dans la fenetre.
    const payers = summarize(records.filter(r => r.actual > 1))
    if (payers) process.stdout.write(`PAYEURS  ${JSON.stringify(payers)}\n`)
    for (const reason of [...new Set(records.map(r => r.reason))].sort()) {
      const sub = summarize(records.filter(r => r.reason === reason && r.actual > 1))
      if (sub) process.stdout.write(`  payeurs/${reason.padEnd(36)} ${JSON.stringify(sub)}\n`)
    }
    if (h === maxH) csvRows.push(...records)
  }

  if (args.outFile && csvRows.length > 0) {
    const header = ['client_code', 'nom', 'horizon', 'due', 'usual_payment', 'estimate', 'confidence', 'reason', 'actual_collected', 'error']
    const lines = [header.join(',')]
    for (const r of csvRows) {
      lines.push([
        r.client_code, `"${String(r.nom).replace(/"/g, '""')}"`, r.horizon, r.due, r.usual,
        r.estimate, r.confidence, r.reason, r.actual, round2(r.estimate - r.actual)
      ].join(','))
    }
    const outPath = path.resolve(process.cwd(), args.outFile)
    fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8')
    process.stdout.write(`\nCSV ecrit : ${outPath}\n`)
  }
}

main()
  .catch(e => { process.stderr.write(`${e?.stack || e}\n`); process.exitCode = 1 })
  .finally(async () => { if (typeof closeOpenHandles === 'function') await closeOpenHandles() })
