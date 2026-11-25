const test = require('node:test')
const assert = require('node:assert/strict')

const {
  allocateRecoveryPayments,
  buildRecoveryNonCancelledDocumentSqlCondition,
  buildRecoveryPlanRowsFromProfiles,
  buildValidRecoveryPaymentSqlCondition,
  buildRecoveryPaymentMovementSqlCondition,
  classifyRecoveryProfilesForPeriod,
  computeSmartRecoveryScore,
  computeRecoveryMissedPaymentCycles,
  computeRecoveryPaymentLikelihood,
  RECOVERY_SCORE_WEIGHTS,
  loadRecoveryProfiles,
  detectCompletePaymentHistoryStart,
  summarizeRecoveryHistoryCoverage
} = require('../coverage_recovery_profiles')

// Le mock accepte les données au format historique (creditRows: credit_date/doc_solde,
// paymentRows: payment_amount) et les traduit vers le nouveau schéma de requêtes
// (documents = net_a_payer ; paiements = montant/credit/code_bl/échéances).
function createQueryRowsMock({
  creditRows = [],
  documentRows = null,
  paymentRows = [],
  historyStart = null,
  inspectSql = null
} = {}) {
  return async (sql, params = []) => {
    if (typeof inspectSql === 'function') {
      inspectSql(sql, params)
    }

    if (sql.includes('AS daily_flow')) {
      return historyStart ? [{ day: historyStart, delivered: 100, paid: 100 }] : []
    }

    if (sql.includes('FROM entetecommercials e')) {
      const source = Array.isArray(documentRows) ? documentRows : creditRows
      return source.map((row, index) => ({
        client_code: row.client_code,
        doc_code: row.doc_code ?? `DOC-${row.client_code}-${index}`,
        doc_type: (row.doc_type ?? 'bl').toLowerCase(),
        doc_date: row.doc_date ?? row.credit_date ?? null,
        doc_created_date: row.doc_created_date ?? null,
        doc_commercial_code: row.doc_commercial_code ?? null,
        doc_net_a_payer: row.doc_net_a_payer ?? row.net_a_payer ?? row.doc_credit_amount ?? row.doc_solde ?? 0
      }))
    }
    if (sql.includes('FROM paiements p')) {
      return paymentRows.map(row => ({
        payment_id: row.payment_id ?? null,
        client_code: row.client_code,
        payment_date: row.payment_date ?? null,
        payment_montant: row.payment_montant ?? row.payment_amount ?? 0,
        payment_credit: row.payment_credit ?? 0,
        payment_code_bl: row.payment_code_bl ?? null,
        echeance_credit: row.echeance_credit ?? null,
        echeance_traite: row.echeance_traite ?? null,
        echeance_cheque: row.echeance_cheque ?? null,
        codeAnnulation: row.codeAnnulation ?? null,
        recouvrement: row.recouvrement ?? null,
        impaye: row.impaye ?? 0
      }))
    }

    throw new Error(`Unexpected SQL in test mock: ${sql.slice(0, 80)}`)
  }
}

function createRecoveryProfile(overrides = {}) {
  const clientId = overrides.client_id ?? 'client-1'
  const clientCode = overrides.client_code ?? 'C-001'
  return {
    client_id: clientId,
    client_code: clientCode,
    credit: {
      total_balance: 100,
      due_amount: 0,
      ...(overrides.credit || {})
    },
    payment_behavior: {
      expected_next_payment_date: null,
      ...(overrides.payment_behavior || {})
    },
    diagnostics: {
      historical_code_status: 'matched',
      ...(overrides.diagnostics || {})
    },
    ...overrides
  }
}

test('distinct client ids keep exact historical codes 00152 and 152 separate', async () => {
  const profiles = await loadRecoveryProfiles({
    clientIds: ['1', '2'],
    referenceDate: '2026-07-31',
    clientRows: [
      { client_id: '1', nbr_client: '00152', plafond: 1000, delai_paiement: 30 },
      { client_id: '2', nbr_client: '152', plafond: 1000, delai_paiement: 30 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00152', credit_date: '2026-06-01', doc_solde: 100, doc_credit_amount: 100 },
        { client_code: '152', credit_date: '2026-06-02', doc_solde: 200, doc_credit_amount: 200 }
      ],
      paymentRows: [
        { payment_id: 'p1', client_code: '00152', payment_date: '2026-06-15', payment_amount: 40, payment_ref: 'A' },
        { payment_id: 'p2', client_code: '152', payment_date: '2026-06-16', payment_amount: 90, payment_ref: 'B' }
      ]
    })
  })

  const byId = new Map(profiles.map(profile => [profile.client_id, profile]))
  assert.equal(byId.get('1').client_code, '00152')
  assert.equal(byId.get('2').client_code, '152')
  // net_a_payer 100 / 200 moins le paiement encaissé 40 / 90 (imputé FIFO)
  assert.equal(byId.get('1').credit.total_balance, 60)
  assert.equal(byId.get('2').credit.total_balance, 110)
  assert.equal(byId.get('1').payment_behavior.total_paid_history, 40)
  assert.equal(byId.get('2').payment_behavior.total_paid_history, 90)
})

test('documents before the first recorded payment are ignored and reported', async () => {
  // Export partiel : BL depuis 2023 mais paiements seulement depuis 12/2025. Les BL
  // anterieurs n'ont aucun paiement en face : ils ne doivent pas devenir une dette.
  const options = {
    clientIds: ['21'],
    referenceDate: '2026-10-26',
    clientRows: [{ client_id: '21', nbr_client: '271', plafond: 0, delai_paiement: 0 }],
    queryRows: createQueryRowsMock({
      historyStart: '2025-12-01',
      creditRows: [
        { client_code: '271', credit_date: '2023-03-10', doc_solde: 500 },
        { client_code: '271', credit_date: '2025-11-30', doc_solde: 300 },
        { client_code: '271', credit_date: '2026-01-05', doc_solde: 200 }
      ],
      paymentRows: [
        { payment_id: 'p1', client_code: '271', payment_date: '2026-01-05', payment_amount: 200 }
      ]
    })
  }

  const [filtered] = await loadRecoveryProfiles(options)
  assert.equal(filtered.credit.total_balance, null)
  assert.equal(filtered.diagnostics.payment_history_start, '2025-12-01')
  assert.equal(filtered.diagnostics.excluded_before_history_docs, 2)
  assert.equal(filtered.diagnostics.excluded_before_history_amount, 800)
  assert.deepEqual(summarizeRecoveryHistoryCoverage([filtered]), {
    payment_history_start: '2025-12-01',
    excluded_docs: 2,
    excluded_amount: 800,
    excluded_clients: 1
  })

  // paymentHistoryStart: null desactive explicitement le filtre (ancien comportement).
  const [unfiltered] = await loadRecoveryProfiles({ ...options, paymentHistoryStart: null })
  assert.equal(unfiltered.credit.total_balance, 800)
  assert.equal(unfiltered.diagnostics.excluded_before_history_docs, 0)
})

test('a credit sale uses its ERP due date even though nothing was collected', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['41'],
    referenceDate: '2026-10-21',
    clientRows: [{ client_id: '41', nbr_client: '1187', plafond: 0, delai_paiement: 0 }],
    paymentHistoryStart: null,
    queryRows: createQueryRowsMock({
      documentRows: [{ client_code: '1187', doc_code: '1-BL-C204285', doc_date: '2026-10-16', net_a_payer: 176 }],
      paymentRows: [{
        payment_id: 'c1', client_code: '1187', payment_date: '2026-10-16',
        payment_montant: 176, payment_credit: 176, payment_code_bl: '1-BL-C204285', echeance_credit: '2026-10-17'
      }]
    })
  })
  assert.equal(profile.credit.total_balance, 176)
  assert.equal(profile.credit.due_amount, 176)
  assert.equal(profile.credit.days_past_due, 4)
})

