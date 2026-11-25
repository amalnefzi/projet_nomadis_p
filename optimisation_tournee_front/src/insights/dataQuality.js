import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import apiClient from '../apiClient'
import { API_URL } from '../apiConfig'

const POLL_MS = 5 * 60 * 1000

export const SEVERITY_META = {
  critical: { label: 'Bloquant', tone: 'critical', icon: '!' },
  warning: { label: 'À corriger', tone: 'warning', icon: '▲' },
  info: { label: 'Information', tone: 'muted', icon: 'i' }
}

// Partage la verification "avant de generer un plan" entre le tableau de bord et les planificateurs.
export const DataQualityContext = createContext(null)

// Sans fournisseur (tests, ecran isole), on laisse toujours generer.
export function useDataQualityGuard() {
  const context = useContext(DataQualityContext)
  return context?.confirmBeforeGenerate || (async () => true)
}

export function fetchDataQuality(params = {}) {
  return apiClient.get(`${API_URL}/api/insights/data-quality`, { params, timeout: 60000 }).then(response => response.data)
}

// Resume pour la cloche et l'alerte de connexion, rafraichi toutes les 5 minutes.
export function useDataQualitySummary(enabled) {
  const [summary, setSummary] = useState(null)
  useEffect(() => {
    if (!enabled) return undefined
    let cancelled = false
    const load = () => fetchDataQuality()
      .then(data => { if (!cancelled) setSummary({ ...data.summary, checks: (data.checks || []).filter(check => check.count > 0 && check.severity !== 'info') }) })
      .catch(() => {})
    const first = setTimeout(load, 0)
    const id = setInterval(load, POLL_MS)
    return () => { cancelled = true; clearTimeout(first); clearInterval(id) }
  }, [enabled])
  return summary
}

// Avant une generation : demande au serveur les anomalies qui touchent ce plan. S'il y en a,
// ouvre la fenetre d'avertissement et attend le choix ; sinon (ou si la verification echoue)
// la generation continue sans rien demander.
export function useDataQualityGateState() {
  const [dialog, setDialog] = useState(null)
  const resolverRef = useRef(null)

  const confirmBeforeGenerate = useCallback(async ({ mode, commercials = [] }) => {
    let checks = []
    try {
      const response = await apiClient.get(`${API_URL}/api/insights/data-quality/precheck`, {
        params: { mode, commercials: commercials.map(code => String(code || '').trim()).filter(Boolean).join(',') },
        timeout: 20000
      })
      checks = response.data?.checks || []
    } catch {
      return true
    }
    if (!checks.length) return true
    resolverRef.current?.(false)
    return new Promise(resolve => {
      resolverRef.current = resolve
      setDialog({ mode, checks })
    })
  }, [])

  const close = useCallback(result => {
    resolverRef.current?.(result)
    resolverRef.current = null
    setDialog(null)
  }, [])

  return { dialog, confirmBeforeGenerate, close }
}
