// Freeze the full debt separately from the amount expected from today's visit.
export function recoveryFinancialStop(row = {}) {
  return {
    recovery_total_balance: row.total_credit_balance ?? row.encours_total ?? null,
    recovery_due_amount: row.due_credit_balance ?? row.encours_credit ?? null,
    recovery_expected_collection_today: row.expected_collection_today ?? row.collecte_prevue ?? null
  }
}
