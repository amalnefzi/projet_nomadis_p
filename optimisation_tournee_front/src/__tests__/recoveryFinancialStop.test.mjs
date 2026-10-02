import test from 'node:test'
import assert from 'node:assert/strict'
import { recoveryFinancialStop } from '../recoveryFinancialStop.js'

test('validation freezes total debt and expected payment separately from due debt and weighted estimate', () => {
  assert.deepEqual(recoveryFinancialStop({
    total_credit_balance: 3163.7, encours_total: 3163.7,
    due_credit_balance: 3120.6, encours_credit: 3120.6,
    expected_collection_today: 300, collecte_prevue: 300, collecte_prevue_ponderee: 241.7
  }), {
    recovery_total_balance: 3163.7,
    recovery_due_amount: 3120.6,
    recovery_expected_collection_today: 300
  })
})

test('legacy row aliases retain the full debt and zero expected collection', () => {
  assert.deepEqual(recoveryFinancialStop({ encours_total: 500, encours_credit: 320, collecte_prevue: 0 }), {
    recovery_total_balance: 500, recovery_due_amount: 320, recovery_expected_collection_today: 0
  })
  assert.equal(recoveryFinancialStop({ encours_credit: 320 }).recovery_total_balance, null)
})