test('payment history start skips the incomplete first days of the payment import', () => {
  // Cas dist_demo : les premiers jours importes ne couvrent qu'une partie des livraisons.
  const days = []
  const start = Date.parse('2025-12-01T00:00:00Z')
  for (let index = 0; index < 120; index += 1) {
    const day = new Date(start + index * 86400000).toISOString().slice(0, 10)
    const coverage = index < 5 ? 0.3 + index * 0.1 : 1
    days.push({ day, delivered: 1000, paid: 1000 * coverage })
  }
  assert.equal(detectCompletePaymentHistoryStart(days), '2025-12-06')

  // Base ou les clients achetent beaucoup a credit : 70 % de couverture habituelle n'est
  // pas un import incomplet, le debut reste le premier paiement.
  const creditDays = days.map(row => ({ ...row, paid: 700 }))
  assert.equal(detectCompletePaymentHistoryStart(creditDays), '2025-12-01')
  assert.equal(detectCompletePaymentHistoryStart([]), null)
})

test('cash payments of same-day deliveries are not counted as debt repayments', async () => {
  // Le client a un vieux reliquat de 500 et paie chaque livraison comptant : aucun
  // remboursement reel, donc aucune collecte attendue sur sa dette.
  const deliveries = ['2026-06-01', '2026-06-08', '2026-06-15', '2026-06-22']
  const [cashOnly] = await loadRecoveryProfiles({
    clientIds: ['31'],
    referenceDate: '2026-07-01',
    clientRows: [{ client_id: '31', nbr_client: '3100', plafond: 0, delai_paiement: 7 }],
    paymentHistoryStart: null,
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '3100', doc_code: 'OLD', doc_date: '2026-05-01', net_a_payer: 500 },
        ...deliveries.map((day, index) => ({ client_code: '3100', doc_code: `BL${index}`, doc_date: day, net_a_payer: 100 }))
      ],
      paymentRows: deliveries.map((day, index) => ({ payment_id: `p${index}`, client_code: '3100', payment_date: day, payment_amount: 100 }))
    })
  })
  assert.equal(cashOnly.credit.total_balance, 500)
  assert.equal(cashOnly.payment_behavior.payment_count, 4)
  assert.equal(cashOnly.payment_behavior.repayment_count, 0)
  assert.equal(cashOnly.recovery.expected_collection_today, null)
  assert.equal(cashOnly.recovery.expected_collection_probability_weighted, null)

  // Meme client qui paie 50 de plus a chaque livraison : 4 remboursements de 50.
  const [repaying] = await loadRecoveryProfiles({
    clientIds: ['32'],
    referenceDate: '2026-07-01',
    clientRows: [{ client_id: '32', nbr_client: '3200', plafond: 0, delai_paiement: 7 }],
    paymentHistoryStart: null,
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '3200', doc_code: 'OLD', doc_date: '2026-05-01', net_a_payer: 500 },
        ...deliveries.map((day, index) => ({ client_code: '3200', doc_code: `BL${index}`, doc_date: day, net_a_payer: 100 }))
      ],
      paymentRows: deliveries.map((day, index) => ({ payment_id: `p${index}`, client_code: '3200', payment_date: day, payment_amount: 150 }))
    })
  })
  assert.equal(repaying.credit.total_balance, 300)
  assert.equal(repaying.payment_behavior.repayment_count, 4)
  assert.equal(repaying.payment_behavior.usual_repayment_amount, 50)
  assert.ok(repaying.recovery.expected_collection_today >= 50)
  assert.ok(repaying.recovery.expected_collection_today <= 300)
})

test('javascript Date credit rows keep overdue debt and earliest due date without timezone drift', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['3330'],
    referenceDate: '2026-08-30',
    clientRows: [
      { client_id: '3330', nbr_client: '00003330', plafond: 20000, delai_paiement: 0 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        {
          client_code: '00003330',
          credit_date: new Date('2026-06-01'),
          doc_solde: 14565.052,
          doc_credit_amount: 14565.052
        }
      ]
    })
  })

  assert.equal(profile.credit.oldest_credit_date, '2026-06-01')
  assert.equal(profile.credit.last_credit_date, '2026-06-01')
  assert.equal(profile.credit.due_amount > 0, true)
  assert.equal(profile.credit.days_past_due > 0, true)
})

test('cancelled credit documents are excluded by the SQL filter and do not change balances', async () => {
  const capturedSql = []
  const profiles = await loadRecoveryProfiles({
    clientIds: ['10'],
    referenceDate: '2026-07-31',
    clientRows: [
      { client_id: '10', nbr_client: '00190', plafond: 1000, delai_paiement: 7 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00190', credit_date: '2026-06-01', doc_solde: 120, doc_credit_amount: 120 }
      ],
      inspectSql: sql => {
        capturedSql.push(sql)
      }
    })
  })

  const creditSql = capturedSql.find(sql => sql.includes('doc_net_a_payer'))
  assert.ok(creditSql)
  assert.match(creditSql, /e\.annule IS NULL/)
  assert.match(creditSql, /TRIM\(e\.annule\) = ''/)
  assert.match(creditSql, /TRIM\(e\.annule\) = '0'/)
  assert.equal(buildRecoveryNonCancelledDocumentSqlCondition('e.annule'), "(e.annule IS NULL OR TRIM(e.annule) = '' OR TRIM(e.annule) = '0')")
  assert.equal(profiles[0].credit.total_balance, 120)
  assert.equal(profiles[0].credit.due_amount, 120)
})

test('invalid payments are excluded by the SQL filter and do not change payment statistics', async () => {
  const capturedSql = []
  const profiles = await loadRecoveryProfiles({
    clientIds: ['11'],
    referenceDate: '2026-07-31',
    clientRows: [
      { client_id: '11', nbr_client: '00217', plafond: 1000, delai_paiement: 7 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00217', credit_date: '2026-06-01', doc_solde: 300, doc_credit_amount: 300 }
      ],
      paymentRows: [
        { payment_id: 'p-a', client_code: '00217', payment_date: '2026-07-10', payment_amount: 100, payment_ref: 'R1' },
        { payment_id: 'p-b', client_code: '00217', payment_date: '2026-07-24', payment_amount: 100, payment_ref: 'R2' }
      ],
      inspectSql: sql => {
        capturedSql.push(sql)
      }
    })
  })

  const paymentSql = capturedSql.find(sql => sql.includes('FROM paiements p'))
  assert.ok(paymentSql)
  // Le solde lit aussi les remboursements (montant < 0) ; seuls les montants nuls sont ignores.
  assert.match(paymentSql, /CAST\(COALESCE\(p\.montant, '0'\) AS DECIMAL\(15,3\)\) <> 0/)
  assert.match(buildValidRecoveryPaymentSqlCondition('p'), /CAST\(COALESCE\(p\.montant, '0'\) AS DECIMAL\(15,3\)\) > 0/)
  assert.match(paymentSql, /p\.codeAnnulation IS NULL/)
  assert.doesNotMatch(buildValidRecoveryPaymentSqlCondition('p'), /impaye/)
  assert.doesNotMatch(buildValidRecoveryPaymentSqlCondition('p'), /recouvrement/)
  assert.equal(profiles[0].payment_behavior.average_payment_amount, 100)
  assert.equal(profiles[0].payment_behavior.median_payment_amount, 100)
  assert.equal(profiles[0].payment_behavior.usual_payment_amount, 100)
  // Deux paiements de 100 => montant prevu base sur ce comportement, borne au montant du.
  assert.equal(profiles[0].recovery.expected_collection_today > 0, true)
  assert.ok(profiles[0].recovery.expected_collection_today <= profiles[0].credit.due_credit_balance)
})

test('usual payment amount computes average and median from valid payments', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['12'],
    referenceDate: '2026-07-31',
    clientRows: [
      { client_id: '12', nbr_client: '00300', plafond: 1000, delai_paiement: 15 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00300', credit_date: '2026-05-01', doc_solde: 600, doc_credit_amount: 600 }
      ],
      paymentRows: [
        { payment_id: 'a', client_code: '00300', payment_date: '2026-05-02', payment_amount: 100, payment_ref: 'A' },
        { payment_id: 'b', client_code: '00300', payment_date: '2026-05-20', payment_amount: 200, payment_ref: 'B' },
        { payment_id: 'c', client_code: '00300', payment_date: '2026-06-05', payment_amount: 300, payment_ref: 'C' }
      ]
    })
  })

  assert.equal(profile.payment_behavior.average_payment_amount, 200)
  assert.equal(profile.payment_behavior.median_payment_amount, 200)
  assert.equal(profile.payment_behavior.maximum_payment_amount, 300)
})

