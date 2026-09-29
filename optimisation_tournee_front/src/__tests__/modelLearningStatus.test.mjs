import test from 'node:test'
import assert from 'node:assert/strict'

import { describeModelLearningStatus } from '../modelLearningStatus.js'

test('shows the real schedule and the last decision instead of a fixed label', () => {
  const summary = describeModelLearningStatus({
    full_retrain: { interval_days: 7, next_due_at: '2026-10-02T10:00:00.000Z', running: false },
    latest_promotion: { action_type: 'promote', status: 'current_retained', created_at: '2026-09-25T10:00:00.000Z' }
  })

  assert.equal(summary.tone, 'ok')
  assert.match(summary.text, /tous les 7 j/)
  assert.match(summary.text, /prochain le 02\/10\/2026/)
  assert.match(summary.text, /modele actuel conserve/)
})

test('a running retrain is shown as such', () => {
  const summary = describeModelLearningStatus({ full_retrain: { interval_days: 7, running: true } })
  assert.match(summary.text, /Reentrainement en cours/)
})

test('a failed promotion is surfaced as a warning', () => {
  const summary = describeModelLearningStatus({
    full_retrain: { interval_days: 7 },
    latest_promotion: { action_type: 'promote', status: 'failed', created_at: '2026-09-25T10:00:00.000Z' }
  })
  assert.equal(summary.tone, 'warning')
  assert.match(summary.text, /echec/)
})

test('missing status never claims the system is up to date', () => {
  const summary = describeModelLearningStatus(null)
  assert.equal(summary.tone, 'unknown')
  assert.doesNotMatch(summary.text, /activee/)
})
