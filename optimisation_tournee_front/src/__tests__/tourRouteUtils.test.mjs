import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildTourRouteCacheKey,
  buildRouteOrigin,
  buildRouteStops,
  buildGoogleMapsUrl,
  isValidCoordinate,
  resolveOptimizedTourRoute,
  shouldRequestOsrmRoute
} from '../tourRouteUtils.js'

test('missing and invalid GPS remain unmapped and never reach routing', async () => {
  for (const [lat, lng] of [[null, null], ['', ' '], [undefined, 10], [false, 10], [0, 0], [91, 10], [36, 181]]) {
    assert.equal(isValidCoordinate(lat, lng), false)
    assert.equal(buildRouteOrigin({ latitude: lat, longitude: lng }), null)
  }
  assert.equal(isValidCoordinate('36.8', '10.2'), true)
  assert.equal(isValidCoordinate(0, 10), true)
  const stops = [{ id: 'missing', latitude: null, longitude: null }, { id: 'valid', latitude: 36.8, longitude: 10.2 }]
  const result = await resolveOptimizedTourRoute({
    stops: buildRouteStops(stops),
    httpClient: { get: () => assert.fail('Only one valid GPS point; no routing request expected') }
  })
  assert.equal(result.status, 'insufficient_gps')
  assert.equal(result.mappedStopsCount, 1)
  assert.equal(result.unmappedStopsCount, 1)
  assert.equal(result.unmappedStops[0].id, 'missing')
  assert.equal(buildGoogleMapsUrl(null, [stops[0]]), '#')
})

test('a preserved itinerary never reuses a reordered route, even with a caller-supplied key', async () => {
  const stops = [{ id: 'a', latitude: 36.8, longitude: 10.2 }, { id: 'b', latitude: 36.9, longitude: 10.3 }]
  assert.notEqual(buildTourRouteCacheKey({ stops }), buildTourRouteCacheKey({ stops, preserveOrder: true }))
  const cache = new Map()
  let trips = 0, routes = 0
  const httpClient = { get: async url => {
    if (url.includes('/trip/')) {
      trips++
      return { data: { waypoints: [{ waypoint_index: 1 }, { waypoint_index: 0 }] } }
    }
    routes++
    return { data: { routes: [{ distance: 10, duration: 10, geometry: { coordinates: [] }, legs: [] }] } }
  } }
  const params = { stops, httpClient, cache, cacheKey: 'same-key' }
  const optimized = await resolveOptimizedTourRoute(params)
  assert.deepEqual(optimized.orderedStops.map(stop => stop.id), ['b', 'a'])
  const preserved = await resolveOptimizedTourRoute({ ...params, preserveOrder: true })
  assert.deepEqual(preserved.orderedStops.map(stop => stop.id), ['a', 'b'])
  assert.equal(preserved.fromCache, false)
  assert.equal((await resolveOptimizedTourRoute({ ...params, preserveOrder: true })).fromCache, true)
  assert.equal(trips, 1)
  assert.equal(routes, 2)
})

test('OSRM is requested only for the selected tour with enough GPS points', () => {
  const cache = new Map()
  const cacheKey = buildTourRouteCacheKey({
    commercialCode: 'C001',
    date: '2026-08-03',
    origin: { latitude: 36.8, longitude: 10.1 },
    stops: [{ client_id: '1', latitude: 36.81, longitude: 10.11 }, { client_id: '2', latitude: 36.82, longitude: 10.12 }]
  })

  assert.equal(shouldRequestOsrmRoute({ selected: false, mappedStopsCount: 2, cacheKey, cache }), false)
  assert.equal(shouldRequestOsrmRoute({ selected: true, mappedStopsCount: 1, cacheKey, cache }), false)
  assert.equal(shouldRequestOsrmRoute({ selected: true, mappedStopsCount: 2, cacheKey, cache }), true)
})

test('returning to the same tour reuses the frontend route cache', async () => {
  const cache = new Map()
  const calls = []
  const httpClient = {
    get: async url => {
      calls.push(url)
      if (url.includes('/trip/')) {
        return {
          data: {
            waypoints: [
              { waypoint_index: 0 },
              { waypoint_index: 0 },
              { waypoint_index: 1 }
            ]
          }
        }
      }

      return {
        data: {
          routes: [{
            distance: 12500,
            duration: 1800,
            geometry: {
              coordinates: [[10.1, 36.8], [10.11, 36.81], [10.12, 36.82], [10.1, 36.8]]
            },
            legs: [{
              steps: [{
                maneuver: { type: 'depart' },
                distance: 5000,
                duration: 600
              }]
            }]
          }]
        }
      }
    }
  }

  const params = {
    stops: [
      { client_id: '1', client_code: '00152', nom: 'Client A', latitude: 36.81, longitude: 10.11 },
      { client_id: '2', client_code: '152', nom: 'Client B', latitude: 36.82, longitude: 10.12 }
    ],
    origin: { id: 'depot-1', nom: 'Depot', latitude: 36.8, longitude: 10.1 },
    cache,
    cacheKey: 'tour-1',
    httpClient
  }

  const first = await resolveOptimizedTourRoute(params)
  const second = await resolveOptimizedTourRoute(params)

  assert.equal(first.status, 'ready')
  assert.equal(second.fromCache, true)
  assert.equal(calls.length, 2)
})

test('OSRM error keeps the client list available', async () => {
  const result = await resolveOptimizedTourRoute({
    stops: [
      { client_id: '1', client_code: '00152', nom: 'Client A', latitude: 36.81, longitude: 10.11 },
      { client_id: '2', client_code: '152', nom: 'Client B', latitude: 36.82, longitude: 10.12 }
    ],
    origin: { id: 'depot-1', nom: 'Depot', latitude: 36.8, longitude: 10.1 },
    httpClient: {
      get: async () => {
        throw new Error('OSRM down')
      }
    }
  })

  assert.equal(result.status, 'error')
  assert.equal(result.orderedStops.length, 2)
  assert.match(result.error, /liste des clients reste disponible/i)
})
