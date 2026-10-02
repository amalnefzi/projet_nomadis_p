'use strict'

// Targeted, transactional repair of a pending tour. Dry-run unless --apply is passed.
const fs = require('node:fs')
const path = require('node:path')
const mysql = require('mysql2/promise')
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true })
const { loadRecoveryProfiles } = require('../coverage_recovery_profiles')

async function main() {
  const code = process.argv.find(arg => arg.startsWith('--tour='))?.slice(7)
  if (!code) throw new Error('Specify --tour=code; add --apply to persist the repair.')
  const apply = process.argv.includes('--apply')
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root', password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'dist_utic'
  })
  try {
    await db.query('SET TRANSACTION ' + (apply ? 'READ WRITE' : 'READ ONLY'))
    await db.beginTransaction()
    const queryRows = async (sql, params) => (await db.query(sql, params))[0]
    const tours = await queryRows('SELECT * FROM tournees WHERE code = ? AND frequence = ?', [code, 'recouvrement_ia'])
    if (!tours.length) throw new Error('Recovery tour not found.')
    const raw = tours.find(row => row.recovery_snapshot)?.recovery_snapshot
    const snapshot = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!snapshot?.clients?.length) throw new Error('No frozen clients found.')
    const outcomes = await queryRows('SELECT * FROM recovery_visit_outcome WHERE tournee_code = ?' + (apply ? ' FOR UPDATE' : ''), [code])
    const selectedCodes = new Set(snapshot.clients.map(row => row.client_code))
    const selectedOutcomes = outcomes.filter(row => selectedCodes.has(row.client_code))
    if (selectedOutcomes.length !== snapshot.clients.length || selectedOutcomes.some(row => row.outcome !== 'OUTCOME_NOT_RECORDED' || row.amount_paid != null || Number(row.removed_from_tour))) {
      throw new Error('Repair requires all clients to be pending, with no recorded payment or removal.')
    }
    const plannedDate = String(selectedOutcomes[0].planned_date instanceof Date
      ? `${selectedOutcomes[0].planned_date.getFullYear()}-${String(selectedOutcomes[0].planned_date.getMonth() + 1).padStart(2, '0')}-${String(selectedOutcomes[0].planned_date.getDate()).padStart(2, '0')}`
      : selectedOutcomes[0].planned_date).slice(0, 10)
    const profiles = await loadRecoveryProfiles({ queryRows, clientIds: snapshot.clients.map(row => row.client_id), referenceDate: plannedDate })
    const byCode = new Map(profiles.map(profile => [profile.client_code, profile]))
    const repaired = structuredClone(snapshot)
    for (const client of repaired.clients) {
      const profile = byCode.get(client.client_code)
      if (!profile || profile.diagnostics.payment_query_failed || profile.credit.total_balance == null) throw new Error(`Missing reliable debt: ${client.client_code}`)
      client.total_balance = profile.credit.total_balance
      client.due_amount = profile.credit.due_amount
      client.expected_collection_today = profile.recovery.expected_collection_today
      client.expected_collection_amount = client.expected_collection_today
      client.expected_collection_confidence = profile.recovery.expected_collection_confidence
      client.expected_collection_reason = profile.recovery.expected_collection_reason
      client.remaining_balance_after_expected_payment = profile.recovery.remaining_balance_after_expected_payment
    }
    repaired.expected_collection_total = Math.round(repaired.clients.reduce((sum, row) => sum + (row.expected_collection_today || 0), 0) * 100) / 100
    repaired.financial_repaired_at = new Date().toISOString()
    console.log(JSON.stringify({ tour: code, referenceDate: plannedDate, apply, clients: repaired.clients.map(row => ({ code: row.client_code, total: row.total_balance, due: row.due_amount, expected: row.expected_collection_today })) }, null, 2))
    if (apply) {
      const backupDir = path.join(__dirname, '..', 'repair_backups')
      fs.mkdirSync(backupDir, { recursive: true })
      const backup = path.join(backupDir, `recovery-financial-${Date.now()}.json`)
      fs.writeFileSync(backup, JSON.stringify({ tour: code, tours, outcomes }, null, 2), { flag: 'wx' })
      for (const client of repaired.clients) {
        const result = await queryRows("UPDATE recovery_visit_outcome SET frozen_total_balance = ?, frozen_due_amount = ?, planned_collection_amount = ?, remaining_balance = ? WHERE tournee_code = ? AND client_code = ? AND outcome = 'OUTCOME_NOT_RECORDED' AND amount_paid IS NULL", [client.total_balance, client.due_amount, client.expected_collection_today, client.total_balance, code, client.client_code])
        if (result.affectedRows !== 1) throw new Error('Concurrent change detected.')
      }
      await queryRows('UPDATE tournees SET recovery_snapshot = ? WHERE code = ? AND frequence = ?', [JSON.stringify(repaired), code, 'recouvrement_ia'])
      await db.commit()
      console.log(`Repair committed. Backup: ${backup}`)
    } else await db.rollback()
  } catch (error) {
    await db.rollback()
    throw error
  } finally { await db.end() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
