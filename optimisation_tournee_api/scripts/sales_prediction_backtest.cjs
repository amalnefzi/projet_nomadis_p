'use strict'

// ---------------------------------------------------------------------------
// Backtest des predictions de VENTE loggees (ia_prediction_items) contre les
// ventes reelles (entetecommercials).
//
// Pour chaque prediction dont la date cible (ia_prediction_runs.request_date) est
// passee : le client a-t-il achete ce jour-la, pour quel CA / quelle quantite ?
// On compare a prob_achat, predicted_ca (= esperance CA), predicted_ca_if_buy, predicted_qte.
//
// Sorties : calibration de prob_achat (par tranche), MAE / biais sur le CA espere,
// ratio portefeuille (somme predite / somme reelle), precision/rappel acheteurs sur
// le top-N par predicted_score.
//
// Usage :
//   node scripts/sales_prediction_backtest.cjs
//   node scripts/sales_prediction_backtest.cjs --from=2026-07-01 --to=2026-08-31 --out=sales_backtest.csv
// ---------------------------------------------------------------------------

process.env.SERVER_TOOLS_MODE = process.env.SERVER_TOOLS_MODE || '1'

const fs = require('node:fs')
const path = require('node:path')
const { __testables: server } = require('../server')
const { queryAsync, closeOpenHandles } = server