test('payment intervals and next expected payment date are computed from unique payment days', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['13'],
    referenceDate: '2026-04-15',
    clientRows: [
      { client_id: '13', nbr_client: '00400', plafond: 1000, delai_paiement: 30 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00400', credit_date: '2026-01-01', doc_solde: 400, doc_credit_amount: 400 }
      ],
      paymentRows: [
        { payment_id: 'a', client_code: '00400', payment_date: '2026-01-01', payment_amount: 100, payment_ref: 'A' },
        { payment_id: 'b', client_code: '00400', payment_date: '2026-02-01', payment_amount: 200, payment_ref: 'B' },
        { payment_id: 'c', client_code: '00400', payment_date: '2026-03-01', payment_amount: 300, payment_ref: 'C' }
      ]
    })
  })

  assert.equal(profile.payment_behavior.average_payment_interval_days, 29.5)
  assert.equal(profile.payment_behavior.median_payment_interval_days, 29.5)
  assert.equal(profile.payment_behavior.expected_next_payment_date, '2026-03-31')
  assert.equal(profile.payment_behavior.days_since_expected_payment, 15)
})

test('same-day payments are aggregated before interval computation', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['14'],
    referenceDate: '2026-02-01',
    clientRows: [
      { client_id: '14', nbr_client: '00500', plafond: 1000, delai_paiement: 30 }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00500', credit_date: '2025-12-15', doc_solde: 150, doc_credit_amount: 150 }
      ],
      paymentRows: [
        { payment_id: 'a', client_code: '00500', payment_date: '2026-01-01', payment_amount: 50, payment_ref: 'A' },
        { payment_id: 'b', client_code: '00500', payment_date: '2026-01-01', payment_amount: 25, payment_ref: 'B' },
        { payment_id: 'c', client_code: '00500', payment_date: '2026-01-10', payment_amount: 40, payment_ref: 'C' },
        { payment_id: 'd', client_code: '00500', payment_date: '2026-01-20', payment_amount: 60, payment_ref: 'D' }
      ]
    })
  })

  assert.equal(profile.payment_behavior.payment_count, 4)
  assert.equal(profile.payment_behavior.average_payment_interval_days, 9.5)
  assert.equal(profile.payment_behavior.median_payment_interval_days, 9.5)
  assert.equal(profile.payment_behavior.expected_next_payment_date, '2026-01-30')
  assert.equal(profile.payment_behavior.days_since_expected_payment, 2)
})

test('legacy recouvrement rows remain compatible with the historical /api/tournees/plan response shape', async () => {
  const profiles = await loadRecoveryProfiles({
    clientIds: ['15'],
    referenceDate: '2026-07-31',
    clientRows: [
      {
        client_id: '15',
        nbr_client: '00600',
        plafond: 1000,
        delai_paiement: 7,
        nom: 'Client Test',
        adresse: 'Adresse test',
        date_jour: '2026-07-31',
        commercia_zone: 'Comm C01 - Zone test',
        region: 'Nord',
        latitude: 36.8,
        longitude: 10.1
      }
    ],
    queryRows: createQueryRowsMock({
      creditRows: [
        { client_code: '00600', credit_date: '2026-06-01', doc_solde: 250, doc_credit_amount: 250 }
      ],
      paymentRows: [
        { payment_id: 'a', client_code: '00600', payment_date: '2026-06-15', payment_montant: 40 },
        { payment_id: 'b', client_code: '00600', payment_date: '2026-07-15', payment_montant: 40 }
      ]
    })
  })

  const { rows, recoveryFilterMode } = buildRecoveryPlanRowsFromProfiles({
    profiles,
    clients: [
      {
        client_id: '15',
        nbr_client: '00600',
        plafond: 1000,
        delai_paiement: 7,
        nom: 'Client Test',
        adresse: 'Adresse test',
        date_jour: '2026-07-31',
        commercia_zone: 'Comm C01 - Zone test',
        region: 'Nord',
        latitude: 36.8,
        longitude: 10.1
      }
    ],
    distanceMap: new Map([['00600', 12.5]]),
    maxDistanceKm: 50
  })

  assert.equal(recoveryFilterMode, 'strict')
  assert.equal(rows.length, 1)
  // Montant prevu = estimation comportementale (2 paiements de 40), bornee au montant du,
  // JAMAIS egale a la dette echue.
  assert.equal(rows[0].collecte_prevue > 0, true)
  assert.ok(rows[0].collecte_prevue <= rows[0].due_credit_balance)
  assert.notEqual(rows[0].collecte_prevue, rows[0].due_credit_balance)
  assert.equal(rows[0].score_ia > 0, true)
  // net_a_payer 250 moins les paiements 80 => reste 170
  assert.equal(rows[0].encours_credit, 170)
  assert.equal(rows[0].encours_total, 170)
  assert.equal(rows[0].total_credit_balance, 170)
  assert.equal(rows[0].due_credit_balance, 170)
  assert.equal(rows[0].last_payment_date, '2026-07-15')
  assert.equal(rows[0].avg_payment_amount, 40)
  assert.equal(rows[0].median_payment_amount, 40)
  assert.equal(rows[0].usual_payment_amount, 40)
  assert.ok(Object.hasOwn(rows[0], 'expected_collection_today'))
  assert.ok(Object.hasOwn(rows[0], 'expected_collection_confidence'))
  assert.ok(Object.hasOwn(rows[0], 'remaining_balance_after_expected_payment'))
  assert.ok(Object.hasOwn(rows[0], 'score_ia'))
  assert.ok(Object.hasOwn(rows[0], 'encours_credit'))
  assert.ok(Object.hasOwn(rows[0], 'encours_total'))
  assert.ok(Object.hasOwn(rows[0], 'last_payment_date'))
  assert.ok(Object.hasOwn(rows[0], 'avg_payment_amount'))
})

test('classifyRecoveryProfilesForPeriod keeps already due debt eligible', () => {
  const result = classifyRecoveryProfilesForPeriod({
    profiles: [
      createRecoveryProfile({
        client_id: 'due-1',
        client_code: '0100',
        credit: { total_balance: 320, due_amount: 320 }
      })
    ],
    startDate: '2026-08-01',
    endDate: '2026-08-31'
  })

  assert.equal(result.eligibleCount, 1)
  assert.equal(result.excludedCount, 0)
  assert.equal(result.eligibleProfiles[0].client_code, '0100')
  assert.equal(result.reasonCounts.positive_due_amount, 1)
})

test('classifyRecoveryProfilesForPeriod keeps expected payments in period or already overdue eligible', () => {
  const result = classifyRecoveryProfilesForPeriod({
    profiles: [
      createRecoveryProfile({
        client_id: 'window-1',
        client_code: '0200',
        payment_behavior: { expected_next_payment_date: '2026-08-20' }
      }),
      createRecoveryProfile({
        client_id: 'late-1',
        client_code: '0300',
        payment_behavior: { expected_next_payment_date: '2026-07-28' }
      })
    ],
    startDate: '2026-08-01',
    endDate: '2026-08-31'
  })

  assert.equal(result.eligibleCount, 2)
  assert.equal(result.excludedCount, 0)
  assert.deepEqual(
    result.eligibleProfiles.map(profile => profile.client_code),
    ['0200', '0300']
  )
  assert.equal(result.reasonCounts.expected_payment_in_period, 1)
  assert.equal(result.reasonCounts.expected_payment_overdue, 1)
})

test('classifyRecoveryProfilesForPeriod excludes future, zero-balance and missing-data profiles with explicit reasons', () => {
  const result = classifyRecoveryProfilesForPeriod({
    profiles: [
      createRecoveryProfile({
        client_id: 'future-1',
        client_code: '0400',
        payment_behavior: { expected_next_payment_date: '2026-09-15' }
      }),
      createRecoveryProfile({
        client_id: 'zero-1',
        client_code: '0500',
        credit: { total_balance: 0, due_amount: 0 }
      }),
      createRecoveryProfile({
        client_id: 'missing-1',
        client_code: '0600',
        credit: { total_balance: null, due_amount: null },
        payment_behavior: { expected_next_payment_date: null }
      })
    ],
    startDate: '2026-08-01',
    endDate: '2026-08-31'
  })

  assert.equal(result.eligibleCount, 0)
  assert.equal(result.excludedCount, 3)
  assert.deepEqual(
    result.excludedProfiles.map(profile => [profile.client_code, profile.reason]),
    [
      ['0400', 'payment_due_after_period'],
      ['0500', 'non_positive_total_balance'],
      ['0600', 'missing_recovery_data']
    ]
  )
  assert.equal(result.reasonCounts.payment_due_after_period, 1)
  assert.equal(result.reasonCounts.non_positive_total_balance, 1)
  assert.equal(result.reasonCounts.missing_recovery_data, 1)
})

