// Pictogrammes des cartes chiffres (icone blanche dans un rond de couleur), communs a tous les ecrans.
const ICONS = {
  money: 'M12 2v20M17 6H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6',
  wallet: 'M3 7h18v13H3V7Zm0 0 3-4h12l3 4M16 13.5h2',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 10v-1a6 6 0 0 1 12 0v1M17 11a3 3 0 1 0 0-6M22 21v-1a5 5 0 0 0-4-4.9',
  cart: 'M3 4h2l2.5 11h11L21 8H7M9 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm9 0a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
  pin: 'M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21Zm0-9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  percent: 'M19 5 5 19M7 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm10 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  briefcase: 'M3 8h18v12H3V8Zm6 0V5h6v3M3 13h18',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4',
  trend: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  alert: 'M12 3 3 19h18L12 3Zm0 6v5m0 3v.5',
  calendar: 'M4 5h16v16H4V5Zm0 5h16M8 3v4M16 3v4',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v5l3 2',
  truck: 'M3 6h11v10H3V6Zm11 4h4l3 3v3h-7M7 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm10 0a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  shield: 'M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Zm-4 9 3 3 5-6',
  block: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM5.6 5.6l12.8 12.8',
  wrench: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4 2.6-2.6Z',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-10v6m0-9v.5',
  check: 'M5 12.5l4.5 4.5L19 7',
  plus: 'M12 5v14M5 12h14',
  sparkles: 'M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Zm6.5 12 .7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z'
}

export function KpiIcon({ name }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={ICONS[name]} /></svg>
}

// Rond de couleur a placer en tete d'une carte chiffre (.ins-tile ou .nomadis-stat-card).
export function TileIcon({ name, color }) {
  return <span className="ins-tile-icon" style={{ '--tile-color': color }}><KpiIcon name={name} /></span>
}

// Carte chiffre qui sert aussi de filtre (gravite, statut) : un clic selectionne, la carte active est entouree de sa couleur.
export function FilterTile({ active, icon, color, label, value, note, onClick, compact = false }) {
  return <button type="button" className={'ins-tile ins-filter-tile' + (compact ? ' is-compact' : '')} aria-pressed={active} style={{ '--tile-color': color }} onClick={onClick}>
    <TileIcon name={icon} color={color} />
    <span className="ins-tile-label">{label}</span>
    <strong>{value}</strong>
    {note && <span className="ins-delta">{note}</span>}
  </button>
}
