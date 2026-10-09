import { useState } from 'react'
import apiClient from './apiClient'
import { API_URL } from './apiConfig'

export default function SalesReassignment({ block, blocks, draft, disabled, onReassigned }) {
  const [clientId, setClientId] = useState('')
  const [commercial, setCommercial] = useState('')
  const [reason, setReason] = useState('')
  const [state, setState] = useState({ busy: false, error: null })
  const targets = blocks.filter(b => b.date === block.date && b.commercial_code !== block.commercial_code)
  const target = targets.find(b => b.commercial_code === commercial)
  const isFull = b => Number(b.maximum_allowed) > 0 && b.clients.length >= Number(b.maximum_allowed)
  const targetFull = Boolean(target && isFull(target))
  async function submit(event) {
    event.preventDefault()
    if (state.busy || disabled || targetFull) return
    setState({ busy: true, error: null })
    try {
      const { data } = await apiClient.post(`${API_URL}/api/tournees/drafts/${encodeURIComponent(draft.draft_code)}/reassign`, {
        source_slot_id: block.slot_id, client_id: clientId, target_commercial_code: commercial, reason: reason.trim()
      }, { timeout: 40000 })
      onReassigned(data, draft.draft_code)
    } catch (error) {
      setState({ busy: false, error: error.response?.data?.message || error.message })
    }
  }
  if (!draft?.draft_code) return <p>Rouvrir un brouillon sauvegarde pour acceder aux ajustements manuels.</p>
  if (!targets.length) return <p>Ajustement manuel indisponible : aucun autre bloc commercial n'existe le meme jour.</p>
  return <details>
    <summary style={{ cursor: 'pointer', fontWeight: 600, padding: '8px 0' }}>Ajuster l'affectation (facultatif)</summary>
    <form onSubmit={submit} style={{ marginTop: 12 }}>
    <h4>Reaffecter une visite avant validation</h4>
    <p>Transfert vers un autre bloc du meme jour. Les contraintes sont verifiees au moment de sauvegarder.</p>
    {targets.every(isFull) ? <p role="status">Les autres blocs de ce jour ont atteint leur capacite maximale. Un transfert simple n'est pas possible dans ce plan.</p> : null}
    <fieldset disabled={disabled || state.busy} style={{ border: 0, padding: 0, display: 'grid', gap: 10 }}>
      <label>Client a deplacer
        <select required value={clientId} onChange={e => setClientId(e.target.value)} style={{ display: 'block', width: '100%', padding: 8 }}>
          <option value="">Choisir un client</option>
          {block.clients.map(c => <option key={c.client_id} value={c.client_id}>{c.client_code} — {c.client_name || c.nom}</option>)}
        </select>
      </label>
      <label>Commercial destinataire
        <select required value={commercial} onChange={e => setCommercial(e.target.value)} style={{ display: 'block', width: '100%', padding: 8 }}>
          <option value="">Choisir un commercial</option>
          {targets.map(b => <option key={b.slot_id} value={b.commercial_code} disabled={isFull(b)}>{b.commercial_label || b.commercial_code} — {b.clients.length} visites{isFull(b) ? ' (complet)' : ''}</option>)}
        </select>
      </label>
      {target ? <p>Charge apres transfert : depart {block.clients.length - 1} ; destination {target.clients.length + 1} / {target.maximum_allowed || 'limite non renseignee'}.</p> : null}
      <label>Motif du changement
        <textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} style={{ display: 'block', width: '100%' }} />
      </label>
      <button type="submit" className="sales-coverage-submit" disabled={!clientId || !commercial || !reason.trim() || targetFull}>{state.busy ? 'Verification et sauvegarde...' : 'Reaffecter et sauvegarder le brouillon'}</button>
    </fieldset>
    {state.error ? <p role="alert">{state.error}</p> : null}
    </form>
  </details>
}
