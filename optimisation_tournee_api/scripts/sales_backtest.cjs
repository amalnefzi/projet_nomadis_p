'use strict'

// ---------------------------------------------------------------------------
// Backtest COMPARATIF des deux moteurs de vente contre les ventes reelles
// (entetecommercials), avec les MEMES metriques pour pouvoir les comparer :
//
//   - Dashboard vente actuel : predictions loggees dans ia_prediction_items
//     (source_context 'api_predict').
//   - Plan de tournee vente V2 : predictions loggees dans ia_prediction_items
//     (source_context 'api_predict_batch') ET/OU les snapshots figes de
//     sales_v2_visit_feedback.prediction_snapshot_json.
//
// Sorties par moteur : calibration prob_achat par tranche, ratio somme predite /
// somme reelle, MAE / biais, lift top-N par score, correlation de Spearman
// rho(score, achat reel). Plus une section "memes client x jour" qui doit tendre
// vers 0 apres l'unification du coeur de calcul.
//
// Usage :
//   node scripts/sales_backtest.cjs
//   node scripts/sales_backtest.cjs --from=2026-07-01 --to=2026-09-10 --out=sales_backtest.csv
// ---------------------------------------------------------------------------

process.env.SERVER_TOOLS_MODE = process.env.SERVER_TOOLS_MODE || '1'

const fs = require('node:fs')
const path = require('node:path')
const { __testables: server } = require('../server')
const { queryAsync, closeOpenHandles } = server

