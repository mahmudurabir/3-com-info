import express, { Request, Response, NextFunction } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import {
  readDatabase,
  writeDatabase,
  findAdminByIdentifier,
  normalizeIdentifier,
  sanitizeInputString,
  sanitizeAdminPublic,
  maskIdentifier,
  updateAdmin,
  addAdmin,
  deleteAdmin,
  addAuditLog,
  addSecurityAlert,
  createServerSession,
  getSession,
  invalidateSession,
  invalidateAllUserSessions,
  checkLockout,
  recordFailedLogin,
  resetFailedLogins,
  createMfaLoginChallengeNode,
  savePendingMfaSetupNode,
  generateTotpSecretNode,
  buildOtpAuthUriNode,
  verifyTotpCodeNode,
  generateRecoveryCodesNode,
  verifyAndConsumeRecoveryCodeNode,
  encryptMfaSecretNode,
  decryptMfaSecretNode,
  isMfaRequiredForRoleNode,
  createPasswordResetToken,
  verifyAndUsePasswordResetToken,
  purgeUserPasswordResets,
  createDatabaseBackup,
  restoreDatabaseBackup,
  MAX_SESSION_LIFESPAN_MS,
  StoredAdminRecord
} from './src/db/centralDb';
import { findUserByOrQuery, registerUser, comparePassword, hashPassword } from './src/db/userModel';
import { AdminAccount, AuditLogEntry, CustomerRequest } from './src/types';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';
const RUNTIME_JWT_SECRET = crypto.randomBytes(32).toString('hex');
const envJwtSecret = (process.env.JWT_SECRET || '').trim();
if (isProd && envJwtSecret.length < 16) {
  console.warn(
    '[Security] JWT_SECRET (min 16 chars) is not set; using an ephemeral in-memory 256-bit key for this instance. Configure JWT_SECRET in production secrets for persistent sessions across restarts.'
  );
}
const JWT_SECRET = envJwtSecret.length >= 16 ? envJwtSecret : RUNTIME_JWT_SECRET;

function isHttpsRequest(req: Request): boolean {
  const protoHeader = (req.headers['x-forwarded-proto'] as string) || '';
  return req.secure || protoHeader.split(',')[0].trim() === 'https';
}

function getSessionCookieOptions(req: Request, includeMaxAge = true, maxAgeMs = MAX_SESSION_LIFESPAN_MS) {
  const isHttps = isHttpsRequest(req);
  const hostHeader = (req.get('host') || '').split(':')[0];
  const isIframePreview = isHttps && hostHeader.endsWith('.run.app');
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: (isIframePreview ? 'none' : 'lax') as 'none' | 'lax',
    ...(isIframePreview ? { partitioned: true } : {}),
    path: '/',
    ...(includeMaxAge ? { maxAge: maxAgeMs } : {})
  };
}

// -----------------------------------------------------------------------------
// 1. INFRASTRUCTURE & SECURITY HEADERS
// -----------------------------------------------------------------------------
const scriptSources = [
  "'self'",
  ...(isProd ? [] : ["'unsafe-inline'", "'unsafe-eval'"]),
  'https://apis.google.com',
  'https://maps.googleapis.com',
  'https://*.googleapis.com',
  'https://*.gstatic.com',
  'https://www.google.com'
];

const connectSources = [
  "'self'",
  'https://open.er-api.com',
  'https://cdn.jsdelivr.net',
  'https://maps.googleapis.com',
  'https://*.googleapis.com',
  'https://*.gstatic.com',
  'https://www.google.com',
  ...(isProd ? [] : ['ws:', 'wss:'])
];

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: scriptSources,
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://*.gstatic.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://*.gstatic.com', 'data:'],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://images.unsplash.com',
          'https://maps.googleapis.com',
          'https://*.gstatic.com',
          'https://*.googleapis.com',
          'https://*.googleusercontent.com',
          'https://*.ggpht.com'
        ],
        connectSrc: connectSources,
        workerSrc: ["'self'", 'blob:'],
        frameSrc: ["'self'", 'https://www.google.com', 'https://maps.google.com', 'https://*.google.com'],
        frameAncestors: [
          "'self'",
          'https://*.google.com',
          'https://*.run.app',
          'https://aistudio.google.com',
          'https://*.aistudio.google.com'
        ],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    dnsPrefetchControl: { allow: false },
    frameguard: false,
    hidePoweredBy: true,
    hsts: isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    noSniff: true,
    originAgentCluster: true,
    permittedCrossDomainPolicies: { permittedPolicies: 'none' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    xssFilter: false
  })
);

app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: true, limit: '64kb' }));
app.use(cookieParser());

// Strict CORS allowlist (never '*' with credentials, never arbitrary Origin reflection)
app.use('/api/', (req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originUrl = new URL(origin);
      const reqHost = req.get('host') || '';
      const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (originUrl.host === reqHost || allowedOrigins.includes(originUrl.origin)) {
        res.setHeader('Access-Control-Allow-Origin', originUrl.origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      }
      res.setHeader('Vary', 'Origin');
    } catch {
      // Ignore malformed origin
    }
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// -----------------------------------------------------------------------------
// 2. RATE LIMITING & BOT MITIGATION
// -----------------------------------------------------------------------------
const rateLimitValidateOptions = {
  xForwardedForHeader: false,
  forwardedHeader: false,
  trustProxy: false
};

const globalApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateOptions,
  message: { error: 'Trop de requêtes depuis cette adresse IP. Veuillez patienter.' }
});
app.use('/api/', globalApiLimiter);

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateOptions,
  message: { error: "Trop de tentatives d'authentification. Veuillez patienter quelques minutes." }
});
app.use('/api/auth/login', authRateLimiter);
app.use('/api/auth/bootstrap-admin', authRateLimiter);
app.use('/api/auth/register', authRateLimiter);
app.use('/api/auth/forgot-password', authRateLimiter);
app.use('/api/auth/reset-password', authRateLimiter);
app.use('/api/auth/mfa-verify', authRateLimiter);

const crmRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateOptions,
  message: { error: 'Trop de demandes envoyées depuis cette adresse IP. Veuillez patienter quelques minutes.' }
});

const uploadRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateOptions,
  message: { error: "Limite d'envoi de fichiers atteinte. Réessayez plus tard." }
});

// -----------------------------------------------------------------------------
// 3. CSRF & ORIGIN VALIDATION MIDDLEWARE
// -----------------------------------------------------------------------------
app.use('/api/', (req: Request, res: Response, next: NextFunction) => {
  const mutatingMethods = ['POST', 'PUT', 'DELETE', 'PATCH'];
  if (mutatingMethods.includes(req.method)) {
    const origin = req.headers.origin;
    const expectedHost = (req.get('host') || '').trim();
    const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (origin && expectedHost) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host !== expectedHost && !allowedOrigins.includes(originUrl.origin)) {
          addSecurityAlert({
            severity: 'high',
            type: 'CSRF_ORIGIN_MISMATCH',
            message: `Tentative CSRF bloquée : Origin (${originUrl.host}) ne correspond pas à Host (${expectedHost})`,
            ip: req.ip
          });
          return res.status(403).json({ error: 'Échec de la validation de sécurité CSRF.' });
        }
      } catch {
        return res.status(403).json({ error: 'Origine de requête non valide.' });
      }
    }

    const isPublicEndpoint =
      req.path.startsWith('/auth/login') ||
      req.path.startsWith('/auth/bootstrap-admin') ||
      req.path.startsWith('/auth/register') ||
      req.path.startsWith('/auth/forgot-password') ||
      req.path.startsWith('/auth/reset-password') ||
      req.path.startsWith('/auth/mfa-verify') ||
      req.path === '/crm/requests';

    if (!isPublicEndpoint && req.cookies?.['session_token'] && !origin) {
      const hasCustomHeader = req.headers['x-requested-with'] === 'XMLHttpRequest';
      const hasBearer = typeof req.headers['authorization'] === 'string' && req.headers['authorization'].startsWith('Bearer ');
      if (!hasCustomHeader && !hasBearer) {
        return res.status(403).json({ error: 'En-tête de protection CSRF manquant.' });
      }
    }
  }
  next();
});

