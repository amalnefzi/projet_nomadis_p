'use strict'

// Authentification JWT + resolution de role applicatif, en s'appuyant sur la table
// `users` DEJA existante (heritee de l'ERP Laravel : login/password/role_code/isadmin).
// Ce module ne fait QUE lire cette table (jamais d'ecriture) -- la gestion des comptes
// (creation, reset de mot de passe, ...) reste du cote ERP/Laravel.
//
// Roles applicatifs (2, volontairement minimal) :
//  - 'manager'    : role_code IN ('admin','superviseur') OU isadmin=1 -- acces complet
//                   (lecture + ecriture, tous les commerciaux).
//  - 'commercial' : role_code === 'commercial' -- voit tout, mais l'ecriture "pilotage"
//                   (valider/demarrer/cloturer une tournee, ...) est refusee, et
//                   l'ecriture "execution terrain" (enregistrer l'issue d'une visite) est
//                   forcee sur son propre commercial_code -- voir resolveAuthorizedCommercialCodes.
// Tout autre role_code (controle, controle_stock, client, DAWARGI, ...) ne peut pas se
// connecter a cette application (authenticateUser renvoie null).

const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')

const MANAGER_ROLE_CODES = new Set(['admin', 'superviseur'])
const JWT_DEFAULT_EXPIRES_IN = '12h'

function getJwtSecret() {
  const secret = process.env.JWT_SECRET
  if (!secret) {
    throw new Error('JWT_SECRET manquant : definir cette variable dans .env avant de demarrer le serveur.')
  }
  return secret
}

function resolveAppRole(userRow) {
  if (!userRow) return null
  const roleCode = String(userRow.role_code || '').trim().toLowerCase()
  const isAdmin = Number(userRow.isadmin) === 1
  if (isAdmin || MANAGER_ROLE_CODES.has(roleCode)) return 'manager'
  if (roleCode === 'commercial') return 'commercial'
  return null
}

// Les hash Laravel (Hash::make(), bcrypt) portent le tag `$2y$` ; bcryptjs (comme la
// plupart des libs JS) attend `$2a$`/`$2b$`. L'algorithme sous-jacent est identique --
// seul le tag de version differe -- donc le remplacer avant compare() est sans danger.
function normalizeBcryptHashTag(hash) {
  const value = String(hash || '')
  if (value.startsWith('$2y$')) return `$2a$${value.slice(4)}`
  return value
}

async function verifyLaravelPassword(plainPassword, storedHash) {
  if (!plainPassword || !storedHash) return false
  return bcrypt.compare(String(plainPassword), normalizeBcryptHashTag(storedHash))
}

async function authenticateUser(queryExecutor, login, password) {
  const normalizedLogin = String(login || '').trim()
  if (!normalizedLogin || !password) return null

  const rows = await queryExecutor(
    `SELECT code, password, role_code, isadmin
     FROM users
     WHERE login = ? AND isactif = 1 AND deleted_at IS NULL
     LIMIT 1`,
    [normalizedLogin]
  )
  const userRow = Array.isArray(rows) && rows[0] ? rows[0] : null
  if (!userRow) return null

  const role = resolveAppRole(userRow)
  if (!role) return null

  const passwordOk = await verifyLaravelPassword(password, userRow.password)
  if (!passwordOk) return null

  const commercialCode = String(userRow.code || '').trim() || null
  return { code: commercialCode, role, commercial_code: commercialCode }
}

function signAppToken(user) {
  return jwt.sign(
    { code: user.code, role: user.role, commercial_code: user.commercial_code },
    getJwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || JWT_DEFAULT_EXPIRES_IN }
  )
}

function verifyAppToken(token) {
  try {
    return jwt.verify(token, getJwtSecret())
  } catch (error) {
    return null
  }
}

// Coeur de l'autorisation cote donnees : un manager voit/filtre exactement ce qu'il
// demande (acces complet), un commercial est TOUJOURS ramene a son propre code, quel
// que soit ce que le front a envoye -- protege meme si un appel API est bidouille/rejoue
// directement (curl, etc.) en dehors de l'UI.
function resolveAuthorizedCommercialCodes(user, requestedCodes) {
  if (!user) return []
  if (user.role === 'manager') {
    if (Array.isArray(requestedCodes)) return requestedCodes
    return requestedCodes ? [requestedCodes] : []
  }
  if (user.role === 'commercial') {
    return user.commercial_code ? [user.commercial_code] : []
  }
  return []
}

// Utilise pour les actions d'"execution terrain" (enregistrer l'issue d'une visite) : un
// manager peut toujours agir, un commercial seulement sur son propre commercial_code.
function isAuthorizedForCommercial(user, commercialCode) {
  if (!commercialCode) return false
  return resolveAuthorizedCommercialCodes(user, [commercialCode]).includes(commercialCode)
}

function extractBearerToken(req) {
  const header = (req.headers && req.headers.authorization) || ''
  const match = /^Bearer\s+(.+)$/i.exec(header)
  return match ? match[1].trim() : null
}

// Bypass de test double-garde : NODE_ENV doit valoir 'test' ET le flag explicite doit
// etre pose -- impossible a activer par erreur en production (les deux conditions sont
// necessaires, jamais l'une sans l'autre).
function isAuthTestBypassEnabled() {
  return process.env.NODE_ENV === 'test' && process.env.DISABLE_AUTH_FOR_TESTS === '1'
}

function verifyJwt(req, res, next) {
  if (isAuthTestBypassEnabled()) {
    req.user = { code: 'TEST-MANAGER', role: 'manager', commercial_code: null }
    return next()
  }

  const token = extractBearerToken(req)
  const payload = token ? verifyAppToken(token) : null
  if (!payload) {
    return res.status(401).json({ status: 'error', message: 'Non authentifie.' })
  }

  req.user = { code: payload.code, role: payload.role, commercial_code: payload.commercial_code }
  next()
}

function requireManager(req, res, next) {
  if (!req.user || req.user.role !== 'manager') {
    return res.status(403).json({ status: 'error', message: 'Action reservee au responsable.' })
  }
  next()
}

module.exports = {
  MANAGER_ROLE_CODES,
  resolveAppRole,
  normalizeBcryptHashTag,
  verifyLaravelPassword,
  authenticateUser,
  signAppToken,
  verifyAppToken,
  resolveAuthorizedCommercialCodes,
  isAuthorizedForCommercial,
  extractBearerToken,
  isAuthTestBypassEnabled,
  verifyJwt,
  requireManager
}