function parseArgs(argv = []) {
  const out = { from: '2026-07-01', to: new Date().toISOString().slice(0, 10), out: null }
  for (const a of argv) {
    const [k, v = ''] = String(a || '').split('=', 2)
    if (k === '--from') out.from = v.trim()
    else if (k === '--to') out.to = v.trim()
    else if (k === '--out') out.out = v.trim()
  }
  return out
}
const r2 = v => Math.round((Number(v) || 0) * 100) / 100
function isoDate(v) {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  const m = String(v).match(/(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

async function loadRealSales(minD, maxD) {
  const sales = await queryAsync(
    `SELECT TRIM(e.client_code) AS client_code, DATE_FORMAT(e.date,'%Y-%m-%d') AS d,
            CAST(COALESCE(SUM(x.doc_ca),0) AS DECIMAL(15,3)) AS ca,
            CAST(COALESCE(SUM(x.doc_qte),0) AS DECIMAL(15,3)) AS qte
     FROM (
       SELECT e.code, e.client_code, e.date,
              MAX(CAST(COALESCE(e.net_a_payer,'0') AS DECIMAL(15,3))) AS doc_ca,
              SUM(COALESCE(l.quantite,0)) AS doc_qte
       FROM entetecommercials e
       LEFT JOIN lignecommercials l ON e.code = l.entetecommercial_code
       WHERE e.deleted_at IS NULL AND e.type IN ('facture','bl','blf')
         AND DATE(e.date) >= ? AND DATE(e.date) <= ?
       GROUP BY e.code, e.client_code, e.date
     ) x
     JOIN entetecommercials e ON e.code = x.code
     GROUP BY TRIM(e.client_code), DATE(e.date)`,
    [minD, maxD]
  )
  const map = new Map()
  for (const s of sales) {
    map.set(`${String(s.client_code).trim()}|${s.d}`, { ca: Number(s.ca) || 0, qte: Number(s.qte) || 0 })
  }
  return map
}

function spearmanRho(rows, key) {
  const n = rows.length
  if (n < 3) return null
  const rank = arr => {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0])
    const rk = new Array(arr.length)
    for (let i = 0; i < idx.length; i += 1) rk[idx[i][1]] = i + 1
    return rk
  }
  const rs = rank(rows.map(r => r[key]))
  const rb = rank(rows.map(r => r.bought))
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length
  const ms = mean(rs)
  const mb = mean(rb)
  let num = 0
  let ds = 0
  let db = 0
  for (let i = 0; i < n; i += 1) {
    num += (rs[i] - ms) * (rb[i] - mb)
    ds += (rs[i] - ms) ** 2
    db += (rb[i] - mb) ** 2
  }
  return ds > 0 && db > 0 ? r2(num / Math.sqrt(ds * db)) : null
}

function report(label, rows) {
  const n = rows.length
  if (!n) { process.stdout.write(`\n### ${label}\nAucune prediction exploitable sur la periode.\n`); return }
  const buyers = rows.filter(r => r.bought).length
  const baseRate = buyers / n

  const bins = []
  for (let lo = 0; lo < 100; lo += 10) {
    const seg = rows.filter(r => r.prob >= lo && r.prob < lo + 10)
    if (seg.length) {
      bins.push({
        bin: `${lo}-${lo + 10}%`,
        n: seg.length,
        predicted: r2(seg.reduce((s, r) => s + r.prob, 0) / seg.length),
        real: r2((seg.filter(r => r.bought).length / seg.length) * 100)
      })
    }
  }
  const brier = r2(rows.reduce((s, r) => s + ((r.prob / 100) - r.bought) ** 2, 0) / n)
  const sumPredCa = rows.reduce((s, r) => s + r.pred_ca, 0)
  const sumActualCa = rows.reduce((s, r) => s + r.actual_ca, 0)
  const maeCa = rows.reduce((s, r) => s + Math.abs(r.pred_ca - r.actual_ca), 0) / n
  const biasCa = rows.reduce((s, r) => s + (r.pred_ca - r.actual_ca), 0) / n
  const buyerRows = rows.filter(r => r.bought)
  const ratioIfBuy = buyerRows.length
    ? r2(buyerRows.reduce((s, r) => s + r.pred_ca_if_buy, 0) / Math.max(1e-9, buyerRows.reduce((s, r) => s + r.actual_ca, 0)))
    : null

  const dayGroups = new Map()
  for (const row of rows) {
    if (!dayGroups.has(row.date)) dayGroups.set(row.date, [])
    dayGroups.get(row.date).push(row)
  }
  const topN = frac => {
    let tp = 0
    let sel = 0
    for (const [, g] of dayGroups) {
      const sorted = [...g].sort((a, b) => b.score - a.score)
      const k = Math.max(1, Math.round(sorted.length * frac))
      const top = sorted.slice(0, k)
      tp += top.filter(r => r.bought).length
      sel += top.length
    }
    return { precision: r2(sel ? (tp / sel) * 100 : 0), lift: r2(baseRate > 0 && sel ? (tp / sel) / baseRate : 0) }
  }

  process.stdout.write(`\n### ${label}\n`)
  process.stdout.write(`predictions (client x jour) : ${n}   |   ont achete : ${buyers} (${r2(baseRate * 100)} %)\n`)
  process.stdout.write(`prob_achat  Brier ${brier}  (base ${r2(baseRate * (1 - baseRate))})\n`)
  process.stdout.write('  tranche predite | n      | predit  | reel\n')
  for (const b of bins) {
    process.stdout.write(`  ${b.bin.padEnd(15)} | ${String(b.n).padEnd(6)} | ${String(b.predicted).padStart(6)}% | ${b.real}%\n`)
  }
  process.stdout.write(`CA espere : somme predite ${r2(sumPredCa)}  vs reel ${r2(sumActualCa)}  -> ratio ${r2(sumActualCa ? sumPredCa / sumActualCa : 0)}x\n`)
  process.stdout.write(`          MAE ${r2(maeCa)}   biais ${r2(biasCa)} (>0 = surestime)\n`)
  process.stdout.write(`CA-si-achat sur acheteurs (${buyerRows.length}) : ratio somme ${ratioIfBuy == null ? 'n/a' : ratioIfBuy}\n`)
  const t10 = topN(0.1)
  const t25 = topN(0.25)
  process.stdout.write(`ciblage par score : top10% prec ${t10.precision}% lift ${t10.lift}x | top25% lift ${t25.lift}x\n`)
  process.stdout.write(`Spearman rho(score, achat reel) : ${spearmanRho(rows, 'score')}\n`)
}

async function loadLoggedRows(sourceContext, from, to) {
  const preds = await queryAsync(
    `SELECT i.client_code, DATE_FORMAT(r.request_date,'%Y-%m-%d') AS target_date,
            i.prob_achat, i.predicted_ca, i.predicted_ca_if_buy, i.predicted_score, r.created_at
     FROM ia_prediction_items i
     JOIN ia_prediction_runs r ON r.run_code = i.run_code
     WHERE r.request_date IS NOT NULL AND r.source_context = ?
       AND DATE(r.request_date) >= ? AND DATE(r.request_date) <= ?
     ORDER BY i.client_code, r.request_date, r.created_at DESC`,
    [sourceContext, from, to]
  )
  const byKey = new Map()
  for (const p of preds) {
    const key = `${String(p.client_code).trim()}|${p.target_date}`
    if (!byKey.has(key)) byKey.set(key, p)
  }
  return [...byKey.values()].map(p => ({
    client_code: String(p.client_code).trim(),
    date: p.target_date,
    prob: Number(p.prob_achat) || 0,
    pred_ca: Number(p.predicted_ca) || 0,
    pred_ca_if_buy: Number(p.predicted_ca_if_buy) || 0,
    score: Number(p.predicted_score) || 0
  }))
}

async function loadV2SnapshotRows(from, to) {
  const fb = await queryAsync(
    `SELECT client_code, planned_date, prediction_snapshot_json, created_at
     FROM sales_v2_visit_feedback
     WHERE planned_date IS NOT NULL AND DATE(planned_date) >= ? AND DATE(planned_date) <= ?
     ORDER BY client_code, planned_date, created_at DESC`,
    [from, to]
  ).catch(() => [])
  const byKey = new Map()
  for (const row of fb) {
    const cc = String(row.client_code || '').trim()
    const d = isoDate(row.planned_date)
    if (!cc || !d) continue
    const key = `${cc}|${d}`
    if (!byKey.has(key)) byKey.set(key, row)
  }
  const rows = []
  for (const row of byKey.values()) {
    let snap = null
    try { snap = JSON.parse(row.prediction_snapshot_json) } catch (error) { continue }
    if (!snap || typeof snap !== 'object') continue
    const predCa = Number(snap.predicted_ca)
    let prob = Number(snap.purchase_probability)
    if (!Number.isFinite(predCa) && !Number.isFinite(prob)) continue
    prob = Number.isFinite(prob) ? prob * (prob <= 1 ? 100 : 1) : 0
    rows.push({
      client_code: String(row.client_code).trim(),
      date: isoDate(row.planned_date),
      prob,
      pred_ca: Number.isFinite(predCa) ? predCa : 0,
      pred_ca_if_buy: Number(snap.predicted_ca_if_buy) || 0,
      score: Number(snap.priority ?? snap.score) || prob
    })
  }
  return rows
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  const dashboardRows = await loadLoggedRows('api_predict', args.from, args.to)
  let v2Rows = await loadLoggedRows('api_predict_batch', args.from, args.to)
  if (v2Rows.length === 0) {
    v2Rows = await loadV2SnapshotRows(args.from, args.to)
  }

  const allDates = [...dashboardRows, ...v2Rows].map(r => r.date).filter(Boolean)
  if (allDates.length === 0) {
    process.stdout.write('Aucune prediction loggee sur la periode pour aucun des deux moteurs.\n')
    return
  }
  const minD = allDates.reduce((m, d) => (d < m ? d : m), allDates[0])
  const maxD = allDates.reduce((m, d) => (d > m ? d : m), allDates[0])
  const realSales = await loadRealSales(minD, maxD)
  const attach = r => {
    const a = realSales.get(`${r.client_code}|${r.date}`)
    r.bought = a ? 1 : 0
    r.actual_ca = a ? a.ca : 0
  }
  dashboardRows.forEach(attach)
  v2Rows.forEach(attach)

  process.stdout.write(`Periode ${args.from} -> ${args.to}\n`)
  report('DASHBOARD VENTE (/api/tournees/plan, source_context=api_predict)', dashboardRows)
  report('PLAN DE TOURNEE VENTE V2 (next-best-visits)', v2Rows)

  const dashMap = new Map(dashboardRows.map(r => [`${r.client_code}|${r.date}`, r]))
  const overlap = v2Rows.filter(r => dashMap.has(`${r.client_code}|${r.date}`))
  process.stdout.write(`\n--- Memes client x jour dans les deux moteurs : ${overlap.length} ---\n`)
  if (overlap.length) {
    let dCa = 0
    let dProb = 0
    let maxAbsCa = 0
    for (const v of overlap) {
      const d = dashMap.get(`${v.client_code}|${v.date}`)
      dCa += v.pred_ca - d.pred_ca
      dProb += v.prob - d.prob
      maxAbsCa = Math.max(maxAbsCa, Math.abs(v.pred_ca - d.pred_ca))
    }
    process.stdout.write(`  ecart moyen predicted_ca (V2 - dashboard) : ${r2(dCa / overlap.length)}  (max abs ${r2(maxAbsCa)})\n`)
    process.stdout.write(`  ecart moyen prob_achat  (V2 - dashboard) : ${r2(dProb / overlap.length)}\n`)
    process.stdout.write('  -> apres unification du coeur de calcul, ces ecarts doivent tendre vers 0.\n')
  }

  if (args.out) {
    const header = ['engine', 'client_code', 'date', 'prob_achat', 'predicted_ca', 'predicted_ca_if_buy', 'score', 'bought', 'actual_ca']
    const lines = [header.join(',')]
    for (const [engine, rows] of [['dashboard', dashboardRows], ['plan_v2', v2Rows]]) {
      for (const row of rows) {
        lines.push([engine, row.client_code, row.date, row.prob, row.pred_ca, row.pred_ca_if_buy, row.score, row.bought, r2(row.actual_ca)].join(','))
      }
    }
    const outPath = path.resolve(process.cwd(), args.out)
    fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8')
    process.stdout.write(`\nCSV : ${outPath}\n`)
  }
}

main()
  .catch(error => { process.stderr.write(`${error?.stack || error}\n`); process.exitCode = 1 })
  .finally(async () => {
    if (typeof closeOpenHandles === 'function') await closeOpenHandles()
    process.exit(process.exitCode || 0)
  })
