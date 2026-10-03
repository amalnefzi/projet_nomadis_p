const PAST_PLAN_MESSAGE = 'Une nouvelle tournee doit etre planifiee aujourd hui ou dans le futur. Pour une date passee, consultez les tournees validees.'
const BUSINESS_TIME_ZONE = 'Africa/Tunis'

function businessTodayIso(today = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(today)
  const value = type => parts.find(part => part.type === type).value
  return `${value('year')}-${value('month')}-${value('day')}`
}

function isStrictIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function getPlanDateError({ datePrecise, dateDebut, dateFin, today = new Date() } = {}) {
  if (dateDebut || dateFin) {
    if (!isStrictIsoDate(dateDebut) || !isStrictIsoDate(dateFin)) {
      return 'Selectionnez une date de debut et une date de fin valides.'
    }
    if (dateFin < dateDebut) return 'La date de fin doit etre superieure ou egale a la date de debut.'
  } else if (!isStrictIsoDate(datePrecise)) {
    return 'Selectionnez une date valide.'
  }
  return (dateDebut || datePrecise) < businessTodayIso(today) ? PAST_PLAN_MESSAGE : null
}

// Alias conserves pour les appelants existants ; la regle couvre vente ET recouvrement.
function shouldRejectPastSalesPlanRequest(options = {}) {
  const referenceDate = options.dateDebut || options.datePrecise
  return isStrictIsoDate(referenceDate) && referenceDate < businessTodayIso(options.today)
}

function getPastSalesPlanMessage() {
  return PAST_PLAN_MESSAGE
}

module.exports = { businessTodayIso, isStrictIsoDate, getPlanDateError, shouldRejectPastSalesPlanRequest, getPastSalesPlanMessage }
