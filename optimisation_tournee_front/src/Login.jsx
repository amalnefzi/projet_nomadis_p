import { useState } from 'react'
import './Login.css'
import { useAuth } from './useAuth.js'
import ThemeToggle from './ThemeToggle.jsx'
import LoginParticles from './LoginParticles.jsx'

// Les modules de l'application, presentes sans chiffre : ce qu'on y fait, pas une promesse de resultat.
const FEATURES = [
  { title: 'Tournées de vente', text: 'Clients à visiter, ordre de passage et chargement du camion.', icon: 'route', color: '#2563eb' },
  { title: 'Recouvrement', text: 'Visites d’encaissement et suivi des crédits échus.', icon: 'wallet', color: '#16a34a' },
  { title: 'Suivi en direct', text: 'Visites, ventes et parcours de chaque commercial.', icon: 'pin', color: '#f59e0b' },
  { title: 'Indicateurs', text: 'Ventes, encaissements, clients et objectifs.', icon: 'chart', color: '#8b3fd9' }
]

function Icon({ name }) {
  const paths = {
    route: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M8.5 6H15a3.5 3.5 0 0 1 0 7H9a3.5 3.5 0 0 0 0 7h6.5" /></>,
    wallet: <><path d="M3 7h18v13H3V7Zm0 0 3-4h12l3 4" /><path d="M16 13.5h2" /></>,
    pin: <><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21Z" /><circle cx="12" cy="9.5" r="2.5" /></>,
    chart: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
    user: <><circle cx="12" cy="8" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /></>,
    lock: <><rect x="5" y="10.5" width="14" height="9.5" rx="2" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></>,
    shield: <><path d="M12 3l7 3v5.5c0 4.5-3.2 7.8-7 9.5-3.8-1.7-7-5-7-9.5V6l7-3Z" /><path d="m9 12 2 2 4-4" /></>,
    arrow: <path d="M4 12h15M13 6l6 6-6 6" />,
    eye: <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>,
    eyeOff: <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /><path d="M4 4l16 16" /></>
  }
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
}

export default function Login() {
  const { login } = useAuth()
  const [values, setValues] = useState({ login: '', password: '' })
  const [remember, setRemember] = useState(true)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showResetHelp, setShowResetHelp] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setError(null)
    setLoading(true)
    try {
      await login(values.login, values.password, { remember })
    } catch (err) {
      setError(err.response?.data?.message || 'Connexion impossible.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="lg-page">
      <LoginParticles />
      <ThemeToggle className="theme-toggle-floating lg-theme" />

      <div className="lg-container">
        <section className="lg-creative" aria-labelledby="lg-hero-title">
          <div className="lg-brand">
            <img className="lg-brand-logo" src="/clediss-logo.jpg" alt="Logo Clediss" />
            <div className="lg-brand-name">CLEDISS <span>NOMADIS</span></div>
          </div>

          <div className="lg-hero">
            <h1 id="lg-hero-title">L’intelligence artificielle au service de vos performances commerciales.</h1>
            <p>Anticipez la demande, optimisez vos tournées et pilotez votre force de vente avec des prédictions vérifiées sur vos propres données.</p>

            <ul className="lg-features" aria-label="Modules de NOMADIS">
              {FEATURES.map(feature => <li key={feature.title} style={{ '--lg-feature': feature.color }}>
                <span className="lg-feature-icon"><Icon name={feature.icon} /></span>
                <div><strong>{feature.title}</strong><span>{feature.text}</span></div>
              </li>)}
            </ul>
          </div>

          <div className="lg-footer">© {new Date().getFullYear()} Clediss Solutions. Tous droits réservés.</div>
        </section>

        <main className="lg-form-side">
          <div className="lg-card">
            <div className="lg-card-header">
              <h2>Connexion</h2>
              <p>Accédez à votre tableau de bord prédictif.</p>
            </div>

            <form onSubmit={handleSubmit}>
              <div className="lg-input-box">
                <label htmlFor="login-identifiant">Identifiant professionnel</label>
                <div className="lg-input-wrapper">
                  <input
                    id="login-identifiant"
                    type="text"
                    autoComplete="username"
                    placeholder="Votre identifiant"
                    value={values.login}
                    onChange={e => setValues(v => ({ ...v, login: e.target.value }))}
                    required
                  />
                  <span className="lg-input-icon"><Icon name="user" /></span>
                </div>
              </div>

              <div className="lg-input-box">
                <label htmlFor="login-password">Mot de passe</label>
                <div className="lg-input-wrapper">
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    placeholder="••••••••"
                    value={values.password}
                    onChange={e => setValues(v => ({ ...v, password: e.target.value }))}
                    required
                  />
                  <span className="lg-input-icon"><Icon name="lock" /></span>
                  <button
                    type="button"
                    className="lg-toggle-pass"
                    onClick={() => setShowPassword(v => !v)}
                    aria-label={showPassword ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
                    aria-pressed={showPassword}
                    title={showPassword ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
                  >
                    <Icon name={showPassword ? 'eyeOff' : 'eye'} />
                  </button>
                </div>
              </div>

              <div className="lg-options">
                <label className="lg-remember">
                  <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
                  Se souvenir de moi
                </label>
                <button type="button" className="lg-forgot" aria-expanded={showResetHelp} onClick={() => setShowResetHelp(v => !v)}>
                  Mot de passe oublié ?
                </button>
              </div>
              {showResetHelp && <p className="lg-help" role="note">Contactez l’administrateur NOMADIS de votre société : il réinitialise votre mot de passe depuis la gestion des utilisateurs.</p>}

              {error && <div className="lg-error" role="alert">{error}</div>}

              <button type="submit" className="lg-submit" disabled={loading}>
                {loading ? 'Connexion…' : <>Se connecter <Icon name="arrow" /></>}
              </button>
            </form>

            <div className="lg-security"><Icon name="shield" />Authentification sécurisée · session limitée dans le temps</div>
          </div>
        </main>
      </div>
    </div>
  )
}
