import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDashboardSalesValidatedToursParams } from '../dashboardSalesValidatedTours.js'
import { buildRecoveryValidatedToursParams } from '../coverageValidatedRecoveryTours.js'
import { buildValidatedToursSearchParams } from '../salesValidatedTours.js'

for (const buildParams of [buildDashboardSalesValidatedToursParams, buildRecoveryValidatedToursParams, buildValidatedToursSearchParams]) {
  test(`${buildParams.name}: consultation historique par date ou periode`, () => {
    assert.deepEqual(buildParams({ date: '2020-01-01' }), { date: '2020-01-01' })
    assert.deepEqual(buildParams({ dateMode: 'period', date: '2020-01-01', dateFrom: '2020-01-02', dateTo: '2020-01-05', commercialCode: ' C01 ' }), {
      date_from: '2020-01-02', date_to: '2020-01-05', commercial_code: 'C01'
    })
    assert.deepEqual(buildParams({ dateMode: 'date', date: '2020-01-01', dateFrom: '2020-01-02', dateTo: '2020-01-05' }), { date: '2020-01-01' })
    assert.deepEqual(buildParams({}), {})
  })
  test(`${buildParams.name}: refuse une periode incomplete ou inversee`, () => {
    for (const filters of [
      { dateMode: 'period' }, { dateMode: 'period', dateFrom: '2020-01-01' },
      { dateFrom: '2020-01-05', dateTo: '2020-01-01' }, { date: '2020-02-31' }
    ]) assert.throws(() => buildParams(filters))
  })
}