test('classifyRecoveryProfilesForPeriod preserves exact identities 00152 and 152 and remains deterministic', () => {
  const profiles = [
    createRecoveryProfile({
      client_id: 'id-152',
      client_code: '152',
      payment_behavior: { expected_next_payment_date: '2026-08-18' }
    }),
    createRecoveryProfile({
      client_id: 'id-00152',
      client_code: '00152',
      payment_behavior: { expected_next_payment_date: '2026-08-18' }
    })
  ]

  const forward = classifyRecoveryProfilesForPeriod({
    profiles,
    startDate: '2026-08-01',
    endDate: '2026-08-31'
  })
  const reversed = classifyRecoveryProfilesForPeriod({
    profiles: [...profiles].reverse(),
    startDate: '2026-08-01',
    endDate: '2026-08-31'
  })

  assert.deepEqual(
    forward.eligibleProfiles.map(profile => [profile.client_id, profile.client_code]),
    [
      ['id-00152', '00152'],
      ['id-152', '152']
    ]
  )
  assert.deepEqual(
    reversed.eligibleProfiles.map(profile => [profile.client_id, profile.client_code]),
    [
      ['id-00152', '00152'],
      ['id-152', '152']
    ]
  )
  assert.deepEqual(forward.reasonCounts, reversed.reasonCounts)
  assert.equal(forward.totalCount, reversed.totalCount)
  assert.equal(forward.excludedCount, reversed.excludedCount)
})


test('allocateRecoveryPayments: imputation exacte via code_bl puis FIFO pour le reliquat', () => {
  const invoices = [
    { doc_code: 'BL1', doc_date: '2026-01-01', original_amount: 100, remaining: 100, matched_echeance: null },
    { doc_code: 'BL2', doc_date: '2026-02-01', original_amount: 100, remaining: 100, matched_echeance: null },
    { doc_code: 'BL3', doc_date: '2026-03-01', original_amount: 100, remaining: 100, matched_echeance: null }
  ]
  const payments = [
    { payment_code_bl: 'BL2', allocatable: 100, echeance: null },
    { payment_code_bl: null, allocatable: 50, echeance: null }
  ]
  allocateRecoveryPayments({ invoices, payments, creditNotesTotal: 0 })
  assert.equal(invoices[0].remaining, 50)  // 100 - 50 FIFO
  assert.equal(invoices[1].remaining, 0)   // imputation exacte
  assert.equal(invoices[2].remaining, 100)
})

test('allocateRecoveryPayments: les avoirs réduisent la dette (FIFO du plus ancien)', () => {
  const invoices = [
    { doc_code: 'A', doc_date: '2026-01-01', original_amount: 200, remaining: 200, matched_echeance: null },
    { doc_code: 'B', doc_date: '2026-02-01', original_amount: 200, remaining: 200, matched_echeance: null }
  ]
  allocateRecoveryPayments({ invoices, payments: [], creditNotesTotal: 250 })
  assert.equal(invoices[0].remaining, 0)
  assert.equal(invoices[1].remaining, 150)
})

test('avoir: la colonne annule contient la reference du BL retourne, l avoir reste valide', () => {
  const condition = buildRecoveryNonCancelledDocumentSqlCondition('e.annule', 'e.type_norm')
  assert.match(condition, /e\.type_norm = 'avoir' AND TRIM\(e\.annule\) <> '1'/)
  assert.match(condition, /TRIM\(e\.annule\) = '0'/)
  assert.match(buildRecoveryPaymentMovementSqlCondition('p'), /<> 0/)
})

test('allocateRecoveryPayments: les remboursements reduisent le pool (argent rendu au client)', () => {
  const invoices = [
    { doc_code: 'A', doc_date: '2026-01-01', original_amount: 200, remaining: 200, matched_echeance: null }
  ]
  const payments = [{ payment_code_bl: null, allocatable: 150, echeance: null }]
  allocateRecoveryPayments({ invoices, payments, creditNotesTotal: 40, refundsTotal: 30 })
  assert.equal(invoices[0].remaining, 40) // 200 - (150 + 40 - 30)
})

// Cas reel dist_utic1, client 07010 (KROUMA HENAYA) au 2026-09-30 : BL2 entierement
// retourne (avoir dont annule = reference du BL) et la partie deja payee rendue par un
// paiement negatif. Solde reel = 331.252 + 34.699 - 34.699 - (243.568 + 25.514 - 25.514).
test('loadRecoveryProfiles: avoir + remboursement d un BL retourne (cas reel 07010)', async () => {
  const capturedSql = []
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['7286'],
    referenceDate: '2026-09-30',
    clientRows: [{ client_id: '7286', nbr_client: '07010', plafond: 0, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '07010', doc_code: '6-BLV 14000098BA12', doc_type: 'bl', doc_date: '2025-02-14', net_a_payer: 331.252 },
        { client_code: '07010', doc_code: '6-BLV 19002195BA12', doc_type: 'bl', doc_date: '2025-02-15', net_a_payer: 34.699 },
        { client_code: '07010', doc_code: '6-DVMAG VL 19000005BA12', doc_type: 'avoir', doc_date: '2025-02-15', net_a_payer: -34.699 }
      ],
      paymentRows: [
        { payment_id: '168697', client_code: '07010', payment_date: '2025-02-14', payment_montant: 243.568, payment_code_bl: '6-BLV 14000098' },
        { payment_id: '168769', client_code: '07010', payment_date: '2025-02-15', payment_montant: 25.514, payment_code_bl: '6-BLV 19002195' },
        { payment_id: '168771', client_code: '07010', payment_date: '2025-02-15', payment_montant: -25.514, payment_code_bl: '6-DVMAG VL 19000005' },
        // Negatif sur un BL = contre-passation d'un paiement annule : ignore.
        { payment_id: 'x-1', client_code: '07010', payment_date: '2025-02-16', payment_montant: -50, payment_code_bl: '6-BLV 14000098' }
      ],
      inspectSql: sql => capturedSql.push(sql)
    })
  })

  const documentSql = capturedSql.find(sql => sql.includes('FROM entetecommercials e'))
  assert.match(documentSql, /e\.type_norm = 'avoir' AND TRIM\(e\.annule\) <> '1'/)
  assert.equal(profile.credit.total_balance, 87.684)
  assert.equal(profile.credit.days_past_due, 586)
  // Le remboursement n'est pas un paiement : l'historique ne compte que les encaissements.
  assert.equal(profile.payment_behavior.payment_count, 2)
  assert.equal(profile.payment_behavior.total_paid_history, 269.1)
})

test('loadRecoveryProfiles: paiement à crédit (montant vs credit) ne solde pas le BL', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['c-credit'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'c-credit', nbr_client: '09000', plafond: 5000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '09000', doc_code: 'BLC1', doc_type: 'bl', doc_date: '2026-06-01', doc_net_a_payer: 410, doc_commercial_code: 'C1' }
      ],
      paymentRows: [
        // encaissé réel = montant - credit = 10.16
        { payment_id: 'p', client_code: '09000', payment_date: '2026-06-01', payment_montant: 410.16, payment_credit: 400, payment_code_bl: 'BLC1' }
      ]
    })
  })
  assert.ok(Math.abs(profile.credit.total_balance - 399.84) < 0.2)
  assert.equal(profile.credit.due_amount > 0, true)
})

test('loadRecoveryProfiles: commercial habituel = commercial_code dominant des BL', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['c-dom'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'c-dom', nbr_client: '09100', plafond: 5000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '09100', doc_code: 'B1', doc_type: 'bl', doc_date: '2026-05-01', doc_net_a_payer: 100, doc_commercial_code: 'VL1900' },
        { client_code: '09100', doc_code: 'B2', doc_type: 'bl', doc_date: '2026-05-10', doc_net_a_payer: 100, doc_commercial_code: '1' },
        { client_code: '09100', doc_code: 'B3', doc_type: 'bl', doc_date: '2026-05-20', doc_net_a_payer: 100, doc_commercial_code: '1' }
      ]
    })
  })
  assert.equal(profile.legacy.dominant_commercial_code, '1')
})

