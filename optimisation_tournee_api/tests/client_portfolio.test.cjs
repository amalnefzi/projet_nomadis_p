const test = require('node:test')
const assert = require('node:assert/strict')

const {
  buildClientPortfolio,
  describePurchaseRhythm,
  planPortfolioNotifications
} = require('../client_portfolio_routes')

const REF = '2026-10-21'

function weeklyDays(lastDay, count) {
  const days = []
  for (let index = count - 1; index >= 0; index -= 1) {
    days.push(new Date(Date.parse(lastDay + 'T00:00:00Z') - index * 7 * 86400000).toISOString().slice(0, 10))
  }
  return days
}

test('weekly client: late alert at 11 days, lost at 21 days', () => {
  const rhythm = describePurchaseRhythm(weeklyDays('2026-10-15', 10), REF)
  assert.equal(rhythm.cadence_days, 7)
  assert.equal(rhythm.late_threshold_days, 11)
  assert.equal(rhythm.lost_threshold_days, 21)
  assert.equal(rhythm.days_since_last_purchase, 6)
  assert.equal(rhythm.late_since, '2026-10-26')
})

test('portfolio statuses follow rhythm, credit, creation date and the 90 day rule', () => {
  const clients = [
    { code: 'REG', nom: 'Regulier' },
    { code: 'LATE', nom: 'Retard' },
    { code: 'LOST', nom: 'Perdu' },
    { code: 'OLD', nom: 'Ancien' },
    { code: 'NEW', nom: 'Nouveau', created_on: '2026-10-18' },
    { code: 'NONE', nom: 'Jamais' },
    { code: 'CRED', nom: 'Credit' }
  ]
  const purchaseRows = [
    ...weeklyDays('2026-10-15', 10).map(day => ({ code: 'REG', day, ca: 50 })),
    ...weeklyDays('2026-10-08', 10).map(day => ({ code: 'LATE', day, ca: 50 })),
    ...weeklyDays('2026-09-20', 10).map(day => ({ code: 'LOST', day, ca: 50 })),
    { code: 'OLD', day: '2026-03-01', ca: 50 },
    ...weeklyDays('2026-10-15', 10).map(day => ({ code: 'CRED', day, ca: 50 }))
  ]
  const creditByCode = new Map([['CRED', { total_balance: 300, due_amount: 300, due_date: '2026-10-10' }]])
  const rows = buildClientPortfolio({ clients, purchaseRows, creditByCode, referenceDate: REF })
  const status = Object.fromEntries(rows.map(row => [row.code, row.status]))
  assert.deepEqual(status, {
    REG: 'regulier', LATE: 'retard', LOST: 'perdu', OLD: 'perdu', NEW: 'nouveau', NONE: 'sans_achat', CRED: 'credit_echu'
  })
  assert.equal(rows.find(row => row.code === 'LATE').days_since_last_purchase, 13)
})

test('notifications only for recent events, once per purchase, never for irregular clients', () => {
  const rows = buildClientPortfolio({
    clients: [
      { code: 'LATE', nom: 'Retard', home_commercial: 'v1' },
      { code: 'OLDLATE', nom: 'Retard ancien' },
      { code: 'RARE', nom: 'Occasionnel' },
      { code: 'NEW', nom: 'Nouveau', created_on: '2026-10-18' }
    ],
    purchaseRows: [
      ...weeklyDays('2026-10-08', 10).map(day => ({ code: 'LATE', day, ca: 50 })),
      // En retard depuis le 01/10 et perdu depuis le 11/10 : evenements hors fenetre de 7 jours.
      ...weeklyDays('2026-09-20', 10).map(day => ({ code: 'OLDLATE', day, ca: 50 })),
      // Achete tous les 45 jours : pas d'alerte de retard.
      { code: 'RARE', day: '2026-06-01', ca: 50 }, { code: 'RARE', day: '2026-07-16', ca: 50 }, { code: 'RARE', day: '2026-08-30', ca: 50 }
    ],
    referenceDate: REF
  })
  const planned = planPortfolioNotifications(rows, REF)
  assert.deepEqual(planned.map(item => item.dedupe_key).sort(), ['nouveau:NEW', 'retard:LATE:2026-10-08'])
  const late = planned.find(item => item.type === 'client_retard')
  assert.equal(late.commercial_code, 'v1')
  assert.match(late.message, /depuis 13 j \(habituellement tous les 7 j\)/)
})

