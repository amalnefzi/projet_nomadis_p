import SavedPlansPanel from './SavedPlansPanel.jsx'
import { useState, useEffect, useMemo, useCallback } from 'react'
import apiClient from './apiClient'
import './App.css'
import CoveragePlanner from './CoveragePlanner'
import SalesCoveragePlanner from './SalesCoveragePlanner'
import DashboardSalesValidatedToursPanel from './DashboardSalesValidatedToursPanel'
import CoverageValidatedToursPanel from './CoverageValidatedToursPanel'
import V2ValidationLab from './V2ValidationLab'
import {
  getPastSalesPlanMessage,
  businessTodayIso
} from './dashboardDateGuard.js'
import {
  executeDashboardPlanSearchGuard
} from './dashboardPlanSearchGuard.js'
import {
  getDashboardCommercialValidationMessage,
  getDashboardValidationDisabledReason
} from './dashboardValidationGuard.js'
import { getSalesPlanApiErrorMessage } from './salesPlanApiError.js'
import { formatCommercialZone } from './salesCoverageDetails.js'
import { API_URL } from './apiConfig'
import TourRouteMap from './TourRouteMap'
import useOptimizedTourRoute from './useOptimizedTourRoute'
import { buildPlannerModules } from './validationLabConfig'
import {
  buildGoogleMapsUrl,
  formatDistanceMeters,
  formatDurationSeconds
} from './tourRouteUtils'
import { filterVisibleDashboardRows } from './dashboardRows.js'
import { useAuth } from './useAuth.js'
import { recoveryFinancialStop } from './recoveryFinancialStop.js'
import Login from './Login.jsx'
import NomadisChat from './NomadisChat.jsx'
import ModelPerformance from './ModelPerformance.jsx'
import AppShell from './AppShell.jsx'
import KpiDashboard from './insights/KpiDashboard.jsx'
import LiveTracking from './insights/LiveTracking.jsx'
import ClientProfile from './insights/ClientProfile.jsx'
import ClientPortfolio from './insights/ClientPortfolio.jsx'
import StockProducts from './insights/StockProducts.jsx'
import NotificationBell from './insights/NotificationBell.jsx'
import DataQuality from './insights/DataQuality.jsx'
import { DataQualityGateDialog } from './insights/DataQualityDialogs.jsx'
import { DataQualityContext, useDataQualityGateState, useDataQualitySummary } from './insights/dataQuality.js'
import RecoveryHistoryNotice from './RecoveryHistoryNotice.jsx'
import { KpiIcon, TileIcon } from './insights/KpiIcon.jsx'

// Raisons de la presence d'un client dans la tournee du jour (urgence du portefeuille et/ou
// prediction IA), une puce par raison.
const VISIT_REASON_TONES = {
  credit_echu: { color: '#a3201a', background: '#fdecec', border: '#f5c2bf' },
  retard: { color: '#8a5300', background: '#fff5e0', border: '#f5d38a' },
  nouveau: { color: '#3f38d0', background: '#ececfb', border: '#cfcdf6' }
}
function VisitReasons({ reasons, status }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '5px' }}>
      {reasons.map((reason, index) => {
        const fromIa = reason.endsWith('(IA)')
        const tone = fromIa ? { color: '#475467', background: '#f2f4f7', border: '#e4e7ec' } : (VISIT_REASON_TONES[status] || VISIT_REASON_TONES.retard)
        return (
          <span key={index} style={{ padding: '1px 7px', borderRadius: '999px', fontSize: '10.5px', fontWeight: 600, lineHeight: 1.6, color: tone.color, background: tone.background, border: `1px solid ${tone.border}` }}>
            {reason}
          </span>
        )
      })}
    </div>
  )
}

const INSIGHTS_MODULES = [
  { id: 'insights_portfolio', label: 'Portefeuille clients' },
  { id: 'insights_stock', label: 'Stock & produits' },
  { id: 'insights_quality', label: 'Contrôle des données' },
  { id: 'insights_kpi', label: 'Indicateurs' },
  { id: 'insights_live', label: 'Suivi en direct' },
  { id: 'insights_client', label: 'Fiche client' }
]

// Premiere page : choix du type de tournee en grandes cartes, puis etapes de preparation.
const DASHBOARD_MODES = [
  { value: 'vente', title: 'Tournée de vente', text: 'Clients classés par priorité et chance d’achat (IA)', color: '#2563eb' },
  { value: 'recouvrement', title: 'Tournée de recouvrement', text: 'Clients classés par priorité de recouvrement', color: '#16a34a' }
]
const DASHBOARD_STEPS = ['Filtres', 'Analyse IA', 'Ajustement et validation']

const JOURS_TO_INDEX = {
  Dimanche: 0,
  Lundi: 1,
  Mardi: 2,
  Mercredi: 3,
  Jeudi: 4,
  Vendredi: 5,
  Samedi: 6
}

function toISODate(d) {
  const dt = d instanceof Date ? new Date(d) : parseISODateLocal(d)
  dt.setHours(0, 0, 0, 0)
  return formatLocalISODate(dt)
}