test('loadRecoveryProfiles: un BL a date corrompue retombe sur created_at et reste dans la dette', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['fac'],
    referenceDate: '2026-09-09',
    clientRows: [{ client_id: 'fac', nbr_client: '09300', plafond: 5000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '09300', doc_code: 'BL-OK', doc_type: 'bl', doc_date: '2026-06-01', doc_net_a_payer: 300 },
        // date invalide (MySQL renvoie null) mais created_at exploitable => ne doit pas disparaitre.
        { client_code: '09300', doc_code: 'FAC-CL-99', doc_type: 'bl', doc_date: null, doc_created_date: '2024-01-05', doc_net_a_payer: 220.4 }
      ],
      paymentRows: []
    })
  })

  // 300 + 220.4 : le document a date corrompue est conserve.
  assert.equal(profile.credit.total_balance, 520.4)
  // Date de creation 2024 => tres en retard => entierement echu.
  assert.equal(profile.credit.due_amount, 520.4)
  assert.equal(profile.credit.oldest_credit_date, '2024-01-05')
})

test('loadRecoveryProfiles: un BL sans date NI created_at exploitable reste ignore', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['nodate'],
    referenceDate: '2026-09-09',
    clientRows: [{ client_id: 'nodate', nbr_client: '09301', plafond: 5000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '09301', doc_code: 'BL-OK', doc_type: 'bl', doc_date: '2026-06-01', doc_net_a_payer: 180 },
        { client_code: '09301', doc_code: 'BL-GHOST', doc_type: 'bl', doc_date: null, doc_created_date: null, doc_net_a_payer: 999 }
      ],
      paymentRows: []
    })
  })

  assert.equal(profile.credit.total_balance, 180)
})

test('loadRecoveryProfiles: le BL entièrement payé ne compte plus dans la dette', async () => {
  const profiles = await loadRecoveryProfiles({
    clientIds: ['c-paid'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'c-paid', nbr_client: '09200', plafond: 5000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '09200', doc_code: 'P1', doc_type: 'bl', doc_date: '2026-06-01', doc_net_a_payer: 300 }
      ],
      paymentRows: [
        { payment_id: 'x', client_code: '09200', payment_date: '2026-06-20', payment_montant: 300 }
      ]
    })
  })
  assert.equal(profiles[0].credit.total_balance, null)
  assert.equal(profiles[0].sources.credit, null)
})


test('loadRecoveryProfiles: score IA de recouvrement (0-100) classe par dette/anciennete', async () => {
  const profiles = await loadRecoveryProfiles({
    clientIds: ['big', 'small'],
    referenceDate: '2026-08-31',
    clientRows: [
      { client_id: 'big', nbr_client: '07000', plafond: 20000, delai_paiement: 7 },
      { client_id: 'small', nbr_client: '07001', plafond: 20000, delai_paiement: 7 }
    ],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '07000', doc_code: 'G1', doc_type: 'bl', doc_date: '2026-01-01', doc_net_a_payer: 9000 },
        { client_code: '07001', doc_code: 'S1', doc_type: 'bl', doc_date: '2026-07-01', doc_net_a_payer: 200 }
      ]
    })
  })
  const byId = new Map(profiles.map(p => [p.client_id, p]))
  const big = byId.get('big').recovery.collection_priority_score
  const small = byId.get('small').recovery.collection_priority_score
  assert.equal(typeof big, 'number')
  assert.ok(big >= 0 && big <= 100)
  assert.ok(big > small, `${big} should outrank ${small}`)
})


test('loadRecoveryProfiles: aucun historique de paiement => montant prevu NON estimable (jamais la dette)', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['sm'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'sm', nbr_client: '08000', plafond: 5000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '08000', doc_code: 'B', doc_type: 'bl', doc_date: '2026-05-01', doc_net_a_payer: 286.2 }
      ],
      paymentRows: []
    })
  })
  assert.equal(profile.credit.total_balance, 286.2)
  assert.equal(profile.credit.total_credit_balance, 286.2)
  assert.equal(profile.credit.due_credit_balance, 286.2)
  // Sans historique valide : null / non estimable, jamais recopie de la dette.
  assert.equal(profile.recovery.expected_collection_today, null)
  assert.equal(profile.recovery.expected_collection_confidence, 'not_estimable')
  assert.equal(profile.recovery.expected_collection_reason, 'insufficient_payment_history')
  assert.equal(profile.recovery.expected_collection_amount, 0)
})

test('loadRecoveryProfiles: dette 2896.2 echue + paiement habituel 150 => montant prevu proche de 150, jamais 2896.2', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['dbt'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'dbt', nbr_client: '08500', plafond: 20000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '08500', doc_code: 'BLD', doc_type: 'bl', doc_date: '2026-03-01', doc_net_a_payer: 2896.2 }
      ],
      paymentRows: [
        { payment_id: 'h1', client_code: '08500', payment_date: '2026-06-07', payment_montant: 150 },
        { payment_id: 'h2', client_code: '08500', payment_date: '2026-06-21', payment_montant: 150 },
        { payment_id: 'h3', client_code: '08500', payment_date: '2026-07-05', payment_montant: 150 },
        { payment_id: 'h4', client_code: '08500', payment_date: '2026-07-19', payment_montant: 150 }
      ]
    })
  })

  // dette = 2896.2 - 600 encaisses = 2296.2, entierement echue.
  assert.ok(Math.abs(profile.credit.due_credit_balance - 2296.2) < 0.5, `due=${profile.credit.due_credit_balance}`)
  assert.equal(profile.payment_behavior.usual_payment_amount, 150)
  assert.notEqual(profile.recovery.expected_collection_today, profile.credit.due_credit_balance)
  assert.notEqual(profile.recovery.expected_collection_today, profile.credit.total_credit_balance)
  assert.ok(
    profile.recovery.expected_collection_today !== null && profile.recovery.expected_collection_today <= 500,
    `montant prevu attendu proche du paiement habituel, recu ${profile.recovery.expected_collection_today}`
  )
  assert.ok(profile.recovery.expected_collection_today <= profile.credit.due_credit_balance)
  // Reste apres paiement estime = solde total - montant prevu.
  assert.ok(profile.recovery.remaining_balance_after_expected_payment > 1500)
  // Le score n'utilise pas le montant prevu.
  assert.equal(typeof profile.recovery.collection_priority_score, 'number')
})

test('loadRecoveryProfiles: un gros versement passe ne fait plus sauter le montant prevu au solde complet', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['full'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'full', nbr_client: '08600', plafond: 20000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '08600', doc_code: 'BLF', doc_type: 'bl', doc_date: '2026-06-01', doc_net_a_payer: 1500 }
      ],
      paymentRows: [
        // Le client a deja verse 500 en une seule fois par le passe (>= reste du => preuve).
        { payment_id: 'f1', client_code: '08600', payment_date: '2026-06-20', payment_montant: 500 },
        { payment_id: 'f2', client_code: '08600', payment_date: '2026-07-20', payment_montant: 500 }
      ]
    })
  })
  assert.equal(profile.recovery.expected_collection_confidence !== 'not_estimable', true)
  assert.notEqual(profile.recovery.expected_collection_reason, 'historical_full_payment_evidence')
  // Paiement habituel 500 (+ rattrapage plafonne), jamais le solde complet (1500 - 1000 = 500 ici
  // est le reste du : le montant reste borne par la dette).
  assert.ok(profile.recovery.expected_collection_today <= profile.credit.due_credit_balance)
})

