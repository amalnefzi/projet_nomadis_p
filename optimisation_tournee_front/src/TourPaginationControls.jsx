export default function TourPaginationControls({ pagination, loading, onPage }) {
  return <nav aria-label="Pages des plans" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
    <button type="button" disabled={loading || pagination.page <= 1} onClick={() => onPage(pagination.page - 1)}>Precedent</button>
    <span>Page {pagination.page}</span>
    <button type="button" disabled={loading || !pagination.has_more} onClick={() => onPage(pagination.page + 1)}>Suivant</button>
  </nav>
}
