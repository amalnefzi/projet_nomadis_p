const test = require('node:test')
const assert = require('node:assert/strict')

const { buildFreshnessItems, buildPrecheck, scopeChecks, summarize, CHECKS } = require('../data_quality_routes')

const check = (id, severity, modes, byCommercial, items) => ({
  id, domain: 'Test', severity, title: id, impact: '', modes, byCommercial, count: items.length, items, allItems: items
})

const checks = [
  check('stock_depot_negatif', 'critical', ['vente'], false, [{ ref: 'A', value: -6 }]),
  check('vente_total_incoherent', 'critical', ['recouvrement'], true, [
    { ref: 'BL1', commercial_code: 'v1' },
    { ref: 'BL2', commercial_code: 'v2' }
  ]),
  check('client_sans_zone', 'warning', ['vente', 'recouvrement'], true, [{ ref: 'C1', commercial_code: 'v2' }]),
  check('vente_sans_lignes', 'info', [], true, [{ ref: 'BL9', commercial_code: 'v1' }]),
  check('client_sans_gps', 'warning', ['vente'], true, [])
]

test('every check names a severity, a source and how to fix it', () => {
  CHECKS.forEach(definition => {
    assert.ok(['critical', 'warning', 'info'].includes(definition.severity), definition.id)
    assert.ok(definition.source && definition.fix && definition.impact, definition.id)
    assert.equal(typeof definition.item, 'function', definition.id)
  })
})

test('summary counts anomalies by severity and keeps passed checks', () => {
  assert.deepEqual(summarize(checks), { critical: 3, warning: 1, info: 1, anomalies: 5, checks_failed: 4, checks_ok: 1 })
})

test('a commercial only sees the anomalies of their own scope', () => {
  const scoped = scopeChecks(checks, ['v1'])
  assert.deepEqual(scoped.map(item => item.id), ['vente_total_incoherent', 'client_sans_zone', 'vente_sans_lignes', 'client_sans_gps'])
  assert.equal(scoped.find(item => item.id === 'vente_total_incoherent').count, 1)
  assert.equal(scoped.find(item => item.id === 'client_sans_zone').count, 0)
})

test('precheck keeps only blocking anomalies for this plan type and these commercials', () => {
  const sales = buildPrecheck(checks, { mode: 'vente', commercialCodes: ['v2'] })
  assert.deepEqual(sales.map(item => [item.id, item.count]), [['stock_depot_negatif', 1], ['client_sans_zone', 1]])

  const recovery = buildPrecheck(checks, { mode: 'recouvrement', commercialCodes: ['v1'] })
  assert.deepEqual(recovery.map(item => [item.id, item.count]), [['vente_total_incoherent', 1]])
  assert.equal(recovery[0].examples[0].ref, 'BL1')

  const everyone = buildPrecheck(checks, { mode: 'recouvrement' })
  assert.deepEqual(everyone.map(item => [item.id, item.count]), [['vente_total_incoherent', 2], ['client_sans_zone', 1]])
})

test('stock snapshots older than the last sale are reported', () => {
  assert.deepEqual(buildFreshnessItems({ depotUpdated: '2026-10-20', trucksDate: '2026-10-21', latestSale: '2026-10-21' }), [])
  const stale = buildFreshnessItems({ depotUpdated: '2026-10-10', trucksDate: null, latestSale: '2026-10-21' })
  assert.deepEqual(stale.map(item => item.ref), ['depot', 'camions'])
  assert.match(stale[0].detail, /11 jours/)
})