test('estimation: cas reel TORMSI - un versement exceptionnel ne vaut pas preuve de solde complet', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['1433'],
    referenceDate: '2026-10-01',
    clientRows: [{ client_id: '1433', nbr_client: '00160', plafond: 0, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '00160', doc_code: 'BL-OLD', doc_type: 'bl', doc_date: '2026-05-01', doc_net_a_payer: 30000 },
        { client_code: '00160', doc_code: 'BL-NEW', doc_type: 'bl', doc_date: '2026-05-20', doc_net_a_payer: 3500 }
      ],
      paymentRows: [
        // Versement exceptionnel du 26/05 puis paiements habituels de 100 a 500 DT.
        { payment_id: 't1', client_code: '00160', payment_date: '2026-05-26', payment_montant: 27051.8 },
        { payment_id: 't2', client_code: '00160', payment_date: '2026-08-18', payment_montant: 124 },
        { payment_id: 't3', client_code: '00160', payment_date: '2026-08-24', payment_montant: 107 },
        { payment_id: 't4', client_code: '00160', payment_date: '2026-09-14', payment_montant: 165.5 },
        { payment_id: 't5', client_code: '00160', payment_date: '2026-09-20', payment_montant: 457.8 },
        { payment_id: 't6', client_code: '00160', payment_date: '2026-09-28', payment_montant: 119.8 }
      ]
    })
  })
  assert.ok(profile.credit.due_credit_balance > 3000)
  assert.ok(profile.recovery.expected_collection_today < 1000,
    `attendu un montant proche du paiement habituel, recu ${profile.recovery.expected_collection_today}`)
})

test('loadRecoveryProfiles: grosse dette payee par tranches garde un partiel', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['bg'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'bg', nbr_client: '08001', plafond: 50000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '08001', doc_code: 'B1', doc_type: 'bl', doc_date: '2026-01-01', doc_net_a_payer: 12000 }
      ],
      paymentRows: [
        { payment_id: 'a', client_code: '08001', payment_date: '2026-02-01', payment_montant: 800 },
        { payment_id: 'b', client_code: '08001', payment_date: '2026-03-01', payment_montant: 800 },
        { payment_id: 'c', client_code: '08001', payment_date: '2026-04-01', payment_montant: 800 }
      ]
    })
  })
  assert.ok(profile.credit.total_balance > 9000)
  assert.ok(profile.recovery.expected_collection_today !== null)
  assert.ok(profile.recovery.expected_collection_today < profile.credit.total_balance,
    `${profile.recovery.expected_collection_today} vs ${profile.credit.total_balance}`)
})

// --- Score deterministe : dette / retard / cadence / comportement, SANS montant prevu ----

test('computeSmartRecoveryScore: regle fixe 70 % dette + 30 % retard, rien d autre', () => {
  assert.deepEqual(RECOVERY_SCORE_WEIGHTS, { debt_amount: 0.7, overdue_days: 0.3 })
  // 100 000 DT et 90 jours => 100.
  assert.equal(computeSmartRecoveryScore({ dueBalance: 100000, daysOverdue: 90 }), 100)
  // Aucune dette, aucun retard => 0.
  assert.equal(computeSmartRecoveryScore({ dueBalance: 0, daysOverdue: 0 }), 0)
  // Chaque dette x10 rapporte +14 points (70 / 5 decades).
  assert.equal(computeSmartRecoveryScore({ dueBalance: 999, daysOverdue: 0 }), 42)
  assert.equal(computeSmartRecoveryScore({ dueBalance: 9999, daysOverdue: 0 }), 56)
  // 45 jours de retard = la moitie des 30 points.
  assert.equal(computeSmartRecoveryScore({ dueBalance: 0, daysOverdue: 45 }), 15)
  // Comportement, impaye et cadence ne changent rien.
  assert.equal(
    computeSmartRecoveryScore({ dueBalance: 500, daysOverdue: 20, paymentBehaviorScore: 1, hasImpaye: true, paymentCadenceDays: 3 }),
    computeSmartRecoveryScore({ dueBalance: 500, daysOverdue: 20 })
  )
})

test('computeSmartRecoveryScore: une grosse dette passe devant une petite au meme retard (cas reel 3 DT vs 76 000 DT)', () => {
  const small = computeSmartRecoveryScore({ dueBalance: 3.3, daysOverdue: 491 })
  const big = computeSmartRecoveryScore({ dueBalance: 76345, daysOverdue: 491 })
  const huge = computeSmartRecoveryScore({ dueBalance: 2000000, daysOverdue: 30 })
  assert.ok(big > small, `${big} > ${small}`)
  assert.ok(small < 40, `une dette de 3 DT ne doit pas etre prioritaire (recu ${small})`)
  // 2 millions, meme peu en retard, reste devant 3 DT tres en retard.
  assert.ok(huge > small)
})

test('computeSmartRecoveryScore: le montant prevu n\'influence pas le score', () => {
  const base = {
    dueBalance: 800,
    daysOverdue: 20,
    daysSinceExpectedPayment: 20,
    paymentCadenceDays: 7,
    paymentBehaviorScore: 0.5,
    hasImpaye: false
  }
  assert.equal(
    computeSmartRecoveryScore({ ...base, expectedCollectionAmount: 0 }),
    computeSmartRecoveryScore({ ...base, expectedCollectionAmount: 800 })
  )
})

test('computeSmartRecoveryScore: aucune entree distance et jamais 100 pour un seul client', () => {
  const score = computeSmartRecoveryScore({
    dueBalance: 500,
    daysOverdue: 10,
    daysSinceExpectedPayment: 10,
    paymentCadenceDays: 7,
    paymentBehaviorScore: 0.5,
    hasImpaye: false
  })
  assert.ok(score > 0 && score < 100, `score attendu dans ]0,100[ mais recu ${score}`)
  // Le meme appel sans aucune notion de distance donne exactement le meme resultat :
  // il n'y a aucun parametre distance dans la signature.
  assert.equal(
    computeSmartRecoveryScore({
      dueBalance: 500,
      daysOverdue: 10,
      daysSinceExpectedPayment: 10,
      paymentCadenceDays: 7,
      expectedCollectionAmount: 250,
      paymentBehaviorScore: 0.5,
      hasImpaye: false
    }),
    score
  )
})

test('score de recouvrement identique quelle que soit la taille de la population selectionnee', async () => {
  const targetDocs = [{ client_code: '20000', doc_code: 'T1', doc_type: 'bl', doc_date: '2026-05-01', doc_net_a_payer: 2600 }]
  const targetClient = { client_id: 'target', nbr_client: '20000', plafond: 40000, delai_paiement: 7 }

  const [alone] = await loadRecoveryProfiles({
    clientIds: ['target'],
    referenceDate: '2026-08-31',
    clientRows: [targetClient],
    queryRows: createQueryRowsMock({ documentRows: targetDocs })
  })

  const crowdDocs = [
    ...targetDocs,
    { client_code: '20001', doc_code: 'A1', doc_type: 'bl', doc_date: '2026-01-01', doc_net_a_payer: 25000 },
    { client_code: '20002', doc_code: 'B1', doc_type: 'bl', doc_date: '2026-07-20', doc_net_a_payer: 120 }
  ]
  const profiles = await loadRecoveryProfiles({
    clientIds: ['target', 'other-big', 'other-small'],
    referenceDate: '2026-08-31',
    clientRows: [
      targetClient,
      { client_id: 'other-big', nbr_client: '20001', plafond: 40000, delai_paiement: 7 },
      { client_id: 'other-small', nbr_client: '20002', plafond: 40000, delai_paiement: 7 }
    ],
    queryRows: createQueryRowsMock({ documentRows: crowdDocs })
  })
  const inCrowd = profiles.find(profile => profile.client_id === 'target')

  assert.equal(typeof alone.recovery.collection_priority_score, 'number')
  assert.equal(
    inCrowd.recovery.collection_priority_score,
    alone.recovery.collection_priority_score,
    'le score du client cible ne doit pas dependre des autres clients du plan'
  )
})

test('score de recouvrement inchange quand la distance / la carte de distance change', async () => {
  const profiles = await loadRecoveryProfiles({
    clientIds: ['d1'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'd1', nbr_client: '21000', plafond: 40000, delai_paiement: 7, latitude: 36.8, longitude: 10.1 }],
    queryRows: createQueryRowsMock({
      documentRows: [{ client_code: '21000', doc_code: 'D1', doc_type: 'bl', doc_date: '2026-05-01', doc_net_a_payer: 1800 }]
    })
  })
  const clients = [{ client_id: 'd1', nbr_client: '21000', plafond: 40000, delai_paiement: 7, latitude: 36.8, longitude: 10.1 }]

  const near = buildRecoveryPlanRowsFromProfiles({ profiles, clients, distanceMap: new Map([['21000', 1]]), maxDistanceKm: 2 })
  const far = buildRecoveryPlanRowsFromProfiles({ profiles, clients, distanceMap: new Map([['21000', 480]]), maxDistanceKm: 500 })

  assert.equal(near.rows.length, 1)
  assert.equal(far.rows.length, 1)
  assert.equal(near.rows[0].score_ia, far.rows[0].score_ia, 'la distance ne doit pas influencer le score de priorite')
  assert.ok(near.rows[0].score_ia < 100)
  // La distance reste disponible pour l'itineraire.
  assert.equal(near.rows[0].distance_km, 1)
  assert.equal(far.rows[0].distance_km, 480)
})