// -----------------------------------------------------------------------------
// 4. AUTHENTICATION & ROLE-BASED ACCESS CONTROL (RBAC) MIDDLEWARES
// -----------------------------------------------------------------------------
export interface AuthenticatedUser {
  id: string;
  username: string;
  email: string;
  role: string;
  name: string;
  sessionId: string;
  scope: 'full' | 'mfa_setup';
  mfaEnabled: boolean;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

function createAuthMiddleware(allowMfaSetupScope = false) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    let token = req.cookies['session_token'];
    if (!token) {
      const authHeader = req.headers['authorization'];
      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
      }
    }

    if (!token) {
      return res.status(401).json({ error: 'Session non authentifiée. Veuillez vous connecter.' });
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET) as {
        id: string;
        sessionId: string;
        scope?: 'full' | 'mfa_setup';
      };

      if (!decoded || !decoded.sessionId) {
        res.clearCookie('session_token', getSessionCookieOptions(req, false));
        return res.status(401).json({ error: 'Session invalide ou corrompue.' });
      }

      const session = getSession(decoded.sessionId);
      if (!session || !session.isValid) {
        res.clearCookie('session_token', getSessionCookieOptions(req, false));
        return res.status(401).json({ error: 'Session expirée ou révoquée. Veuillez vous reconnecter.' });
      }

      const db = readDatabase();
      const admin = db.admins.find((a) => a.id === session.userId);
      if (!admin || admin.status === 'suspended') {
        invalidateSession(session.sessionId);
        res.clearCookie('session_token', getSessionCookieOptions(req, false));
        return res.status(403).json({ error: "Ce compte est suspendu ou n'existe plus." });
      }

      const mfaEnabled = Boolean(admin.mfaEnabled && admin.mfaSecretEnc);
      const mfaRequired = isMfaRequiredForRoleNode(admin.role);
      const effectiveScope: 'full' | 'mfa_setup' =
        session.scope === 'mfa_setup' || decoded.scope === 'mfa_setup' || (mfaRequired && !mfaEnabled)
          ? 'mfa_setup'
          : 'full';

      if (effectiveScope === 'mfa_setup' && !allowMfaSetupScope) {
        return res.status(403).json({
          error: "Authentification à deux facteurs (2FA) requise pour ce rôle. Veuillez configurer votre 2FA d'abord.",
          mfaSetupRequired: true
        });
      }

      req.user = {
        id: admin.id,
        username: admin.username,
        email: admin.email,
        role: admin.role,
        name: admin.name,
        sessionId: session.sessionId,
        scope: effectiveScope,
        mfaEnabled
      };

      next();
    } catch {
      res.clearCookie('session_token', getSessionCookieOptions(req, false));
      return res.status(401).json({ error: 'Session expirée. Veuillez vous reconnecter.' });
    }
  };
}

export const authenticateSession = createAuthMiddleware(false);
export const authenticateAllowMfaSetup = createAuthMiddleware(true);

export const requireRole = (...allowedRoles: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentification requise.' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      addSecurityAlert({
        severity: 'medium',
        type: 'UNAUTHORIZED_PRIVILEGE_ATTEMPT',
        message: `Accès refusé pour @${req.user.username} (Rôle: ${req.user.role})`,
        userId: req.user.id,
        ip: req.ip
      });
      return res.status(403).json({
        error: `Accès interdit : cette action nécessite l'un des rôles suivants : ${allowedRoles.join(', ')}.`
      });
    }

    next();
  };
};

// -----------------------------------------------------------------------------
// 5. CENTRAL AUTHENTICATION, TOTP MFA & PASSWORD RECOVERY
// -----------------------------------------------------------------------------
app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const { identifier, password, mfaCode, mfaChallengeToken } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    if (!identifier) {
      return res.status(400).json({ error: 'Veuillez saisir votre identifiant ou adresse e-mail.' });
    }

    const sanitizedIdentifier = normalizeIdentifier(identifier);
    const trimmedPass = (password || '').trim();

    const lockout = checkLockout(sanitizedIdentifier, clientIp);
    if (lockout.isLocked) {
      const minutes = Math.ceil(lockout.remainingSeconds / 60);
      res.setHeader('Retry-After', String(lockout.remainingSeconds));
      return res.status(429).json({
        error: `Trop de tentatives échouées. Veuillez patienter ${minutes} minute(s).`
      });
    }

    const matchedAdmin = findUserByOrQuery(sanitizedIdentifier) as StoredAdminRecord | null;
    if (!matchedAdmin || matchedAdmin.status === 'suspended') {
      recordFailedLogin(sanitizedIdentifier, clientIp);
      return res.status(401).json({
        error: 'Identifiant ou mot de passe incorrect.'
      });
    }

    const isAuthorized = await comparePassword(trimmedPass, matchedAdmin.password);
    if (!isAuthorized) {
      const failed = recordFailedLogin(sanitizedIdentifier, clientIp);
      if (failed.isNowLocked) {
        res.setHeader('Retry-After', String(15 * 60));
        return res.status(429).json({ error: 'Trop de tentatives infructueuses. Veuillez patienter 15 minutes.' });
      }
      if (failed.backoffSeconds > 0) {
        res.setHeader('Retry-After', String(failed.backoffSeconds));
      }
      return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
    }

    resetFailedLogins(sanitizedIdentifier, clientIp);

    const mfaEnabled = Boolean(matchedAdmin.mfaEnabled && matchedAdmin.mfaSecretEnc);
    const mfaRequired = isMfaRequiredForRoleNode(matchedAdmin.role);

    if (mfaEnabled) {
      if (mfaChallengeToken && mfaCode) {
        const db = readDatabase();
        const ch = db.mfaChallenges.find((c) => c.challengeToken === mfaChallengeToken);
        if (!ch || ch.userId !== matchedAdmin.id || (ch.ipAddress && ch.ipAddress !== clientIp) || Date.now() > ch.expiresAt) {
          return res.status(401).json({ error: 'Défi MFA invalide ou expiré.' });
        }
        if (ch.attempts >= 5) {
          db.mfaChallenges = db.mfaChallenges.filter((c) => c.challengeToken !== mfaChallengeToken);
          writeDatabase(db);
          return res.status(429).json({ error: "Nombre maximal d'essais MFA dépassé." });
        }
        ch.attempts += 1;
        writeDatabase(db);

        const totpSecret = decryptMfaSecretNode(matchedAdmin.mfaSecretEnc!, matchedAdmin.id);
        const totpRes = verifyTotpCodeNode(totpSecret, mfaCode, matchedAdmin.mfaLastUsedStep);
        let verified = totpRes.valid;
        if (totpRes.valid && typeof totpRes.matchedStep === 'number') {
          updateAdmin(matchedAdmin.id, { mfaLastUsedStep: totpRes.matchedStep });
        } else {
          const recRes = verifyAndConsumeRecoveryCodeNode(mfaCode, matchedAdmin.mfaRecoveryHashes);
          if (recRes.valid) {
            verified = true;
            updateAdmin(matchedAdmin.id, { mfaRecoveryHashes: recRes.remainingHashes || [] });
          }
        }
        if (!verified) {
          return res.status(401).json({ error: 'Code MFA ou code de secours incorrect.' });
        }
        const postDb = readDatabase();
        postDb.mfaChallenges = postDb.mfaChallenges.filter((c) => c.challengeToken !== mfaChallengeToken);
        writeDatabase(postDb);
      } else {
        const challengeToken = createMfaLoginChallengeNode(matchedAdmin.id, clientIp);
        return res.json({
          requireMfa: true,
          mfaChallengeToken: challengeToken,
          message: "Code d'authentification 2FA (application TOTP ou code de secours) requis."
        });
      }
    }

    const scope: 'full' | 'mfa_setup' = mfaRequired && !mfaEnabled ? 'mfa_setup' : 'full';
    const ttlMs = scope === 'mfa_setup' ? 15 * 60 * 1000 : MAX_SESSION_LIFESPAN_MS;

    const newSession = createServerSession({
      userId: matchedAdmin.id,
      username: matchedAdmin.username,
      email: matchedAdmin.email,
      name: matchedAdmin.name,
      role: matchedAdmin.role,
      ipAddress: clientIp,
      userAgent: req.headers['user-agent'],
      mfaVerified: mfaEnabled,
      scope,
      ttlMs
    });

    const nowIso = new Date().toISOString();
    updateAdmin(matchedAdmin.id, { lastLoginAt: nowIso });

    const token = jwt.sign(
      {
        id: matchedAdmin.id,
        username: matchedAdmin.username,
        email: matchedAdmin.email,
        name: matchedAdmin.name,
        role: matchedAdmin.role,
        sessionId: newSession.sessionId,
        scope
      },
      JWT_SECRET,
      { expiresIn: Math.floor(ttlMs / 1000) }
    );

    res.cookie('session_token', token, getSessionCookieOptions(req, true, ttlMs));

    addAuditLog({
      id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      timestamp: nowIso,
      formattedTime: new Date().toLocaleString('fr-FR'),
      adminId: matchedAdmin.id,
      adminUsername: matchedAdmin.username,
      adminName: matchedAdmin.name,
      adminRole: matchedAdmin.role,
      action: 'LOGIN',
      summary:
        scope === 'mfa_setup'
          ? `Connexion partielle en attente d'activation 2FA (@${matchedAdmin.username})`
          : `Connexion sécurisée réussie (@${matchedAdmin.username})`,
      details: `Rôle : ${matchedAdmin.role} • 2FA : ${mfaEnabled ? 'Vérifiée' : 'À configurer'}`
    });

    return res.json({
      success: true,
      token,
      mfaSetupRequired: scope === 'mfa_setup',
      admin: { ...sanitizeAdminPublic(matchedAdmin), lastLoginAt: nowIso },
      role: matchedAdmin.role
    });
  } catch (error) {
    console.error('Server login error:', error);
    return res.status(500).json({ error: 'Une erreur interne est survenue lors de la connexion.' });
  }
});

