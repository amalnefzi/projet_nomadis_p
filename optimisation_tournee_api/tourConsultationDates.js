const { isStrictIsoDate } = require('./dashboardDateGuard')

function normalizeConsultationDates({ date, dateFrom, dateTo } = {}) {
  const values = [date, dateFrom, dateTo].map(value => String(value || '').trim())
  const [exact, from, to] = values
  const invalidDate = values.some(value => value && !isStrictIsoDate(value))
  let message = invalidDate ? 'Selectionnez une date valide.' : null
  if (from || to) {
    if (!from || !to) message = 'Selectionnez une date de debut et une date de fin valides.'
    else if (to < from) message = 'La date de fin doit etre superieure ou egale a la date de debut.'
    else if (exact) message = 'Choisissez une date precise ou une periode.'
  }
  if (message) {
    const error = new Error(message)
    error.statusCode = 400
    throw error
  }
  return { date: exact || null, dateFrom: from || null, dateTo: to || null }
}

module.exports = { normalizeConsultationDates }
