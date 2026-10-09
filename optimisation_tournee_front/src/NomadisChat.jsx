import { useEffect, useRef, useState } from 'react'
import apiClient from './apiClient'
import { prepareChatTurn } from './nomadisChatConversation.js'
import './NomadisChat.css'

function chatErrorMessage(error) {
  if (error.response?.status === 404) return 'Le serveur Node utilise une ancienne version. Redémarrez node server.js depuis le dossier actuel du projet.'
  return error.response?.data?.message || 'Impossible de joindre le serveur du projet. Vérifiez que Node est démarré.'
}

export default function NomadisChat() {
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [pending, setPending] = useState('')
  const [editingIndex, setEditingIndex] = useState(null)
  const [stoppedIndex, setStoppedIndex] = useState(null)
  const [language, setLanguage] = useState('auto')
  const [error, setError] = useState('')
  const [service, setService] = useState(null)
  const scrollEnd = useRef(null)
  const inputRef = useRef(null)
  const controller = useRef(null)
  const cancellation = useRef(Promise.resolve())
  useEffect(() => () => {
    const current = controller.current
    if (!current) return
    controller.current = null
    current.abort.abort()
    void apiClient.post('/api/chat/cancel', { request_id: current.id }, { timeout: 8000 }).catch(() => {})
  }, [])
  useEffect(() => {
    if (!open) return
    const abort = new AbortController()
    apiClient.get('/api/chat/status', { signal: abort.signal, timeout: 10000 })
      .then(({ data }) => setService(data))
      .catch(error => {
        if (!abort.signal.aborted) setService({ ready: false, message: chatErrorMessage(error) })
      })
    inputRef.current?.focus()
    return () => abort.abort()
  }, [open])
  useEffect(() => { scrollEnd.current?.scrollIntoView({ block: 'nearest' }) }, [messages, pending, open])

  function stopGeneration() {
    const current = controller.current
    if (!current) return
    controller.current = null
    current.abort.abort()
    setPending('')
    setStoppedIndex(current.index)
    setInput(value => value || current.question)
    setEditingIndex(current.index)
    cancellation.current = Promise.allSettled([cancellation.current,
      apiClient.post('/api/chat/cancel', { request_id: current.id }, { timeout: 8000 })])
  }

  function editMessage(index) {
    stopGeneration()
    setEditingIndex(index)
    setInput(messages[index].content)
    setError('')
    inputRef.current?.focus()
  }

  async function send(event) {
    event.preventDefault()
    const question = input.trim()
    if (!question || controller.current) return
    const turn = prepareChatTurn(messages, question, editingIndex)
    setPending(question)
    setMessages(turn.history)
    setStoppedIndex(null)
    setEditingIndex(null)
    setInput('')
    setError('')
    const abort = new AbortController()
    const job = { abort, id: crypto.randomUUID(), question, index: turn.history.length - 1 }
    controller.current = job
    try {
      await cancellation.current
      if (controller.current !== job || abort.signal.aborted) return
      const { data } = await apiClient.post('/api/chat', {
        messages: turn.requestMessages, language, request_id: job.id
      }, { timeout: service?.request_timeout_ms || 515000, signal: abort.signal })
      if (abort.signal.aborted || controller.current !== job) return
      setMessages(current => [...current,
        { role: 'assistant', content: data.reply, sources: data.sources, partial: data.partial }])
      if (data.model) setService(current => ({ ...current, ready: true, model: data.model }))
    } catch (error) {
      if (!abort.signal.aborted && controller.current === job) {
        setError(chatErrorMessage(error))
        setInput(value => value || question)
        setEditingIndex(job.index)
      }
    } finally {
      if (controller.current === job) { controller.current = null; setPending('') }
    }
  }
  return <div className="nomadis-chat">
    {open && <section id="nomadis-chat-panel" className="nomadis-chat-panel" aria-label="Assistant Nomadis">
      <header className="nomadis-chat-header">
        <div><strong>Assistant Nomadis</strong><small>{service?.ready ? `Local · ${service.model}` : 'Assistant local'}</small></div>
        <button type="button" onClick={() => setOpen(false)} aria-label="Fermer l’assistant">×</button>
      </header>
      <div className="nomadis-chat-toolbar">
        <label>Langue <select value={language} onChange={event => setLanguage(event.target.value)} disabled={Boolean(pending)}>
          <option value="auto">Auto</option><option value="tn">Tounsi</option><option value="fr">Français</option><option value="en">English</option>
        </select></label>
        <button type="button" onClick={() => { stopGeneration(); setMessages([]); setError(''); setInput(''); setEditingIndex(null); setStoppedIndex(null) }}>Nouvelle discussion</button>
      </div>
      <div className="nomadis-chat-messages" role="log" aria-live="polite" aria-busy={Boolean(pending)}>
        {!messages.length && <div className="nomadis-chat-intro">
          <p>Comparez vos ventes, identifiez les clients en baisse et analysez vos tournées avec les données Nomadis.</p><p>Es2el bel tounsi, en français ou in English.</p>
          {['Analyse les ventes des 7 derniers jours', '3lech ventes na9sou ?', 'Which clients should I visit?'].map(question =>
            <button key={question} type="button" disabled={Boolean(pending)} onClick={() => { setInput(question); inputRef.current?.focus() }}>{question}</button>)}
        </div>}
        {messages.map((message, index) => <article key={index} className={`nomadis-chat-message ${message.role}`}>
          <small>{message.role === 'user' ? 'Vous' : 'Nomadis'}</small><p dir="auto">{message.content}</p>
          {message.role === 'user' && <button type="button" className="nomadis-chat-edit" onClick={() => editMessage(index)}>Modifier</button>}
          {stoppedIndex === index && <small>Génération arrêtée.</small>}
          {message.sources?.length > 0 && <small>Sources : {message.sources.map(source => source.label).join(' · ')}</small>}
          {message.partial && <small>Données partielles : précisez la question pour obtenir davantage de détails.</small>}
        </article>)}
        {pending && <p>Nomadis prépare sa réponse…</p>}
        <div ref={scrollEnd} />
      </div>
      {service && !service.ready && <p className="nomadis-chat-notice">{service.message}</p>}
      {error && <p className="nomadis-chat-error" role="alert">{error}</p>}
      {editingIndex !== null && <p className="nomadis-chat-notice">Modification du message. L’envoi remplacera les réponses suivantes.</p>}
      <form onSubmit={send} className="nomadis-chat-form">
        <textarea aria-label="Votre question" ref={inputRef} value={input} maxLength={4000} rows={2} dir="auto"
          placeholder="Votre question / Es2el / Ask…" onChange={event => setInput(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form.requestSubmit() } }} />
        {pending ? <button type="button" className="nomadis-chat-stop" onClick={stopGeneration}>Arrêter</button> :
          <button type="submit" disabled={!input.trim()}>{editingIndex !== null ? 'Renvoyer' : 'Envoyer'}</button>}
      </form>
    </section>}
    <button type="button" className="nomadis-chat-toggle" aria-expanded={open} aria-controls="nomadis-chat-panel"
      onClick={() => setOpen(value => !value)}>{open ? 'Fermer' : 'Assistant Nomadis'}</button>
  </div>
}
