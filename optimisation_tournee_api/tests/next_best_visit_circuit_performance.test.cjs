const test = require('node:test')
const assert = require('node:assert/strict')
const { buildHistoricalCommercialCircuitDistanceByClientId, computeCommercialCircuitDistanceKmForClient } = require('../next_best_visit_engine')

test('indexed circuit distances match the original exhaustive search including shared coordinates and self exclusion', () => {
  let seed = 42
  const random = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 2 ** 32)
  const clients = Array.from({ length: 180 }, (_, i) => ({ client_id: String(i),
    latitude: i % 3 ? 35 + random() * 3 : 36.8,
    longitude: i % 3 ? 9 + random() * 3 : 10.2 }))
  clients.push({ client_id: 'missing', latitude: null, longitude: '' })
  const profiles = new Map([
    ['A', clients.slice(0, 120)], ['B', clients.slice(120, 179)],
    ['EMPTY', []], ['ONE', [clients[0]]], ['TWO', clients.slice(0, 2)]
  ])
  const codes = new Map(clients.map(c => [c.client_id, [...profiles.keys()]]))
  const distances = buildHistoricalCommercialCircuitDistanceByClientId({ clients,
    compatibleCommercialCodesByClientId: codes, historicalCommercialCircuitProfileByCode: profiles })
  for (const client of clients) {
    for (const commercialCode of profiles.keys()) {
      const expected = computeCommercialCircuitDistanceKmForClient({ client, commercialCode,
        historicalCommercialCircuitProfileByCode: profiles })
      assert.equal(distances.get(client.client_id)[commercialCode] ?? null, expected,
        `${client.client_id}/${commercialCode}`)
    }
  }
})