app.post('/api/auth/mfa-verify', async (req: Request, res: Response) => {
  try {
    const { challengeToken, code } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    if (!challengeToken || !code) {
      return res.status(400).json({ error: 'Jeton de défi et code 2FA requis.' });
    }

    const db = readDatabase();
    const ch = db.mfaChallenges.find((c) => c.challengeToken === challengeToken);
    if (!ch || (ch.ipAddress && ch.ipAddress !== clientIp) || Date.now() > ch.expiresAt) {
      return res.status(401).json({ error: 'Défi MFA invalide ou expiré.' });
    }
    if (ch.attempts >= 5) {
      db.mfaChallenges = db.mfaChallenges.filter((c) => c.challengeToken !== challengeToken);
      writeDatabase(db);
      return res.status(429).json({ error: "Nombre maximal d'essais MFA dépassé." });
    }

    ch.attempts += 1;
    writeDatabase(db);

    const user = db.admins.find((a) => a.id === ch.userId);
    if (!user || user.status === 'suspended' || !user.mfaEnabled || !user.mfaSecretEnc) {
      return res.status(403).json({ error: 'Compte invalide ou MFA non active.' });
    }

    const totpSecret = decryptMfaSecretNode(user.mfaSecretEnc, user.id);
    const totpRes = verifyTotpCodeNode(totpSecret, code, user.mfaLastUsedStep);
    let verified = totpRes.valid;
    let usedRecovery = false;
    if (totpRes.valid && typeof totpRes.matchedStep === 'number') {
      updateAdmin(user.id, { mfaLastUsedStep: totpRes.matchedStep });
    } else {
      const recRes = verifyAndConsumeRecoveryCodeNode(code, user.mfaRecoveryHashes);
      if (recRes.valid) {
        verified = true;
        usedRecovery = true;
        updateAdmin(user.id, { mfaRecoveryHashes: recRes.remainingHashes || [] });
      }
    }

    if (!verified) {
      return res.status(401).json({ error: 'Code 2FA ou code de secours incorrect.' });
    }

    const latestDb = readDatabase();
    latestDb.mfaChallenges = latestDb.mfaChallenges.filter((c) => c.challengeToken !== challengeToken);
    writeDatabase(latestDb);

    const nowIso = new Date().toISOString();
    const newSession = createServerSession({
      userId: user.id,
      username: user.username,
      email: user.email,
      name: user.name,
      role: user.role,
      ipAddress: clientIp,
      userAgent: req.headers['user-agent'],
      mfaVerified: true,
      scope: 'full'
    });
    updateAdmin(user.id, { lastLoginAt: nowIso });

    const token = jwt.sign(
      {
        id: user.id,
        username: user.username,
        email: user.email,
        name: user.name,
        role: user.role,
        sessionId: newSession.sessionId,
        scope: 'full'
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.cookie('session_token', token, getSessionCookieOptions(req, true));

    addAuditLog({
      id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      timestamp: nowIso,
      formattedTime: new Date().toLocaleString('fr-FR'),
      adminId: user.id,
      adminUsername: user.username,
      adminName: user.name,
      adminRole: user.role,
      action: 'LOGIN',
      summary: `Connexion 2FA validée pour @${user.username}`,
      details: usedRecovery ? 'Validation via code de secours à usage unique' : 'Validation via code TOTP'
    });

    return res.json({
      success: true,
      token,
      admin: { ...sanitizeAdminPublic(user), lastLoginAt: nowIso },
      role: user.role
    });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la validation MFA.' });
  }
});

app.post('/api/auth/mfa/setup', authenticateAllowMfaSetup, (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const secret = generateTotpSecretNode();
    const { plainCodes, hashedCodes } = generateRecoveryCodesNode(8);
    const pendingEnc = encryptMfaSecretNode(secret, `${user.id}:pending`);

    savePendingMfaSetupNode(
      user.sessionId,
      user.id,
      JSON.stringify({ pendingEnc, hashedCodes }),
      req.ip
    );

    const otpauthUrl = buildOtpAuthUriNode(`${user.username} (${user.email})`, secret);
    return res.json({
      success: true,
      secret,
      otpauthUrl,
      recoveryCodes: plainCodes
    });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la configuration 2FA.' });
  }
});

app.post('/api/auth/mfa/confirm', authenticateAllowMfaSetup, (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const { code } = req.body as { code?: string };
    const setupKey = `setup:${user.sessionId}`;
    const db = readDatabase();
    const pending = db.mfaChallenges.find((c) => c.challengeToken === setupKey && c.userId === user.id);

    if (!pending || Date.now() > pending.expiresAt) {
      return res.status(400).json({ error: 'Session de configuration 2FA expirée. Veuillez recommencer.' });
    }
    if (pending.attempts >= 5) {
      db.mfaChallenges = db.mfaChallenges.filter((c) => c.challengeToken !== setupKey);
      writeDatabase(db);
      return res.status(429).json({ error: 'Trop de codes erronés. Relancez la configuration 2FA.' });
    }
    pending.attempts += 1;
    writeDatabase(db);

    const { pendingEnc, hashedCodes } = JSON.parse(pending.codeHash) as {
      pendingEnc: string;
      hashedCodes: string[];
    };
    const secret = decryptMfaSecretNode(pendingEnc, `${user.id}:pending`);
    const totpRes = verifyTotpCodeNode(secret, code || '', -1);
    if (!totpRes.valid) {
      return res.status(400).json({ error: 'Code à 6 chiffres incorrect. Vérifiez votre application.' });
    }

    const finalEnc = encryptMfaSecretNode(secret, user.id);
    updateAdmin(user.id, {
      mfaEnabled: true,
      mfaSecretEnc: finalEnc,
      mfaRecoveryHashes: hashedCodes,
      mfaLastUsedStep: totpRes.matchedStep ?? 0
    });

    const postDb = readDatabase();
    postDb.mfaChallenges = postDb.mfaChallenges.filter((c) => c.challengeToken !== setupKey);
    writeDatabase(postDb);

    invalidateSession(user.sessionId);
    const newSession = createServerSession({
      userId: user.id,
      username: user.username,
      email: user.email,
      name: user.name,
      role: user.role,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      mfaVerified: true,
      scope: 'full'
    });

    const newToken = jwt.sign(
      {
        id: user.id,
        username: user.username,
        email: user.email,
        name: user.name,
        role: user.role,
        sessionId: newSession.sessionId,
        scope: 'full'
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.cookie('session_token', newToken, getSessionCookieOptions(req, true));

    const updated = readDatabase().admins.find((a) => a.id === user.id);
    addAuditLog({
      id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      timestamp: new Date().toISOString(),
      formattedTime: new Date().toLocaleString('fr-FR'),
      adminId: user.id,
      adminUsername: user.username,
      adminName: user.name,
      adminRole: user.role as AdminAccount['role'],
      action: 'UPDATE_ADMIN',
      summary: `Double authentification 2FA (TOTP) activée pour @${user.username}`
    });

    return res.json({
      success: true,
      token: newToken,
      admin: updated ? sanitizeAdminPublic(updated) : undefined,
      message: 'Double authentification 2FA activée avec succès.'
    });
  } catch {
    return res.status(500).json({ error: "Erreur lors de l'activation 2FA." });
  }
});

app.post('/api/auth/mfa/disable', authenticateSession, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    if (isMfaRequiredForRoleNode(user.role)) {
      return res.status(403).json({
        error: 'La double authentification est obligatoire pour ce rôle et ne peut pas être désactivée.'
      });
    }
    const { currentPassword, code } = req.body as { currentPassword?: string; code?: string };
    if (!currentPassword || !code) {
      return res.status(400).json({ error: 'Mot de passe actuel et code 2FA requis.' });
    }
    const db = readDatabase();
    const adm = db.admins.find((a) => a.id === user.id);
    if (!adm || !adm.mfaEnabled || !adm.mfaSecretEnc) {
      return res.status(400).json({ error: 'MFA non activée.' });
    }
    const passOk = await comparePassword(currentPassword.trim(), adm.password);
    if (!passOk) {
      return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
    }
    const secret = decryptMfaSecretNode(adm.mfaSecretEnc, adm.id);
    let codeOk = verifyTotpCodeNode(secret, code, adm.mfaLastUsedStep).valid;
    if (!codeOk) {
      codeOk = verifyAndConsumeRecoveryCodeNode(code, adm.mfaRecoveryHashes).valid;
    }
    if (!codeOk) {
      return res.status(401).json({ error: 'Code 2FA incorrect.' });
    }
    updateAdmin(adm.id, { mfaEnabled: false, mfaSecretEnc: null, mfaRecoveryHashes: [] });
    return res.json({ success: true, message: 'Double authentification désactivée.' });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la désactivation 2FA.' });
  }
});