function parseArgs(argv = []) {
  const out = { from: '2026-07-01', to: null, out: null }
  const today = new Date().toISOString().slice(0, 10)
  for (const a of argv) {
    const [k, v = ''] = String(a || '').split('=', 2)
    if (k === '--from') out.from = v.trim()
    else if (k === '--to') out.to = v.trim()
    else if (k === '--out') out.out = v.trim()
  }
  if (!out.to) out.to = today
  return out
}
function r2(v) { return Math.round((Number(v) || 0) * 100) / 100 }
function isoDate(v) {
  if (v == null) return null
  if (v instanceof Date) {
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`
  }
  const m = String(v).match(/(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  // 1 prediction par (client, date cible) : la plus recente.
  const preds = await queryAsync(
    `SELECT i.client_code,
            DATE_FORMAT(r.request_date, '%Y-%m-%d') AS target_date,
            i.prob_achat, i.predicted_ca, i.predicted_ca_if_buy, i.predicted_qte,
            i.predicted_score, i.prediction_rank,
            r.created_at
     FROM ia_prediction_items i
     JOIN ia_prediction_runs r ON r.run_code = i.run_code
     WHERE r.request_date IS NOT NULL
       AND DATE(r.request_date) >= ? AND DATE(r.request_date) <= ?
     ORDER BY i.client_code, r.request_date, r.created_at DESC`,
    [args.from, args.to]
  )

  const byKey = new Map()
  for (const p of preds) {
    const key = `${String(p.client_code).trim()}|${p.target_date}`
    if (!byKey.has(key)) byKey.set(key, p)
  }
  const rows = [...byKey.values()].map(p => ({
    client_code: String(p.client_code).trim(),
    date: p.target_date,
    prob: Number(p.prob_achat) || 0,
    pred_ca: Number(p.predicted_ca) || 0,
    pred_ca_if_buy: Number(p.predicted_ca_if_buy) || 0,
    pred_qte: Number(p.predicted_qte) || 0,
    score: Number(p.predicted_score) || 0
  }))
  if (rows.length === 0) { process.stdout.write('Aucune prediction sur la periode.\n'); return }

  // Ventes reelles par (client, jour) sur la periode.
  const dates = [...new Set(rows.map(r => r.date))]
  const minD = dates.reduce((m, d) => (d < m ? d : m), dates[0])
  const maxD = dates.reduce((m, d) => (d > m ? d : m), dates[0])
  const sales = await queryAsync(
    `SELECT TRIM(e.client_code) AS client_code, DATE_FORMAT(e.date, '%Y-%m-%d') AS d,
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
  const salesByKey = new Map()
  for (const sRow of sales) {
    salesByKey.set(`${String(sRow.client_code).trim()}|${sRow.d}`,
      { ca: Number(sRow.ca) || 0, qte: Number(sRow.qte) || 0 })
  }

  for (const row of rows) {
    const actual = salesByKey.get(`${row.client_code}|${row.date}`)
    row.bought = actual ? 1 : 0
    row.actual_ca = actual ? actual.ca : 0
    row.actual_qte = actual ? actual.qte : 0
  }

  const n = rows.length
  const buyers = rows.filter(r => r.bought).length
  const baseRate = buyers / n

  // Calibration prob_achat par tranche de 10 points.
  const bins = []
  for (let lo = 0; lo < 100; lo += 10) {
    const seg = rows.filter(r => r.prob >= lo && r.prob < lo + 10)
    if (seg.length) bins.push({
      bin: `${lo}-${lo + 10}%`,
      n: seg.length,
      predicted_rate: r2(seg.reduce((s, r) => s + r.prob, 0) / seg.length),
      actual_rate: r2((seg.filter(r => r.bought).length / seg.length) * 100)
    })
  }
  // Brier
  const brier = r2(rows.reduce((s, r) => s + ((r.prob / 100) - r.bought) ** 2, 0) / n)

  // CA espere (predicted_ca) vs reel.
  const sumPredCa = rows.reduce((s, r) => s + r.pred_ca, 0)
  const sumActualCa = rows.reduce((s, r) => s + r.actual_ca, 0)
  const maeCa = rows.reduce((s, r) => s + Math.abs(r.pred_ca - r.actual_ca), 0) / n
  const biasCa = rows.reduce((s, r) => s + (r.pred_ca - r.actual_ca), 0) / n

  // CA-if-buy vs reel, sur les acheteurs seulement.
  const buyerRows = rows.filter(r => r.bought)
  const maeCaIfBuy = buyerRows.length
    ? buyerRows.reduce((s, r) => s + Math.abs(r.pred_ca_if_buy - r.actual_ca), 0) / buyerRows.length : null
  const ratioCaIfBuy = buyerRows.length
    ? r2(buyerRows.reduce((s, r) => s + r.pred_ca_if_buy, 0) / buyerRows.reduce((s, r) => s + r.actual_ca, 0)) : null

  // Precision / rappel acheteurs par jour sur le top-N par score.
  const dayGroups = new Map()
  for (const row of rows) {
    if (!dayGroups.has(row.date)) dayGroups.set(row.date, [])
    dayGroups.get(row.date).push(row)
  }
  function topNStats(frac) {
    let tp = 0, selected = 0, totalBuyers = 0
    for (const [, group] of dayGroups) {
      const sorted = [...group].sort((a, b) => b.score - a.score)
      const k = Math.max(1, Math.round(sorted.length * frac))
      const top = sorted.slice(0, k)
      tp += top.filter(r => r.bought).length
      selected += top.length
      totalBuyers += group.filter(r => r.bought).length
    }
    return {
      precision: r2(selected ? (tp / selected) * 100 : 0),
      recall: r2(totalBuyers ? (tp / totalBuyers) * 100 : 0),
      lift: r2(baseRate > 0 && selected ? (tp / selected) / baseRate : 0)
    }
  }

  process.stdout.write('\n=== Backtest predictions de vente ===\n')
  process.stdout.write(`Periode                 : ${args.from} -> ${args.to}\n`)
  process.stdout.write(`Predictions (client x jour): ${n}\n`)
  process.stdout.write(`Ont achete ce jour-la   : ${buyers} (${r2(baseRate * 100)} %)\n`)
  process.stdout.write(`\n-- prob_achat --\n`)
  process.stdout.write(`Brier score (0=parfait, ${r2(baseRate * (1 - baseRate))}=predire la base) : ${brier}\n`)
  process.stdout.write('tranche predite  | n     | taux predit | taux reel\n')
  for (const b of bins) {
    process.stdout.write(`${b.bin.padEnd(16)} | ${String(b.n).padEnd(5)} | ${String(b.predicted_rate).padStart(10)}% | ${b.actual_rate}%\n`)
  }
  process.stdout.write(`\n-- CA espere (predicted_ca) vs CA reel --\n`)
  process.stdout.write(`somme predite ${r2(sumPredCa)}  |  somme reelle ${r2(sumActualCa)}  |  ratio ${r2(sumActualCa ? sumPredCa / sumActualCa : 0)}\n`)
  process.stdout.write(`MAE ${r2(maeCa)}  |  biais ${r2(biasCa)} (>0 = surestime)\n`)
  process.stdout.write(`\n-- CA-si-achat (predicted_ca_if_buy) sur acheteurs (${buyerRows.length}) --\n`)
  process.stdout.write(`MAE ${maeCaIfBuy == null ? 'n/a' : r2(maeCaIfBuy)}  |  ratio somme ${ratioCaIfBuy == null ? 'n/a' : ratioCaIfBuy}\n`)
  process.stdout.write(`\n-- Ciblage acheteurs par predicted_score (par jour) --\n`)
  for (const frac of [0.1, 0.25, 0.5]) {
    const st = topNStats(frac)
    process.stdout.write(`top ${String(frac * 100).padStart(3)}%  precision ${String(st.precision).padStart(5)}%  rappel ${String(st.recall).padStart(5)}%  lift ${st.lift}x\n`)
  }

  if (args.out) {
    const header = ['client_code', 'date', 'prob_achat', 'predicted_ca', 'predicted_ca_if_buy', 'predicted_qte', 'predicted_score', 'bought', 'actual_ca', 'actual_qte']
    const lines = [header.join(',')]
    for (const row of rows) {
      lines.push([row.client_code, row.date, row.prob, row.pred_ca, row.pred_ca_if_buy, row.pred_qte, row.score, row.bought, r2(row.actual_ca), r2(row.actual_qte)].join(','))
    }
    const p = path.resolve(process.cwd(), args.out)
    fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8')
    process.stdout.write(`\nCSV : ${p}\n`)
  }
}

main()
  .catch(e => { process.stderr.write(`${e?.stack || e}\n`); process.exitCode = 1 })
  .finally(async () => {
    if (typeof closeOpenHandles === 'function') await closeOpenHandles()
    process.exit(process.exitCode || 0)
  })
