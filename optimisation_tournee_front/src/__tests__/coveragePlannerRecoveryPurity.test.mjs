import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

import {
  buildCoverageClientRows,
  buildCoverageDetailHeaderModel,
  buildCoverageSidebarCardModel
} from '../coveragePlannerDetails.js'
import { buildSalesCoveragePayload } from '../salesCoverageDetails.js'

function readSource(relativePath) {
  return fs.readFileSync(
    path.resolve(process.cwd(), 'src', relativePath),
    'utf8'
  )
}

function loadCoveragePlannerHelpers() {
  const source = readSource('CoveragePlanner.jsx')
  const snippetStart = source.indexOf('const REQUEST_TIMEOUT_MS')
  const snippetEnd = source.indexOf('function buildAdjustmentNotes')

  assert.notEqual(snippetStart, -1)
  assert.notEqual(snippetEnd, -1)

  const context = {
    DEFAULT_COVERAGE_PERIOD_DAYS: 14,
    DEFAULT_COVERAGE_VISIT_FREQUENCY_DAYS: 14,
    todayIsoDate: () => '2026-08-28'
  }

  vm.runInNewContext(
    `
${source.slice(snippetStart, snippetEnd)}
globalThis.__coveragePlannerRecoveryPurity = {
  normalizePlannerFilters,
  buildCoveragePayload
}
    `,
    context
  )

  return {
    source,
    ...context.__coveragePlannerRecoveryPurity
  }
}

test('recovery payload removes commercial CA constraints while keeping collection target fields', () => {
  const { buildCoveragePayload } = loadCoveragePlannerHelpers()

  const payload = buildCoveragePayload({
    start_date: '2026-09-01',
    period_days: '14',
    min_clients: '4',
    max_clients: '10',
    target_collection_amount: '1500.5',
    min_daily_ca_per_commercial: '900'
  }, {
    selectedCommercials: ['C01'],
    selectedClientCodes: ['CL-1']
  })

  assert.equal(payload.planning_mode, 'recovery_coverage')
  assert.equal(payload.target_collection_amount, 1500.5)
  assert.deepEqual(payload.commercials, ['C01'])
  assert.deepEqual(payload.clients, ['CL-1'])
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'min_daily_ca_per_commercial'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'strict_ca'), false)
})

test('recovery form no longer exposes commercial CA inputs while keeping collection and capacity inputs', () => {
  const { source } = loadCoveragePlannerHelpers()

  assert.equal(source.includes('CA minimum journalier'), false)
  assert.equal(source.includes('min_daily_ca_per_commercial'), false)
  assert.equal(source.includes('Objectif de collecte sur la periode (DT)'), true)
  assert.equal(source.includes('Clients min / commercial / jour'), true)
  assert.equal(source.includes('Clients max / commercial / jour'), true)
})

