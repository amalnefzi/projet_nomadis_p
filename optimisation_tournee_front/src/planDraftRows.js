export function savedPlanRows(snapshot = {}) {
  if (Array.isArray(snapshot.tournees)) return snapshot.tournees
  return (snapshot.blocks || snapshot.plan?.blocks || []).flatMap(block => (block.clients || block.stops || []).map(client => ({
    ...client,
    planned_date: block.date || block.planned_date,
    commercial_code: block.commercial_code || client.commercial_code
  })))
}

export function draftRowModel(row, index) {
  const amount = row.expected_collection_today ?? row.expected_collection_amount ?? row.collecte_prevue ?? row.predicted_ca ?? row.chiffre_brut
  return {
    rank: row.rang ?? index + 1,
    client: row.client_code || row.nbr_client || row.code || '',
    name: row.client_name || row.nom || row.name || '',
    date: row.planned_date || row.date_jour || row.assigned_date || '',
    commercial: row.commercial_code || '',
    amount: amount == null ? null : Number(amount),
    quantity: row.recommended_quantity ?? row.qte_reco ?? null
  }
}
