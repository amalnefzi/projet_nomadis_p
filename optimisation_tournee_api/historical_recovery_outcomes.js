async function loadHistoricalRecoveryOutcomes(query, clientCodes, reference) {
  const placeholders = clientCodes.map(() => '?').join(', ')
  // Latest immutable event KNOWN by the end of the requested day, per visit.
  // Today's mutable outcome and reconciled_at must not rewrite that history.
  const rows = await query(`SELECT l.id, l.tournee_code, l.client_code, l.snapshot_json, l.recorded_at
    FROM recovery_visit_outcome_log l
    WHERE l.client_code IN (${placeholders})
      AND l.recorded_at < DATE_ADD(?, INTERVAL 1 DAY)
      AND NOT EXISTS (
        SELECT 1 FROM recovery_visit_outcome_log newer
        WHERE newer.tournee_code = l.tournee_code AND newer.client_code = l.client_code
          AND newer.recorded_at < DATE_ADD(?, INTERVAL 1 DAY)
          AND (newer.recorded_at > l.recorded_at OR (newer.recorded_at = l.recorded_at AND newer.id > l.id))
      )
    ORDER BY l.recorded_at ASC, l.id ASC`, [...clientCodes, reference, reference])
  return rows.map(row => {
    const snapshot = typeof row.snapshot_json === 'string' ? JSON.parse(row.snapshot_json) : row.snapshot_json
    if (!snapshot?.record || !snapshot?.effect) throw new Error('Instantane historique de recouvrement incomplet.')
    return {
      ...snapshot.record, ...snapshot.effect,
      id: row.id, tournee_code: row.tournee_code, client_code: row.client_code,
      active_in_recovery: snapshot.effect.active_in_recovery ? 1 : 0,
      reconciled_at: null, updated_at: row.recorded_at
    }
  })
}

module.exports = { loadHistoricalRecoveryOutcomes }
