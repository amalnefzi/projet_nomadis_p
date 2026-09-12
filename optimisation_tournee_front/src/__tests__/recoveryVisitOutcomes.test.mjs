import test from 'node:test'
import assert from 'node:assert/strict'

import {
  OUTCOME_NOT_RECORDED,
  buildRecoveryConsultationRows,
  buildRecoveryOutcomePayload,
  canCompleteRecoveryTour,
  summarizeRecoveryTourProgress,
  validateRecoveryOutcomeDraft
} from '../recoveryVisitOutcomes.js'

test('validateRecoveryOutcomeDraft requires an amount only for PAID_* outcomes', () => {
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAID_FULLY' }, { totalBalance: 500 }).valid, false)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAID_FULLY', amountCollected: 500 }, { totalBalance: 500 }).valid, true)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'NOT_PAID' }, { totalBalance: 500 }).valid, true)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'NOT_PAID', amountCollected: 10 }, { totalBalance: 500 }).valid, false)
})

test('validateRecoveryOutcomeDraft rejects a partial payment that is not below the balance', () => {
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAID_PARTIALLY', amountCollected: 500 }, { totalBalance: 500 }).valid, false)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAID_PARTIALLY', amountCollected: 200 }, { totalBalance: 500 }).valid, true)
})

test('validateRecoveryOutcomeDraft rejects a past promised date', () => {
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAYMENT_PROMISED', promisedDate: '2000-01-01' }, {}).valid, false)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAYMENT_PROMISED' }, {}).valid, true)
})

test('buildRecoveryOutcomePayload only carries the fields relevant to the outcome', () => {
  const partial = buildRecoveryOutcomePayload(
    { outcome: 'PAID_PARTIALLY', amountCollected: '150', promisedDate: '2026-09-30', note: 'moitie' },
    { commercialCode: 'C09' }
  )
  assert.deepEqual(partial, { outcome: 'PAID_PARTIALLY', commercial_code: 'C09', note: 'moitie', amount_collected: 150 })

  const promised = buildRecoveryOutcomePayload({ outcome: 'PAYMENT_PROMISED', promisedDate: '2026-09-30', amountCollected: '999' }, {})
  assert.equal(promised.amount_collected, undefined)
  assert.equal(promised.promised_date, '2026-09-30')
})

test('buildRecoveryOutcomePayload carries a chosen next visit date for any outcome except full payment', () => {
  const notPaid = buildRecoveryOutcomePayload({ outcome: 'NOT_PAID', nextFollowUpDate: '2026-10-05' }, { commercialCode: 'C09' })
  assert.equal(notPaid.next_follow_up_date, '2026-10-05')

  const fullyPaid = buildRecoveryOutcomePayload({ outcome: 'PAID_FULLY', amountCollected: '500', nextFollowUpDate: '2026-10-05' }, {})
  assert.equal(fullyPaid.next_follow_up_date, undefined)
})

test('validateRecoveryOutcomeDraft rejects a past or full-payment next visit date', () => {
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'NOT_PAID', nextFollowUpDate: '2000-01-01' }, {}).valid, false)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'PAID_FULLY', amountCollected: 500, nextFollowUpDate: '2099-01-01' }, { totalBalance: 500 }).valid, false)
  assert.equal(validateRecoveryOutcomeDraft({ outcome: 'NOT_PAID', nextFollowUpDate: '2099-01-01' }, {}).valid, true)
})

const TOUR = {
  lifecycle_status: 'IN_PROGRESS',
  stops: [
    {
      rang: 1, client_code: 'A1', client_name: 'Client A', adresse: 'Rue 1',
      total_credit_balance: 500, planned_collection: 150,
      visit_outcome: 'PAID_PARTIALLY', amount_paid: 200, remaining_balance: 300,
      next_follow_up_date: '2026-09-16', return_reason: 'paiement_partiel',
      active_in_recovery: true, will_return_to_next_plan: true
    },
    {
      rang: 2, client_code: 'B2', client_name: 'Client B', adresse: 'Rue 2',
      total_credit_balance: 300, planned_collection: 90,
      visit_outcome: OUTCOME_NOT_RECORDED, amount_paid: null, remaining_balance: 300,
      return_reason: 'visite_sans_resultat_enregistre', active_in_recovery: true
    },
    {
      rang: 3, client_code: 'C3', client_name: 'Client C', adresse: 'Rue 3',
      total_credit_balance: 800, planned_collection: 800,
      visit_outcome: 'PAID_FULLY', amount_paid: 800, remaining_balance: 0,
      return_reason: 'solde_regle', active_in_recovery: false, will_return_to_next_plan: false
    }
  ]
}

test('buildRecoveryConsultationRows merges the frozen itinerary with the real outcome', () => {
  const rows = buildRecoveryConsultationRows(TOUR)
  assert.deepEqual(rows.map(r => r.clientCode), ['A1', 'B2', 'C3'])
  const [a, b, c] = rows
  assert.equal(a.plannedCollection, 150)
  assert.equal(a.amountPaid, 200)
  assert.equal(a.remainingBalance, 300)
  assert.equal(a.nextFollowUpDate, '2026-09-16')
  assert.equal(a.willReturnToNextPlan, true)
  assert.equal(b.outcomeRecorded, false)
  assert.equal(c.willReturnToNextPlan, false)
  assert.match(c.returnReasonLabel, /Solde regle/)
})

test('canCompleteRecoveryTour is false while a kept client has no recorded outcome', () => {
  assert.equal(canCompleteRecoveryTour(buildRecoveryConsultationRows(TOUR)), false)

  const done = buildRecoveryConsultationRows({
    stops: [
      { ...TOUR.stops[0] },
      { ...TOUR.stops[1], visit_outcome: 'NOT_PAID', return_reason: 'non_paye' },
      { ...TOUR.stops[2] }
    ]
  })
  assert.equal(canCompleteRecoveryTour(done), true)

  const removed = buildRecoveryConsultationRows({
    stops: [
      { ...TOUR.stops[0] },
      { ...TOUR.stops[1], removed_from_tour: true },
      { ...TOUR.stops[2] }
    ]
  })
  assert.equal(canCompleteRecoveryTour(removed), true)
})

test('summarizeRecoveryTourProgress counts recorded outcomes and declared collection', () => {
  const summary = summarizeRecoveryTourProgress(buildRecoveryConsultationRows(TOUR))
  assert.equal(summary.total, 3)
  assert.equal(summary.recorded, 2)
  assert.equal(summary.pending, 1)
  assert.equal(summary.amountCollected, 1000)
  assert.equal(summary.stillActiveInRecovery, 1)
})