test('client a cadence hebdomadaire ayant manque une semaine : cadence=7 j, 1 cycle manque', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['wk'],
    referenceDate: '2026-01-29',
    clientRows: [{ client_id: 'wk', nbr_client: '22000', plafond: 10000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '22000', doc_code: 'WBL', doc_type: 'bl', doc_date: '2026-01-15', doc_net_a_payer: 500 }
      ],
      paymentRows: [
        { payment_id: 'w1', client_code: '22000', payment_date: '2026-01-01', payment_montant: 30 },
        { payment_id: 'w2', client_code: '22000', payment_date: '2026-01-08', payment_montant: 30 },
        { payment_id: 'w3', client_code: '22000', payment_date: '2026-01-15', payment_montant: 30 },
        { payment_id: 'w4', client_code: '22000', payment_date: '2026-01-22', payment_montant: 30 }
      ]
    })
  })

  assert.equal(profile.payment_behavior.median_payment_interval_days, 7)
  assert.equal(profile.payment_behavior.payment_cadence_days, 7)
  // Echeance BL = 2026-01-15 + 7 j = 2026-01-22 ; reference 2026-01-29 => 7 j de retard.
  assert.equal(profile.payment_behavior.days_since_expected_payment, 7)
  assert.equal(profile.payment_behavior.missed_payment_cycles, 1)
  assert.equal(computeRecoveryMissedPaymentCycles({ daysSinceExpectedPayment: 7, paymentCadenceDays: 7 }), 1)
  assert.ok(profile.recovery.collection_priority_score > 0)

  // Un client identique mais a jour (pas de retard sur l'echeance) doit scorer plus bas
  // sur la composante retard/cadence.
  const [onTime] = await loadRecoveryProfiles({
    clientIds: ['wk2'],
    referenceDate: '2026-01-22',
    clientRows: [{ client_id: 'wk2', nbr_client: '22001', plafond: 10000, delai_paiement: 30 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '22001', doc_code: 'WBL2', doc_type: 'bl', doc_date: '2026-01-15', doc_net_a_payer: 500 }
      ],
      paymentRows: [
        { payment_id: 'x1', client_code: '22001', payment_date: '2026-01-01', payment_montant: 30 },
        { payment_id: 'x2', client_code: '22001', payment_date: '2026-01-08', payment_montant: 30 },
        { payment_id: 'x3', client_code: '22001', payment_date: '2026-01-15', payment_montant: 30 },
        { payment_id: 'x4', client_code: '22001', payment_date: '2026-01-22', payment_montant: 30 }
      ]
    })
  })
  assert.ok(
    (onTime.recovery.collection_priority_score || 0) < profile.recovery.collection_priority_score,
    `${onTime.recovery.collection_priority_score} devrait etre < ${profile.recovery.collection_priority_score}`
  )
})

// ---------------------------------------------------------------------------
// Probabilite de paiement + collecte ponderee
// ---------------------------------------------------------------------------

test('computeRecoveryPaymentLikelihood: fenetre 7j / intervalle -> proba, bornee, null si < 2 paiements', () => {
  assert.equal(computeRecoveryPaymentLikelihood({ paymentCount: 1 }), null)
  // paie toutes les 7 j => ~1 (borne 0.9)
  assert.equal(computeRecoveryPaymentLikelihood({ paymentCount: 6, paymentIntervalDays: 7 }), 0.9)
  // paie toutes les 30 j => 7/30 ~ 0.23
  const p = computeRecoveryPaymentLikelihood({ paymentCount: 4, paymentIntervalDays: 30 })
  assert.ok(p > 0.2 && p < 0.25)
  // intervalle inconnu : repli sur la frequence observee
  const q = computeRecoveryPaymentLikelihood({ paymentCount: 3, paymentsLast90d: 3, historySpanDays: 90 })
  assert.ok(q > 0 && q <= 0.9)
})

test('loadRecoveryProfiles: expected_collection_probability_weighted = plafond x proba de paiement, <= plafond', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['w1'],
    referenceDate: '2026-08-31',
    clientRows: [{ client_id: 'w1', nbr_client: '78001', plafond: 20000, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '78001', doc_code: 'WB', doc_type: 'bl', doc_date: '2026-03-01', doc_net_a_payer: 2896.2 }
      ],
      // paiements mensuels de 150 => intervalle ~30 j => proba ~0.23
      paymentRows: [
        { payment_id: 'a', client_code: '78001', payment_date: '2026-05-05', payment_montant: 150 },
        { payment_id: 'b', client_code: '78001', payment_date: '2026-06-05', payment_montant: 150 },
        { payment_id: 'c', client_code: '78001', payment_date: '2026-07-05', payment_montant: 150 },
        { payment_id: 'd', client_code: '78001', payment_date: '2026-08-05', payment_montant: 150 }
      ]
    })
  })
  assert.ok(profile.recovery.payment_likelihood > 0 && profile.recovery.payment_likelihood < 1)
  assert.ok(profile.recovery.expected_collection_probability_weighted > 0)
  assert.ok(profile.recovery.expected_collection_probability_weighted < profile.recovery.expected_collection_today,
    `pondere ${profile.recovery.expected_collection_probability_weighted} doit etre < plafond ${profile.recovery.expected_collection_today}`)
})

test('buildRecoveryPlanRowsFromProfiles: chiffre_brut = collecte ponderee, plafond expose a part, merge strict + relaxed', async () => {
  const clientRows = [
    { client_id: 'sr1', nbr_client: '79001', plafond: 20000, delai_paiement: 7 },
    { client_id: 'sr2', nbr_client: '79002', plafond: 400, delai_paiement: 7 }
  ]
  const profiles = await loadRecoveryProfiles({
    clientIds: ['sr1', 'sr2'],
    referenceDate: '2026-08-31',
    clientRows,
    queryRows: createQueryRowsMock({
      documentRows: [
        // sr1 : dette echue ancienne + historique => strict
        { client_code: '79001', doc_code: 'A', doc_type: 'bl', doc_date: '2026-03-01', doc_net_a_payer: 1500 },
        // sr2 : vente tres recente (pas encore echue) mais exposition >= 150 => relaxed only
        { client_code: '79002', doc_code: 'B', doc_type: 'bl', doc_date: '2026-08-30', doc_net_a_payer: 300 }
      ],
      paymentRows: [
        { payment_id: 'p1', client_code: '79001', payment_date: '2026-06-01', payment_montant: 120 },
        { payment_id: 'p2', client_code: '79001', payment_date: '2026-07-01', payment_montant: 120 }
      ]
    })
  })

  const { rows, recoveryFilterMode, strict_count, relaxed_count } = buildRecoveryPlanRowsFromProfiles({
    profiles, clients: clientRows, distanceMap: new Map(), maxDistanceKm: 0
  })

  assert.ok(rows.length >= 1)
  const r1 = rows.find(r => r.nbr_client === '79001')
  assert.ok(r1)
  // chiffre_brut = pondere <= plafond collecte_prevue
  assert.ok(r1.collecte_prevue_ponderee <= r1.collecte_prevue)
  assert.equal(r1.chiffre_brut, r1.collecte_prevue_ponderee)
  assert.equal(r1.recovery_filter_relaxed, false)
  // le mode reflete le melange s'il y a des clients relaxed-only
  if (relaxed_count > 0 && strict_count > 0) {
    assert.equal(recoveryFilterMode, 'mixed')
    assert.ok(rows.some(r => r.recovery_filter_relaxed === true))
  }
})

// ---------------------------------------------------------------------------
// Couche d'ajustement : encaissements DECLARES en visite non reconcilies
// ---------------------------------------------------------------------------

const { applyRecoveryOutcomeAdjustmentsToProfiles } = require('../coverage_recovery_profiles')

function recoveryClientRows() {
  return [{ client_id: 'adj1', nbr_client: '77001', plafond: 10000, delai_paiement: 30 }]
}
function recoveryDocs() {
  return { documentRows: [
    { client_code: '77001', doc_code: 'ADJBL', doc_type: 'bl', doc_date: '2026-05-01', doc_net_a_payer: 500 }
  ] }
}

