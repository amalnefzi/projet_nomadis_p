function paginationOptions(query = {}) {
  const parse = (value, fallback, max) => {
    if (value == null || value === '') return fallback
    if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > max) {
      const error = new Error('Parametres de pagination invalides.')
      error.statusCode = 400
      throw error
    }
    return Number(value)
  }
  const page = parse(query.page, 1, 1000000)
  const pageSize = parse(query.page_size, 50, 200)
  return { page, pageSize, offset: (page - 1) * pageSize }
}

function compareTours(left, right) {
  return String(right.date || '').localeCompare(String(left.date || '')) ||
    String(left.commercial_code || '').localeCompare(String(right.commercial_code || '')) ||
    String(left.tournee_code || '').localeCompare(String(right.tournee_code || '')) ||
    String(left.source_engine || '').localeCompare(String(right.source_engine || ''))
}

// Fetch a sufficient prefix from EACH source before merging. Applying the global
// offset separately to both sources would silently skip tours at page boundaries.
async function listTourPage(sources, filters, query = {}) {
  const { page, pageSize, offset } = paginationOptions(query)
  const batches = await Promise.all(sources.map(source => source({
    ...filters, pageLimit: offset + pageSize + 1, pageOffset: 0
  })))
  const merged = batches.flat().sort(compareTours)
  return {
    tours: merged.slice(offset, offset + pageSize),
    pagination: { page, page_size: pageSize, has_more: merged.length > offset + pageSize }
  }
}

module.exports = { paginationOptions, compareTours, listTourPage }
