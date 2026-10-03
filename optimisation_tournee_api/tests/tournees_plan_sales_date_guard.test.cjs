const test = require('node:test')
const assert = require('node:assert/strict')
const { shouldRejectPastSalesPlanRequest, getPlanDateError, businessTodayIso, getPastSalesPlanMessage } = require('../dashboardDateGuard')

const TODAY = new Date('2026-08-22T12:00:00Z')
for (const modeTournee of ['vente', 'recouvrement']) {
  test(`${modeTournee}: bloque le passe, autorise aujourd hui et le futur`, () => {
    for (const [datePrecise, blocked] of [['2026-08-21', true], ['2026-08-22', false], ['2026-08-25', false]]) {
      const options = { modeTournee, datePrecise, today: TODAY }
      assert.equal(shouldRejectPastSalesPlanRequest(options), blocked)
      assert.equal(getPlanDateError(options), blocked ? getPastSalesPlanMessage() : null)
    }
  })
  test(`${modeTournee}: une periode commencee dans le passe est bloquee`, () => {
    assert.equal(getPlanDateError({ modeTournee, dateDebut: '2026-08-21', dateFin: '2026-08-25', today: TODAY }), getPastSalesPlanMessage())
    assert.equal(getPlanDateError({ modeTournee, dateDebut: '2026-08-22', dateFin: '2026-08-25', today: TODAY }), null)
  })
}
test('rejette dates impossibles, periodes incompletes et inversees', () => {
  for (const dates of [
    { datePrecise: '2026-02-31' }, { datePrecise: 'invalid' },
    { dateDebut: '2026-08-25' }, { dateFin: '2026-08-25' },
    { dateDebut: '2026-08-25', dateFin: '2026-08-24' }
  ]) assert.ok(getPlanDateError({ ...dates, today: TODAY }))
})
test('la limite de jour est celle de Tunis, independamment du fuseau du navigateur ou serveur', () => {
  const today = new Date('2026-08-22T23:30:00Z')
  assert.equal(businessTodayIso(today), '2026-08-23')
  assert.ok(getPlanDateError({ datePrecise: '2026-08-22', today }))
  assert.equal(getPlanDateError({ datePrecise: '2026-08-23', today }), null)
})
