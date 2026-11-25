import { useState } from 'react'

// Avertissement recouvrement : les BL anterieurs au debut de l'historique COMPLET des
// paiements sont ignores (impossible de savoir s'ils ont ete regles), cf. loadRecoveryProfiles.
// Une ligne discrete, details sur demande ; masquable, il ne revient que si la date change.
const DISMISS_STORAGE_KEY = 'nomadis_recovery_history_notice_dismissed'

function formatIsoDate(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value
}

function readDismissedStart() {
  try {
    return localStorage.getItem(DISMISS_STORAGE_KEY)
  } catch {
    return null
  }
}

export default function RecoveryHistoryNotice({ history, style }) {
  const [dismissedStart, setDismissedStart] = useState(readDismissedStart)
  const [open, setOpen] = useState(false)
  const start = history?.payment_history_start
  if (!start || !(Number(history.excluded_docs) > 0) || dismissedStart === start) return null

  const amount = Number(history.excluded_amount || 0).toLocaleString('fr-FR', { maximumFractionDigits: 0 })
  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_STORAGE_KEY, start)
    } catch {
      // Stockage indisponible : masque pour cette session seulement.
    }
    setDismissedStart(start)
  }
  const linkStyle = { border: 0, background: 'none', padding: 0, color: '#7a4b00', fontWeight: 700, textDecoration: 'underline', cursor: 'pointer', fontSize: 'inherit', minHeight: 0, boxShadow: 'none', borderRadius: 0 }

  return (
    <div
      role="note"
      style={{
        display: 'flex',
        gap: '8px',
        alignItems: 'flex-start',
        padding: '7px 12px',
        marginBottom: '12px',
        borderRadius: '8px',
        border: '1px solid #f5d38a',
        backgroundColor: '#fff8e6',
        color: '#7a4b00',
        fontSize: '12px',
        lineHeight: 1.5,
        ...style
      }}
    >
      <span aria-hidden="true">ℹ️</span>
      <span style={{ flex: 1 }}>
        Dettes calculées sur les documents à partir du <strong>{formatIsoDate(start)}</strong> (début des paiements complets en base).{' '}
        <button type="button" style={linkStyle} aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {open ? 'Masquer le détail' : 'Pourquoi ?'}
        </button>
        {open && (
          <span style={{ display: 'block', marginTop: '4px' }}>
            {Number(history.excluded_docs).toLocaleString('fr-FR')} BL antérieurs ({amount} TND, {Number(history.excluded_clients || 0).toLocaleString('fr-FR')} client(s))
            {' '}sont ignorés : avant cette date, les paiements ne sont pas tous enregistrés, on ne peut donc pas savoir si ces BL ont été réglés.
          </span>
        )}
      </span>
      <button type="button" style={{ ...linkStyle, textDecoration: 'none', fontSize: '15px', lineHeight: 1 }} onClick={dismiss} aria-label="Ne plus afficher ce message" title="Ne plus afficher">
        ×
      </button>
    </div>
  )
}
