import { useEffect, useRef, useState } from 'react'
import './AppShell.css'
import ThemeToggle from './ThemeToggle.jsx'
import apiClient from './apiClient'
import { API_URL } from './apiConfig'

// Photo de l'ERP si elle existe, sinon les initiales du nom dans un rond de couleur.
function UserAvatar({ name, photo }) {
  const initials = String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join('') || '?'
  return <span className="shell-avatar-circle" aria-hidden="true">{photo ? <img src={photo} alt="" /> : initials}</span>
}

const MODULES = {
  dashboard: { label: 'Dashboard', title: 'Tableau de bord', group: 'PLANIFICATION', subtitle: 'Préparer, consulter et valider vos plans de tournée.' },
  recovery: { label: 'Recouvrement', title: 'Plan de recouvrement', group: 'PLANIFICATION', subtitle: 'Organiser les visites et suivre les encaissements.' },
  sales: { label: 'Tournées de vente', title: 'Tournées de vente', group: 'PLANIFICATION', subtitle: 'Affecter les clients, préparer le chargement et suivre les visites.' },
  insights_portfolio: { label: 'Portefeuille clients', title: 'Portefeuille clients', group: 'PILOTAGE', subtitle: 'Tous les clients : dernier achat, rythme habituel, retard, crédit et statut.' },
  insights_stock: { label: 'Stock & produits', title: 'Stock & produits', group: 'PILOTAGE', subtitle: 'Ce qui reste au dépôt et dans chaque camion, ce qui se vend, et pour combien de jours.' },
  insights_quality: { label: 'Contrôle des données', title: 'Contrôle des données', group: 'PILOTAGE', subtitle: 'Erreurs de saisie et données manquantes dans la base, à corriger dans l’ERP.' },
  insights_kpi: { label: 'Indicateurs', title: 'Tableau de bord KPI', group: 'PILOTAGE', subtitle: 'Ventes, encaissements, visites et objectifs sur la période choisie.' },
  insights_live: { label: 'Suivi en direct', title: 'Suivi terrain en direct', group: 'PILOTAGE', subtitle: 'Où en est chaque commercial aujourd’hui : visites, ventes et parcours.' },
  insights_client: { label: 'Fiche client', title: 'Fiche client 360°', group: 'PILOTAGE', subtitle: 'Historique, produits, solde, visites et prédiction IA d’un client.' },
  ia_performance: { label: 'Performance IA', title: 'Performance IA', group: 'INTELLIGENCE IA', subtitle: 'Comprendre les modèles, leurs résultats et leurs limites.' },
  validation_lab: { label: 'Validation IA', title: 'Validation IA', group: 'INTELLIGENCE IA', subtitle: 'Explorer les scénarios et vérifier les règles de planification.' }
}

function ShellIcon({ name }) {
  const paths = {
    dashboard: 'M3 3h7v7H3V3Zm11 0h7v7h-7V3ZM3 14h7v7H3v-7Zm11 0h7v7h-7v-7Z',
    recovery: 'M4 7V5h14v3M4 8h16v12H4V8Zm11 4h5v4h-5v-4',
    sales: 'M5 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm14 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8 6h7a4 4 0 0 1 0 8H9a4 4 0 0 0 0 8h7',
    ia_performance: 'M4 4v16h17M8 15l4-5 4 2 5-7',
    validation_lab: 'M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Zm-4 9 3 3 5-6',
    insights_portfolio: 'M4 5h16M4 10h16M4 15h10M4 20h7M18 14v7M14.5 17.5H21.5',
    insights_stock: 'M3 8l9-5 9 5v8l-9 5-9-5V8Zm0 0 9 5 9-5M12 13v8',
    insights_quality: 'M12 3 3 19h18L12 3Zm0 6v5m0 3v.5',
    insights_kpi: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
    insights_live: 'M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21Zm0-9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
    insights_client: 'M3 5h18v14H3V5Zm5 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm-3 3a3 3 0 0 1 6 0M14 10h4M14 14h4',
    menu: 'M4 6h16M4 12h16M4 18h16',
    collapse: 'M14 6l-6 6 6 6',
    logout: 'M9 4H4v16h5M9 12h12M16 7l5 5-5 5',
    user: 'M15 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM5 21v-3a7 7 0 0 1 14 0v3'
  }
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name] || paths.dashboard} /></svg>
}

