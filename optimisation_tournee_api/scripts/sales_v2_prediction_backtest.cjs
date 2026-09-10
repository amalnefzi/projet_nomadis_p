'use strict'

// ---------------------------------------------------------------------------
// Backtest des predictions de VENTE V2 ("Plan de tournees ventes" / next-best-visits)
// contre les ventes reelles (entetecommercials), sur le meme principe et les memes
// metriques que scripts/sales_prediction_backtest.cjs (Dashboard actuel), pour
// comparer objectivement les deux systemes avec le meme yardstick.
//
// Source des predictions : sales_v2_visit_feedback.prediction_snapshot_json (instantane
// fige au moment de la generation du plan V2), pas les valeurs actual_* saisies
// manuellement par le commercial (on verifie contre l'ERP, comme pour le dashboard
// legacy, pour une comparaison objective et independante de la saisie terrain).
//
// Usage :
//   node scripts/sales_v2_prediction_backtest.cjs
//   node scripts/sales_v2_prediction_backtest.cjs --from=2026-07-01 --to=2026-09-08 --out=sales_v2_backtest.csv
// ---------------------------------------------------------------------------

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
function parseSnapshot(raw) {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (error) {
    return null
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  const feedbackRows = await queryAsync(
    `SELECT client_code, planned_date, prediction_snapshot_json, created_at
     FROM sales_v2_visit_feedback
     WHERE planned_date IS NOT NULL
       AND DATE(planned_date) >= ? AND DATE(planned_date) <= ?
     ORDER BY client_code, planned_date, created_at DESC`,
    [args.from, args.to]
  )

  // 1 prediction par (client, date cible) : la plus recente (comme le backtest legacy).
  const byKey = new Map()
  for (const row of feedbackRows) {
    const clientCode = String(row.client_code || '').trim()
    const targetDate = isoDate(row.planned_date)
    if (!clientCode || !targetDate) continue
    const key = `${clientCode}|${targetDate}`
    if (!byKey.has(key)) byKey.set(key, row)
  }

  const rows = [...byKey.values()]
    .map(row => {
      const snapshot = parseSnapshot(row.prediction_snapshot_json)
      if (!snapshot) return null
      const predCa = Number(snapshot.predicted_ca)
      const prob = Number(snapshot.purchase_probability)
      if (!Number.isFinite(predCa) && !Number.isFinite(prob)) return null // rien a backtester
      return {
        client_code: String(row.client_code).trim(),
        date: isoDate(row.planned_date),
        prob: Number.isFinite(prob) ? prob * (prob <= 1 ? 100 : 1) : 0, // normalise en % si stocke en [0,1]
        pred_ca: Number.isFinite(predCa) ? predCa : 0,
        pred_ca_if_buy: Number(snapshot.predicted_ca_if_buy) || 0,
        pred_qte: Number(snapshot.recommended_quantity ?? snapshot.predicted_quantity_if_buy) || 0,
        score: Number(snapshot.priority) || (Number.isFinite(prob) ? prob * (prob <= 1 ? 100 : 1) : 0)
      }
    })
    .filter(Boolean)

  if (rows.length === 0) { process.stdout.write('Aucune prediction V2 exploitable sur la periode.\n'); return }

  // Ventes reelles par (client, jour) sur la periode (meme requete que le backtest legacy).
  const dates = rows.map(r => r.date)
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
  const brier = r2(rows.reduce((s, r) => s + ((r.prob / 100) - r.bought) ** 2, 0) / n)

  const sumPredCa = rows.reduce((s, r) => s + r.pred_ca, 0)
  const sumActualCa = rows.reduce((s, r) => s + r.actual_ca, 0)
  const maeCa = rows.reduce((s, r) => s + Math.abs(r.pred_ca - r.actual_ca), 0) / n
  const biasCa = rows.reduce((s, r) => s + (r.pred_ca - r.actual_ca), 0) / n

  const buyerRows = rows.filter(r => r.bought)
  const maeCaIfBuy = buyerRows.length
    ? buyerRows.reduce((s, r) => s + Math.abs(r.pred_ca_if_buy - r.actual_ca), 0) / buyerRows.length : null
  const ratioCaIfBuy = buyerRows.length
    ? r2(buyerRows.reduce((s, r) => s + r.pred_ca_if_buy, 0) / buyerRows.reduce((s, r) => s + r.actual_ca, 0)) : null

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

  process.stdout.write('\n=== Backtest predictions de vente V2 (Plan de tournees ventes) ===\n')
  process.stdout.write(`Periode                 : ${args.from} -> ${args.to}\n`)
  process.stdout.write(`Predictions (client x jour): ${n}\n`)
  process.stdout.write(`Ont achete ce jour-la   : ${buyers} (${r2(baseRate * 100)} %)\n`)
  process.stdout.write(`\n-- purchase_probability --\n`)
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
  process.stdout.write(`\n-- Ciblage acheteurs par score/priority (par jour) --\n`)
  for (const frac of [0.1, 0.25, 0.5]) {
    const st = topNStats(frac)
    process.stdout.write(`top ${String(frac * 100).padStart(3)}%  precision ${String(st.precision).padStart(5)}%  rappel ${String(st.recall).padStart(5)}%  lift ${st.lift}x\n`)
  }

  if (args.out) {
    const header = ['client_code', 'date', 'purchase_probability', 'predicted_ca', 'predicted_ca_if_buy', 'predicted_qte', 'score', 'bought', 'actual_ca', 'actual_qte']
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
  .finally(async () => { if (typeof closeOpenHandles === 'function') await closeOpenHandles() })
