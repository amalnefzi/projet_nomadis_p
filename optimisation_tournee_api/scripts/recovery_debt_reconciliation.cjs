'use strict'

// ---------------------------------------------------------------------------
// Reconciliation de la dette de recouvrement.
//
// Objectif : verifier que le solde client RECALCULE par le moteur de recouvrement
// (`loadRecoveryProfiles` -> credit.total_balance, reconstruit a partir des BL/BLF,
// avoirs et paiements avec imputation exacte puis FIFO) correspond a une reference
// independante.
//
// Trois references possibles (--reference=) :
//   naive  (defaut) : SUM(BL+BLF net_a_payer) - SUM(paiements encaisses - remboursements) - SUM(avoir),
//                     recalcul simple SANS imputation FIFO ni echeances. Detecte les
//                     bugs de filtre de documents, de signe, de type, d'agregation.
//   erp             : clients.encours_actuelement (souvent NON maintenu / a 0 : ne
//                     l'utiliser que si ce champ est fiable dans votre base).
//   csv=chemin.csv  : un fichier que vous remplissez a la main depuis le grand livre
//                     client de l'ERP. Format : client_code,expected_balance
//
// Un ecart faible et rare => le socle du plan de recouvrement est fiable.
// Un ecart large ou frequent => on liste les pires clients pour enquete
// (avoir non impute, BL annule, paiement a credit, imputation FIFO, etc.).
//
// Usage :
//   node scripts/recovery_debt_reconciliation.cjs
//   node scripts/recovery_debt_reconciliation.cjs --limit=50
//   node scripts/recovery_debt_reconciliation.cjs --client-codes=00152,152,00600
//   node scripts/recovery_debt_reconciliation.cjs --date=2026-09-01 --tolerance=1 --out=reconciliation.csv
//
// Options :
//   --limit=N            nombre max de clients a controler (defaut 30 ; 0 = tous)
//   --client-codes=a,b   liste explicite de codes clients (ignore --limit)
//   --date=YYYY-MM-DD    date de reference du calcul (defaut : aujourd'hui)
//   --tolerance=X        ecart absolu tolere en DT (defaut 1)
//   --only-active=1|0    ne garder que les clients actifs (defaut 1)
//   --reference=MODE     naive (defaut) | erp | csv=chemin.csv
//   --out=chemin.csv     ecrit le detail complet en CSV (sinon : resume console)
// ---------------------------------------------------------------------------

const fs = require('node:fs')
const path = require('node:path')

const { __testables: server } = require('../server')
const { loadRecoveryProfiles } = require('../coverage_recovery_profiles')

const { queryAsync, buildCoverageRecoveryQueryRows, closeOpenHandles } = server

function parseArgs(argv = []) {
  const out = {
    limit: 30,
    clientCodes: null,
    date: new Date().toISOString().slice(0, 10),
    tolerance: 1,
    onlyActive: true,
    outFile: null,
    referenceMode: 'naive',
    referenceCsv: null
  }
  for (const arg of argv) {
    const [key, rawValue] = String(arg || '').split('=', 2)
    const value = rawValue ?? ''
    if (key === '--limit') out.limit = Math.max(0, Number.parseInt(value, 10) || 0)
    else if (key === '--client-codes') out.clientCodes = value.split(',').map(s => s.trim()).filter(Boolean)
    else if (key === '--date') out.date = value.trim()
    else if (key === '--tolerance') out.tolerance = Math.max(0, Number(value) || 0)
    else if (key === '--only-active') out.onlyActive = value !== '0' && value !== 'false'
    else if (key === '--out') out.outFile = value.trim()
    else if (key === '--reference') {
      if (value.startsWith('csv=')) {
        out.referenceMode = 'csv'
        out.referenceCsv = value.slice(4).trim()
      } else if (value === 'erp' || value === 'naive') {
        out.referenceMode = value
      }
    }
  }
  return out
}

function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