app.get('/api/auth/verify', authenticateAllowMfaSetup, (req: AuthRequest, res: Response) => {
  try {
    const db = readDatabase();
    const admin = db.admins.find((a) => a.id === req.user?.id);

    if (!admin || admin.status === 'suspended') {
      return res.status(401).json({ valid: false, error: 'Compte introuvable ou suspendu.' });
    }

    return res.json({
      valid: true,
      mfaSetupRequired: req.user?.scope === 'mfa_setup',
      admin: sanitizeAdminPublic(admin),
      role: admin.role,
      sessionId: req.user?.sessionId
    });
  } catch {
    return res.status(500).json({ valid: false, error: 'Erreur de vérification de session.' });
  }
});

app.post('/api/auth/logout', (req: AuthRequest, res: Response) => {
  try {
    let token = req.cookies?.['session_token'];
    if (!token) {
      const authHeader = req.headers['authorization'];
      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.slice(7).trim();
      }
    }
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as { sessionId?: string };
        if (decoded?.sessionId) {
          invalidateSession(decoded.sessionId);
        }
      } catch {}
    }

    res.clearCookie('session_token', getSessionCookieOptions(req, false));
    return res.json({ success: true, message: 'Déconnexion réussie.' });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la déconnexion.' });
  }
});

app.get('/api/auth/setup-status', (_req: Request, res: Response) => {
  try {
    const db = readDatabase();
    const hasEnvPass = Boolean((process.env.ADMIN_INITIAL_PASSWORD || '').trim());
    return res.json({ needsSetup: db.admins.length === 0 && !hasEnvPass });
  } catch {
    return res.status(500).json({ needsSetup: false });
  }
});

app.post('/api/auth/bootstrap-admin', async (req: Request, res: Response) => {
  try {
    const db = readDatabase();
    const hasEnvPass = Boolean((process.env.ADMIN_INITIAL_PASSWORD || '').trim());
    if (db.admins.length > 0 || hasEnvPass) {
      return res.status(403).json({
        error: "L'administration est déjà initialisée. Veuillez vous connecter."
      });
    }

    const { identifier, password, name } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Veuillez saisir un identifiant et un mot de passe (min. 8 caractères).' });
    }

    const result = await registerUser({
      identifier,
      password,
      name,
      isBootstrap: true
    });

    if (result.error || !result.user) {
      return res.status(400).json({ error: result.error || "Erreur lors de l'initialisation." });
    }

    const newUser = result.user;
    const mfaRequired = isMfaRequiredForRoleNode(newUser.role);
    const scope: 'full' | 'mfa_setup' = mfaRequired ? 'mfa_setup' : 'full';
    const ttlMs = scope === 'mfa_setup' ? 15 * 60 * 1000 : MAX_SESSION_LIFESPAN_MS;

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const session = createServerSession({
      userId: newUser.id,
      username: newUser.username,
      email: newUser.email,
      name: newUser.name,
      role: newUser.role,
      ipAddress: clientIp,
      userAgent: req.headers['user-agent'],
      mfaVerified: false,
      scope,
      ttlMs
    });

    const token = jwt.sign(
      {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
        sessionId: session.sessionId,
        scope
      },
      JWT_SECRET,
      { expiresIn: Math.floor(ttlMs / 1000) }
    );

    res.cookie('session_token', token, getSessionCookieOptions(req, true, ttlMs));

    addAuditLog({
      id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      timestamp: new Date().toISOString(),
      formattedTime: new Date().toLocaleString('fr-FR'),
      adminId: newUser.id,
      adminUsername: newUser.username,
      adminName: newUser.name,
      adminRole: newUser.role,
      action: 'CREATE_ADMIN',
      summary: `Initialisation du Super Admin (@${newUser.username})`,
      details: `Rôle : ${newUser.role}`
    });

    return res.status(201).json({
      success: true,
      token,
      mfaSetupRequired: scope === 'mfa_setup',
      admin: sanitizeAdminPublic(newUser),
      role: newUser.role
    });
  } catch (error) {
    console.error('Server bootstrap error:', error);
    return res.status(500).json({ error: "Erreur lors de l'initialisation du compte administrateur." });
  }
});

app.post('/api/auth/register', (_req: Request, res: Response) => {
  return res.status(403).json({
    error: "L'inscription publique est désactivée. Les comptes d'équipe doivent être créés par un Super Administrateur."
  });
});