function formatLocalISODate(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function parseISODateLocal(value) {
  if (!value) {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    return today
  }

  const [year, month, day] = String(value).split('-').map(Number)
  const parsed = new Date(year, (month || 1) - 1, day || 1)
  parsed.setHours(0, 0, 0, 0)
  return parsed
}

function startOfWeekMonday(isoDate) {
  const d = parseISODateLocal(isoDate)
  d.setHours(0, 0, 0, 0)
  const day = d.getDay()
  const diff = day === 0 ? -6 : 1 - day
  d.setDate(d.getDate() + diff)
  return d
}

function resolveEffectiveDate(datePrecise, jourSemaine) {
  if (datePrecise) return datePrecise
  if (!jourSemaine) return businessTodayIso()

  const targetDay = JOURS_TO_INDEX[jourSemaine]
  if (targetDay == null) return businessTodayIso()

  const d = parseISODateLocal(businessTodayIso())
  const currentDay = d.getDay()
  const diff = (targetDay - currentDay + 7) % 7
  d.setDate(d.getDate() + diff)
  return formatLocalISODate(d)
}

function buildQuantitySplit(totalQuantity) {
  const qte = Math.max(0, Number(totalQuantity || 0))
  let agro = Math.floor(qte * 0.45)
  let chips = Math.floor(qte * 0.35)
  let bur = Math.floor(qte * 0.20)
  const diff = Math.round(qte - (agro + chips + bur))
  if (diff > 0) agro += diff
  return { agro, chips, bur }
}

function getClientSelectionKey(row) {
  return String(
    row?.client_id ??
    row?.canonical_client_key ??
    row?.nbr_client ??
    ''
  ).trim()
}

function App() {
  const auth = useAuth()
  const [selectedModule, setActiveModule] = useState('dashboard')
  const activeModule = selectedModule === 'ia_performance' && !auth.isManager ? 'dashboard' : selectedModule
  const [loading, setLoading] = useState(false)
  const [erreur, setErreur] = useState(null)
  const [topClientsInput, setTopClientsInput] = useState('')
  const [targetChiffreInput, setTargetChiffreInput] = useState('')
  const [options, setOptions] = useState({ routes: [], commerciaux: [], defaultRouteByCommercial: {}, produits: [] })
  const [routeAutoAligned, setRouteAutoAligned] = useState(null)
  const [donneesTournee, setDonneesTournee] = useState(null)
  const [editableTournees, setEditableTournees] = useState([])
  const [additionalSuggestions, setAdditionalSuggestions] = useState([])
  const [clickedClient, setClickedClient] = useState(null)
  const [userLocation, setUserLocation] = useState(null)
  const [validationFeedback, setValidationFeedback] = useState(null)
  const [validationLoading, setValidationLoading] = useState(false)
  const [isValidationModalOpen, setIsValidationModalOpen] = useState(false)
  const [dashboardVenteView, setDashboardVenteView] = useState('plan')
  const [dashboardRecouvrementView, setDashboardRecouvrementView] = useState('plan')
  const [dashboardVenteFocusTourCode, setDashboardVenteFocusTourCode] = useState(null)
  const [manualOrderLocked, setManualOrderLocked] = useState(false)
  const joursSemaine = useMemo(
    () => ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'],
    []
  )
  const plannerModules = useMemo(() => {
    const modules = [...buildPlannerModules(), ...INSIGHTS_MODULES]
    return auth.isManager ? [...modules, { id: 'ia_performance', label: 'Performance IA' }] : modules
  }, [auth.isManager])
  const [insightsClientCode, setInsightsClientCode] = useState('')
  const openInsightsClient = useCallback(code => {
    setInsightsClientCode(String(code || '').trim())
    setActiveModule('insights_client')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }, [])
  // Controle des donnees : resume (cloche + alerte de connexion) et verification avant generation.
  const dataQualitySummary = useDataQualitySummary(auth.isAuthenticated)
  const dataQualityGate = useDataQualityGateState()
  const { confirmBeforeGenerate } = dataQualityGate
  const dataQualityContext = useMemo(() => ({ confirmBeforeGenerate }), [confirmBeforeGenerate])
  // Les anomalies ne s'affichent plus a l'ouverture : seulement avant la generation d'un plan.
  const openDataQuality = useCallback(() => {
    setActiveModule('insights_quality')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }, [])

  const [filtres, setFiltres] = useState({
    route: '',
    commercial: '',
    date_precise: '',
    actif: 'Oui',
    mode_tournee: 'vente',
    mode_date: 'jour',
    top_clients: '',
    target_chiffre: '',
    jour_semaine: ''
  })

  useEffect(() => {
    // Cet effet ne tourne qu'au montage ([] deps) : sans la garde ci-dessous, il partirait
    // AVANT la connexion (les hooks s'executent meme quand le rendu courant est <Login/>),
    // echouerait en 401 faute de token, et ne se relancerait jamais apres coup -> listes
    // Commercial/Route restent vides pour toujours meme une fois connecte.
    if (!auth.isAuthenticated) {
      return undefined
    }

    let isMounted = true

    apiClient.get(`${API_URL}/api/tournees/options`).then(res => {
      if (!isMounted) return
      const r = Array.isArray(res.data?.routes) ? res.data.routes : []
      const c = Array.isArray(res.data?.commerciaux) ? res.data.commerciaux : []
      const p = Array.isArray(res.data?.produits) ? res.data.produits : []
      // Route reellement rattachee a chaque commercial (route dominante de ses clients
      // actifs) : sert a synchroniser automatiquement le select Route quand on change de
      // commercial, pour ne plus jamais se retrouver avec une combinaison route/commercial
      // incompatible qui renvoie silencieusement 0 client.
      const defaultRouteByCommercial = res.data?.default_route_by_commercial && typeof res.data.default_route_by_commercial === 'object'
        ? res.data.default_route_by_commercial
        : {}
      setOptions({ routes: r, commerciaux: c, defaultRouteByCommercial, produits: p })
      setFiltres(prev => {
        let next = prev
        if (c.length && !prev.commercial) {
          next = { ...next, commercial: c[0]?.value || '' }
        }
        const effectiveCommercial = next.commercial
        const boundRoute = effectiveCommercial ? defaultRouteByCommercial[effectiveCommercial] : null
        if (!prev.route) {
          next = { ...next, route: boundRoute || r[0]?.value || '' }
        }
        return next
      })
    }).catch(error => {
      if (!isMounted) return
      console.error('Erreur chargement options tournees:', error)
      setOptions({ routes: [], commerciaux: [], defaultRouteByCommercial: {}, produits: [] })
      setErreur(error?.response?.data?.error || error?.response?.data?.message || error?.message || 'Erreur chargement options tournees.')
    })

    return () => {
      isMounted = false
    }
  }, [auth.isAuthenticated])

  useEffect(() => {
    if (!navigator.geolocation) return

    navigator.geolocation.getCurrentPosition(
      position => {
        setUserLocation({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          nom: 'Position actuelle',
          adresse: 'Depart actuel'
        })
      },
      () => {
        setUserLocation(null)
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 300000 }
    )
  }, [])

  const handleChangeFiltre = (champ, valeur) => setFiltres(prev => {
    if (champ !== 'commercial') return { ...prev, [champ]: valeur }
    // Selectionner un commercial re-attache AUTOMATIQUEMENT le select Route a SA route
    // reelle (celle ou il a effectivement des clients actifs), pour eviter de se retrouver
    // avec une combinaison route/commercial incompatible.
    const boundRoute = options.defaultRouteByCommercial?.[valeur]
    setRouteAutoAligned(null)
    return boundRoute ? { ...prev, commercial: valeur, route: boundRoute } : { ...prev, commercial: valeur }
  })

  useEffect(() => {
    setTopClientsInput(filtres.top_clients === '' || filtres.top_clients == null ? '' : String(filtres.top_clients))
  }, [filtres.top_clients])

  const effectiveDatePrecise = useMemo(
    () => resolveEffectiveDate(filtres.date_precise, filtres.jour_semaine),
    [filtres.date_precise, filtres.jour_semaine]
  )

  const periode = useMemo(() => {
    if (filtres.mode_date !== 'semaine') return null
    const monday = startOfWeekMonday(effectiveDatePrecise)
    const saturday = new Date(monday)
    saturday.setDate(monday.getDate() + 5)
    return { date_debut: toISODate(monday), date_fin: toISODate(saturday) }
  }, [effectiveDatePrecise, filtres.mode_date])

  const rechercherTournees = async () => {
    const allowed = await confirmBeforeGenerate({
      mode: filtres.mode_tournee === 'recouvrement' ? 'recouvrement' : 'vente',
      commercials: filtres.commercial ? [filtres.commercial] : []
    })
    if (!allowed) return
    try {
      setLoading(true)
      setErreur(null)
      setValidationFeedback(null)
      const parsedTop = parseInt(topClientsInput, 10)
      const committedTop = Number.isFinite(parsedTop) ? Math.min(200, Math.max(1, parsedTop)) : ''
      const parsedTarget = parseFloat(String(targetChiffreInput || '').replace(',', '.'))
      const committedTarget = Number.isFinite(parsedTarget) && parsedTarget > 0 ? parsedTarget : ''
      if (committedTop !== filtres.top_clients) {
        setFiltres(prev => ({ ...prev, top_clients: committedTop }))
      }
      if (committedTarget !== filtres.target_chiffre) {
        setFiltres(prev => ({ ...prev, target_chiffre: committedTarget }))
      }
      setTopClientsInput(committedTop === '' ? '' : String(committedTop))
      setTargetChiffreInput(committedTarget === '' ? '' : String(committedTarget))

      const guardedSearch = await executeDashboardPlanSearchGuard({
        modeTournee: filtres.mode_tournee,
        datePrecise: effectiveDatePrecise,
        dateDebut: periode?.date_debut,
        dateFin: periode?.date_fin,
        previousState: {
          donneesTournee,
          editableTournees,
          additionalSuggestions,
          clickedClient,
          validationFeedback,
          isValidationModalOpen,
          manualOrderLocked
        },
        requestPlan: () => apiClient.get(`${API_URL}/api/tournees/plan`, {
          params: {
            date_precise: effectiveDatePrecise,
            date_debut: periode?.date_debut,
            date_fin: periode?.date_fin,
            commercial: filtres.commercial,
            route: filtres.route,
            actif: filtres.actif,
            mode_tournee: filtres.mode_tournee,
            top_clients: committedTop || undefined,
            target_chiffre: committedTarget || undefined,
            t: Date.now()
          }
        })
      })

      if (guardedSearch.blocked) {
        const nextState = guardedSearch.nextState
        setDonneesTournee(nextState.donneesTournee)
        setEditableTournees(nextState.editableTournees)
        setAdditionalSuggestions(nextState.additionalSuggestions)
        setClickedClient(nextState.clickedClient)
        setValidationFeedback(nextState.validationFeedback)
        setIsValidationModalOpen(nextState.isValidationModalOpen)
        setManualOrderLocked(nextState.manualOrderLocked)
        setErreur(guardedSearch.errorMessage || getPastSalesPlanMessage())
        return
      }

      const res = guardedSearch.response
      setDonneesTournee(res.data)
      setEditableTournees(Array.isArray(res.data?.tournees) ? res.data.tournees : [])
      setAdditionalSuggestions(Array.isArray(res.data?.suggestions_ajout) ? res.data.suggestions_ajout : [])
      setManualOrderLocked(false)
      setClickedClient(null)
      // Des qu'un commercial est choisi, le backend ignore le filtre Route (un commercial
      // peut avoir de vrais clients sur plusieurs routes -> Route ne doit jamais en exclure
      // certains) : tous les clients actifs du commercial sont inclus. On ne signale ce
      // comportement que si la route affichee dans le formulaire n'est pas sa route
      // dominante, pour informer sans donner l'impression d'une erreur.
      if (res.data?.route_filter_dropped) {
        const boundRoute = res.data?.dominant_route || options.defaultRouteByCommercial?.[filtres.commercial] || ''
        if (boundRoute && boundRoute !== filtres.route) {
          setRouteAutoAligned({
            requestedRoute: res.data?.requested_route || filtres.route,
            boundRoute
          })
        } else {
          setRouteAutoAligned(null)
        }
      } else {
        setRouteAutoAligned(null)
      }
    } catch (error) {
      setErreur(getSalesPlanApiErrorMessage(error))
    } finally {
      setLoading(false)
    }
  }

  const tournees = useMemo(() => editableTournees, [editableTournees])
  const chargeTotale = useMemo(() => {
    if (!tournees.length) {
      return donneesTournee?.chargeTotale ?? { agro: 0, chips: 0, bureautique: 0, detailsProduits: [] }
    }

    const detailsProduitsMap = {}
    tournees.forEach(row => {
      ;(row.produits || []).forEach(produit => {
        const nom = String(produit.nom || '').trim()
        if (!nom) return
        detailsProduitsMap[nom] = (detailsProduitsMap[nom] || 0) + Number(produit.quantite || 0)
      })
    })

    return {
      agro: tournees.reduce((sum, row) => sum + Number(row.details?.agro || 0), 0),
      chips: tournees.reduce((sum, row) => sum + Number(row.details?.chips || 0), 0),
      bureautique: tournees.reduce((sum, row) => sum + Number(row.details?.bur || 0), 0),
      detailsProduits: Object.entries(detailsProduitsMap)
        .map(([nom, quantite]) => ({ nom, quantite: Number(quantite.toFixed(1)) }))
        .sort((a, b) => b.quantite - a.quantite)
    }
  }, [donneesTournee, tournees])
  const itineraire = useMemo(() => donneesTournee?.itineraire ?? [], [donneesTournee])
  const modeTournee = donneesTournee?.mode || filtres.mode_tournee || 'vente'
  const isRecouvrementMode = modeTournee === 'recouvrement'

  const depotOrigin = useMemo(() => {
    const rawDepot = donneesTournee?.depot_origin
    if (!rawDepot) return null

    const latitude = Number(rawDepot.latitude)
    const longitude = Number(rawDepot.longitude)
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null

    return {
      ...rawDepot,
      latitude,
      longitude
    }
  }, [donneesTournee])

  const getJourLabel = (idx) => {
    if (filtres.mode_date === 'semaine') return joursSemaine[idx % 7]
    const d = parseISODateLocal(effectiveDatePrecise)
    d.setHours(0, 0, 0, 0)
    const js = d.getDay()
    const map = { 0: 'Dimanche', 1: 'Lundi', 2: 'Mardi', 3: 'Mercredi', 4: 'Jeudi', 5: 'Vendredi', 6: 'Samedi' }
    return map[js] || '-'
  }

  const tourneesAffichees = useMemo(() => {
    const requestedTopClients =
      filtres.top_clients === '' || filtres.top_clients == null
        ? null
        : Number(filtres.top_clients)

    return filterVisibleDashboardRows(tournees, {
      isRecouvrementMode,
      topClients: requestedTopClients
    })
  }, [tournees, filtres.top_clients, isRecouvrementMode])

  const suggestionRows = useMemo(() => {
    const selectedKeys = new Set(tournees.map(row => getClientSelectionKey(row)).filter(Boolean))
    const notAlreadySelected = additionalSuggestions.filter(row => {
      const key = getClientSelectionKey(row)
      return key && !selectedKeys.has(key)
    })
    // Recouvrement : panneau "A reporter" = clients urgents en surplus de capacite ;
    // leur CA predit n'est pas le critere, on les garde tous.
    if (isRecouvrementMode) return notAlreadySelected
    // Vente : le panneau dit "pour augmenter le chiffre d'affaire predit". Un client
    // urgent sans prediction IA (chiffre_brut = 0, score 0) n'ajoute aucun CA : il
    // n'a pas sa place ici. On ne garde que les vrais gains, du meilleur au moindre.
    return notAlreadySelected
      .filter(row => Number(row.chiffre_brut) > 0)
      .sort((a, b) => Number(b.chiffre_brut || 0) - Number(a.chiffre_brut || 0))
  }, [additionalSuggestions, tournees, isRecouvrementMode])

  const routingCandidates = useMemo(() => {
    return tourneesAffichees
      .map((row, idx) => ({
        id: String(row.client_id || row.canonical_client_key || row.nbr_client || ''),
        inputIndex: idx,
        nom: row.nom,
        adresse: row.adresse || 'Adresse non specifiee',
        latitude: Number(row.latitude),
        longitude: Number(row.longitude)
      }))
      .filter(stop => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude))
  }, [tourneesAffichees])

  const routePlan = useOptimizedTourRoute({
    selected: true,
    commercialCode: filtres.commercial,
    date: effectiveDatePrecise,
    stops: routingCandidates,
    origin: depotOrigin || userLocation,
    preserveOrder: manualOrderLocked
  })

  // Recouvrement : total pondere par la probabilite de paiement (collecte_prevue_ponderee),
  // pas le plafond "si le client paie". Vente : CA predit (chiffre_brut).
  const chiffreTotal = tourneesAffichees.reduce(
    (acc, curr) => acc + Number(
      curr.collecte_prevue_ponderee ?? curr.chiffre_brut ?? curr.collecte_prevue ?? parseFloat(curr.chiffre) ?? 0
    ),
    0
  )
  const collectePlafondTotal = tourneesAffichees.reduce(
    (acc, curr) => acc + Number(curr.collecte_prevue ?? curr.chiffre_brut ?? 0),
    0
  )
  const quantiteTotalCamion = chargeTotale.agro + chargeTotale.chips + chargeTotale.bureautique
  const encoursTotalRecouvrement = tourneesAffichees.reduce((acc, curr) => acc + (Number(curr.encours_credit) || 0), 0)
  const montantMoyenRecouvrement = tourneesAffichees.length ? encoursTotalRecouvrement / tourneesAffichees.length : 0
  const recouvrementList = useMemo(
    () => tourneesAffichees
      .map(row => ({
        nom: row.nom,
        collecte: row.collecte_prevue == null ? null : Number(row.collecte_prevue),
        encours: Number(row.encours_credit || 0),
        isDueToday: Number(row.is_due_today || 0)
      }))
      .sort((a, b) => b.encours - a.encours),
    [tourneesAffichees]
  )
  const routeNavigationUrl = useMemo(
    () => buildGoogleMapsUrl(routePlan.origin, routePlan.orderedStops),
    [routePlan.origin, routePlan.orderedStops]
  )
  const selectedRouteLabel = useMemo(
    () => options.routes.find(item => item.value === filtres.route)?.label || (filtres.route ? `Route ${filtres.route}` : 'Route non definie'),
    [options.routes, filtres.route]
  )
  const selectedCommercialLabel = useMemo(
    () => options.commerciaux.find(item => item.value === filtres.commercial)?.label || `Commercial ${filtres.commercial || ''}`,
    [options.commerciaux, filtres.commercial]
  )
  const validationSelectedDate = useMemo(
    () => donneesTournee?.jourSelectionne || effectiveDatePrecise,
    [donneesTournee, effectiveDatePrecise]
  )
  const validationRouteCode = useMemo(
    () => filtres.route || depotOrigin?.route || '',
    [filtres.route, depotOrigin]
  )
  const validationDepotName = useMemo(
    () => depotOrigin?.nom || 'Depot non specifie',
    [depotOrigin]
  )
  const commercialValidationMessage = getDashboardCommercialValidationMessage({
    modeTournee,
    commercialCode: filtres.commercial
  })
  const validationDisabledReason = getDashboardValidationDisabledReason({
    validationLoading,
    stopCount: tourneesAffichees.length,
    modeTournee,
    commercialCode: filtres.commercial
  })

  const buildValidationStops = () => {
    // Deux index (par client_id et par code client) : une correspondance par
    // getClientSelectionKey() seule ratait les predictions (CA/qte/score) quand le stop de
    // l'itineraire ne portait que l'un des deux identifiants.
    const rowsByClientId = new Map()
    const rowsByClientCode = new Map()
    tourneesAffichees.forEach((row, index) => {
      const enrichedRow = { ...row, __index: index }
      const idKey = String(row?.client_id ?? '').trim()
      const codeKey = String(row?.nbr_client ?? '').trim()
      if (idKey) rowsByClientId.set(idKey, enrichedRow)
      if (codeKey) rowsByClientCode.set(codeKey, enrichedRow)
    })
    const findRow = (clientId, clientCode) => (
      (clientId && rowsByClientId.get(clientId)) ||
      (clientCode && rowsByClientCode.get(clientCode)) ||
      null
    )
    const predictedCaOf = (row) => {
      if (row?.chiffre_brut != null) return row.chiffre_brut
      const parsed = parseFloat(row?.chiffre)
      return Number.isFinite(parsed) ? parsed : null
    }

    const routeStops = routePlan.orderedStops.length
      ? routePlan.orderedStops
          .map((stop, index) => {
            const clientId = String(stop.client_id || stop.id || '').trim()
            const clientCode = String(stop.client_code || '').trim()
            const row = findRow(clientId, clientCode)
            if ((!clientId && !clientCode) && !row) return null

            return {
              client_id: clientId || String(row?.client_id || '').trim(),
              client_code: clientCode || String(row?.nbr_client || '').trim(),
              client_name: row?.nom || stop.nom || '',
              adresse: row?.adresse || stop.adresse || '',
              latitude: row?.latitude ?? stop.latitude ?? null,
              longitude: row?.longitude ?? stop.longitude ?? null,
              rang: index + 1,
              predicted_ca: predictedCaOf(row),
              predicted_qte: row?.qte_reco ?? null,
              prob_achat: row?.prob_achat ?? null,
              score_ia: row?.score_ia ?? null,
              predicted_products: row?.produits ?? [],
              ...recoveryFinancialStop(row ?? {})
            }
          })
          .filter(Boolean)
      : tourneesAffichees.map((row, index) => ({
          client_id: String(row.client_id || '').trim(),
          client_code: String(row.nbr_client || '').trim(),
          client_name: row.nom || '',
          adresse: row.adresse || '',
          latitude: row.latitude ?? null,
          longitude: row.longitude ?? null,
          rang: index + 1,
          predicted_ca: predictedCaOf(row),
          predicted_qte: row.qte_reco ?? null,
          prob_achat: row.prob_achat ?? null,
          score_ia: row.score_ia ?? null,
          predicted_products: row.produits ?? [],
          ...recoveryFinancialStop(row)
        }))

    return routeStops.filter(stop => stop.client_id || stop.client_code)
  }

  const updateEditableRow = (rowIndex, updater) => {
    setEditableTournees(current => current.map((row, index) => (
      index === rowIndex ? updater(row) : row
    )))
  }

  const handleQteRecoChange = (rowIndex, rawValue) => {
    const parsedValue = Number.parseFloat(String(rawValue || '').replace(',', '.'))
    const nextQte = Number.isFinite(parsedValue) ? Math.max(0, parsedValue) : 0

    updateEditableRow(rowIndex, row => {
      const previousQte = Math.max(0, Number(row.qte_reco || 0))
      const ratio = previousQte > 0 ? nextQte / previousQte : 0
      const produits = Array.isArray(row.produits)
        ? row.produits.map(produit => ({
            ...produit,
            quantite: Number.isFinite(Number(produit.quantite))
              ? Number((Number(produit.quantite) * ratio).toFixed(1))
              : produit.quantite
          }))
        : row.produits
      const details = buildQuantitySplit(nextQte)

      return {
        ...row,
        qte_reco: nextQte,
        produits,
        details: {
          ...row.details,
          agro: details.agro,
          chips: details.chips,
          bur: details.bur
        }
      }
    })
  }

  const moveEditableRow = (rowIndex, direction) => {
    setEditableTournees(current => {
      const nextRows = [...current]
      const targetIndex = rowIndex + direction
      if (rowIndex < 0 || targetIndex < 0 || rowIndex >= nextRows.length || targetIndex >= nextRows.length) {
        return current
      }

      const [movedRow] = nextRows.splice(rowIndex, 1)
      nextRows.splice(targetIndex, 0, movedRow)
      return nextRows
    })
    setManualOrderLocked(true)
    setClickedClient(null)
  }

  const resetManualRouteOrder = () => {
    setManualOrderLocked(false)
  }

  const handleAddSuggestedClient = (suggestion) => {
    const suggestionKey = getClientSelectionKey(suggestion)
    if (!suggestionKey) return

    const currentTop = Number.parseInt(filtres.top_clients, 10)
    if (Number.isFinite(currentTop) && currentTop > 0 && tourneesAffichees.length >= currentTop) {
      const nextTop = currentTop + 1
      setTopClientsInput(String(nextTop))
      setFiltres(prev => ({ ...prev, top_clients: nextTop }))
    }

    setEditableTournees(current => {
      if (current.some(row => getClientSelectionKey(row) === suggestionKey)) {
        return current
      }

      return [
        ...current,
        {
          ...suggestion,
          details: suggestion?.details ? { ...suggestion.details } : suggestion.details,
          produits: Array.isArray(suggestion?.produits)
            ? suggestion.produits.map(produit => ({ ...produit }))
            : []
        }
      ]
    })

    setAdditionalSuggestions(current => current.filter(row => getClientSelectionKey(row) !== suggestionKey))
  }

  const openValidationModal = () => {
    if (!donneesTournee) {
      const errorMessage = 'Aucun plan de route disponible a valider.'
      setValidationFeedback({ type: 'error', message: errorMessage })
      window.alert(errorMessage)
      return
    }

    if (commercialValidationMessage) {
      setValidationFeedback({ type: 'error', message: commercialValidationMessage })
      return
    }

    const stops = buildValidationStops()
    if (!stops.length) {
      const errorMessage = 'Aucun client exploitable a enregistrer pour cette tournee.'
      setValidationFeedback({ type: 'error', message: errorMessage })
      window.alert(errorMessage)
      return
    }

    setIsValidationModalOpen(true)
  }

  const closeValidationModal = () => {
    if (validationLoading) return
    setIsValidationModalOpen(false)
  }

  const validateRoutePlan = async () => {
    if (!donneesTournee) {
      const errorMessage = 'Aucun plan de route disponible a valider.'
      setValidationFeedback({ type: 'error', message: errorMessage })
      window.alert(errorMessage)
      return
    }

    if (commercialValidationMessage) {
      setValidationFeedback({ type: 'error', message: commercialValidationMessage })
      setIsValidationModalOpen(false)
      return
    }

    const stops = buildValidationStops()
    if (!stops.length) {
      const errorMessage = 'Aucun client exploitable a enregistrer pour cette tournee.'
      setValidationFeedback({ type: 'error', message: errorMessage })
      window.alert(errorMessage)
      return
    }

    setValidationLoading(true)
    setValidationFeedback(null)
    setIsValidationModalOpen(false)

    try {
      const payload = {
        date: validationSelectedDate,
        day_label: getJourLabel(0),
        commercial_code: filtres.commercial,
        commercial_label: selectedCommercialLabel,
        route_code: validationRouteCode,
        depot_code: depotOrigin?.depot_code || '',
        depot_name: validationDepotName,
        mode_tournee: modeTournee,
        prediction_run_code: donneesTournee?.prediction_run_code || null,
        loading_products: isRecouvrementMode ? undefined : chargeTotale.detailsProduits,
        stops
      }

      const response = await apiClient.post(`${API_URL}/api/tournees/plan/validate`, payload, {
        timeout: 20000
      })

      const successMessage = response.data?.message || 'La tournee finale a ete enregistree.'
      setValidationFeedback({ type: 'success', message: successMessage })
      if (modeTournee === 'vente' && response.data?.tournee_code) {
        setDashboardVenteFocusTourCode(response.data.tournee_code)
        window.alert(`${successMessage}\n\nOuvre "Consulter les tournees validees" pour suivre l'execution et saisir le resultat reel de chaque client.`)
      } else if (modeTournee === 'recouvrement' && response.data?.tournee_code) {
        window.alert(`${successMessage}\n\nOuvre "Consulter les tournees validees" pour suivre l'execution et saisir le resultat reel de chaque client.`)
      } else {
        window.alert(successMessage)
      }
    } catch (saveError) {
      const errorMessage = saveError?.response?.data?.error || saveError?.response?.data?.message || saveError?.message || "Impossible d'enregistrer la tournee finale."
      setValidationFeedback({ type: 'error', message: errorMessage })
      window.alert(errorMessage)
    } finally {
      setValidationLoading(false)
    }
  }

  if (!auth.isAuthenticated) {
    return <Login />
  }

  return (
    <AppShell modules={plannerModules} activeModule={activeModule} onModuleChange={setActiveModule} auth={auth}
      topbarExtras={<NotificationBell onOpenClient={openInsightsClient} quality={dataQualitySummary} onOpenQuality={openDataQuality} />}>
      <DataQualityContext.Provider value={dataQualityContext}>
      {dataQualityGate.dialog && <DataQualityGateDialog dialog={dataQualityGate.dialog}
        onContinue={() => dataQualityGate.close(true)} onCancel={() => dataQualityGate.close(false)}
        onOpen={() => { dataQualityGate.close(false); openDataQuality() }} />}
      <div className="nomadis-module-content">
      {activeModule === 'ia_performance' && auth.isManager && <ModelPerformance />}
      {activeModule === 'insights_portfolio' && <ClientPortfolio onOpenClient={openInsightsClient} />}
      {activeModule === 'insights_stock' && <StockProducts />}
      {activeModule === 'insights_quality' && <DataQuality onOpenClient={openInsightsClient} />}
      {activeModule === 'insights_kpi' && <KpiDashboard onOpenClient={openInsightsClient} />}
      {activeModule === 'insights_live' && <LiveTracking onOpenClient={openInsightsClient} />}
      {activeModule === 'insights_client' && <ClientProfile clientCode={insightsClientCode} onClientChange={setInsightsClientCode} />}
      <div style={{ display: activeModule === 'recovery' ? 'block' : 'none' }}>
        <CoveragePlanner api={API_URL} />
      </div>

      <div style={{ display: activeModule === 'sales' ? 'block' : 'none' }}>
        <SalesCoveragePlanner />
      </div>

      <div style={{ display: activeModule === 'validation_lab' ? 'block' : 'none' }}>
        <V2ValidationLab />
      </div>

      <div style={{ display: activeModule === 'dashboard' ? 'block' : 'none' }}>
      {/* Type de tournee : deux grandes cartes a la place du menu deroulant */}
      <div className="dash-modes" role="radiogroup" aria-label="Type de tournée">
        {DASHBOARD_MODES.map(mode => <button key={mode.value} type="button" role="radio" aria-checked={filtres.mode_tournee === mode.value}
          className={'dash-mode' + (filtres.mode_tournee === mode.value ? ' is-selected' : '')} style={{ '--mode-color': mode.color }}
          onClick={() => handleChangeFiltre('mode_tournee', mode.value)}>
          <span className="dash-mode-text"><strong>{mode.title}</strong><small>{mode.text}</small></span>
          <span className="dash-mode-check" aria-hidden="true"><KpiIcon name="check" /></span>
        </button>)}
      </div>
      {filtres.mode_tournee === 'vente' || filtres.mode_tournee === 'recouvrement' ? (
        <div className="nomadis-segmented" style={{ marginBottom: '14px' }}>
          <button
            type="button"
            className={(filtres.mode_tournee === 'vente' ? dashboardVenteView : dashboardRecouvrementView) === 'plan' ? 'active' : ''}
            onClick={() => (filtres.mode_tournee === 'vente' ? setDashboardVenteView('plan') : setDashboardRecouvrementView('plan'))}
          >
            Generer un plan
          </button>
          <button
            type="button"
            className={(filtres.mode_tournee === 'vente' ? dashboardVenteView : dashboardRecouvrementView) === 'consultation' ? 'active' : ''}
            onClick={() => (filtres.mode_tournee === 'vente' ? setDashboardVenteView('consultation') : setDashboardRecouvrementView('consultation'))}
          >
            Consulter les plans
          </button>
        </div>
      ) : null}
      <div style={{
        display: (
          (filtres.mode_tournee === 'vente' && dashboardVenteView === 'consultation') ||
          (filtres.mode_tournee === 'recouvrement' && dashboardRecouvrementView === 'consultation')
        ) ? 'none' : 'block'
      }}>
      {routeAutoAligned && (
        <div style={{ backgroundColor: '#eef6ff', border: '1px solid #bcdcff', color: '#0958a5', borderRadius: '8px', padding: '10px 14px', marginBottom: '14px', fontSize: '12px' }}>
          Un commercial peut avoir des clients sur plusieurs routes : la route sert d'information,
          elle ne filtre plus ses clients. Tous les clients actifs de ce commercial sont inclus
          (sa route principale est <b>Route {routeAutoAligned.boundRoute}</b>, le select affichait Route {routeAutoAligned.requestedRoute || '?'}).
        </div>
      )}

      {/* Ou en est la preparation : filtres, analyse IA, puis ajustement et validation */}
      <ol className="dash-progress" aria-label="Étapes de préparation">
        {DASHBOARD_STEPS.map((label, index) => {
          const current = loading ? 1 : tournees.length > 0 ? 2 : 0
          const state = index < current ? 'done' : index === current ? 'current' : 'todo'
          return <li key={label} className={'is-' + state} aria-current={state === 'current' ? 'step' : undefined}>
            <span>{state === 'done' ? <KpiIcon name="check" /> : index + 1}</span>{label}
          </li>
        })}
      </ol>

      <div className="nm-panel dash-panel">
        <div className="dash-head">
          <div className="dash-head-text">
            <h2 className="dash-title">Dashboard Optimisation - IA Nomadis</h2>
            <p className="dash-sub">Systeme intelligent de repartition et de chargement</p>
          </div>

        </div>

        <div className="dash-filters-label">Filtres de generation</div>
        <div className="dash-filters">
        <div className="nm-field">
          <label className="nm-label">Route / Depot</label>
          <select className="nomadis-filter-input" value={filtres.route} onChange={e => handleChangeFiltre('route', e.target.value)}>
            <option value="">-- Toutes --</option>
            {options.routes.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>

        <div className="nm-field">
          <label className="nm-label">Commercial</label>
          <select className="nomadis-filter-input" value={filtres.commercial} onChange={e => handleChangeFiltre('commercial', e.target.value)}>
            <option value="">-- Tous --</option>
            {options.commerciaux.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>

        <div className="nm-field">
          <label className="nm-label">Date precise</label>
          <input
            type="date"
            min={businessTodayIso()}
            className="nomadis-filter-input"
            value={filtres.date_precise}
            onChange={e => handleChangeFiltre('date_precise', e.target.value)}
          />
          {periode && (
            <div style={{ marginTop: '6px', fontSize: '11.5px', color: '#6c757d' }}>
              Periode: <b>{periode.date_debut}</b> {'->'} <b>{periode.date_fin}</b>
            </div>
          )}
        </div>

        <div className="nm-field">
          <label className="nm-label">Nombre de clients</label>
          <input
            type="number"
            className="nomadis-filter-input"
            min={1}
            max={200}
            value={topClientsInput}
            onChange={e => setTopClientsInput(e.target.value)}
            onBlur={() => {
              const trimmed = String(topClientsInput ?? '').trim()
              if (trimmed === '') {
                setTopClientsInput('')
                return
              }
              const parsed = parseInt(trimmed, 10)
              const next = Number.isFinite(parsed) ? Math.min(200, Math.max(1, parsed)) : ''
              setTopClientsInput(next === '' ? '' : String(next))
            }}
          />
        </div>

        <div className="nm-field">
          <label className="nm-label">
            {filtres.mode_tournee === 'recouvrement' ? 'Seuil encours (TND)' : 'Objectif CA (TND)'}
          </label>
          <input
            type="number"
            className="nomadis-filter-input"
            min={0}
            step="0.1"
            value={targetChiffreInput}
            onChange={e => setTargetChiffreInput(e.target.value)}
            onBlur={() => {
              const parsed = parseFloat(String(targetChiffreInput || '').replace(',', '.'))
              const next = Number.isFinite(parsed) && parsed > 0 ? String(parsed) : ''
              setTargetChiffreInput(next)
            }}
            placeholder={filtres.mode_tournee === 'recouvrement' ? 'Ex: 5000 encours' : 'Ex: 10000000'}
          />
        </div>

        <div className="nm-field">
          <label className="nm-label">Jour de la semaine</label>
          <select
            className="nomadis-filter-input"
            value={filtres.jour_semaine}
            onChange={e => handleChangeFiltre('jour_semaine', e.target.value)}
          >
            <option value="">-- Tous --</option>
            {joursSemaine.map(j => (
              <option key={j} value={j}>{j}</option>
            ))}
          </select>
        </div>

        <button onClick={rechercherTournees} disabled={loading} className="nm-btn nm-btn-primary dash-submit">
          <KpiIcon name={loading ? 'refresh' : 'sparkles'} />{loading ? 'Recherche IA...' : "Analyser avec l'IA"}
        </button>
        </div>
      </div>

      {erreur && <div style={{ padding: '15px', backgroundColor: '#f8d7da', color: '#721c24', borderRadius: '6px', marginBottom: '14px' }}>{erreur}</div>}

      {donneesTournee && isRecouvrementMode && <RecoveryHistoryNotice history={donneesTournee.recovery_history} />}

      {donneesTournee && (
        <div className="dash-kpis">
          <div className="nomadis-stat-card">
            <TileIcon name="users" color="#2563eb" />
            <p className="nomadis-stat-label">Clients a visiter</p>
            <h2 className="nomadis-stat-value" style={{ color: '#1e1b2e' }}>{tourneesAffichees.length}</h2>
          </div>
          <div className="nomadis-stat-card">
            <TileIcon name="money" color="#16a34a" />
            <p className="nomadis-stat-label">{isRecouvrementMode ? 'Collecte attendue (ponderee)' : 'Vente Predite (IA)'}</p>
            <h2 className="nomadis-stat-value" style={{ color: '#16a34a' }}>{Math.round(chiffreTotal).toLocaleString()} <span style={{ fontSize: '13.5px' }}>TND</span></h2>
            {isRecouvrementMode && (
              <p style={{ margin: '6px 0 0 0', fontSize: '11.5px', color: '#6c757d' }}>
                Plafond si tous paient : {Math.round(collectePlafondTotal).toLocaleString()} TND
              </p>
            )}
          </div>
          <div className="nomadis-stat-card">
            <TileIcon name="truck" color="#f59e0b" />
            <p className="nomadis-stat-label">{isRecouvrementMode ? 'Encours moyen / client' : 'Charge IA Suggeree'}</p>
            <h2 className="nomadis-stat-value" style={{ color: '#ea580c' }}>
              {isRecouvrementMode
                ? `${montantMoyenRecouvrement.toLocaleString(undefined, { maximumFractionDigits: 1 })} `
                : `${quantiteTotalCamion} `}
              <span style={{ fontSize: '13.5px' }}>{isRecouvrementMode ? 'TND' : 'Unites'}</span>
            </h2>
          </div>
        </div>
      )}

      <div className="dash-results">
        {/* Liste affichee seulement quand l'analyse a renvoye des clients (pas de bloc vide avant) */}
        <div className="nm-panel dash-list" hidden={tournees.length === 0}>
          <div className="dash-list-head">
          <h3 className="dash-list-title">
            {isRecouvrementMode ? 'Liste des clients (tries par priorite de recouvrement)' : 'Liste des clients (tries par Intelligence IA)'}
          </h3>
          {tourneesAffichees.length > 0 && <span className="nm-badge nm-badge-primary">{tourneesAffichees.length} client{tourneesAffichees.length > 1 ? 's' : ''}</span>}
          </div>
          <div className="dash-list-hint-row">
            <div className="dash-list-hint">
              {isRecouvrementMode
                ? "Tu peux modifier l'ordre des clients avant validation."
                : "Tu peux modifier la quantite et l'ordre des clients avant validation."}
            </div>
            {manualOrderLocked && (
              <button
                type="button"
                onClick={resetManualRouteOrder}
                className="nm-btn nm-btn-secondary nm-btn-sm"
              >
                Reoptimiser l'ordre
              </button>
            )}
          </div>
          <div className="dash-list-scroll">
            <table className="dash-client-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr>
                  <th title={isRecouvrementMode ? undefined : "Priorite de visite : la plus forte entre l'urgence du client (credit echu, retard sur son rythme, nouveau client) et le score IA de vente."}>PRIORITE</th>
                  <th>{isRecouvrementMode ? 'MONTANT ECHU' : 'QTE. RECO'}</th>
                  <th>JOUR</th>
                  <th>CLIENT</th>
                  {!isRecouvrementMode && (
                    <th>CHIFFRE PREDIT</th>
                  )}
                  <th>ZONE COMM.</th>
                </tr>
              </thead>
              <tbody>
                {tournees.length === 0 ? (
                  <tr><td colSpan={isRecouvrementMode ? 5 : 6} style={{ padding: '32px 16px', textAlign: 'center' }}>
                    <div style={{ fontSize: '22px', marginBottom: '8px', opacity: 0.5 }}>◌</div>
                    <div style={{ color: '#475569', fontWeight: 600, fontSize: '13px' }}>Aucun resultat pour le moment</div>
                    <div style={{ color: '#94a3b8', fontSize: '12px', marginTop: '4px' }}>Lance une analyse avec l'IA ou verifie tes filtres.</div>
                  </td></tr>
                ) : (
                  tourneesAffichees.map((row, idx) => {
                    const jourLabel = getJourLabel(idx)

                    return (
                      <tr key={idx}>
                        <td>
                          {(() => {
                            const priority = Number(row.priority_score ?? row.score_ia ?? 0)
                            return <span className={'nm-score ' + (priority >= 80 ? 'nm-score-high' : (priority >= 50 ? 'nm-score-mid' : 'nm-score-low'))}>{priority.toFixed(1)}<small> / 100</small></span>
                          })()}
                          {!isRecouvrementMode && row.priority_source === 'urgence' && (
                            <div style={{ fontSize: '10.5px', color: '#98a2b3', marginTop: '3px' }}>Score IA : {Number(row.score_ia || 0).toFixed(1)}</div>
                          )}
                        </td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid #e9ecef' }}>
                          {isRecouvrementMode ? (
                            <div>
                              {/* Montant principal = dette echue EXACTE (verifiable en base) ;
                                  l'estimation "si le client paie" n'est qu'une indication. */}
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <div
                                  style={{
                                    minWidth: '96px',
                                    padding: '6px 8px',
                                    borderRadius: '6px',
                                    border: '1px solid #e4e7ec',
                                    backgroundColor: '#f8fafc',
                                    fontWeight: '700',
                                    color: '#2563eb',
                                    textAlign: 'right'
                                  }}
                                >
                                  {Number(row.encours_credit || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}
                                </div>
                                <span style={{ fontWeight: '700', color: '#2563eb' }}>TND</span>
                              </div>
                              <div style={{ fontSize: '11.5px', color: '#6c757d', marginTop: '4px' }}>
                                Dette totale : {Number(row.encours_total ?? row.encours_credit ?? 0).toFixed(1)} TND
                              </div>
                              {row.main_balance_amount != null && Number(row.main_balance_amount) > 0 && (
                                <div style={{ fontSize: '11.5px', color: '#6c757d', marginTop: '2px' }}>
                                  Plus gros montant : {Number(row.main_balance_amount).toFixed(1)} TND
                                  {row.main_balance_days_overdue != null ? ` - ${Math.round(Number(row.main_balance_days_overdue))} j de retard` : ''}
                                </div>
                              )}
                              {row.days_overdue != null && (
                                <div style={{ fontSize: '11.5px', color: '#6c757d', marginTop: '2px' }}>
                                  Plus ancien reliquat : {Math.round(Number(row.days_overdue))} j de retard
                                </div>
                              )}
                              {row.has_exceptional_amount && (
                                <div
                                  title="Un seul document dépasse 20 000 TND : à vérifier avant de planifier la visite."
                                  style={{ display: 'inline-block', marginTop: '4px', padding: '1px 8px', borderRadius: '999px', fontSize: '11.5px', fontWeight: 600, color: '#b54708', background: '#fffaeb', border: '1px solid #fedf89' }}
                                >
                                  ⚠ Montant exceptionnel, à vérifier
                                </div>
                              )}
                              <div style={{ fontSize: '11.5px', color: '#98a2b3', marginTop: '2px' }}>
                                {row.collecte_prevue == null
                                  ? 'Paiement habituel : historique insuffisant'
                                  : `Paiement habituel estime : ${Number(row.collecte_prevue).toFixed(1)} TND`}
                              </div>
                            </div>
                          ) : (
                            <>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.1"
                                  value={Number(row.qte_reco || 0)}
                                  onChange={event => handleQteRecoChange(idx, event.target.value)}
                                  style={{
                                    width: '86px',
                                    padding: '6px 8px',
                                    borderRadius: '6px',
                                    border: '1px solid #cbd5e1',
                                    fontWeight: '700',
                                    color: '#2563eb'
                                  }}
                                />
                                <div
                                  onClick={() => setClickedClient(clickedClient === idx ? null : idx)}
                                  style={{
                                    fontWeight: 'bold',
                                    fontSize: '12px',
                                    color: '#2563eb',
                                    cursor: 'pointer',
                                    padding: '4px 8px',
                                    borderRadius: '4px',
                                    backgroundColor: clickedClient === idx ? '#e7f3ff' : 'transparent',
                                    transition: '0.2s',
                                    display: 'inline-block'
                                  }}
                                >
                                  unites
                                </div>
                              </div>

                              {clickedClient === idx && (
                                <div style={{ marginTop: '8px', padding: '10px', backgroundColor: '#f8f9fa', borderRadius: '6px', border: '1px solid #dee2e6', fontSize: '12px' }}>
                                  <div style={{ fontWeight: 'bold', marginBottom: '6px', color: '#495057' }}>
                                    Produits recommandes:
                                  </div>
                                  {row.produits && row.produits.length > 0 ? (
                                    row.produits.map((prod, pIdx) => (
                                      <div key={pIdx} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: pIdx < row.produits.length - 1 ? '1px solid #e9ecef' : 'none', color: '#333' }}>
                                        <span style={{ fontWeight: '500' }}>{prod.nom}</span>
                                        <span style={{ fontWeight: 'bold', color: '#2563eb' }}>{prod.quantite} unites</span>
                                      </div>
                                    ))
                                  ) : (
                                    <div style={{ color: '#6c757d', fontStyle: 'italic', padding: '4px 0' }}>
                                      Aucun detail produit disponible pour ce client
                                    </div>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid #e9ecef', fontWeight: 'bold', color: '#4b5563' }}>{jourLabel}</td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid #e9ecef' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                              <button
                                type="button"
                                onClick={() => moveEditableRow(idx, -1)}
                                disabled={idx === 0}
                                style={{
                                  width: '24px',
                                  height: '24px',
                                  borderRadius: '6px',
                                  border: '1px solid #d0d5dd',
                                  backgroundColor: idx === 0 ? '#f2f4f7' : 'white',
                                  color: '#344054',
                                  cursor: idx === 0 ? 'not-allowed' : 'pointer',
                                  fontWeight: '800'
                                }}
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                onClick={() => moveEditableRow(idx, 1)}
                                disabled={idx === tourneesAffichees.length - 1}
                                style={{
                                  width: '24px',
                                  height: '24px',
                                  borderRadius: '6px',
                                  border: '1px solid #d0d5dd',
                                  backgroundColor: idx === tourneesAffichees.length - 1 ? '#f2f4f7' : 'white',
                                  color: '#344054',
                                  cursor: idx === tourneesAffichees.length - 1 ? 'not-allowed' : 'pointer',
                                  fontWeight: '800'
                                }}
                              >
                                ↓
                              </button>
                            </div>
                            <div>
                              {row.nom} ({row.nbr_client})
                              {row.has_gps === false && (
                                <span
                                  title="Ce client n'a pas de coordonnees GPS reelles en base : il est absent de la carte et des calculs de distance."
                                  style={{ marginLeft: '6px', padding: '1px 6px', borderRadius: '999px', fontSize: '10.5px', fontWeight: 600, color: '#b54708', background: '#fffaeb', border: '1px solid #fedf89' }}
                                >
                                  ⚠ GPS manquant
                                </span>
                              )}
                              {!isRecouvrementMode && Array.isArray(row.visit_reasons) && row.visit_reasons.length > 0 && (
                                <VisitReasons reasons={row.visit_reasons} status={row.urgency_status} />
                              )}
                            </div>
                          </div>
                        </td>
                        {!isRecouvrementMode && (
                          <td style={{ padding: '10px 8px', borderBottom: '1px solid #e9ecef', color: '#198754', fontWeight: 'bold' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <div
                                style={{
                                  minWidth: '96px',
                                  padding: '6px 8px',
                                  borderRadius: '6px',
                                  border: '1px solid #e4e7ec',
                                  backgroundColor: '#f8fafc',
                                  fontWeight: '700',
                                  color: '#198754',
                                  textAlign: 'right'
                                }}
                              >
                                {Number(row.chiffre_brut || parseFloat(row.chiffre) || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}
                              </div>
                              <span>TND</span>
                            </div>
                          </td>
                        )}
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid #e9ecef' }}>{formatCommercialZone(row)}</td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>

        </div>

        {donneesTournee && (
          <div className="dash-side">
            {!isRecouvrementMode && suggestionRows.length > 0 && (
              <div style={{ backgroundColor: 'white', padding: '16px', borderRadius: '10px', boxShadow: '0 4px 6px rgba(0,0,0,0.05)' }}>
                <h3 style={{ marginTop: 0, color: '#1a2b4c', borderBottom: '2px solid #f1f3f5', paddingBottom: '10px' }}>Autres propositions IA</h3>
                <p style={{ margin: '0 0 14px 0', fontSize: '12px', color: '#667085', fontWeight: '600' }}>
                  Ajoute les clients que tu veux pour augmenter le chiffre d'affaire predit.
                </p>

                <div style={{ maxHeight: '280px', overflowY: 'auto', paddingRight: '4px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {suggestionRows.map((row, idx) => (
                    <div
                      key={`${getClientSelectionKey(row)}-${idx}`}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '12px',
                        padding: '12px',
                        borderRadius: '10px',
                        border: '1px solid #e4e7ec',
                        backgroundColor: '#fcfcfd'
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: '800', color: '#1d2939', fontSize: '13px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={`${row.nom} (${row.nbr_client})`}>
                          {row.nom} ({row.nbr_client})
                        </div>
                        <div style={{ marginTop: '4px', fontSize: '12px', color: '#667085' }}>
                          +{Number(row.chiffre_brut || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })} TND
                          {' - '}
                          {Number(row.qte_reco || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })} unites
                        </div>
                        <div style={{ marginTop: '2px', fontSize: '11.5px', color: '#98a2b3', fontWeight: '700' }}>
                          Score IA: {Number(row.score_ia || 0).toFixed(1)} / 100
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleAddSuggestedClient(row)}
                        style={{
                          padding: '8px 12px',
                          border: 'none',
                          borderRadius: '8px',
                          backgroundColor: '#198754',
                          color: 'white',
                          fontWeight: '800',
                          cursor: 'pointer',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        Ajouter
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {isRecouvrementMode && donneesTournee?.recovery_capacity?.applied && (
              <div style={{ backgroundColor: 'white', padding: '16px', borderRadius: '10px', boxShadow: '0 4px 6px rgba(0,0,0,0.05)' }}>
                <h3 style={{ marginTop: 0, color: '#1a2b4c', borderBottom: '2px solid #f1f3f5', paddingBottom: '10px' }}>A reporter</h3>
                <p style={{ margin: '0 0 14px 0', fontSize: '12px', color: '#667085', fontWeight: '600' }}>
                  Capacite du commercial : {donneesTournee.recovery_capacity.max_clients} client(s)
                  {' '}(moyenne historique de ses visites). Les {tournees.length} plus urgents sont retenus
                  {suggestionRows.length > 0 ? `, ${suggestionRows.length} client(s) eligible(s) a reporter.` : '.'}
                </p>

                {suggestionRows.length > 0 && (
                  <div style={{ maxHeight: '280px', overflowY: 'auto', paddingRight: '4px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {suggestionRows.map((row, idx) => (
                      <div
                        key={`${getClientSelectionKey(row)}-${idx}`}
                        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '12px', borderRadius: '10px', border: '1px solid #e4e7ec', backgroundColor: '#fcfcfd' }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: '800', color: '#1d2939', fontSize: '13px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={`${row.nom} (${row.nbr_client})`}>
                            {row.nom} ({row.nbr_client})
                          </div>
                          <div style={{ marginTop: '4px', fontSize: '12px', color: '#667085' }}>
                            Encours : {Number(row.encours_credit || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })} TND
                          </div>
                          <div style={{ marginTop: '2px', fontSize: '11.5px', color: '#98a2b3', fontWeight: '700' }}>
                            Score IA: {Number(row.score_ia || 0).toFixed(1)} / 100
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleAddSuggestedClient(row)}
                          style={{ padding: '8px 12px', border: 'none', borderRadius: '8px', backgroundColor: '#198754', color: 'white', fontWeight: '800', cursor: 'pointer', whiteSpace: 'nowrap' }}
                        >
                          Ajouter
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <section className="ai-load-card">
              <header className="ai-load-header">
                <div className="ai-load-heading">
                  <span className="ai-load-badge">IA</span>
                  <div className="ai-load-heading-text">
                    <h3 className="ai-load-title">
                      {isRecouvrementMode ? 'Recouvrement a traiter' : 'Prediction Chargement IA'}
                    </h3>
                    <p className="ai-load-subtitle">
                      {isRecouvrementMode
                        ? "Clients a visiter aujourd'hui (montant echu)"
                        : "Chargement suggere par l'IA, detaille par produit"}
                    </p>
                  </div>
                </div>
                <div className="ai-load-summary">
                  {isRecouvrementMode ? (
                    <>
                      <span className="ai-load-chip"><strong>{recouvrementList.length}</strong> clients</span>
                      <span className="ai-load-chip ai-load-chip-accent">
                        <strong>{recouvrementList.reduce((sum, item) => sum + item.encours, 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}</strong> TND
                      </span>
                    </>
                  ) : chargeTotale.detailsProduits && chargeTotale.detailsProduits.length > 0 ? (
                    <>
                      <span className="ai-load-chip"><strong>{chargeTotale.detailsProduits.length}</strong> produits</span>
                      <span className="ai-load-chip ai-load-chip-accent">
                        <strong>{chargeTotale.detailsProduits.reduce((sum, prod) => sum + Number(prod.quantite || 0), 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}</strong> unites
                      </span>
                    </>
                  ) : (
                    <span className="ai-load-chip ai-load-chip-accent"><strong>{quantiteTotalCamion.toLocaleString(undefined, { maximumFractionDigits: 1 })}</strong> unites</span>
                  )}
                </div>
              </header>

              <div className="ai-load-list">
                {isRecouvrementMode ? (
                  recouvrementList.length > 0 ? recouvrementList.map((item, idx) => (
                    <div key={idx} className="ai-load-row">
                      <span className="ai-load-rank">{idx + 1}</span>
                      <div className="ai-load-info">
                        <div className="ai-load-name" title={item.nom}>{item.nom}</div>
                        <div className="ai-load-meta">
                          {item.collecte == null ? 'Paiement habituel : non estimable' : `Paiement habituel estime : ${item.collecte.toFixed(1)} TND`}
                        </div>
                      </div>
                      <span className="ai-load-qty">{item.encours.toFixed(1)}<small>TND</small></span>
                    </div>
                  )) : (
                    <div className="ai-load-empty">Aucun encours de recouvrement pour cette selection.</div>
                  )
                ) : chargeTotale.detailsProduits && chargeTotale.detailsProduits.length > 0 ? (
                  chargeTotale.detailsProduits.map((prod, idx) => {
                    const maxQuantite = Math.max(...chargeTotale.detailsProduits.map(p => Number(p.quantite || 0)), 1)
                    const ratio = Math.max(3, Math.min(100, (Number(prod.quantite || 0) / maxQuantite) * 100))
                    return (
                      <div key={idx} className="ai-load-row">
                        <span className="ai-load-rank">{idx + 1}</span>
                        <div className="ai-load-info">
                          <div className="ai-load-name" title={prod.nom}>{prod.nom}</div>
                          <div className="ai-load-bar"><span style={{ width: `${ratio}%` }} /></div>
                        </div>
                        <span className="ai-load-qty">{prod.quantite}</span>
                      </div>
                    )
                  })
                ) : (
                  [
                    { label: 'Agro-Alimentaire', value: chargeTotale.agro },
                    { label: 'Chips & Snacks', value: chargeTotale.chips },
                    { label: 'Bureautique', value: chargeTotale.bureautique }
                  ].map((category, idx) => (
                    <div key={category.label} className="ai-load-row">
                      <span className="ai-load-rank">{idx + 1}</span>
                      <div className="ai-load-info">
                        <div className="ai-load-name">{category.label}</div>
                      </div>
                      <span className="ai-load-qty">{category.value}</span>
                    </div>
                  ))
                )}
              </div>
            </section>

            <div style={{ backgroundColor: 'white', padding: '16px', borderRadius: '10px', boxShadow: '0 4px 6px rgba(0,0,0,0.05)' }}>
              <h3 style={{ marginTop: 0, color: '#1a2b4c', borderBottom: '2px solid #f1f3f5', paddingBottom: '10px' }}>Itineraire Optimise</h3>
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
                <div style={{ padding: '8px 12px', borderRadius: '8px', backgroundColor: '#e8f0fe', color: '#2563eb', fontSize: '12px', fontWeight: '700' }}>
                  {routePlan.summary ? `${formatDistanceMeters(routePlan.summary.distance)} - ${formatDurationSeconds(routePlan.summary.duration)}` : 'Trace simplifie'}
                </div>
                <div style={{ padding: '8px 12px', borderRadius: '8px', backgroundColor: '#f3f7f9', color: '#495057', fontSize: '12px', fontWeight: '700' }}>
                  {routePlan.origin
                    ? `Depart: ${routePlan.origin.nom || 'Depot'}`
                    : 'Depart: premier client optimise'}
                </div>
              </div>
              {(routePlan.depotMissing || routePlan.origin?.isFallbackPosition) && (
                <div style={{ marginBottom: '12px', padding: '10px 12px', borderRadius: '8px', backgroundColor: '#fff3cd', color: '#8a6d3b', fontSize: '12px', fontWeight: '600' }}>
                  ⚠️ Position du depot non configuree dans la base : la carte affiche un point par defaut, pas le vrai depot.
                </div>
              )}
              <div style={{ marginBottom: '14px' }}>
                <TourRouteMap routePlan={routePlan} height={360} />
              </div>
              {routePlan.error && (
                <div style={{ marginBottom: '12px', padding: '10px 12px', borderRadius: '8px', backgroundColor: '#fff3cd', color: '#8a6d3b', fontSize: '12px', fontWeight: '600' }}>
                  {routePlan.error}
                </div>
              )}
              {validationFeedback && (
                <div
                  style={{
                    marginBottom: '12px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    backgroundColor: validationFeedback.type === 'success' ? '#ecfdf3' : '#fef3f2',
                    color: validationFeedback.type === 'success' ? '#027a48' : '#b42318',
                    fontSize: '12px',
                    fontWeight: '700'
                  }}
                >
                  {validationFeedback.message}
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 1fr) minmax(260px, 1fr)', gap: '16px' }}>
                <div style={{ maxHeight: '220px', overflowY: 'auto', paddingRight: '8px' }}>
                  {routePlan.orderedStops.length ? (
                    <ol style={{ paddingLeft: '18px', fontSize: '13px', color: '#555' }}>
                      {routePlan.orderedStops.map((etape, i) => (
                        <li key={i} style={{ marginBottom: '10px' }}>
                          <strong>{etape.step}. {etape.nom}</strong><br />
                          <span style={{ color: '#6c757d', fontSize: '12px' }}>{etape.adresse}</span>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <ul style={{ paddingLeft: '20px', fontSize: '13px', color: '#555' }}>
                      {itineraire.map((etape, i) => (
                        <li key={i} style={{ marginBottom: '8px' }}>{etape}</li>
                      ))}
                    </ul>
                  )}
                </div>
                <div style={{ backgroundColor: '#f8fbff', border: '1px solid #d8e9ff', borderRadius: '10px', padding: '14px' }}>
                  <div style={{ fontSize: '12px', fontWeight: '700', color: '#1a2b4c', marginBottom: '8px' }}>Guidage detaille</div>
                  <div style={{ maxHeight: '180px', overflowY: 'auto', paddingRight: '6px' }}>
                    {routePlan.steps.length ? routePlan.steps.map(step => (
                      <div key={step.id} style={{ marginBottom: '8px', fontSize: '12px', color: '#495057', lineHeight: 1.4 }}>
                        <strong>{step.text}</strong>
                        <div style={{ color: '#6c757d', fontSize: '12px' }}>
                          {formatDistanceMeters(step.distance)} - {formatDurationSeconds(step.duration)}
                        </div>
                      </div>
                    )) : (
                      <div style={{ color: '#6c757d', fontSize: '12px' }}>
                        Le detail tournant par tournant n'est pas encore disponible pour cet itineraire.
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '16px' }}>
                <a
                  href={routeNavigationUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ flex: 1, textAlign: 'center', padding: '12px', backgroundColor: '#198754', color: 'white', textDecoration: 'none', borderRadius: '6px', fontWeight: 'bold' }}
                >
                  Ouvrir la navigation
                </a>
                <button
                  type="button"
                  onClick={openValidationModal}
                  disabled={Boolean(validationDisabledReason) || !auth.isManager}
                  title={validationDisabledReason || (auth.isManager ? 'Enregistrer ce plan de route dans la base' : 'Reserve au responsable.')}
                  style={{
                    flex: 1,
                    padding: '12px',
                    background: (validationDisabledReason || !auth.isManager) ? '#94a3b8' : 'var(--clediss-gradient-flat)',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    fontWeight: 'bold',
                    cursor: (validationDisabledReason || !auth.isManager) ? 'not-allowed' : 'pointer',
                    transition: '0.2s',
                    opacity: (validationDisabledReason || !auth.isManager) && !validationLoading ? 0.8 : 1
                  }}
                >
                  {validationLoading ? 'Validation en cours...' : 'Valider le Plan de Route'}
                </button>
              </div>
              {validationDisabledReason && (
                <div style={{ marginTop: '10px', fontSize: '12px', color: '#6c757d', fontWeight: '600' }}>
                  {validationDisabledReason}
                </div>
              )}
            </div>

          </div>
        )}
      </div>
      {isValidationModalOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.56)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
            zIndex: 2000
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: '540px',
              backgroundColor: 'white',
              borderRadius: '18px',
              boxShadow: '0 20px 60px rgba(15, 23, 42, 0.28)',
              overflow: 'hidden'
            }}
          >
            <div style={{ padding: '22px 24px', borderBottom: '1px solid #e4e7ec', backgroundColor: '#f8fbff' }}>
              <div style={{ fontSize: '12px', fontWeight: '800', color: '#2563eb', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Confirmation
              </div>
              <h3 style={{ margin: '8px 0 0 0', color: '#1a2b4c', fontSize: '18px' }}>Valider le Plan de Route</h3>
              <p style={{ margin: '8px 0 0 0', color: '#667085', fontSize: '13px' }}>
                Verifie bien les informations ci-dessous avant d'enregistrer la tournee finale.
              </p>
            </div>

            <div style={{ padding: '24px', display: 'grid', gap: '14px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' }}>
                <div style={{ padding: '12px 14px', borderRadius: '12px', backgroundColor: '#f8fafc', border: '1px solid #e4e7ec' }}>
                  <div style={{ fontSize: '11.5px', color: '#667085', fontWeight: '800', textTransform: 'uppercase' }}>Date</div>
                  <div style={{ marginTop: '6px', fontSize: '13px', color: '#101828', fontWeight: '700' }}>{validationSelectedDate}</div>
                </div>
                <div style={{ padding: '12px 14px', borderRadius: '12px', backgroundColor: '#f8fafc', border: '1px solid #e4e7ec' }}>
                  <div style={{ fontSize: '11.5px', color: '#667085', fontWeight: '800', textTransform: 'uppercase' }}>Mode</div>
                  <div style={{ marginTop: '6px', fontSize: '13px', color: '#101828', fontWeight: '700' }}>
                    {isRecouvrementMode ? 'Recouvrement' : 'Vente'}
                  </div>
                </div>
              </div>

              <div style={{ padding: '14px 16px', borderRadius: '12px', backgroundColor: '#f8fafc', border: '1px solid #e4e7ec' }}>
                <div style={{ fontSize: '11.5px', color: '#667085', fontWeight: '800', textTransform: 'uppercase' }}>Commercial</div>
                <div style={{ marginTop: '6px', fontSize: '13px', color: '#101828', fontWeight: '700' }}>{selectedCommercialLabel}</div>
              </div>

              <div style={{ padding: '14px 16px', borderRadius: '12px', backgroundColor: '#f8fafc', border: '1px solid #e4e7ec' }}>
                <div style={{ fontSize: '11.5px', color: '#667085', fontWeight: '800', textTransform: 'uppercase' }}>Route / Depot</div>
                <div style={{ marginTop: '6px', fontSize: '13px', color: '#101828', fontWeight: '700' }}>
                  {validationRouteCode ? `${selectedRouteLabel} - ${validationDepotName}` : validationDepotName}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' }}>
                <div style={{ padding: '12px 14px', borderRadius: '12px', backgroundColor: '#ecfdf3', border: '1px solid #abefc6' }}>
                  <div style={{ fontSize: '11.5px', color: '#027a48', fontWeight: '800', textTransform: 'uppercase' }}>Clients</div>
                  <div style={{ marginTop: '6px', fontSize: '15px', color: '#027a48', fontWeight: '800' }}>{tourneesAffichees.length}</div>
                </div>
                <div style={{ padding: '12px 14px', borderRadius: '12px', backgroundColor: '#e8f0fe', border: '1px solid #bfd7ff' }}>
                  <div style={{ fontSize: '11.5px', color: '#175cd3', fontWeight: '800', textTransform: 'uppercase' }}>
                    {isRecouvrementMode ? 'Collecte attendue (ponderee)' : 'CA predit'}
                  </div>
                  <div style={{ marginTop: '6px', fontSize: '15px', color: '#175cd3', fontWeight: '800' }}>
                    {chiffreTotal.toLocaleString(undefined, { maximumFractionDigits: 1 })} TND
                  </div>
                </div>
              </div>

              <div style={{ padding: '14px 16px', borderRadius: '12px', backgroundColor: '#fff7ed', border: '1px solid #fed7aa', color: '#9a3412', fontSize: '12px', fontWeight: '700', lineHeight: 1.5 }}>
                L'ancienne version enregistree pour cette date et ce commercial sera remplacee.
              </div>
            </div>

            <div style={{ padding: '18px 24px 24px', display: 'flex', gap: '12px', justifyContent: 'flex-end', borderTop: '1px solid #e4e7ec' }}>
              <button
                type="button"
                onClick={closeValidationModal}
                disabled={validationLoading}
                style={{
                  padding: '11px 16px',
                  borderRadius: '10px',
                  border: '1px solid #d0d5dd',
                  backgroundColor: 'white',
                  color: '#344054',
                  fontWeight: '700',
                  cursor: validationLoading ? 'not-allowed' : 'pointer'
                }}
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={validateRoutePlan}
                disabled={validationLoading || Boolean(commercialValidationMessage)}
                style={{
                  padding: '11px 16px',
                  borderRadius: '10px',
                  border: 'none',
                  backgroundColor: validationLoading || commercialValidationMessage ? '#9aa6bd' : '#34476b',
                  color: 'white',
                  fontWeight: '800',
                  cursor: validationLoading || commercialValidationMessage ? 'not-allowed' : 'pointer'
                }}
              >
                {validationLoading ? 'Validation en cours...' : 'Confirmer la validation'}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>

      {filtres.mode_tournee === 'vente' && dashboardVenteView === 'consultation' ? (
        <SavedPlansPanel mode="vente" commerciaux={options.commerciaux}>
        <DashboardSalesValidatedToursPanel
          commerciaux={options.commerciaux}
          produits={options.produits}
          initialTourneeCode={dashboardVenteFocusTourCode}
        />
        </SavedPlansPanel>
      ) : null}

      {filtres.mode_tournee === 'recouvrement' && dashboardRecouvrementView === 'consultation' ? (
        <SavedPlansPanel mode="recouvrement" commerciaux={options.commerciaux}><CoverageValidatedToursPanel commerciaux={options.commerciaux} /></SavedPlansPanel>
      ) : null}
      </div>
      </div>
      </DataQualityContext.Provider>
      <NomadisChat key={`${auth.code}:${auth.role}`} />
    </AppShell>
  )
}

export default App