// Recupere les clients a controler : liste explicite, ou echantillon des clients
// qui ont au moins un document de vente (les seuls susceptibles d'avoir une dette).
async function fetchClientsToCheck({ clientCodes, limit, onlyActive }) {
  const activeCondition = onlyActive ? "AND c.isactif = '1'" : ''

  if (Array.isArray(clientCodes) && clientCodes.length > 0) {
    const placeholders = clientCodes.map(() => '?').join(', ')
    return queryAsync(
      `SELECT c.id AS client_id, TRIM(c.code) AS client_code, c.nom,
              CAST(COALESCE(c.encours_actuelement, '0') AS DECIMAL(15,3)) AS erp_encours
       FROM clients c
       WHERE c.deleted_at IS NULL ${activeCondition}
         AND TRIM(c.code) IN (${placeholders})`,
      clientCodes
    )
  }

  const limitClause = limit > 0 ? `LIMIT ${limit}` : ''
  return queryAsync(
    `SELECT c.id AS client_id, TRIM(c.code) AS client_code, c.nom,
            CAST(COALESCE(c.encours_actuelement, '0') AS DECIMAL(15,3)) AS erp_encours,
            (SELECT CAST(COALESCE(SUM(CAST(COALESCE(e.net_a_payer,'0') AS DECIMAL(15,3))),0) AS DECIMAL(15,3))
             FROM entetecommercials e
             WHERE e.deleted_at IS NULL
               AND TRIM(e.client_code) = TRIM(c.code)
               AND LOWER(TRIM(COALESCE(e.type,''))) IN ('bl','blf')
               AND (e.annule IS NULL OR TRIM(e.annule) = '' OR TRIM(e.annule) = '0')
            ) AS bl_total
     FROM clients c
     WHERE c.deleted_at IS NULL ${activeCondition}
       AND EXISTS (
         SELECT 1 FROM entetecommercials e
         WHERE e.deleted_at IS NULL
           AND TRIM(e.client_code) = TRIM(c.code)
           AND LOWER(TRIM(COALESCE(e.type, ''))) IN ('bl', 'blf')
       )
     ORDER BY bl_total DESC
     ${limitClause}`,
    []
  )
}

// Reference "naive" : recalcul independant et volontairement simple du solde, sans
// imputation FIFO ni gestion d'echeance. SUM(BL+BLF) - SUM(paiements encaisses) - SUM(avoir).
async function buildNaiveReferenceByClientId(clientRows, referenceDate) {
  const codes = [...new Set(clientRows.map(r => String(r.client_code).trim()).filter(Boolean))]
  if (codes.length === 0) return new Map()
  const placeholders = codes.map(() => '?').join(', ')

  const docRows = await queryAsync(
    `SELECT TRIM(e.client_code) AS client_code,
            LOWER(TRIM(COALESCE(e.type,''))) AS doc_type,
            CAST(COALESCE(SUM(CAST(COALESCE(e.net_a_payer,'0') AS DECIMAL(15,3))),0) AS DECIMAL(15,3)) AS total
     FROM entetecommercials e
     WHERE e.deleted_at IS NULL
       AND LOWER(TRIM(COALESCE(e.type,''))) IN ('bl','blf','avoir')
       AND (
         e.annule IS NULL OR TRIM(e.annule) = '' OR TRIM(e.annule) = '0'
         -- sur un avoir, annule = reference du BL retourne (pas un drapeau)
         OR (LOWER(TRIM(COALESCE(e.type,''))) = 'avoir' AND TRIM(e.annule) <> '1')
       )
       AND DATE(e.date) <= ?
       AND TRIM(e.client_code) IN (${placeholders})
     GROUP BY TRIM(e.client_code), LOWER(TRIM(COALESCE(e.type,'')))`,
    [referenceDate, ...codes]
  )

  const payRows = await queryAsync(
    `SELECT TRIM(p.client_code) AS client_code,
            -- encaissements (montant - credit) moins remboursements : negatif rattache a un
            -- avoir du client. Un negatif sur un BL contre-passe un paiement deja annule.
            CAST(COALESCE(SUM(CASE
              WHEN CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) > 0
                THEN GREATEST(0, CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) - CAST(COALESCE(p.credit,'0') AS DECIMAL(15,3)))
              WHEN TRIM(COALESCE(p.code_bl,'')) <> '' AND EXISTS (
                SELECT 1 FROM entetecommercials av
                WHERE av.deleted_at IS NULL
                  AND TRIM(av.client_code) = TRIM(p.client_code)
                  AND LOWER(TRIM(COALESCE(av.type,''))) = 'avoir'
                  AND av.code LIKE CONCAT(TRIM(p.code_bl), '%')
              ) THEN CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3))
              ELSE 0
            END),0) AS DECIMAL(15,3)) AS collected
     FROM paiements p
     WHERE p.deleted_at IS NULL
       AND p.date IS NOT NULL
       AND CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) <> 0
       AND (p.codeAnnulation IS NULL OR TRIM(p.codeAnnulation) = '')
       AND DATE(p.date) <= ?
       AND TRIM(p.client_code) IN (${placeholders})
     GROUP BY TRIM(p.client_code)`,
    [referenceDate, ...codes]
  )

  const byCode = new Map()
  for (const code of codes) byCode.set(code, { bl: 0, avoir: 0, paid: 0 })
  for (const row of (docRows || [])) {
    const entry = byCode.get(String(row.client_code).trim())
    if (!entry) continue
    if (row.doc_type === 'avoir') entry.avoir += Math.abs(Number(row.total) || 0)
    else entry.bl += Number(row.total) || 0
  }
  for (const row of (payRows || [])) {
    const entry = byCode.get(String(row.client_code).trim())
    if (entry) entry.paid += Number(row.collected) || 0
  }

  const byClientId = new Map()
  for (const clientRow of clientRows) {
    const entry = byCode.get(String(clientRow.client_code).trim()) || { bl: 0, avoir: 0, paid: 0 }
    byClientId.set(String(clientRow.client_id), round3(Math.max(0, entry.bl - entry.avoir - entry.paid)))
  }
  return byClientId
}

