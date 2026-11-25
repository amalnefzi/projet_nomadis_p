import { useCallback, useEffect, useRef, useState } from 'react'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'
import './Insights.css'

const POLL_MS = 2 * 60 * 1000
const TYPE_META = {
  nouveau_client: { icon: '+', color: '#4c44e6', label: 'Nouveau client' },
  client_retard: { icon: '⏱', color: '#c27c0e', label: 'Retard' },
  client_perdu: { icon: '×', color: '#4a4d63', label: 'Client perdu' },
  credit_echu: { icon: '!', color: '#c6352d', label: 'Crédit échu' },
  credit_nouveau: { icon: 'C', color: '#b45309', label: 'Vente à crédit' }
}

function formatEventDate(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  return match ? `${match[3]}/${match[2]}/${match[1]}` : ''
}

// Cloche de la barre du haut : alertes calculees par le serveur depuis la base (nouveau
// client, retard sur le rythme d'achat, credit). Un clic ouvre la fiche du client.
// quality : resume du controle des donnees, epingle en tete quand il reste des erreurs a corriger.
export default function NotificationBell({ onOpenClient, quality = null, onOpenQuality }) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState({ unread: 0, items: [], error: null })
  const rootRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const response = await apiClient.get(`${API_URL}/api/insights/notifications`, { params: { limit: 40 }, timeout: 60000 })
      setState({ unread: Number(response.data?.unread_count) || 0, items: response.data?.items || [], error: null })
    } catch (error) {
      setState(current => ({ ...current, error: error?.response?.data?.message || 'Notifications indisponibles.' }))
    }
  }, [])

  useEffect(() => {
    const first = setTimeout(load, 0)
    const id = setInterval(load, POLL_MS)
    return () => { clearTimeout(first); clearInterval(id) }
  }, [load])

  useEffect(() => {
    if (!open) return undefined
    const close = event => { if (!rootRef.current?.contains(event.target)) setOpen(false) }
    const escape = event => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape) }
  }, [open])

  const markRead = async body => {
    try {
      await apiClient.post(`${API_URL}/api/insights/notifications/read`, body, { timeout: 20000 })
    } catch {
      // Echec silencieux : la notification restera simplement non lue.
    }
    load()
  }

  const openItem = item => {
    setOpen(false)
    if (!item.is_read) {
      setState(current => ({
        ...current,
        unread: Math.max(0, current.unread - 1),
        items: current.items.map(entry => (entry.id === item.id ? { ...entry, is_read: true } : entry))
      }))
      markRead({ ids: [item.id] })
    }
    onOpenClient?.(item.client_code)
  }

  return <div className="ins-bell" ref={rootRef}>
    <button type="button" className="ins-bell-button" aria-haspopup="true" aria-expanded={open}
      aria-label={state.unread ? `Notifications : ${state.unread} non lues` : 'Notifications'} onClick={() => setOpen(value => !value)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 1 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9Zm4 11a2 2 0 0 0 4 0" /></svg>
      {state.unread > 0 && <span className="ins-bell-count">{state.unread > 99 ? '99+' : state.unread}</span>}
    </button>
    {open && <div className="ins-bell-panel" role="dialog" aria-label="Notifications">
      <div className="ins-bell-head">
        <strong>Notifications{state.unread ? ` · ${state.unread} non lues` : ''}</strong>
        {state.unread > 0 && <button type="button" onClick={() => { setState(current => ({ ...current, unread: 0, items: current.items.map(item => ({ ...item, is_read: true })) })); markRead({ all: true }) }}>Tout marquer comme lu</button>}
      </div>
      {quality && (quality.critical > 0 || quality.warning > 0) && <div className="ins-bell-quality">
        <button type="button" className="ins-bell-item" onClick={() => { setOpen(false); onOpenQuality?.() }}>
          <span className="ins-bell-icon" style={{ background: '#c6352d' }} aria-hidden="true">⚠</span>
          <span>
            <span className="ins-bell-title">Données : erreurs de saisie à corriger</span>
            <span className="ins-bell-message">{[quality.critical > 0 && `${quality.critical} bloquante${quality.critical > 1 ? 's' : ''}`, quality.warning > 0 && `${quality.warning} à corriger`].filter(Boolean).join(' · ')}</span>
            <span className="ins-bell-date">Contrôle des données</span>
          </span>
        </button>
      </div>}
      {state.error && !state.items.length && <div className="ins-bell-empty">{state.error}</div>}
      {!state.error && !state.items.length && <div className="ins-bell-empty">Aucune notification pour le moment.</div>}
      <ul className="ins-bell-list">
        {state.items.map(item => {
          const meta = TYPE_META[item.type] || { icon: '•', color: '#7b8092', label: '' }
          return <li key={item.id}>
            <button type="button" className={'ins-bell-item' + (item.is_read ? '' : ' is-unread')} onClick={() => openItem(item)}>
              <span className="ins-bell-icon" style={{ background: meta.color }} aria-hidden="true">{meta.icon}</span>
              <span>
                <span className="ins-bell-title">{item.title}</span>
                <span className="ins-bell-message">{item.message}</span>
                <span className="ins-bell-date">{meta.label}{item.event_date ? ` · ${formatEventDate(item.event_date)}` : ''}</span>
              </span>
            </button>
          </li>
        })}
      </ul>
    </div>}
  </div>
}
