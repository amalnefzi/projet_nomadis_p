'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { __testables } = require('../server.js')
const { resolveDominantRoute } = __testables

test.after(async () => {
  if (typeof __testables.closeOpenHandles === 'function') {
    await __testables.closeOpenHandles()
  }
})

// Repro du cas reel : Vendeur 5 (36) a 11 clients sur Route 20 (dominante) et 1 client
// (CLMAG VL 140000011) sur Route 110 -- un vrai client, pas du bruit a ignorer.
const VENDEUR5_ROUTE_COUNTS = [
  { route: '20', c: 11 },
  { route: '110', c: 1 }
]

test('resolveDominantRoute renvoie la route avec le plus de clients', () => {
  assert.equal(resolveDominantRoute(VENDEUR5_ROUTE_COUNTS), '20')
})

test('resolveDominantRoute : liste vide -> null', () => {
  assert.equal(resolveDominantRoute([]), null)
})

test('resolveDominantRoute : tolere routeCounts non tableau', () => {
  assert.equal(resolveDominantRoute(undefined), null)
})

test('resolveDominantRoute : partage 60/40, la plus grosse gagne', () => {
  assert.equal(resolveDominantRoute([{ route: 'A', c: 40 }, { route: 'B', c: 60 }]), 'B')
})