// Reference "csv" : fichier rempli a la main. Format : client_code,expected_balance
function buildCsvReferenceByClientId(clientRows, csvPath) {
  const abs = path.resolve(process.cwd(), csvPath)
  const text = fs.readFileSync(abs, 'utf8')
  const expectedByCode = new Map()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || /^client_code/i.test(trimmed)) continue
    const [code, value] = trimmed.split(/[,;]/)
    const num = Number(String(value || '').replace(',', '.'))
    if (code && Number.isFinite(num)) expectedByCode.set(code.trim(), round3(num))
  }
  const byClientId = new Map()
  for (const clientRow of clientRows) {
    const value = expectedByCode.get(String(clientRow.client_code).trim())
    if (value !== undefined) byClientId.set(String(clientRow.client_id), value)
  }
  return byClientId
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  const clientRows = await fetchClientsToCheck(args)
  if (clientRows.length === 0) {
    process.stdout.write('Aucun client a controler pour ces criteres.\n')
    return
  }

  const clientIds = clientRows.map(row => String(row.client_id))
  const infoByClientId = new Map(clientRows.map(row => [String(row.client_id), row]))

  let referenceByClientId
  if (args.referenceMode === 'erp') {
    referenceByClientId = new Map(clientRows.map(row => [String(row.client_id), round3(Number(row.erp_encours) || 0)]))
  } else if (args.referenceMode === 'csv') {
    referenceByClientId = buildCsvReferenceByClientId(clientRows, args.referenceCsv)
  } else {
    referenceByClientId = await buildNaiveReferenceByClientId(clientRows, args.date)
  }

  const profiles = await loadRecoveryProfiles({
    clientIds,
    referenceDate: args.date,
    queryRows: buildCoverageRecoveryQueryRows(queryAsync),
    logger: console
  })

  const allRows = profiles.map(profile => {
    const info = infoByClientId.get(String(profile.client_id)) || {}
    const computed = round3(Number(profile?.credit?.total_balance) || 0)
    const hasReference = referenceByClientId.has(String(profile.client_id))
    const reference = round3(Number(referenceByClientId.get(String(profile.client_id))) || 0)
    const diff = round3(computed - reference)
    return {
      client_id: profile.client_id,
      client_code: profile.client_code,
      nom: info.nom || '',
      has_reference: hasReference,
      computed_total_balance: computed,
      reference_balance: reference,
      diff,
      abs_diff: Math.abs(diff),
      within_tolerance: Math.abs(diff) <= args.tolerance,
      due_amount: round3(Number(profile?.credit?.due_amount) || 0),
      nb_docs_credit: profile?.legacy?.nb_docs_credit ?? null,
      oldest_credit_date: profile?.credit?.oldest_credit_date || '',
      last_payment_date: profile?.payment_behavior?.last_payment_date || '',
      credit_source: profile?.sources?.credit || ''
    }
  })

  const skipped = allRows.filter(r => !r.has_reference)
  const rows = allRows.filter(r => r.has_reference)
  rows.sort((a, b) => b.abs_diff - a.abs_diff)

  const matched = rows.filter(r => r.within_tolerance).length
  const total = rows.length
  const pct = total > 0 ? Math.round((matched / total) * 1000) / 10 : 0
  const maxDiff = rows.length > 0 ? rows[0].abs_diff : 0
  const sumAbsDiff = round3(rows.reduce((s, r) => s + r.abs_diff, 0))
  const referenceLabel = args.referenceMode === 'csv'
    ? `csv (${args.referenceCsv})`
    : args.referenceMode

  process.stdout.write('\n=== Reconciliation dette de recouvrement ===\n')
  process.stdout.write(`Date de reference     : ${args.date}\n`)
  process.stdout.write(`Reference comparee a  : ${referenceLabel}\n`)
  process.stdout.write(`Tolerance             : ${args.tolerance} DT\n`)
  process.stdout.write(`Clients avec reference: ${total}\n`)
  if (skipped.length > 0) {
    process.stdout.write(`Clients sans reference : ${skipped.length} (ignores : ${skipped.slice(0, 10).map(r => r.client_code).join(', ')}${skipped.length > 10 ? '...' : ''})\n`)
  }
  process.stdout.write(`Dans la tolerance     : ${matched} (${pct} %)\n`)
  process.stdout.write(`Hors tolerance        : ${total - matched}\n`)
  process.stdout.write(`Ecart absolu max      : ${maxDiff} DT\n`)
  process.stdout.write(`Somme des ecarts abs. : ${sumAbsDiff} DT\n`)

  const offenders = rows.filter(r => !r.within_tolerance).slice(0, 15)
  if (offenders.length > 0) {
    process.stdout.write('\n--- Pires ecarts (a enqueter) ---\n')
    process.stdout.write('code        | calcule      | reference    | ecart        | nom\n')
    for (const r of offenders) {
      process.stdout.write(
        `${String(r.client_code).padEnd(11)} | ` +
        `${String(r.computed_total_balance).padStart(12)} | ` +
        `${String(r.reference_balance).padStart(12)} | ` +
        `${String(r.diff).padStart(12)} | ${r.nom}\n`
      )
    }
  }

  if (args.outFile) {
    const header = [
      'client_id', 'client_code', 'nom', 'computed_total_balance',
      'reference_balance', 'diff', 'within_tolerance', 'due_amount',
      'nb_docs_credit', 'oldest_credit_date', 'last_payment_date', 'credit_source'
    ]
    const csvLines = [header.join(',')]
    for (const r of rows) {
      csvLines.push([
        r.client_id,
        r.client_code,
        `"${String(r.nom).replace(/"/g, '""')}"`,
        r.computed_total_balance,
        r.reference_balance,
        r.diff,
        r.within_tolerance ? 1 : 0,
        r.due_amount,
        r.nb_docs_credit ?? '',
        r.oldest_credit_date,
        r.last_payment_date,
        r.credit_source
      ].join(','))
    }
    const outPath = path.resolve(process.cwd(), args.outFile)
    fs.writeFileSync(outPath, csvLines.join('\n') + '\n', 'utf8')
    process.stdout.write(`\nCSV detaille ecrit : ${outPath}\n`)
  }
}

main()
  .catch(error => {
    process.stderr.write(`${error?.stack || error?.message || String(error)}\n`)
    process.exitCode = 1
  })
  .finally(async () => {
    if (typeof closeOpenHandles === 'function') {
      await closeOpenHandles()
    }
  })