export default function AppShell({ modules, activeModule, onModuleChange, auth, topbarExtras = null, children }) {
  const [collapsed, setCollapsed] = useState(false)
  const [identity, setIdentity] = useState(null)
  // Nom et photo de la fiche users de l'ERP ; a defaut (API ancienne, erreur), on affiche le code.
  useEffect(() => {
    let cancelled = false
    apiClient.get(`${API_URL}/api/auth/me`)
      .then(response => { if (!cancelled) setIdentity(response.data) })
      .catch(() => { if (!cancelled) setIdentity(null) })
    return () => { cancelled = true }
  }, [auth.code])
  const displayName = identity?.name || auth.code || 'Compte connecté'
  const roleLabel = auth.isManager ? 'Resp. commercial' : 'Commercial'
  const [mobileOpen, setMobileOpen] = useState(false)
  const menuButton = useRef(null)
  const heading = useRef(null)
  const current = MODULES[activeModule] || { title: 'NOMADIS', subtitle: '', group: 'APPLICATION' }
  useEffect(() => {
    if (!mobileOpen) return undefined
    const closeOnEscape = event => {
      if (event.key === 'Escape') {
        setMobileOpen(false)
        menuButton.current?.focus()
      }
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [mobileOpen])

  function selectModule(id) {
    onModuleChange(id)
    setMobileOpen(false)
    window.scrollTo({ top: 0, behavior: 'instant' })
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
  }

  return <div className={'nomadis-app-shell' + (collapsed ? ' shell-collapsed' : '') + (mobileOpen ? ' shell-mobile-open' : '')}>
    <a className="shell-skip-link" href="#nomadis-main-content">Aller au contenu</a>
    {mobileOpen && <button className="shell-backdrop" type="button" aria-label="Fermer le menu" onClick={() => setMobileOpen(false)} />}
    <aside id="nomadis-global-navigation" className="shell-sidebar" aria-label="Menu principal">
      <div className="shell-brand"><img src="/clediss-logo.jpg" alt="" /><div><strong>NOMADIS</strong><span>VENTE & RECOUVREMENT</span></div></div>
      <nav aria-label="Modules NOMADIS">{['PLANIFICATION', 'PILOTAGE', 'INTELLIGENCE IA'].map(group => {
        const items = modules.filter(module => (MODULES[module.id]?.group || 'PLANIFICATION') === group)
        return items.length > 0 && <div className="shell-nav-group" key={group}><span className="shell-group-label">{group}</span>{items.map(module => {
          const meta = MODULES[module.id] || { label: module.label }
          return <button key={module.id} type="button" className={'shell-nav-item' + (activeModule === module.id ? ' is-active' : '')} aria-current={activeModule === module.id ? 'page' : undefined} aria-label={meta.label} title={collapsed ? meta.label : undefined} onClick={() => selectModule(module.id)}><ShellIcon name={module.id} /><span>{meta.label}</span><i aria-hidden="true">›</i></button>
        })}</div>
      })}</nav>
      <div className="shell-sidebar-footer">
        {/* Carte utilisateur puis actions, colles en bas du menu */}
        <div className="shell-user-card" title={`${displayName} · ${roleLabel}`}>
          <UserAvatar name={displayName} photo={identity?.photo} />
          <div className="shell-user-text"><strong>{displayName}</strong>
            <span>{identity?.name && auth.code && <b>{auth.code}</b>}<small>{roleLabel}</small></span></div>
          <ThemeToggle className="shell-theme-icon" />
        </div>
        <div className="shell-footer-actions">
          <button type="button" className="shell-collapse" onClick={() => setCollapsed(value => !value)} aria-label={collapsed ? 'Développer le menu' : 'Réduire le menu'} aria-expanded={!collapsed}><ShellIcon name="collapse" /><span>Réduire</span></button>
          <button type="button" className="shell-logout" onClick={auth.logout} aria-label="Se déconnecter" title={collapsed ? 'Se déconnecter' : undefined}><ShellIcon name="logout" /><span>Déconnexion</span></button>
        </div>
      </div>
    </aside>
    <div className="shell-workspace"><header className="shell-topbar"><div className="shell-heading"><button ref={menuButton} type="button" className="shell-mobile-toggle" aria-label={mobileOpen ? 'Fermer le menu principal' : 'Ouvrir le menu principal'} aria-controls="nomadis-global-navigation" aria-expanded={mobileOpen} onClick={() => setMobileOpen(value => !value)}><ShellIcon name="menu" /></button><span className="shell-page-icon"><ShellIcon name={activeModule} /></span><div><h1 ref={heading} tabIndex={-1}>{current.title}</h1><p>{current.subtitle}</p></div></div><div className="shell-topbar-actions">{topbarExtras}<span className="shell-topbar-avatar" title={`${displayName} · ${roleLabel}`}><UserAvatar name={displayName} photo={identity?.photo} /><span className="shell-sr">{displayName}, {roleLabel}</span></span></div></header>
      <main id="nomadis-main-content" className={'shell-content shell-module-' + activeModule}>{children}</main>
    </div>
  </div>
}
