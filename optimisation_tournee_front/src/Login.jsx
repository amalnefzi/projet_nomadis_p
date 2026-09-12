import { useState } from 'react'
import './Login.css'
import { useAuth } from './useAuth.js'

export default function Login() {
  const { login } = useAuth()
  const [values, setValues] = useState({ login: '', password: '' })
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setError(null)
    setLoading(true)
    try {
      await login(values.login, values.password)
    } catch (err) {
      setError(err.response?.data?.message || 'Connexion impossible.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={handleSubmit}>
        <div className="login-brand">
          <div className="login-brand-ring" />
          <div className="login-brand-name">CLEDISS SOLUTIONS</div>
          <div className="login-brand-tagline">Nomadis - Optimisation de tournees</div>
        </div>

        <h1 className="login-title">Connexion</h1>

        <div className="login-field">
          <label htmlFor="login-identifiant">Identifiant</label>
          <input
            id="login-identifiant"
            type="text"
            autoComplete="username"
            value={values.login}
            onChange={e => setValues(v => ({ ...v, login: e.target.value }))}
            required
          />
        </div>

        <div className="login-field">
          <label htmlFor="login-password">Mot de passe</label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={values.password}
            onChange={e => setValues(v => ({ ...v, password: e.target.value }))}
            required
          />
        </div>

        {error && <div className="login-error">{error}</div>}

        <button type="submit" className="login-submit" disabled={loading}>
          {loading ? 'Connexion...' : 'Se connecter'}
        </button>
      </form>

      <div className="login-footer">
        © {new Date().getFullYear()} Clediss Solutions. Tous droits reserves. — Nomadis v0.1
      </div>
    </div>
  )
}
