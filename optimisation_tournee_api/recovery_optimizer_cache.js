'use strict'

const crypto = require('node:crypto')

function canonical(value) {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function hashRows(rows) {
  const hash = crypto.createHash('sha256')
  for (const row of rows.map(canonical).sort()) hash.update(row).update('\n')
  return hash.digest('hex')
}

// Compute content fingerprints in SQL: one compact row per table is transferred.
// Keep count and two independent 64-bit sums so duplicates, deletes and backdated
// edits are detected without buffering/sorting entire ERP tables in Node.
function buildRevisionQuery(sourceSql) {
  const columns = sourceSql.match(/SELECT\s+([\s\S]+?)\s+FROM/i)[1]
    .split(',').map(column => `revision_rows.${column.trim()}`).join(', ')
  const digest = `SHA2(JSON_ARRAY(${columns}), 256)`
  return `SELECT COUNT(*) AS row_count,
    COALESCE(SUM(CAST(CONV(SUBSTRING(${digest}, 1, 16), 16, 10) AS DECIMAL(65,0))), 0) AS digest_a,
    COALESCE(SUM(CAST(CONV(SUBSTRING(${digest}, 17, 16), 16, 10) AS DECIMAL(65,0))), 0) AS digest_b
    FROM (${sourceSql}) AS revision_rows`
}

async function loadRecoverySourceRevision(queryRows) {
  const queries = [
    `SELECT code, client_code, type, date, created_at, net_a_payer,
            commercial_code, user_code, annule
       FROM entetecommercials WHERE deleted_at IS NULL`,
    `SELECT entetecommercial_code, quantite FROM lignecommercials`,
    `SELECT id, client_code, commercial_code, check_in_at, validation_status
       FROM client_visits WHERE validation_status = 'validated'`,
    `SELECT id, client_code, code_bl, date, montant, credit, codeAnnulation,
            date_echeance_credit, date_echeance_traite, date_echeance_cheque, impaye, recouvrement
       FROM paiements WHERE deleted_at IS NULL`,
    `SELECT id, tournee_code, client_code, outcome, amount_paid, next_follow_up_date,
            active_in_recovery, return_reason, removed_from_tour, visit_date_actual, reconciled_at, updated_at
       FROM recovery_visit_outcome`,
    `SELECT code, prenom, nom, isactif, isadmin, role_code, type, ordre
       FROM users WHERE deleted_at IS NULL`,
  ]
  const rows = await Promise.all(queries.map(sql => queryRows(buildRevisionQuery(sql))))
  const tables = rows.map((tableRows, index) => {
    const row = tableRows?.[0]
    if (!row || ['row_count', 'digest_a', 'digest_b'].some(key => row[key] == null)) {
      throw new Error('Recovery source fingerprint unavailable')
    }
    return { table: index, digest: hashRows([{
      row_count: String(row.row_count), digest_a: String(row.digest_a), digest_b: String(row.digest_b)
    }]) }
  })
  return {
    financial: hashRows(tables),
    // Payment/outcome edits invalidate optimization, but cannot change historic
    // sales/visit capacity. Avoid rebuilding those expensive profiles for them.
    history: hashRows(tables.filter(table => [0, 1, 2, 5].includes(table.table)))
  }
}

class RecoveryOptimizerCache {
  constructor({ ttlMs = 10 * 60 * 1000, maxEntries = 8, version = 'recovery_optimizer_v1', now = Date.now } = {}) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
    this.version = version
    this.now = now
    this.entries = new Map()
  }

  key(payload, sourceRevision) {
    return crypto.createHash('sha256').update(canonical({ version: this.version, sourceRevision, payload })).digest('hex')
  }

  async getOrCreate({ payload, sourceRevision, build, enabled = true }) {
    if (!enabled || !sourceRevision) return { value: await build(), status: 'bypass', ageMs: 0 }
    const key = this.key(payload, sourceRevision)
    const now = this.now()
    for (const [entryKey, entry] of this.entries) {
      if (!entry.pending && entry.expiresAt <= now) this.entries.delete(entryKey)
    }
    const existing = this.entries.get(key)
    if (existing) {
      this.entries.delete(key)
      this.entries.set(key, existing)
      const pending = Boolean(existing.pending)
      const value = pending ? await existing.pending : existing.value
      return { value: structuredClone(value), status: pending ? 'shared' : 'hit', ageMs: Math.max(0, now - existing.storedAt) }
    }
    const entry = { storedAt: now, expiresAt: now + this.ttlMs }
    entry.pending = Promise.resolve().then(build)
    this.entries.set(key, entry)
    try {
      const value = await entry.pending
      // Failed, infeasible and invalid plans must always be regenerated.
      if (value?.status !== 'success' || !Array.isArray(value.blocks)) {
        this.entries.delete(key)
      } else {
        entry.value = structuredClone(value)
        entry.pending = null
        entry.storedAt = this.now()
        entry.expiresAt = entry.storedAt + this.ttlMs
        while (this.entries.size > this.maxEntries) {
          const evictable = [...this.entries].find(([, item]) => !item.pending)
          if (!evictable) break
          this.entries.delete(evictable[0])
        }
      }
      return { value: structuredClone(value), status: 'miss', ageMs: 0 }
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key)
      throw error
    }
  }
}

module.exports = { RecoveryOptimizerCache, loadRecoverySourceRevision, hashRows }