const { computeVisitUrgency, projectPortfolioRowToDate } = require('../client_portfolio_routes')

test('visit urgency ranks overdue credit above late regular clients above new clients', () => {
  const [credit, late, fresh, regular] = buildClientPortfolio({
    clients: [
      { code: 'CRED', nom: 'Credit' },
      { code: 'LATE', nom: 'Retard' },
      { code: 'NEW', nom: 'Nouveau', created_on: '2026-10-18' },
      { code: 'REG', nom: 'Regulier' }
    ],
    purchaseRows: [
      ...weeklyDays('2026-10-15', 10).map(day => ({ code: 'CRED', day, ca: 50 })),
      ...weeklyDays('2026-10-08', 10).map(day => ({ code: 'LATE', day, ca: 50 })),
      ...weeklyDays('2026-10-15', 10).map(day => ({ code: 'REG', day, ca: 50 }))
    ],
    creditByCode: new Map([['CRED', { total_balance: 176, due_amount: 176, days_past_due: 4, due_date: '2026-10-17' }]]),
    referenceDate: REF
  })
  const scores = [credit, late, fresh].map(row => computeVisitUrgency(row).score)
  assert.ok(scores[0] > scores[1] && scores[1] > scores[2], scores.join(' > '))
  assert.match(computeVisitUrgency(credit).reasons[0], /Crédit échu : 176 TND \(4 j de retard\)/)
  assert.match(computeVisitUrgency(late).reasons[0], /En retard : 13 j sans achat \(habituellement tous les 7 j\)/)
  assert.match(computeVisitUrgency(fresh).reasons[0], /première commande à prendre/)
  assert.equal(computeVisitUrgency(regular), null)
})

test('a client on time today becomes late on the planned tour date', () => {
  const [row] = buildClientPortfolio({
    clients: [{ code: 'REG', nom: 'Regulier' }],
    purchaseRows: weeklyDays('2026-10-15', 10).map(day => ({ code: 'REG', day, ca: 50 })),
    referenceDate: REF
  })
  assert.equal(computeVisitUrgency(row), null)
  const projected = projectPortfolioRowToDate(row, '2026-10-29', REF)
  assert.equal(projected.days_since_last_purchase, 14)
  assert.equal(projected.status, 'retard')
  assert.match(computeVisitUrgency(projected).reasons[0], /14 j sans achat/)
})

test('sales tour urgency ignores credit: it belongs to the recovery tour', () => {
  const [lateWithCredit, creditOnly] = buildClientPortfolio({
    clients: [{ code: 'BOTH', nom: 'Retard et credit' }, { code: 'CRED', nom: 'Credit' }],
    purchaseRows: [
      ...weeklyDays('2026-10-08', 10).map(day => ({ code: 'BOTH', day, ca: 50 })),
      ...weeklyDays('2026-10-15', 10).map(day => ({ code: 'CRED', day, ca: 50 }))
    ],
    creditByCode: new Map([
      ['BOTH', { total_balance: 300, due_amount: 300, days_past_due: 10, due_date: '2026-10-11' }],
      ['CRED', { total_balance: 176, due_amount: 176, days_past_due: 4, due_date: '2026-10-17' }]
    ]),
    referenceDate: REF
  })
  assert.equal(computeVisitUrgency(creditOnly, { includeCredit: false }), null)
  const sales = computeVisitUrgency(lateWithCredit, { includeCredit: false })
  assert.equal(sales.status, 'retard')
  assert.deepEqual(sales.reasons, ['En retard : 13 j sans achat (habituellement tous les 7 j)'])
  assert.equal(computeVisitUrgency(lateWithCredit).status, 'credit_echu')
})