app.post('/api/auth/forgot-password', async (req: Request, res: Response) => {
  try {
    const { identifier } = req.body;
    if (!identifier) {
      return res.status(400).json({ error: 'Veuillez saisir votre adresse e-mail ou identifiant.' });
    }

    const genericResponse = {
      success: true,
      message: 'Si cet identifiant correspond à un compte actif, des instructions de réinitialisation ont été envoyées par e-mail.'
    };

    const cleanId = normalizeIdentifier(identifier);
    const user = findUserByOrQuery(cleanId);
    if (!user || user.status === 'suspended') {
      return res.json(genericResponse);
    }

    const rawToken = createPasswordResetToken(user.id);
    const resendKey = (process.env.RESEND_API_KEY || '').trim();
    const resendFrom = (process.env.RESEND_FROM_EMAIL || '').trim() || '3 Communes Boutique <onboarding@resend.dev>';
    const appOrigin = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    let emailSent = false;

    if (resendKey) {
      try {
        const resp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: resendFrom,
            to: [user.email],
            subject: '[3 Communes Informatique] Réinitialisation de votre mot de passe',
            text: [
              `Bonjour ${user.name},`,
              '',
              `Voici votre jeton unique de réinitialisation (valable 1 heure) :`,
              '',
              rawToken,
              '',
              `Rendez-vous sur ${appOrigin} -> Espace Administration -> Mot de passe oublié.`
            ].join('\n')
          })
        });
        emailSent = resp.ok;
      } catch {
        emailSent = false;
      }
    } else {
      addSecurityAlert({
        severity: 'medium',
        type: 'EMAIL_PROVIDER_UNCONFIGURED',
        message: 'Demande de réinitialisation sans fournisseur Resend configuré.',
        ip: req.ip,
        userId: user.id
      });
    }

    addAuditLog({
      id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      timestamp: new Date().toISOString(),
      formattedTime: new Date().toLocaleString('fr-FR'),
      adminId: user.id,
      adminUsername: user.username,
      adminName: user.name,
      adminRole: user.role,
      action: 'RESET_SYSTEM',
      summary: `Demande de réinitialisation générée pour @${user.username}`,
      details: emailSent ? 'E-mail sécurisé envoyé (jeton unique valide 1h).' : 'Jeton généré (service e-mail non configuré).'
    });

    return res.json(genericResponse);
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la demande de réinitialisation.' });
  }
});

app.post('/api/auth/reset-password', async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Jeton de réinitialisation et nouveau mot de passe requis.' });
    }
    if (newPassword.trim().length < 8) {
      return res.status(400).json({ error: 'Le nouveau mot de passe doit comporter au moins 8 caractères.' });
    }

    const result = verifyAndUsePasswordResetToken(token);
    if (!result.success || !result.userId) {
      return res.status(400).json({ error: result.error || 'Jeton invalide ou expiré.' });
    }

    const hashedPassword = await hashPassword(newPassword.trim());
    const updated = updateAdmin(result.userId, { password: hashedPassword });
    if (!updated) {
      return res.status(404).json({ error: 'Utilisateur introuvable.' });
    }

    invalidateAllUserSessions(result.userId);
    purgeUserPasswordResets(result.userId);

    addAuditLog({
      id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      timestamp: new Date().toISOString(),
      formattedTime: new Date().toLocaleString('fr-FR'),
      adminId: updated.id,
      adminUsername: updated.username,
      adminName: updated.name,
      adminRole: updated.role,
      action: 'UPDATE_ADMIN',
      summary: `Mot de passe réinitialisé avec succès pour @${updated.username}`,
      details: 'Toutes les sessions antérieures ont été révoquées.'
    });

    return res.json({ success: true, message: 'Votre mot de passe a été réinitialisé avec succès.' });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la réinitialisation du mot de passe.' });
  }
});

// -----------------------------------------------------------------------------
// 6. PROTECTED ADMINISTRATIVE & RBAC ENDPOINTS
// -----------------------------------------------------------------------------
app.get(
  '/api/auth/admins',
  authenticateSession,
  requireRole('Super Admin', 'Store Manager'),
  (_req: AuthRequest, res: Response) => {
    try {
      const db = readDatabase();
      return res.json({ admins: db.admins.map(sanitizeAdminPublic) });
    } catch {
      return res.status(500).json({ error: 'Impossible de récupérer la liste des administrateurs.' });
    }
  }
);

app.post(
  '/api/auth/admins',
  authenticateSession,
  requireRole('Super Admin'),
  async (req: AuthRequest, res: Response) => {
    try {
      const { name, username, email, role, password, avatarColor } = req.body;
      if (!name || !username || !password) {
        return res.status(400).json({ error: 'Tous les champs obligatoires doivent être renseignés.' });
      }
      if (password.trim().length < 8) {
        return res.status(400).json({ error: 'Le mot de passe administrateur doit contenir au moins 8 caractères.' });
      }

      const cleanUsername = normalizeIdentifier(username).replace(/[^a-z0-9_.-]/g, '');
      const cleanEmail = (email || '').trim().toLowerCase() || `${cleanUsername}@3communes.fr`;
      if (!cleanUsername) {
        return res.status(400).json({ error: 'Identifiant invalide.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Adresse e-mail invalide.' });
      }

      const db = readDatabase();
      if (
        db.admins.some(
          (a) => a.username.toLowerCase() === cleanUsername || (a.email || '').toLowerCase() === cleanEmail
        )
      ) {
        return res.status(409).json({ error: 'Un compte utilise déjà cet identifiant ou cette adresse e-mail.' });
      }

      const allowedRoles: AdminAccount['role'][] = ['Super Admin', 'Store Manager', 'Staff'];
      const safeRole: AdminAccount['role'] = allowedRoles.includes(role) ? role : 'Staff';
      const hashedPassword = await hashPassword(password.trim());

      const newAccount: StoredAdminRecord = {
        id: 'admin-' + Date.now(),
        username: cleanUsername,
        name: sanitizeInputString(name).slice(0, 100),
        email: cleanEmail,
        role: safeRole,
        password: hashedPassword,
        avatarColor: typeof avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(avatarColor) ? avatarColor : '#3f704d',
        createdAt: new Date().toISOString(),
        status: 'active',
        mfaEnabled: false
      };

      addAdmin(newAccount);

      addAuditLog({
        id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        timestamp: new Date().toISOString(),
        formattedTime: new Date().toLocaleString('fr-FR'),
        adminId: req.user?.id || 'admin',
        adminUsername: req.user?.username || 'admin',
        adminName: req.user?.name || 'Direction',
        adminRole: (req.user?.role as AdminAccount['role']) || 'Super Admin',
        action: 'CREATE_ADMIN',
        summary: `Création du compte administrateur "@${newAccount.username}" (${newAccount.name})`,
        details: `Rôle : ${newAccount.role}`
      });

      return res.status(201).json({ success: true, admin: sanitizeAdminPublic(newAccount) });
    } catch {
      return res.status(500).json({ error: 'Erreur lors de la création du compte administrateur.' });
    }
  }
);

app.put('/api/auth/admins/:id', authenticateSession, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const actingRole = req.user?.role;
    const isSelf = req.user?.id === id;

    if (actingRole !== 'Super Admin' && !isSelf) {
      return res.status(403).json({ error: 'Vous ne pouvez modifier que votre propre compte.' });
    }

    const db = readDatabase();
    const existing = db.admins.find((a) => a.id === id);
    if (!existing) {
      return res.status(404).json({ error: 'Administrateur introuvable.' });
    }

    const rawUpdates = req.body && typeof req.body === 'object' ? req.body : {};
    const updates: Partial<StoredAdminRecord> = {};

    if (typeof rawUpdates.name === 'string' && rawUpdates.name.trim()) {
      updates.name = sanitizeInputString(rawUpdates.name).slice(0, 100);
    }
    if (typeof rawUpdates.avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(rawUpdates.avatarColor)) {
      updates.avatarColor = rawUpdates.avatarColor;
    }

    if (actingRole === 'Super Admin') {
      const allowedRoles: AdminAccount['role'][] = ['Super Admin', 'Store Manager', 'Staff'];
      if (allowedRoles.includes(rawUpdates.role)) {
        updates.role = rawUpdates.role;
      }
      if (rawUpdates.status === 'active' || rawUpdates.status === 'suspended') {
        updates.status = rawUpdates.status;
      }
    }

    let shouldRevokeSessions = updates.status === 'suspended' || (updates.role && updates.role !== existing.role);

    if (rawUpdates.password && typeof rawUpdates.password === 'string') {
      if (actingRole !== 'Super Admin') {
        if (
          typeof rawUpdates.currentPassword !== 'string' ||
          !(await comparePassword(rawUpdates.currentPassword.trim(), existing.password))
        ) {
          return res.status(401).json({ error: 'Mot de passe actuel requis ou incorrect.' });
        }
      }
      if (rawUpdates.password.trim().length < 8) {
        return res.status(400).json({ error: 'Le nouveau mot de passe doit comporter au moins 8 caractères.' });
      }
      updates.password = await hashPassword(rawUpdates.password.trim());
      shouldRevokeSessions = true;
    }

    const updated = updateAdmin(id, updates);
    if (!updated) {
      return res.status(404).json({ error: 'Administrateur introuvable.' });
    }

    if (shouldRevokeSessions) {
      invalidateAllUserSessions(id);
      purgeUserPasswordResets(id);
    }

    return res.json({ success: true, admin: sanitizeAdminPublic(updated) });
  } catch {
    return res.status(500).json({ error: "Erreur lors de la mise à jour de l'administrateur." });
  }
});

