const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.']

export function fmtTnd(value, digits = 0) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return '—'
  return numeric.toLocaleString('fr-FR', { minimumFractionDigits: digits, maximumFractionDigits: digits }) + ' TND'
}

export function fmtNumber(value, digits = 0) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return '—'
  return numeric.toLocaleString('fr-FR', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function fmtPct(value, digits = 1) {
  const numeric = Number(value)
  if (value == null || !Number.isFinite(numeric)) return '—'
  return numeric.toLocaleString('fr-FR', { maximumFractionDigits: digits }) + ' %'
}

// Abreviation pour les axes : 12 500 -> "12,5k".
export function fmtCompact(value) {
  const numeric = Number(value) || 0
  if (Math.abs(numeric) >= 1000) return (numeric / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + 'k'
  return numeric.toLocaleString('fr-FR', { maximumFractionDigits: 0 })
}

export function fmtDate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '—'
  const [year, month, day] = iso.slice(0, 10).split('-')
  return `${day}/${month}/${year}`
}

export function fmtShortDate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return ''
  const [, month, day] = iso.slice(0, 10).split('-')
  return `${Number(day)} ${MONTHS[Number(month) - 1]}`
}

export function fmtMonth(isoMonth) {
  if (typeof isoMonth !== 'string' || !/^\d{4}-\d{2}/.test(isoMonth)) return ''
  const [year, month] = isoMonth.split('-')
  return `${MONTHS[Number(month) - 1]} ${year.slice(2)}`
}

// Variation relative d'une periode a l'autre ; null si la base est nulle.
export function delta(current, previous) {
  const now = Number(current)
  const before = Number(previous)
  if (!Number.isFinite(now) || !Number.isFinite(before) || before === 0) return null
  return ((now - before) / Math.abs(before)) * 100
}

export function addDays(iso, days) {
  return new Date(Date.parse(iso + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10)
}

export function apiErrorMessage(error, fallback) {
  return error?.response?.data?.message || error?.message || fallback
}

// Ticks "ronds" pour un axe 0..max.
export function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0]
  const raw = max / count
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map(factor => factor * magnitude).find(candidate => candidate >= raw) || raw
  const ticks = []
  for (let value = 0; value <= max + step * 0.001; value += step) ticks.push(value)
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step)
  return ticks
}
