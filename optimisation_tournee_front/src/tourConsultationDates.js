import { isStrictIsoDate } from './dashboardDateGuard.js'

export function buildConsultationDateParams(filters = {}) {
  const date = String(filters.date || '').trim()
  const dateFrom = String(filters.dateFrom || '').trim()
  const dateTo = String(filters.dateTo || '').trim()
  const useRange = filters.dateMode === 'period' || (!filters.dateMode && (dateFrom || dateTo))
  if (useRange) {
    if (!isStrictIsoDate(dateFrom) || !isStrictIsoDate(dateTo)) {
      throw new Error('Selectionnez une date de debut et une date de fin valides.')
    }
    if (dateTo < dateFrom) throw new Error('La date de fin doit etre superieure ou egale a la date de debut.')
    return { date_from: dateFrom, date_to: dateTo }
  }
  if (date && !isStrictIsoDate(date)) throw new Error('Selectionnez une date valide.')
  return date ? { date } : {}
}