app.delete(
  '/api/auth/admins/:id',
  authenticateSession,
  requireRole('Super Admin'),
  (req: AuthRequest, res: Response) => {
    try {
      const { id } = req.params;
      const success = deleteAdmin(id);

      if (!success) {
        return res.status(403).json({ error: 'Impossible de supprimer le Super Admin permanent.' });
      }

      invalidateAllUserSessions(id);

      addAuditLog({
        id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        timestamp: new Date().toISOString(),
        formattedTime: new Date().toLocaleString('fr-FR'),
        adminId: req.user?.id || 'admin',
        adminUsername: req.user?.username || 'admin',
        adminName: req.user?.name || 'Direction',
        adminRole: (req.user?.role as AdminAccount['role']) || 'Super Admin',
        action: 'DELETE_ADMIN',
        summary: `Suppression du compte administrateur ID: ${sanitizeInputString(id).slice(0, 64)}`,
        details: 'Opération validée par le Super Admin.'
      });

      return res.json({ success: true, message: 'Administrateur supprimé avec succès.' });
    } catch {
      return res.status(500).json({ error: "Erreur lors de la suppression de l'administrateur." });
    }
  }
);

app.get(
  '/api/auth/audit-logs',
  authenticateSession,
  requireRole('Super Admin', 'Store Manager'),
  (_req: AuthRequest, res: Response) => {
    try {
      const db = readDatabase();
      return res.json({ auditLogs: db.auditLogs || [] });
    } catch {
      return res.status(500).json({ error: "Impossible de récupérer les journaux d'audit." });
    }
  }
);

const ALLOWED_CLIENT_AUDIT_ACTIONS = new Set([
  'ADD_PRODUCT',
  'UPDATE_PRODUCT',
  'DELETE_PRODUCT',
  'RESET_PRODUCTS',
  'ADD_CATEGORY',
  'DELETE_CATEGORY',
  'UPDATE_REPAIRS',
  'UPDATE_PRINT_PRICING',
  'UPDATE_MONEY_SETTINGS',
  'UPDATE_SLIDER',
  'UPDATE_STORE_SETTINGS'
]);

app.post(
  '/api/auth/audit-logs',
  authenticateSession,
  requireRole('Super Admin', 'Store Manager', 'Staff'),
  (req: AuthRequest, res: Response) => {
    try {
      const entry = req.body as Partial<AuditLogEntry>;
      if (!entry || typeof entry.action !== 'string' || !ALLOWED_CLIENT_AUDIT_ACTIONS.has(entry.action)) {
        return res.status(400).json({ error: "Action d'audit non autorisée." });
      }
      const nowIso = new Date().toISOString();
      addAuditLog({
        id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        timestamp: nowIso,
        formattedTime: new Date().toLocaleString('fr-FR'),
        adminId: req.user!.id,
        adminUsername: req.user!.username,
        adminName: req.user!.name,
        adminRole: req.user!.role as AdminAccount['role'],
        action: entry.action as AuditLogEntry['action'],
        summary: sanitizeInputString(entry.summary || entry.action).slice(0, 240),
        details: entry.details ? sanitizeInputString(entry.details).slice(0, 400) : undefined,
        targetItemName: entry.targetItemName ? sanitizeInputString(entry.targetItemName).slice(0, 120) : undefined
      });
      return res.json({ success: true });
    } catch {
      return res.status(500).json({ error: "Erreur d'enregistrement de l'audit." });
    }
  }
);

// -----------------------------------------------------------------------------
// 7. SECURITY MONITORING & ENCRYPTED BACKUPS
// -----------------------------------------------------------------------------
app.get(
  '/api/admin/security-alerts',
  authenticateSession,
  requireRole('Super Admin'),
  (_req: AuthRequest, res: Response) => {
    try {
      const db = readDatabase();
      return res.json({
        securityAlerts: db.securityAlerts || [],
        total: (db.securityAlerts || []).length
      });
    } catch {
      return res.status(500).json({ error: 'Impossible de récupérer les alertes de sécurité.' });
    }
  }
);

app.get(
  '/api/admin/backups',
  authenticateSession,
  requireRole('Super Admin'),
  (_req: AuthRequest, res: Response) => {
    try {
      const db = readDatabase();
      return res.json({ backups: db.backups || [] });
    } catch {
      return res.status(500).json({ error: 'Impossible de récupérer la liste des sauvegardes.' });
    }
  }
);

app.post(
  '/api/admin/backup-now',
  authenticateSession,
  requireRole('Super Admin'),
  (req: AuthRequest, res: Response) => {
    try {
      const backupMeta = createDatabaseBackup();
      addAuditLog({
        id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        timestamp: new Date().toISOString(),
        formattedTime: new Date().toLocaleString('fr-FR'),
        adminId: req.user!.id,
        adminUsername: req.user!.username,
        adminName: req.user!.name,
        adminRole: req.user!.role as AdminAccount['role'],
        action: 'BACKUP_CREATED',
        summary: `Sauvegarde chiffrée AES-256-GCM créée (${backupMeta.filename})`
      });
      return res.json({ success: true, backup: backupMeta });
    } catch (err: unknown) {
      console.error('Backup error:', err);
      return res.status(500).json({ error: 'Échec de la création de la sauvegarde.' });
    }
  }
);

app.post(
  '/api/admin/restore-backup',
  authenticateSession,
  requireRole('Super Admin'),
  (req: AuthRequest, res: Response) => {
    try {
      const { filename, verifyOnly } = req.body as { filename?: string; verifyOnly?: boolean };
      if (!filename) {
        return res.status(400).json({ error: 'Nom du fichier de sauvegarde requis.' });
      }

      const result = restoreDatabaseBackup(filename, Boolean(verifyOnly));
      if (!result.success) {
        return res.status(400).json({ error: result.error });
      }

      if (!verifyOnly) {
        addAuditLog({
          id: 'audit-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
          timestamp: new Date().toISOString(),
          formattedTime: new Date().toLocaleString('fr-FR'),
          adminId: req.user!.id,
          adminUsername: req.user!.username,
          adminName: req.user!.name,
          adminRole: req.user!.role as AdminAccount['role'],
          action: 'BACKUP_RESTORED',
          summary: `Restauration vérifiée effectuée depuis ${filename}`
        });
      }

      return res.json({
        success: true,
        message: verifyOnly ? 'Sauvegarde déchiffrée et vérifiée.' : 'Base de données restaurée sans perte de données.',
        checksum: result.restoredChecksum,
        preRestoreSnapshot: result.preRestoreSnapshot
      });
    } catch {
      return res.status(500).json({ error: 'Erreur lors de la restauration.' });
    }
  }
);

// -----------------------------------------------------------------------------
// 8. CRM & CUSTOMER INQUIRIES PROTECTION (RBAC + STRICT IDOR PREVENTION)
// -----------------------------------------------------------------------------
app.get(
  '/api/crm/requests',
  authenticateSession,
  requireRole('Super Admin', 'Store Manager', 'Staff'),
  (_req: AuthRequest, res: Response) => {
    try {
      const db = readDatabase();
      return res.json({ requests: db.customerRequests || [] });
    } catch {
      return res.status(500).json({ error: 'Erreur lors de la récupération des commandes.' });
    }
  }
);

