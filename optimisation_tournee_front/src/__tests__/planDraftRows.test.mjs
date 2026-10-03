import test from 'node:test'
import assert from 'node:assert/strict'
import { savedPlanRows, draftRowModel } from '../planDraftRows.js'

test('brouillon dashboard conserve ordre et previsions sauvegardes', () => {
  const snapshot = { tournees: [{ nbr_client: '002', chiffre_brut: 100, qte_reco: 5 }, { nbr_client: '001', collecte_prevue: 25 }] }
  assert.deepEqual(savedPlanRows(snapshot).map(row => row.nbr_client), ['002', '001'])
  assert.deepEqual(savedPlanRows(snapshot).map(draftRowModel).map(row => row.amount), [100, 25])
})

test('brouillon multi-jours garde les dates, commerciaux et ordre des blocs', () => {
  const snapshot = { blocks: [
    { date: '2026-10-06', commercial_code: 'C02', clients: [{ client_code: '002', predicted_ca: 20 }] },
    { date: '2026-10-05', commercial_code: 'C01', clients: [{ client_code: '001', expected_collection_today: 40 }] }
  ] }
  const rows = savedPlanRows(snapshot).map(draftRowModel)
  assert.deepEqual(rows.map(row => row.date), ['2026-10-06', '2026-10-05'])
  assert.deepEqual(rows.map(row => row.commercial), ['C02', 'C01'])
  assert.deepEqual(rows.map(row => row.amount), [20, 40])
})
