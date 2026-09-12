'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { __testables } = require('../server.js')
const { resolveSalesCadenceDueStatus } = __testables

test.after(async () => {
  if (typeof __testables.closeOpenHandles === 'function') {
    await __testables.closeOpenHandles()
  }
})

test('client jamais achete -> exploration_needed (jamais cache indefiniment)', () => {
  const status = resolveSalesCadenceDueStatus({ purchase_count: 0 }, '2026-09-11')
  assert.equal(status, 'exploration_needed')
})

test('prochaine date estimee == date cible -> due_now', () => {
  const status = resolveSalesCadenceDueStatus({
    purchase_count: 5,
    next_purchase_date_estimate: '2026-09-11'
  }, '2026-09-11')
  assert.equal(status, 'due_now')
})

test('prochaine date estimee avant la date cible -> overdue', () => {
  const status = resolveSalesCadenceDueStatus({
    purchase_count: 5,
    next_purchase_date_estimate: '2026-09-08'
  }, '2026-09-11')
  assert.equal(status, 'overdue')
})

test('prochaine date estimee bien apres -> not_due (le cas Vendeur 5 : 6 clients pas dus le 09-11)', () => {
  const status = resolveSalesCadenceDueStatus({
    purchase_count: 3,
    next_purchase_date_estimate: '2026-09-13',
    last_purchase_date: '2026-09-06',
    recommended_visit_interval_days: 7
  }, '2026-09-11')
  assert.equal(status, 'not_due')
})

test('pas de next_purchase_date_estimate mais en retard par rapport au rythme habituel -> overdue', () => {
  const status = resolveSalesCadenceDueStatus({
    purchase_count: 4,
    next_purchase_date_estimate: null,
    last_purchase_date: '2026-08-20',
    recommended_visit_interval_days: 7
  }, '2026-09-11')
  assert.equal(status, 'overdue')
})

test('reproduit le cas reel Vendeur 5 (36) le 2026-09-11 : seul CLMAG VL 140000011 est du', () => {
  const targetDateIso = '2026-09-11'
  const profiles = {
    'CLMAG VL 140000011': { purchase_count: 6, next_purchase_date_estimate: '2026-09-11' },
    '07010': { purchase_count: 4, next_purchase_date_estimate: '2026-09-12', last_purchase_date: '2026-09-05', recommended_visit_interval_days: 7 },
    '06963': { purchase_count: 5, next_purchase_date_estimate: '2026-09-13', last_purchase_date: '2026-09-06', recommended_visit_interval_days: 7 }
  }
  const statuses = Object.fromEntries(
    Object.entries(profiles).map(([code, profile]) => [code, resolveSalesCadenceDueStatus(profile, targetDateIso)])
  )
  assert.equal(statuses['CLMAG VL 140000011'], 'due_now')
  assert.equal(statuses['07010'], 'not_due')
  assert.equal(statuses['06963'], 'not_due')
})