app.get('/api/crm/my-requests', authenticateSession, (req: AuthRequest, res: Response) => {
  try {
    const db = readDatabase();
    const myRequests = (db.customerRequests || []).filter((r) => r.createdByUserId === req.user!.id);
    return res.json({ requests: myRequests });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la récupération de vos commandes.' });
  }
});

app.post('/api/crm/requests', crmRateLimiter, (req: Request, res: Response) => {
  try {
    const {
      id,
      type,
      customerName,
      customerPhone,
      customerEmail,
      customerLocation,
      title,
      details,
      quantity,
      totalPrice,
      deliveryMethod,
      paymentMethod,
      channel
    } = req.body;

    if (!customerName || !customerPhone || !title) {
      return res.status(400).json({ error: 'Veuillez renseigner votre nom, téléphone et le produit/service.' });
    }

    const sanitizedName = sanitizeInputString(customerName).slice(0, 120);
    const sanitizedPhone = sanitizeInputString(customerPhone).slice(0, 40);
    const sanitizedEmail =
      customerEmail && customerEmail !== 'Not specified' ? sanitizeInputString(customerEmail).slice(0, 150) : undefined;
    const sanitizedLocation = customerLocation ? sanitizeInputString(customerLocation).slice(0, 250) : undefined;
    const sanitizedTitle = sanitizeInputString(title).slice(0, 200);
    const sanitizedDetails = details ? sanitizeInputString(details).slice(0, 2000) : undefined;
    if (!sanitizedName || !sanitizedPhone || !sanitizedTitle) {
      return res.status(400).json({ error: 'Informations de commande invalides.' });
    }

    let createdByUserId: string | undefined;
    const rawCookieToken = req.cookies?.['session_token'] as string | undefined;
    const rawAuth = req.headers.authorization;
    const candidateToken = rawCookieToken || (rawAuth?.startsWith('Bearer ') ? rawAuth.slice(7).trim() : undefined);
    if (candidateToken) {
      try {
        const decoded = jwt.verify(candidateToken, JWT_SECRET) as { id?: string; sessionId?: string };
        if (decoded?.sessionId && getSession(decoded.sessionId)?.isValid) {
          createdByUserId = decoded.id;
        }
      } catch {}
    }

    const allowedTypes = ['order', 'repair_booking', 'product_request', 'print_order', 'money_transfer'] as const;
    const safeType = allowedTypes.includes(type) ? type : 'product_request';
    const rawId = typeof id === 'string' ? id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : '';
    const generatedId = `${safeType === 'order' ? 'ORD-3CI-' : safeType === 'repair_booking' ? 'REP-3CI-' : 'REQ-'}${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex')}`;
    const finalId = rawId || generatedId;

    const allowedChannels = ['web', 'whatsapp', 'email'] as const;
    const safeChannel = allowedChannels.includes(channel) ? channel : 'web';
    const parsedQty = Math.floor(Number(quantity) || 1);
    const safeQty = Math.min(999, Math.max(1, Number.isFinite(parsedQty) ? parsedQty : 1));
    const parsedTotal = Number(totalPrice) || 0;
    const safeTotal = Number.isFinite(parsedTotal) ? Math.min(100000, Math.max(0, Math.round(parsedTotal * 100) / 100)) : 0;

    const db = readDatabase();
    if (!db.customerRequests) db.customerRequests = [];

    if (db.customerRequests.some((r) => r.id === finalId)) {
      return res.status(409).json({ error: 'Une commande avec cette référence existe déjà.' });
    }

    const newRequest: CustomerRequest = {
      id: finalId,
      type: safeType as CustomerRequest['type'],
      customerName: sanitizedName,
      customerPhone: sanitizedPhone,
      customerEmail: sanitizedEmail,
      customerLocation: sanitizedLocation,
      title: sanitizedTitle,
      details: sanitizedDetails,
      quantity: safeQty,
      totalPrice: safeTotal,
      deliveryMethod: deliveryMethod === 'delivery' ? 'delivery' : 'pickup',
      paymentMethod: paymentMethod === 'online' ? 'online' : 'counter',
      date: new Date().toISOString(),
      status: 'new',
      channel: safeChannel,
      ...(createdByUserId ? { createdByUserId } : {})
    };

    db.customerRequests.unshift(newRequest);
    writeDatabase(db);

    const storeEmail = '3communesinfo@gmail.com';
    const subject = `[3 Communes] Nouvelle commande ${newRequest.id} - ${newRequest.title}`;
    const modeLabel = newRequest.deliveryMethod === 'delivery' ? 'Livraison express' : 'Retrait boutique';
    const paymentLabel = newRequest.paymentMethod === 'online' ? 'En ligne / CB' : 'Au comptoir';
    const resendKey = (process.env.RESEND_API_KEY || '').trim();
    const resendFrom = (process.env.RESEND_FROM_EMAIL || '').trim() || '3 Communes Boutique <onboarding@resend.dev>';
    const appOrigin = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

    void (async () => {
      try {
        if (resendKey) {
          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${resendKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: resendFrom,
              to: [storeEmail],
              subject,
              text: [
                `Référence : ${newRequest.id}`,
                `Commande : ${newRequest.title} (x${newRequest.quantity})`,
                `Total : ${(newRequest.totalPrice || 0).toFixed(2)} €`,
                `Client : ${newRequest.customerName} (${newRequest.customerPhone})`,
                `Localisation : ${newRequest.customerLocation || 'Non renseignée'}`,
                `Mode : ${modeLabel} • Paiement : ${paymentLabel}`,
                `Détails : ${newRequest.details || '-'}`
              ].join('\n')
            })
          });
        } else if (!isProd) {
          await fetch(`https://formsubmit.co/ajax/${storeEmail}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              Origin: appOrigin,
              Referer: appOrigin
            },
            body: JSON.stringify({
              _subject: subject,
              _template: 'table',
              _captcha: 'false',
              Reference: newRequest.id,
              Client: newRequest.customerName,
              Telephone: newRequest.customerPhone,
              Email: newRequest.customerEmail || 'Non renseigné',
              Localisation: newRequest.customerLocation || 'Non renseignée',
              Commande: newRequest.title,
              Quantite: String(newRequest.quantity || 1),
              Total: `${(newRequest.totalPrice || 0).toFixed(2)} €`,
              Mode: modeLabel,
              Paiement: paymentLabel,
              Details: newRequest.details || '-'
            })
          });
        }
      } catch {
        // Non-blocking
      }
    })();

    return res.status(201).json({ success: true, request: newRequest, emailTarget: storeEmail });
  } catch {
    return res.status(500).json({ error: "Erreur lors de l'enregistrement de votre demande." });
  }
});

app.patch(
  '/api/crm/requests/:id',
  authenticateSession,
  requireRole('Super Admin', 'Store Manager', 'Staff'),
  (req: AuthRequest, res: Response) => {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const validStatuses = ['new', 'contacted', 'completed', 'cancelled'];
      if (!validStatuses.includes(status)) {
        return res.status(400).json({ error: 'Statut de commande non valide.' });
      }
      const db = readDatabase();
      const target = (db.customerRequests || []).find((r) => r.id === id);
      if (!target) {
        return res.status(404).json({ error: 'Demande introuvable.' });
      }
      target.status = status;
      writeDatabase(db);
      return res.json({ success: true, request: target });
    } catch {
      return res.status(500).json({ error: 'Erreur lors de la mise à jour.' });
    }
  }
);

app.delete(
  '/api/crm/requests/:id',
  authenticateSession,
  requireRole('Super Admin', 'Store Manager'),
  (req: AuthRequest, res: Response) => {
    try {
      const { id } = req.params;
      const db = readDatabase();
      const initialCount = (db.customerRequests || []).length;
      db.customerRequests = (db.customerRequests || []).filter((r) => r.id !== id);
      if (db.customerRequests.length === initialCount) {
        return res.status(404).json({ error: 'Demande introuvable.' });
      }
      writeDatabase(db);
      return res.json({ success: true });
    } catch {
      return res.status(500).json({ error: 'Erreur lors de la suppression.' });
    }
  }
);

// -----------------------------------------------------------------------------
// 9. PRIVATE CUSTOMER UPLOADS (OUTSIDE PUBLIC WEB ROOT + AUTHZ PROTECTED)
// -----------------------------------------------------------------------------
const PRIVATE_UPLOADS_DIR = path.resolve(__dirname, 'data', 'private_uploads');
if (!fs.existsSync(PRIVATE_UPLOADS_DIR)) {
  fs.mkdirSync(PRIVATE_UPLOADS_DIR, { recursive: true });
}
const STRICT_UPLOAD_NAME_REGEX = /^doc_[a-zA-Z0-9_-]{12,64}\.(jpg|png|webp|pdf)$/i;
const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

app.post(
  '/api/upload',
  uploadRateLimiter,
  authenticateSession,
  (req: AuthRequest, res: Response, next: NextFunction) => {
    const contentType = (req.headers['content-type'] || '').toLowerCase();
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedMimes.some((m) => contentType.includes(m))) {
      return res.status(415).json({
        error: 'Format de fichier non autorisé. Formats acceptés : JPEG, PNG, WebP, PDF.'
      });
    }
    next();
  },
  express.raw({ type: ['image/*', 'application/pdf'], limit: '2mb' }),
  (req: AuthRequest, res: Response) => {
    try {
      const contentType = (req.headers['content-type'] || '').toLowerCase();
      const buffer = req.body as Buffer;

      if (!buffer || buffer.length === 0) {
        return res.status(400).json({ error: 'Aucun contenu de fichier reçu.' });
      }
      if (buffer.length > 2 * 1024 * 1024) {
        return res.status(413).json({ error: 'La taille du fichier dépasse la limite de 2 Mo.' });
      }

      let ext = '';
      let canonicalMime = '';
      if (contentType.includes('image/jpeg')) {
        if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
          return res.status(400).json({ error: 'Fichier JPEG corrompu ou signature invalide.' });
        }
        ext = '.jpg';
        canonicalMime = 'image/jpeg';
      } else if (contentType.includes('image/png')) {
        if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
          return res.status(400).json({ error: 'Fichier PNG corrompu ou signature invalide.' });
        }
        ext = '.png';
        canonicalMime = 'image/png';
      } else if (contentType.includes('image/webp')) {
        const header = buffer.subarray(0, 12).toString('ascii');
        if (!header.startsWith('RIFF') || !header.endsWith('WEBP')) {
          return res.status(400).json({ error: 'Fichier WebP corrompu ou signature invalide.' });
        }
        ext = '.webp';
        canonicalMime = 'image/webp';
      } else if (contentType.includes('application/pdf')) {
        if (buffer[0] !== 0x25 || buffer[1] !== 0x50 || buffer[2] !== 0x44 || buffer[3] !== 0x46) {
          return res.status(400).json({ error: 'Fichier PDF corrompu ou signature invalide.' });
        }
        ext = '.pdf';
        canonicalMime = 'application/pdf';
      } else {
        return res.status(415).json({
          error: 'Format de fichier non autorisé. Formats acceptés : JPEG, PNG, WebP, PDF.'
        });
      }

      const safeFilename = `doc_${crypto.randomUUID()}${ext}`;
      const filePath = path.resolve(PRIVATE_UPLOADS_DIR, safeFilename);
      if (!filePath.startsWith(PRIVATE_UPLOADS_DIR + path.sep)) {
        return res.status(400).json({ error: 'Chemin de fichier invalide.' });
      }

      fs.writeFileSync(filePath, buffer);

      const db = readDatabase();
      if (!db.uploadsMeta) db.uploadsMeta = [];
      db.uploadsMeta.unshift({
        filename: safeFilename,
        contentType: canonicalMime,
        uploadedBy: req.user!.id,
        createdAt: new Date().toISOString()
      });
      writeDatabase(db);

      return res.status(201).json({
        success: true,
        filename: safeFilename,
        url: `/uploads/${safeFilename}`
      });
    } catch {
      return res.status(500).json({ error: "Erreur lors de l'enregistrement du fichier." });
    }
  }
);

app.get('/uploads/:filename', authenticateSession, (req: AuthRequest, res: Response) => {
  try {
    const rawName = String(req.params.filename || '');
    if (
      !rawName ||
      rawName.includes('..') ||
      rawName.includes('/') ||
      rawName.includes('\\') ||
      !STRICT_UPLOAD_NAME_REGEX.test(rawName)
    ) {
      return res.status(404).send('Not found');
    }

    const filePath = path.resolve(PRIVATE_UPLOADS_DIR, rawName);
    if (!filePath.startsWith(PRIVATE_UPLOADS_DIR + path.sep) || !fs.existsSync(filePath)) {
      return res.status(404).send('Not found');
    }

    const db = readDatabase();
    const meta = (db.uploadsMeta || []).find((m) => m.filename === rawName);
    const isManagerOrSuper = ['Super Admin', 'Store Manager'].includes(req.user!.role);
    const isOwner = Boolean(meta && meta.uploadedBy === req.user!.id);

    // Require explicit owner match or Super Admin / Store Manager role
    if (!isManagerOrSuper && !isOwner) {
      return res.status(403).send('Forbidden');
    }

    const ext = path.extname(rawName).toLowerCase();
    const safeMime = meta?.contentType || MIME_BY_EXT[ext] || 'application/octet-stream';
    const disposition = safeMime === 'application/pdf' ? 'attachment' : 'inline';

    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Disposition', `${disposition}; filename="${rawName}"`);
    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");

    return res.sendFile(filePath);
  } catch {
    return res.status(500).send('Error reading file');
  }
});

// -----------------------------------------------------------------------------
// 10. PRIVACY & GDPR COMPLIANCE
// -----------------------------------------------------------------------------
app.get('/api/gdpr/export-my-data', authenticateSession, (req: AuthRequest, res: Response) => {
  try {
    const db = readDatabase();
    const userId = req.user!.id;
    const userAccount = db.admins.find((a) => a.id === userId);
    const userRequests = (db.customerRequests || []).filter((r) => r.createdByUserId === userId);
    const userLogs = (db.auditLogs || []).filter((l) => l.adminId === userId);

    return res.json({
      exportDate: new Date().toISOString(),
      subject: userAccount ? sanitizeAdminPublic(userAccount) : null,
      requests: userRequests,
      logs: userLogs
    });
  } catch {
    return res.status(500).json({ error: "Erreur lors de l'export des données." });
  }
});

app.delete('/api/gdpr/delete-my-data', authenticateSession, (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Non authentifié.' });

    if (req.user?.username.toLowerCase() === 'admin' || req.user?.email.toLowerCase() === '3communesinfo@gmail.com') {
      return res.status(403).json({ error: 'Le compte Super Admin permanent ne peut pas être supprimé.' });
    }

    const db = readDatabase();
    db.admins = db.admins.filter((a) => a.id !== userId);
    db.sessions = db.sessions.filter((s) => s.userId !== userId);
    writeDatabase(db);

    res.clearCookie('session_token', getSessionCookieOptions(req, false));
    return res.json({ success: true, message: 'Vos données personnelles ont été supprimées.' });
  } catch {
    return res.status(500).json({ error: 'Erreur lors de la suppression de vos données.' });
  }
});

app.get('/api/health', (_req: Request, res: Response) => {
  try {
    const db = readDatabase();
    return res.json({
      ok: true,
      runtime: 'node-express',
      hasDb: true,
      dbReady: true,
      adminCount: db.admins.length
    });
  } catch {
    return res.status(500).json({ ok: false, runtime: 'node-express', hasDb: true, dbReady: false });
  }
});

// -----------------------------------------------------------------------------
// 11. VITE SPA MIDDLEWARE / PRODUCTION STATIC FILE SERVING
// -----------------------------------------------------------------------------
async function startServer() {
  try {
    const initialBackup = createDatabaseBackup();
    console.log(`[Security] Automated encrypted backup created: ${initialBackup.filename} (${initialBackup.sizeBytes} bytes)`);
  } catch (backupErr) {
    console.warn('[Security] Notice on initial backup creation:', backupErr);
  }

  if (isProd) {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[3 Communes Server] Running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