test('recovery KPI sources and detail helpers hide purchase and predicted CA fields', () => {
  const plannerSource = readSource('CoveragePlanner.jsx')
  const tableSource = readSource('CoverageTourClientTable.jsx')

  assert.equal(plannerSource.includes('purchase_prediction_summary'), false)
  assert.equal(plannerSource.includes('total_predicted_ca'), false)
  assert.equal(plannerSource.includes('total_ca_shortfall'), false)
  assert.equal(plannerSource.includes('CA prevu'), false)
  assert.equal(plannerSource.includes('Deficit total'), false)

  assert.equal(tableSource.includes('Score achat'), false)
  assert.equal(tableSource.includes('Qte recommandee'), false)
  assert.equal(tableSource.includes('Chiffre predit'), false)

  const sidebar = buildCoverageSidebarCardModel({
    clients_count: 3,
    recovery_data_known_count: 2,
    recovery_completeness: false,
    expected_collection_total: 420
  })
  const header = buildCoverageDetailHeaderModel({
    clients_count: 2,
    expected_collection_total: 100,
    overdue_balance_total: 50,
    predicted_order_value_total: 999,
    recommended_quantity_total: 4,
    clients: [
      { latitude: 36.8, longitude: 10.1 },
      { latitude: null, longitude: null }
    ]
  }, {
    summary: null
  })
  const row = buildCoverageClientRows({
    clients: [
      {
        client_id: '1',
        client_code: 'CL-1',
        client_name: 'Client 1',
        priority_reasons: [
          'credit_overdue',
          'high_purchase_prediction',
          'predicted_purchase_date_near',
          'high_expected_order_value'
        ],
        recovery_due_amount: 80,
        recovery_days_past_due: 12,
        recovery_expected_collection_amount: 55,
        recovery_payment_behavior_score: 0.6,
        purchase_prediction_score: 0.9,
        recommended_quantity: 7,
        expected_order_value: 300,
        predicted_purchase_date: '2026-09-03',
        predicted_ca: 450
      }
    ]
  })[0]

  assert.equal(Object.prototype.hasOwnProperty.call(sidebar, 'predictedOrderLabel'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(header, 'predictedOrderLabel'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(header, 'recommendedQuantityLabel'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'purchasePredictionScore'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'recommendedQuantity'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'expectedOrderValue'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'predictedPurchaseDate'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'predictedCa'), false)
  assert.deepEqual(row.reasons, ['Credit echu'])
})

test('recovery details keep recouvrement fields visible', () => {
  const tableSource = readSource('CoverageTourClientTable.jsx')
  const sidebar = buildCoverageSidebarCardModel({
    clients_count: 5,
    recovery_data_known_count: 4,
    recovery_completeness: false,
    expected_collection_total: 300
  })
  const header = buildCoverageDetailHeaderModel({
    clients_count: 2,
    expected_collection_total: 180,
    overdue_balance_total: 90,
    clients: [
      { latitude: 36.8, longitude: 10.1 },
      { latitude: null, longitude: null }
    ],
    recovery_completeness: false
  }, {
    summary: null
  })
  const row = buildCoverageClientRows({
    clients: [
      {
        client_id: '1',
        client_code: 'CL-1',
        recovery_total_credit_balance: 300,
        recovery_due_credit_balance: 120,
        recovery_days_past_due: 20,
        recovery_usual_payment_amount: 150,
        recovery_expected_collection_today: 75,
        recovery_expected_collection_confidence: 'medium',
        recovery_expected_collection_reason: 'usual_payment_amount_with_catch_up',
        recovery_remaining_balance_after_expected_payment: 225,
        recovery_payment_cadence_available: true,
        recovery_payment_cadence_days: 14,
        recovery_payment_behavior_score: 0.4
      }
    ]
  })[0]

  // Champs financiers separes affiches dans le tableau.
  assert.equal(tableSource.includes('Credit total'), true)
  assert.equal(tableSource.includes('Credit echu'), true)
  assert.equal(tableSource.includes('Paiement habituel'), true)
  assert.equal(/Montant prevu aujourd(&apos;|')hui\s+—\s+estimation/.test(tableSource), true)
  assert.equal(tableSource.includes('Reste apres paiement estime'), true)
  assert.equal(tableSource.includes('Niveau de confiance'), true)
  assert.equal(tableSource.includes('Estimation, pas un paiement garanti'), true)
  assert.equal(tableSource.includes('Cadence non disponible'), true)
  assert.match(sidebar.collectionLabel, /Collecte estimee \(si paiement\)/)
  assert.match(sidebar.completenessLabel, /Donnees recouvrement partielles/)
  assert.notEqual(header.expectedCollectionLabel, 'Non disponible')
  assert.notEqual(header.overdueBalanceLabel, 'Non disponible')
  assert.equal(header.recoveryPartial, true)
  assert.equal(row.totalBalance, 300)
  assert.equal(row.dueAmount, 120)
  assert.equal(row.overdueDays, 20)
  assert.equal(row.usualPaymentAmount, 150)
  // Montant prevu != dette, avec confiance et raison.
  assert.equal(row.expectedCollectionToday, 75)
  assert.notEqual(row.expectedCollectionToday, row.dueAmount)
  assert.equal(row.expectedCollectionConfidence, 'medium')
  assert.equal(row.expectedCollectionReason, 'usual_payment_amount_with_catch_up')
  assert.equal(row.remainingBalanceAfterExpectedPayment, 225)
  assert.equal(row.paymentBehaviorScore, 0.4)
})

test('recovery client row returns Non estimable when payment history is insufficient', () => {
  const row = buildCoverageClientRows({
    clients: [
      {
        client_id: '2',
        client_code: 'CL-2',
        recovery_due_credit_balance: 2896.2,
        recovery_total_credit_balance: 2896.2,
        recovery_expected_collection_today: null,
        recovery_expected_collection_confidence: 'not_estimable',
        recovery_expected_collection_reason: 'insufficient_payment_history',
        recovery_payment_cadence_available: false
      }
    ]
  })[0]

  assert.equal(row.expectedCollectionToday, null)
  assert.equal(row.expectedCollectionConfidence, 'not_estimable')
  assert.equal(row.expectedCollectionReason, 'insufficient_payment_history')
  assert.equal(row.paymentCadenceAvailable, false)
})

test('Sales V2 keeps its commercial CA controls and payload', () => {
  const salesSource = readSource('SalesCoveragePlanner.jsx')
  const salesDetailsSource = readSource('salesCoverageDetails.js')
  const payload = buildSalesCoveragePayload({
    start_date: '2026-09-01',
    period_days: '14',
    min_clients: '3',
    max_clients: '9',
    min_daily_ca_per_commercial: '800'
  }, ['C01'], {
    coverage_window_days: 14,
    daily_max_mode: 'flexible'
  })

  assert.equal(salesSource.includes('min_daily_ca_per_commercial'), true)
  assert.equal(salesDetailsSource.includes('CA minimum journalier'), true)
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'min_daily_ca_per_commercial'), true)
  assert.equal(payload.min_daily_ca_per_commercial, 800)
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'target_collection_amount'), false)
})