test('adjustment layer: an unreconciled declared payment lowers the live balance', async () => {
  const adjustments = new Map([['77001', { declared_unreconciled_amount: 200, last_outcome: 'PAID_PARTIALLY', return_reason: 'paiement_partiel', active_in_recovery: true }]])
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['adj1'],
    referenceDate: '2026-07-31',
    clientRows: recoveryClientRows(),
    queryRows: createQueryRowsMock(recoveryDocs()),
    outcomeAdjustmentsByClientCode: adjustments
  })
  assert.equal(profile.credit.total_balance, 300)
  assert.equal(profile.recovery.previous_outcome, 'PAID_PARTIALLY')
  assert.equal(profile.recovery.outcome_adjusted_amount, 200)
})

test('adjustment layer: a fully-declared payment drops the client out of eligibility', async () => {
  const adjustments = new Map([['77001', { declared_unreconciled_amount: 500, last_outcome: 'PAID_FULLY', return_reason: 'solde_regle', active_in_recovery: false }]])
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['adj1'],
    referenceDate: '2026-07-31',
    clientRows: recoveryClientRows(),
    queryRows: createQueryRowsMock(recoveryDocs()),
    outcomeAdjustmentsByClientCode: adjustments
  })
  assert.equal(profile.credit.total_balance, 0)
  const classification = classifyRecoveryProfilesForPeriod({
    profiles: [profile], startDate: '2026-07-31', endDate: '2026-08-14'
  })
  assert.equal(classification.eligibleCount, 0)
})

test('adjustment layer: no map / zero declared amount leaves the balance untouched', async () => {
  const profiles = [{
    client_code: '77001',
    credit: { total_balance: 500, due_amount: 400, total_credit_balance: 500, due_credit_balance: 400 },
    legacy: { effective_due_balance: 400 },
    recovery: {}
  }]
  applyRecoveryOutcomeAdjustmentsToProfiles(profiles, new Map([['77001', { declared_unreconciled_amount: 0, last_outcome: 'NOT_PAID', return_reason: 'non_paye' }]]))
  assert.equal(profiles[0].credit.total_balance, 500)
  assert.equal(profiles[0].recovery.previous_return_reason, 'non_paye')
  assert.equal(profiles[0].recovery.outcome_adjusted_amount, 0)
})

test('adjustment layer: a future follow-up date holds the client out until that date', async () => {
  const adjustments = new Map([['77001', {
    declared_unreconciled_amount: 0,
    last_outcome: 'PAYMENT_PROMISED',
    next_follow_up_date: '2026-09-20',
    active_in_recovery: true,
    return_reason: 'paiement_promis'
  }]])
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['adj1'],
    referenceDate: '2026-07-31',
    clientRows: recoveryClientRows(),
    queryRows: createQueryRowsMock(recoveryDocs()),
    outcomeAdjustmentsByClientCode: adjustments
  })
  assert.equal(profile.recovery.next_follow_up_hold_date, '2026-09-20')

  // Plan avant la date de relance -> client en attente (exclu).
  const early = classifyRecoveryProfilesForPeriod({ profiles: [profile], startDate: '2026-09-01', endDate: '2026-09-10' })
  assert.equal(early.eligibleCount, 0)
  assert.equal(early.excludedProfiles[0].reason, 'held_until_follow_up_date')

  // Plan qui atteint la date de relance -> le client revient.
  const due = classifyRecoveryProfilesForPeriod({ profiles: [profile], startDate: '2026-09-18', endDate: '2026-09-25' })
  assert.equal(due.eligibleCount, 1)
  assert.equal(due.reasonCounts.follow_up_visit_due, 1)
})

test('adjustment layer: a follow-up date is ignored once the client left recovery', () => {
  const profiles = [{
    client_code: '77001',
    credit: { total_balance: 0, due_amount: 0, total_credit_balance: 0, due_credit_balance: 0 },
    legacy: {},
    recovery: {}
  }]
  applyRecoveryOutcomeAdjustmentsToProfiles(profiles, new Map([['77001', {
    declared_unreconciled_amount: 0, next_follow_up_date: '2026-12-01', active_in_recovery: false
  }]]))
  assert.equal(profiles[0].recovery.next_follow_up_hold_date, undefined)
})

test('allocateRecoveryPayments: code_bl cite le BL sans le suffixe ERP BA12 (imputation exacte)', () => {
  const invoices = [
    { doc_code: '6-BLV 1000BA12', doc_date: '2026-01-01', original_amount: 100, remaining: 100, matched_echeance: null },
    { doc_code: '6-BLV 2000BA12', doc_date: '2026-02-01', original_amount: 100, remaining: 100, matched_echeance: null }
  ]
  // Le paiement vise le BL recent : le FIFO l'aurait impute a tort au plus ancien.
  allocateRecoveryPayments({ invoices, payments: [{ payment_code_bl: '6-BLV 2000', allocatable: 100, echeance: null }] })
  assert.equal(invoices[0].remaining, 100)
  assert.equal(invoices[1].remaining, 0)
})

test('allocateRecoveryPayments: pas de rapprochement par simple prefixe', () => {
  const invoices = [
    { doc_code: '6-BLV 10001BA12', doc_date: '2026-01-01', original_amount: 100, remaining: 100, matched_echeance: null },
    { doc_code: '6-BLV 1000BA12', doc_date: '2026-02-01', original_amount: 100, remaining: 100, matched_echeance: null }
  ]
  allocateRecoveryPayments({ invoices, payments: [{ payment_code_bl: '6-BLV 1000', allocatable: 100, echeance: null }] })
  assert.equal(invoices[0].remaining, 100)
  assert.equal(invoices[1].remaining, 0)
})

test('loadRecoveryProfiles: client qui a paye plus que ses BL = credit en sa faveur, pas une dette', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['over'],
    referenceDate: '2026-10-01',
    clientRows: [{ client_id: 'over', nbr_client: '55001', plafond: 0, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [{ client_code: '55001', doc_code: 'BL-1BA12', doc_type: 'bl', doc_date: '2026-09-01', net_a_payer: 100 }],
      paymentRows: [{ payment_id: 'o1', client_code: '55001', payment_date: '2026-09-05', payment_montant: 150, payment_code_bl: 'BL-1' }]
    })
  })
  assert.equal(profile.credit.total_balance, null)
  assert.equal(profile.credit.client_credit_balance, 50)
})

test('loadRecoveryProfiles: une facture ne s ajoute pas a la dette (elle facture des BL deja comptes)', async () => {
  const [profile] = await loadRecoveryProfiles({
    clientIds: ['fac'],
    referenceDate: '2026-10-01',
    clientRows: [{ client_id: 'fac', nbr_client: '55002', plafond: 0, delai_paiement: 7 }],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: '55002', doc_code: 'BL-9BA12', doc_type: 'bl', doc_date: '2026-09-01', net_a_payer: 200 },
        { client_code: '55002', doc_code: 'FAC-9', doc_type: 'facture', doc_date: '2026-09-02', net_a_payer: 200 }
      ]
    })
  })
  assert.equal(profile.credit.total_balance, 200)
})


test('balances retain millimes and overdue classification respects client payment terms', async () => {
  const profiles = await loadRecoveryProfiles({
    clientIds: ['1', '2'], referenceDate: '2026-10-02',
    clientRows: [
      { client_id: '1', nbr_client: 'A', delai_paiement: 30 },
      { client_id: '2', nbr_client: 'B', delai_paiement: 7 }
    ],
    queryRows: createQueryRowsMock({
      documentRows: [
        { client_code: 'A', doc_code: 'BL-A', doc_date: '2026-09-20', net_a_payer: 100.005 },
        { client_code: 'B', doc_code: 'BL-B', doc_date: '2026-09-20', net_a_payer: 10.001 }
      ],
      paymentRows: [{ client_code: 'B', payment_date: '2026-09-21', payment_montant: 10, payment_code_bl: 'BL-B' }]
    })
  })
  assert.equal(profiles[0].credit.total_balance, 100.005)
  assert.equal(profiles[0].credit.due_amount, 0)
  assert.equal(profiles[1].credit.total_balance, 0.001)
  assert.equal(profiles[1].credit.due_amount, 0.001)
})
