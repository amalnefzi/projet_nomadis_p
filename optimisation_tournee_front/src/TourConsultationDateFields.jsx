export default function TourConsultationDateFields({ filters, onChange, styles }) {
  return <>
    <label style={styles.field}>
      <span>Recherche par</span>
      <select style={styles.input} value={filters.dateMode || 'date'} onChange={event => onChange('dateMode', event.target.value)}>
        <option value="date">Date precise</option>
        <option value="period">Periode</option>
      </select>
    </label>
    {filters.dateMode === 'period' ? <>
      <label style={styles.field}>
        <span>Date de debut</span>
        <input style={styles.input} type="date" value={filters.dateFrom || ''} onChange={event => onChange('dateFrom', event.target.value)} />
      </label>
      <label style={styles.field}>
        <span>Date de fin</span>
        <input style={styles.input} type="date" min={filters.dateFrom || undefined} value={filters.dateTo || ''} onChange={event => onChange('dateTo', event.target.value)} />
      </label>
    </> : <label style={styles.field}>
      <span>Date (optionnelle)</span>
      <input style={styles.input} type="date" value={filters.date} onChange={event => onChange('date', event.target.value)} />
    </label>}
  </>
}
