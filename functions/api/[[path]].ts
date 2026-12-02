// Cloudflare Pages Function Edge API Router (Web Standards + Cloudflare D1)
import {
  D1Database,
  EdgeEnv,
  AdminRow,
  EncryptedEnvelope,
  MAX_SESSION_LIFESPAN_MS,
  MAX_FAILED_ATTEMPTS,
  MAX_IP_FAILED_ATTEMPTS,
  FAILED_ATTEMPT_WINDOW_MS,
  LOCKOUT_DURATION_MS,
  MAX_JSON_BODY_BYTES,
  randomHex,
  sha256Hex,
  maskIdentifier,
  hashPasswordEdge,
  verifyPasswordEdge,
  needsPasswordUpgrade,
  encryptAes256Gcm,
  decryptAes256Gcm,
  getJwtSecretFromEnv,
  getBackupSecretFromEnv,
  getMfaEncryptionSecret,
  generateTotpSecret,
  buildOtpAuthUri,
  verifyTotpCode,
  generateRecoveryCodes,
  verifyAndConsumeRecoveryCode,
  isMfaRequiredForRole,
  signJwtEdge,
  verifyJwtEdge,
  normalizeIdentifier,
  sanitizeInputString,
  parseCookies,
  buildSessionCookie,
  buildClearCookie,
  getCorsHeaders,
  jsonResponse,
  checkEdgeRateLimit,
  authenticateEdgeRequest,
  dispatchTransactionalEmailEdge
} from '../_shared/security';

interface PagesContext {
  request: Request;
  env: EdgeEnv;
  params: {
    path?: string | string[];
  };
  waitUntil?: (promise: Promise<unknown>) => void;
}

const decoder = new TextDecoder();

function mapAdminRowToPublic(row: AdminRow) {
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    email: row.email,
    role: row.role,
    avatarColor: row.avatar_color || '#3f704d',
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    status: row.status,
    mfaEnabled: row.mfa_enabled === 1
  };
}

async function readBoundedJson<T = Record<string, unknown>>(
  request: Request
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const lenHeader = request.headers.get('Content-Length');
  if (lenHeader) {
    const parsedLen = parseInt(lenHeader, 10);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_JSON_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Corps de requête trop volumineux (max 64 Ko).' };
    }
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_JSON_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Corps de requête trop volumineux (max 64 Ko).' };
  }
  if (buf.byteLength === 0) {
    return { ok: true, data: {} as T };
  }
  try {
    const parsed = JSON.parse(decoder.decode(buf)) as T;
    return { ok: true, data: parsed ?? ({} as T) };
  } catch {
    return { ok: false, status: 400, error: 'Format JSON invalide.' };
  }
}

let schemaReadyInIsolate = false;

async function ensureSeedData(db: D1Database, env: EdgeEnv): Promise<void> {
  if (!schemaReadyInIsolate) {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS admins (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL DEFAULT 'Staff',
        password TEXT NOT NULL,
        avatar_color TEXT DEFAULT '#3f704d',
        created_at TEXT NOT NULL,
        updated_at TEXT,
        last_login_at TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        mfa_enabled INTEGER NOT NULL DEFAULT 0,
        mfa_secret_enc TEXT,
        mfa_recovery_hashes TEXT,
        mfa_last_used_step INTEGER
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_admins_username ON admins(LOWER(username))`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_admins_email ON admins(LOWER(email))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        is_valid INTEGER NOT NULL DEFAULT 1,
        mfa_verified INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'full'
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS failed_logins (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        first_attempt_at INTEGER NOT NULL,
        locked_until INTEGER
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS password_resets (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS mfa_challenges (
        challenge_token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        ip_address TEXT,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        formatted_time TEXT NOT NULL,
        admin_id TEXT NOT NULL,
        admin_username TEXT NOT NULL,
        admin_name TEXT NOT NULL,
        admin_role TEXT NOT NULL,
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT,
        target_item_name TEXT
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS security_alerts (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        severity TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        ip TEXT,
        user_agent TEXT,
        user_id TEXT,
        metadata TEXT
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_alerts_timestamp ON security_alerts(timestamp DESC)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS customer_requests (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        customer_email TEXT,
        customer_location TEXT,
        title TEXT NOT NULL,
        details TEXT,
        quantity INTEGER DEFAULT 1,
        total_price REAL DEFAULT 0,
        delivery_method TEXT DEFAULT 'pickup',
        payment_method TEXT DEFAULT 'counter',
        date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new',
        channel TEXT DEFAULT 'web',
        created_by_user_id TEXT
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_requests_date ON customer_requests(date DESC)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        filename TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        encryption_version INTEGER NOT NULL DEFAULT 2
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS uploads (
        filename TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        data_base64 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        uploaded_by TEXT
      )`)
    ]);

    const additiveAlters = [
      'ALTER TABLE customer_requests ADD COLUMN customer_location TEXT',
      'ALTER TABLE customer_requests ADD COLUMN created_by_user_id TEXT',
      'ALTER TABLE admins ADD COLUMN mfa_enabled INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE admins ADD COLUMN mfa_secret_enc TEXT',
      'ALTER TABLE admins ADD COLUMN mfa_recovery_hashes TEXT',
      'ALTER TABLE admins ADD COLUMN mfa_last_used_step INTEGER',
      'ALTER TABLE sessions ADD COLUMN mfa_verified INTEGER NOT NULL DEFAULT 0',
      "ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'",
      'ALTER TABLE mfa_challenges ADD COLUMN ip_address TEXT',
      'ALTER TABLE backups ADD COLUMN encryption_version INTEGER NOT NULL DEFAULT 1'
    ];
    for (const stmt of additiveAlters) {
      try {
        await db.prepare(stmt).run();
      } catch {
        // Column already exists
      }
    }

    try {
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_requests_owner ON customer_requests(created_by_user_id)').run();
    } catch {
      // Ignore
    }

    schemaReadyInIsolate = true;
  }

  const envPass = (env.ADMIN_INITIAL_PASSWORD || '').trim();
  if (envPass.length >= 8) {
    const existingRoot = await db
      .prepare("SELECT id FROM admins WHERE LOWER(username) = 'admin' OR LOWER(email) = '3communesinfo@gmail.com' LIMIT 1")
      .first();
    if (!existingRoot) {
      const passHash = await hashPasswordEdge(envPass);
      const now = new Date().toISOString();
      await db
        .prepare(
          `INSERT OR IGNORE INTO admins (id, username, name, email, role, password, avatar_color, created_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind('admin-1', 'admin', 'Direction Boutique', '3communesinfo@gmail.com', 'Super Admin', passHash, '#3f704d', now, 'active')
        .run();
    }
  }
}

async function findUserByOrQuery(db: D1Database, rawIdentifier: string): Promise<AdminRow | null> {
  const sanitized = normalizeIdentifier(rawIdentifier);
  if (!sanitized) return null;
  const row = await db
    .prepare('SELECT * FROM admins WHERE LOWER(username) = ? OR LOWER(email) = ? LIMIT 1')
    .bind(sanitized, sanitized)
    .first<AdminRow>();
  return row || null;
}

async function addAuditLog(
  db: D1Database,
  entry: {
    id?: string;
    adminId: string;
    adminUsername: string;
    adminName: string;
    adminRole: string;
    action: string;
    summary: string;
    details?: string;
    targetItemName?: string;
  }
): Promise<void> {
  const nowIso = new Date().toISOString();
  const id = entry.id || `audit-${Date.now()}-${randomHex(3)}`;
  const formattedTime = new Date().toLocaleString('fr-FR');
  await db
    .prepare(
      `INSERT INTO audit_logs (id, timestamp, formatted_time, admin_id, admin_username, admin_name, admin_role, action, summary, details, target_item_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      nowIso,
      formattedTime,
      entry.adminId,
      entry.adminUsername,
      entry.adminName,
      entry.adminRole,
      entry.action,
      entry.summary,
      entry.details || null,
      entry.targetItemName || null
    )
    .run();
}

async function addSecurityAlert(
  db: D1Database,
  alert: {
    severity: string;
    type: string;
    message: string;
    ip?: string;
    userId?: string;
  }
): Promise<void> {
  const id = `sec-${Date.now()}-${randomHex(3)}`;
  await db
    .prepare(
      `INSERT INTO security_alerts (id, timestamp, severity, type, message, ip, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, new Date().toISOString(), alert.severity, alert.type, alert.message, alert.ip || null, alert.userId || null)
    .run();
}

async function recordFailedAttempt(
  db: D1Database,
  identifier: string,
  ip: string
): Promise<{ attemptsCount: number; isNowLocked: boolean; backoffSeconds: number }> {
  // Composite identifier+IP key prevents remote attacker from locking out a victim account globally
  const keys = [`idip:${identifier}:${ip}`, `ip:${ip}`];
  const now = Date.now();
  let maxIdIpCount = 0;
  let isNowLocked = false;

  for (const key of keys) {
    const existing = await db
      .prepare('SELECT count, first_attempt_at FROM failed_logins WHERE key = ?')
      .bind(key)
      .first<{ count: number; first_attempt_at: number }>();

    let count = 1;
    let firstAttemptAt = now;
    if (existing && now - existing.first_attempt_at <= FAILED_ATTEMPT_WINDOW_MS) {
      count = existing.count + 1;
      firstAttemptAt = existing.first_attempt_at;
    }

    const limit = key.startsWith('ip:') ? MAX_IP_FAILED_ATTEMPTS : MAX_FAILED_ATTEMPTS;
    const lockedUntil = count >= limit ? now + LOCKOUT_DURATION_MS : null;
    if (lockedUntil) isNowLocked = true;
    if (key.startsWith('idip:')) maxIdIpCount = count;

    await db
      .prepare(
        `INSERT INTO failed_logins (key, count, first_attempt_at, locked_until)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET count = excluded.count, first_attempt_at = excluded.first_attempt_at, locked_until = excluded.locked_until`
      )
      .bind(key, count, firstAttemptAt, lockedUntil)
      .run();

    if (lockedUntil && key.startsWith('idip:')) {
      await addSecurityAlert(db, {
        severity: 'high',
        type: 'BRUTE_FORCE_LOCKOUT',
        message: `Verrouillage sécurité après ${count} tentatives échouées (${maskIdentifier(identifier)})`,
        ip
      });
    }
  }

  const backoffSeconds = maxIdIpCount >= 3 && !isNowLocked ? Math.min(30, 2 ** (maxIdIpCount - 2)) : 0;
  return { attemptsCount: maxIdIpCount, isNowLocked, backoffSeconds };
}

export const onRequest = async (context: PagesContext): Promise<Response> => {
  const { request, env, params } = context;
  const db = env.DB;
  const corsHeaders = getCorsHeaders(request, env);

  const pathParts = Array.isArray(params.path)
    ? params.path
    : typeof params.path === 'string'
      ? params.path.split('/').filter(Boolean)
      : [];
  const rawPathname = new URL(request.url).pathname;
  const subPath =
    pathParts.length > 0
      ? '/' + pathParts.join('/')
      : rawPathname.startsWith('/api/')
        ? rawPathname.slice(4)
        : rawPathname === '/api'
          ? '/'
          : '/';
  const method = request.method.toUpperCase();
  const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For')?.split(',')[0].trim() || 'unknown';

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Diagnostic endpoint (exposes only boolean readiness flags, never secrets)
  if (method === 'GET' && subPath === '/health') {
    const hasJwtSecret = Boolean(getJwtSecretFromEnv(env));
    const hasBackupKey = Boolean(getBackupSecretFromEnv(env));
    if (!db) {
      return jsonResponse(
        {
          ok: true,
          runtime: 'cloudflare-pages',
          hasDb: false,
          dbReady: false,
          hasJwtSecret,
          hasBackupKey,
          message: 'Binding D1 "DB" non configuré dans Cloudflare Pages -> Settings -> Bindings.'
        },
        200,
        corsHeaders
      );
    }
    try {
      await ensureSeedData(db, env);
      const countRow = await db.prepare('SELECT COUNT(*) as total FROM admins').first<{ total: number }>();
      return jsonResponse(
        {
          ok: true,
          runtime: 'cloudflare-pages',
          hasDb: true,
          dbReady: true,
          hasJwtSecret,
          hasBackupKey,
          adminCount: countRow?.total || 0
        },
        200,
        corsHeaders
      );
    } catch {
      return jsonResponse(
        {
          ok: false,
          runtime: 'cloudflare-pages',
          hasDb: true,
          dbReady: false,
          hasJwtSecret,
          hasBackupKey,
          message: "Erreur d'accès à la base D1."
        },
        500,
        corsHeaders
      );
    }
  }

  if (!db) {
    return jsonResponse(
      { error: 'Base de données Cloudflare D1 (binding DB) non configurée.' },
      503,
      corsHeaders
    );
  }

  const jwtSecret = getJwtSecretFromEnv(env);
  if (!jwtSecret) {
    return jsonResponse(
      { error: 'Configuration sécurité incomplète : secret JWT_SECRET non défini dans Cloudflare Secrets.' },
      503,
      corsHeaders
    );
  }

  // CSRF check using authoritative request URL host (no spoofable X-Forwarded-Host trust)
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const origin = request.headers.get('Origin');
    const requestHost = new URL(request.url).host;
    const extraAllowed = (env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (origin) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host !== requestHost && !extraAllowed.includes(originUrl.origin)) {
          return jsonResponse({ error: 'Échec de validation CSRF (Origin).' }, 403, corsHeaders);
        }
      } catch {
        return jsonResponse({ error: 'Origine de requête invalide.' }, 403, corsHeaders);
      }
    }

    const publicMutationPaths = [
      '/auth/login',
      '/auth/bootstrap-admin',
      '/auth/register',
      '/auth/forgot-password',
      '/auth/reset-password',
      '/auth/mfa-verify',
      '/crm/requests'
    ];
    const cookies = parseCookies(request.headers.get('Cookie'));
    const hasCustomHeader = request.headers.get('X-Requested-With') === 'XMLHttpRequest';
    const hasBearer = (request.headers.get('Authorization') || '').startsWith('Bearer ');
    if (!publicMutationPaths.includes(subPath) && cookies['session_token'] && !origin && !hasCustomHeader && !hasBearer) {
      return jsonResponse({ error: 'En-tête de validation CSRF manquant.' }, 403, corsHeaders);
    }
  }

  try {
    await ensureSeedData(db, env);

    // Global Edge rate limit (300 requests / minute / IP)
    const globalAllowed = await checkEdgeRateLimit(db, `global:${clientIp}`, 300, 60 * 1000);
    if (!globalAllowed) {
      return jsonResponse(
        { error: 'Trop de requêtes depuis cette adresse IP. Veuillez patienter.' },
        429,
        { ...corsHeaders, 'Retry-After': '60' }
      );
    }

    // -------------------------------------------------------------------------
    // POST /api/auth/login
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/auth/login') {
      const authRateOk = await checkEdgeRateLimit(db, `auth_login:${clientIp}`, 60, 15 * 60 * 1000);
      if (!authRateOk) {
        return jsonResponse({ error: 'Trop de tentatives. Réessayez plus tard.' }, 429, { ...corsHeaders, 'Retry-After': '300' });
      }

      const parsedBody = await readBoundedJson<{
        identifier?: string;
        password?: string;
        mfaCode?: string;
        mfaChallengeToken?: string;
      }>(request);
      if (!parsedBody.ok) {
        return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      }
      const body = parsedBody.data;
      const identifier = body.identifier || '';
      if (!identifier) {
        return jsonResponse({ error: 'Veuillez saisir votre identifiant ou adresse e-mail.' }, 400, corsHeaders);
      }

      const sanitizedIdentifier = normalizeIdentifier(identifier);
      const trimmedPass = (body.password || '').trim();
      const lockoutKeys = [`idip:${sanitizedIdentifier}:${clientIp}`, `ip:${clientIp}`];
      const now = Date.now();

      for (const key of lockoutKeys) {
        const lockRow = await db
          .prepare('SELECT locked_until FROM failed_logins WHERE key = ?')
          .bind(key)
          .first<{ locked_until?: number }>();
        if (lockRow?.locked_until && now < lockRow.locked_until) {
          const retryAfterSec = Math.max(1, Math.ceil((lockRow.locked_until - now) / 1000));
          const minutes = Math.ceil(retryAfterSec / 60);
          return jsonResponse(
            {
              error: `Trop de tentatives échouées. Veuillez patienter ${minutes} minute(s).`
            },
            429,
            { ...corsHeaders, 'Retry-After': String(retryAfterSec) }
          );
        }
      }

      const matchedAdmin = await findUserByOrQuery(db, sanitizedIdentifier);
      if (!matchedAdmin || matchedAdmin.status === 'suspended') {
        await recordFailedAttempt(db, sanitizedIdentifier, clientIp);
        return jsonResponse({ error: 'Identifiant ou mot de passe incorrect.' }, 401, corsHeaders);
      }

      const isAuthorized = await verifyPasswordEdge(trimmedPass, matchedAdmin.password);
      if (!isAuthorized) {
        const failed = await recordFailedAttempt(db, sanitizedIdentifier, clientIp);
        if (failed.isNowLocked) {
          return jsonResponse(
            { error: 'Trop de tentatives infructueuses. Veuillez patienter 15 minutes.' },
            429,
            { ...corsHeaders, 'Retry-After': String(Math.floor(LOCKOUT_DURATION_MS / 1000)) }
          );
        }
        const headers: Record<string, string> = { ...corsHeaders };
        if (failed.backoffSeconds > 0) headers['Retry-After'] = String(failed.backoffSeconds);
        return jsonResponse({ error: 'Identifiant ou mot de passe incorrect.' }, 401, headers);
      }

      // Reset composite lockouts on valid password
      await db
        .prepare('DELETE FROM failed_logins WHERE key IN (?, ?)')
        .bind(`idip:${sanitizedIdentifier}:${clientIp}`, `ip:${clientIp}`)
        .run();

      // Upgrade PBKDF2 iteration count if below 100,000
      if (needsPasswordUpgrade(matchedAdmin.password) && trimmedPass.length >= 4) {
        const newHash = await hashPasswordEdge(trimmedPass);
        await db.prepare('UPDATE admins SET password = ? WHERE id = ?').bind(newHash, matchedAdmin.id).run();
      }

      const mfaEnabled = matchedAdmin.mfa_enabled === 1 && Boolean(matchedAdmin.mfa_secret_enc);
      const mfaRequired = isMfaRequiredForRole(matchedAdmin.role, env);

      // Enforce MFA verification if enrolled
      if (mfaEnabled) {
        if (body.mfaChallengeToken && body.mfaCode) {
          const ch = await db
            .prepare('SELECT * FROM mfa_challenges WHERE challenge_token = ?')
            .bind(body.mfaChallengeToken)
            .first<{ challenge_token: string; user_id: string; ip_address?: string; expires_at: number; attempts: number }>();

          if (!ch || ch.user_id !== matchedAdmin.id || (ch.ip_address && ch.ip_address !== clientIp) || Date.now() > ch.expires_at) {
            return jsonResponse({ error: 'Défi MFA invalide ou expiré.' }, 401, corsHeaders);
          }
          if (ch.attempts >= 5) {
            await db.prepare('DELETE FROM mfa_challenges WHERE challenge_token = ?').bind(ch.challenge_token).run();
            return jsonResponse({ error: "Nombre maximal d'essais MFA dépassé." }, 429, corsHeaders);
          }

          await db.prepare('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE challenge_token = ?').bind(ch.challenge_token).run();

          const encSecretKey = getMfaEncryptionSecret(env);
          if (!encSecretKey || !matchedAdmin.mfa_secret_enc) {
            return jsonResponse({ error: 'Configuration MFA serveur invalide.' }, 503, corsHeaders);
          }
          const envelope = JSON.parse(matchedAdmin.mfa_secret_enc) as EncryptedEnvelope;
          const totpSecret = await decryptAes256Gcm(envelope, encSecretKey, '3communes-mfa-secret-v1', matchedAdmin.id);

          const totpRes = await verifyTotpCode(totpSecret, body.mfaCode, matchedAdmin.mfa_last_used_step);
          let verified = totpRes.valid;
          if (totpRes.valid && typeof totpRes.matchedStep === 'number') {
            await db.prepare('UPDATE admins SET mfa_last_used_step = ? WHERE id = ?').bind(totpRes.matchedStep, matchedAdmin.id).run();
          } else {
            const recRes = await verifyAndConsumeRecoveryCode(body.mfaCode, matchedAdmin.mfa_recovery_hashes);
            if (recRes.valid) {
              verified = true;
              await db
                .prepare('UPDATE admins SET mfa_recovery_hashes = ? WHERE id = ?')
                .bind(recRes.remainingHashesJson || '[]', matchedAdmin.id)
                .run();
            }
          }
          if (!verified) {
            return jsonResponse({ error: 'Code MFA ou code de secours incorrect.' }, 401, corsHeaders);
          }
          await db.prepare('DELETE FROM mfa_challenges WHERE challenge_token = ?').bind(ch.challenge_token).run();
        } else {
          const challengeToken = randomHex(32);
          const expiresAt = Date.now() + 5 * 60 * 1000;
          await db.batch([
            db.prepare('DELETE FROM mfa_challenges WHERE expires_at < ?').bind(Date.now()),
            db
              .prepare(
                'INSERT INTO mfa_challenges (challenge_token, user_id, code_hash, ip_address, expires_at, attempts) VALUES (?, ?, ?, ?, ?, 0)'
              )
              .bind(challengeToken, matchedAdmin.id, 'totp', clientIp, expiresAt)
          ]);

          return jsonResponse(
            {
              requireMfa: true,
              mfaChallengeToken: challengeToken,
              message: "Code d'authentification 2FA (application TOTP ou code de secours) requis."
            },
            200,
            corsHeaders
          );
        }
      }

      // Rotate session & enforce restricted mfa_setup scope if mandatory role lacks MFA
      const scope = mfaRequired && !mfaEnabled ? 'mfa_setup' : 'full';
      const sessionId = randomHex(32);
      const nowIso = new Date().toISOString();
      const ttlMs = scope === 'mfa_setup' ? 15 * 60 * 1000 : MAX_SESSION_LIFESPAN_MS;
      const expiresAtIso = new Date(Date.now() + ttlMs).toISOString();

      await db.batch([
        db
          .prepare(
            `INSERT INTO sessions (session_id, user_id, username, email, name, role, created_at, last_activity_at, expires_at, ip_address, user_agent, is_valid, mfa_verified, scope)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
          )
          .bind(
            sessionId,
            matchedAdmin.id,
            matchedAdmin.username,
            matchedAdmin.email,
            matchedAdmin.name,
            matchedAdmin.role,
            nowIso,
            nowIso,
            expiresAtIso,
            clientIp,
            request.headers.get('User-Agent') || '',
            mfaEnabled ? 1 : 0,
            scope
          ),
        db.prepare('UPDATE admins SET last_login_at = ? WHERE id = ?').bind(nowIso, matchedAdmin.id)
      ]);

      const token = await signJwtEdge(
        {
          id: matchedAdmin.id,
          username: matchedAdmin.username,
          email: matchedAdmin.email,
          name: matchedAdmin.name,
          role: matchedAdmin.role,
          sessionId,
          scope
        },
        jwtSecret,
        Math.floor(ttlMs / 1000)
      );

      await addAuditLog(db, {
        adminId: matchedAdmin.id,
        adminUsername: matchedAdmin.username,
        adminName: matchedAdmin.name,
        adminRole: matchedAdmin.role,
        action: 'LOGIN',
        summary:
          scope === 'mfa_setup'
            ? `Connexion partielle en attente d'activation 2FA (@${matchedAdmin.username})`
            : `Connexion sécurisée réussie pour @${matchedAdmin.username}`,
        details: `Rôle : ${matchedAdmin.role} • 2FA : ${mfaEnabled ? 'Vérifiée' : 'À configurer'}`
      });

      return jsonResponse(
        {
          success: true,
          token,
          mfaSetupRequired: scope === 'mfa_setup',
          admin: { ...mapAdminRowToPublic(matchedAdmin), lastLoginAt: nowIso },
          role: matchedAdmin.role
        },
        200,
        { ...corsHeaders, 'Set-Cookie': buildSessionCookie(token, request.url, Math.floor(ttlMs / 1000)) }
      );
    }

    // -------------------------------------------------------------------------
    // POST /api/auth/mfa-verify
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/auth/mfa-verify') {
      const allowed = await checkEdgeRateLimit(db, `mfa_verify:${clientIp}`, 30, 15 * 60 * 1000);
      if (!allowed) {
        return jsonResponse({ error: 'Trop de tentatives MFA. Patientez quelques minutes.' }, 429, corsHeaders);
      }

      const parsedBody = await readBoundedJson<{ challengeToken?: string; code?: string }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const { challengeToken, code } = parsedBody.data;
      if (!challengeToken || !code) {
        return jsonResponse({ error: 'Jeton de défi et code 2FA requis.' }, 400, corsHeaders);
      }

      const ch = await db
        .prepare('SELECT * FROM mfa_challenges WHERE challenge_token = ?')
        .bind(challengeToken)
        .first<{ challenge_token: string; user_id: string; ip_address?: string; expires_at: number; attempts: number }>();

      if (!ch || (ch.ip_address && ch.ip_address !== clientIp) || Date.now() > ch.expires_at) {
        return jsonResponse({ error: 'Défi MFA invalide ou expiré.' }, 401, corsHeaders);
      }

      if (ch.attempts >= 5) {
        await db.prepare('DELETE FROM mfa_challenges WHERE challenge_token = ?').bind(challengeToken).run();
        return jsonResponse({ error: "Nombre maximal d'essais MFA dépassé." }, 429, corsHeaders);
      }

      await db.prepare('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE challenge_token = ?').bind(challengeToken).run();

      const user = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(ch.user_id).first<AdminRow>();
      if (!user || user.status === 'suspended' || user.mfa_enabled !== 1 || !user.mfa_secret_enc) {
        return jsonResponse({ error: 'Compte invalide ou MFA non active.' }, 403, corsHeaders);
      }

      const encSecretKey = getMfaEncryptionSecret(env);
      if (!encSecretKey) {
        return jsonResponse({ error: 'Configuration MFA serveur indisponible.' }, 503, corsHeaders);
      }
      const envelope = JSON.parse(user.mfa_secret_enc) as EncryptedEnvelope;
      const totpSecret = await decryptAes256Gcm(envelope, encSecretKey, '3communes-mfa-secret-v1', user.id);

      const totpRes = await verifyTotpCode(totpSecret, code, user.mfa_last_used_step);
      let verified = totpRes.valid;
      let usedRecovery = false;
      if (totpRes.valid && typeof totpRes.matchedStep === 'number') {
        await db.prepare('UPDATE admins SET mfa_last_used_step = ? WHERE id = ?').bind(totpRes.matchedStep, user.id).run();
      } else {
        const recRes = await verifyAndConsumeRecoveryCode(code, user.mfa_recovery_hashes);
        if (recRes.valid) {
          verified = true;
          usedRecovery = true;
          await db
            .prepare('UPDATE admins SET mfa_recovery_hashes = ? WHERE id = ?')
            .bind(recRes.remainingHashesJson || '[]', user.id)
            .run();
        }
      }

      if (!verified) {
        return jsonResponse({ error: 'Code 2FA ou code de secours incorrect.' }, 401, corsHeaders);
      }

      await db.prepare('DELETE FROM mfa_challenges WHERE challenge_token = ?').bind(challengeToken).run();

      const sessionId = randomHex(32);
      const nowIso = new Date().toISOString();
      const expiresAtIso = new Date(Date.now() + MAX_SESSION_LIFESPAN_MS).toISOString();

      await db.batch([
        db
          .prepare(
            `INSERT INTO sessions (session_id, user_id, username, email, name, role, created_at, last_activity_at, expires_at, ip_address, user_agent, is_valid, mfa_verified, scope)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'full')`
          )
          .bind(
            sessionId,
            user.id,
            user.username,
            user.email,
            user.name,
            user.role,
            nowIso,
            nowIso,
            expiresAtIso,
            clientIp,
            request.headers.get('User-Agent') || ''
          ),
        db.prepare('UPDATE admins SET last_login_at = ? WHERE id = ?').bind(nowIso, user.id)
      ]);

      const token = await signJwtEdge(
        {
          id: user.id,
          username: user.username,
          email: user.email,
          name: user.name,
          role: user.role,
          sessionId,
          scope: 'full'
        },
        jwtSecret
      );

      await addAuditLog(db, {
        adminId: user.id,
        adminUsername: user.username,
        adminName: user.name,
        adminRole: user.role,
        action: 'LOGIN',
        summary: `Connexion 2FA validée pour @${user.username}`,
        details: usedRecovery ? 'Validation via code de secours à usage unique' : 'Validation via code TOTP'
      });

      return jsonResponse(
        {
          success: true,
          token,
          admin: { ...mapAdminRowToPublic(user), lastLoginAt: nowIso },
          role: user.role
        },
        200,
        { ...corsHeaders, 'Set-Cookie': buildSessionCookie(token, request.url) }
      );
    }

    // -------------------------------------------------------------------------
    // POST /api/auth/mfa/setup & /confirm & /disable
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/auth/mfa/setup') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env, true);
      if (!auth.user || !auth.adminRow) {
        return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      }

      const encSecretKey = getMfaEncryptionSecret(env);
      if (!encSecretKey) {
        return jsonResponse({ error: 'Clé de chiffrement MFA non configurée.' }, 503, corsHeaders);
      }

      const secret = generateTotpSecret();
      const { plainCodes, hashedCodes } = await generateRecoveryCodes(8);
      const pendingEnc = await encryptAes256Gcm(secret, encSecretKey, '3communes-mfa-secret-v1', `${auth.user.id}:pending`);
      const setupKey = `setup:${auth.user.sessionId}`;

      await db
        .prepare(
          `INSERT INTO mfa_challenges (challenge_token, user_id, code_hash, ip_address, expires_at, attempts)
           VALUES (?, ?, ?, ?, ?, 0)
           ON CONFLICT(challenge_token) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`
        )
        .bind(setupKey, auth.user.id, JSON.stringify({ pendingEnc, hashedCodes }), clientIp, Date.now() + 15 * 60 * 1000)
        .run();

      const otpauthUrl = buildOtpAuthUri(`${auth.user.username} (${auth.user.email})`, secret);
      return jsonResponse(
        {
          success: true,
          secret,
          otpauthUrl,
          recoveryCodes: plainCodes
        },
        200,
        corsHeaders
      );
    }

    if (method === 'POST' && subPath === '/auth/mfa/confirm') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env, true);
      if (!auth.user || !auth.adminRow) {
        return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      }

      const parsedBody = await readBoundedJson<{ code?: string }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const code = parsedBody.data.code || '';

      const setupKey = `setup:${auth.user.sessionId}`;
      const pending = await db
        .prepare('SELECT * FROM mfa_challenges WHERE challenge_token = ? AND user_id = ?')
        .bind(setupKey, auth.user.id)
        .first<{ code_hash: string; expires_at: number; attempts: number }>();

      if (!pending || Date.now() > pending.expires_at) {
        return jsonResponse({ error: 'Session de configuration 2FA expirée. Veuillez recommencer.' }, 400, corsHeaders);
      }
      if (pending.attempts >= 5) {
        await db.prepare('DELETE FROM mfa_challenges WHERE challenge_token = ?').bind(setupKey).run();
        return jsonResponse({ error: 'Trop de codes erronés. Relancez la configuration 2FA.' }, 429, corsHeaders);
      }

      await db.prepare('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE challenge_token = ?').bind(setupKey).run();

      const encSecretKey = getMfaEncryptionSecret(env);
      if (!encSecretKey) return jsonResponse({ error: 'Clé MFA non configurée.' }, 503, corsHeaders);

      const { pendingEnc, hashedCodes } = JSON.parse(pending.code_hash) as {
        pendingEnc: EncryptedEnvelope;
        hashedCodes: string[];
      };
      const secret = await decryptAes256Gcm(pendingEnc, encSecretKey, '3communes-mfa-secret-v1', `${auth.user.id}:pending`);
      const totpRes = await verifyTotpCode(secret, code, -1);
      if (!totpRes.valid) {
        return jsonResponse({ error: 'Code à 6 chiffres incorrect. Vérifiez votre application.' }, 400, corsHeaders);
      }

      const finalEnc = await encryptAes256Gcm(secret, encSecretKey, '3communes-mfa-secret-v1', auth.user.id);
      const newSessionId = randomHex(32);
      const nowIso = new Date().toISOString();
      const expiresAtIso = new Date(Date.now() + MAX_SESSION_LIFESPAN_MS).toISOString();

      await db.batch([
        db
          .prepare(
            'UPDATE admins SET mfa_enabled = 1, mfa_secret_enc = ?, mfa_recovery_hashes = ?, mfa_last_used_step = ? WHERE id = ?'
          )
          .bind(JSON.stringify(finalEnc), JSON.stringify(hashedCodes), totpRes.matchedStep ?? 0, auth.user.id),
        db.prepare('DELETE FROM mfa_challenges WHERE challenge_token = ?').bind(setupKey),
        db.prepare('UPDATE sessions SET is_valid = 0 WHERE session_id = ?').bind(auth.user.sessionId),
        db
          .prepare(
            `INSERT INTO sessions (session_id, user_id, username, email, name, role, created_at, last_activity_at, expires_at, ip_address, user_agent, is_valid, mfa_verified, scope)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'full')`
          )
          .bind(
            newSessionId,
            auth.user.id,
            auth.user.username,
            auth.user.email,
            auth.user.name,
            auth.user.role,
            nowIso,
            nowIso,
            expiresAtIso,
            clientIp,
            request.headers.get('User-Agent') || ''
          )
      ]);

      const newToken = await signJwtEdge(
        {
          id: auth.user.id,
          username: auth.user.username,
          email: auth.user.email,
          name: auth.user.name,
          role: auth.user.role,
          sessionId: newSessionId,
          scope: 'full'
        },
        jwtSecret
      );

      await addAuditLog(db, {
        adminId: auth.user.id,
        adminUsername: auth.user.username,
        adminName: auth.user.name,
        adminRole: auth.user.role,
        action: 'UPDATE_ADMIN',
        summary: `Double authentification 2FA (TOTP) activée pour @${auth.user.username}`
      });

      const updatedRow = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(auth.user.id).first<AdminRow>();

      return jsonResponse(
        {
          success: true,
          token: newToken,
          admin: updatedRow ? mapAdminRowToPublic(updatedRow) : undefined,
          message: 'Double authentification 2FA activée avec succès.'
        },
        200,
        { ...corsHeaders, 'Set-Cookie': buildSessionCookie(newToken, request.url) }
      );
    }

    if (method === 'POST' && subPath === '/auth/mfa/disable') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env, false);
      if (!auth.user || !auth.adminRow) {
        return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      }
      if (isMfaRequiredForRole(auth.user.role, env)) {
        return jsonResponse(
          { error: 'La double authentification est obligatoire pour ce rôle et ne peut pas être désactivée.' },
          403,
          corsHeaders
        );
      }

      const parsedBody = await readBoundedJson<{ currentPassword?: string; code?: string }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const { currentPassword, code } = parsedBody.data;
      if (!currentPassword || !code) {
        return jsonResponse({ error: 'Mot de passe actuel et code 2FA requis.' }, 400, corsHeaders);
      }

      const passOk = await verifyPasswordEdge(currentPassword.trim(), auth.adminRow.password);
      if (!passOk) {
        return jsonResponse({ error: 'Mot de passe actuel incorrect.' }, 401, corsHeaders);
      }

      const encSecretKey = getMfaEncryptionSecret(env);
      if (!encSecretKey || !auth.adminRow.mfa_secret_enc) {
        return jsonResponse({ error: 'MFA non activée.' }, 400, corsHeaders);
      }
      const envelope = JSON.parse(auth.adminRow.mfa_secret_enc) as EncryptedEnvelope;
      const totpSecret = await decryptAes256Gcm(envelope, encSecretKey, '3communes-mfa-secret-v1', auth.user.id);
      const totpRes = await verifyTotpCode(totpSecret, code, auth.adminRow.mfa_last_used_step);
      let codeOk = totpRes.valid;
      if (!codeOk) {
        const recRes = await verifyAndConsumeRecoveryCode(code, auth.adminRow.mfa_recovery_hashes);
        codeOk = recRes.valid;
      }
      if (!codeOk) {
        return jsonResponse({ error: 'Code 2FA incorrect.' }, 401, corsHeaders);
      }

      await db
        .prepare('UPDATE admins SET mfa_enabled = 0, mfa_secret_enc = NULL, mfa_recovery_hashes = NULL WHERE id = ?')
        .bind(auth.user.id)
        .run();

      await addAuditLog(db, {
        adminId: auth.user.id,
        adminUsername: auth.user.username,
        adminName: auth.user.name,
        adminRole: auth.user.role,
        action: 'UPDATE_ADMIN',
        summary: `Double authentification 2FA désactivée pour @${auth.user.username}`
      });

      return jsonResponse({ success: true, message: 'Double authentification désactivée.' }, 200, corsHeaders);
    }

    // -------------------------------------------------------------------------
    // GET /api/auth/setup-status & POST /api/auth/bootstrap-admin
    // -------------------------------------------------------------------------
    if (method === 'GET' && subPath === '/auth/setup-status') {
      const countRow = await db.prepare('SELECT COUNT(*) as total FROM admins').first<{ total: number }>();
      const hasEnvPass = Boolean(env.ADMIN_INITIAL_PASSWORD && env.ADMIN_INITIAL_PASSWORD.trim().length >= 8);
      return jsonResponse({ needsSetup: (countRow?.total || 0) === 0 && !hasEnvPass }, 200, corsHeaders);
    }

    if (method === 'POST' && subPath === '/auth/bootstrap-admin') {
      const allowed = await checkEdgeRateLimit(db, `bootstrap:${clientIp}`, 10, 15 * 60 * 1000);
      if (!allowed) {
        return jsonResponse({ error: 'Trop de tentatives. Veuillez patienter.' }, 429, corsHeaders);
      }
      const countRow = await db.prepare('SELECT COUNT(*) as total FROM admins').first<{ total: number }>();
      const hasEnvPass = Boolean(env.ADMIN_INITIAL_PASSWORD && env.ADMIN_INITIAL_PASSWORD.trim().length >= 8);
      if ((countRow?.total || 0) > 0 || hasEnvPass) {
        return jsonResponse({ error: "L'administration est déjà initialisée. Veuillez vous connecter." }, 403, corsHeaders);
      }

      const parsedBody = await readBoundedJson<{ identifier?: string; password?: string; name?: string }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const body = parsedBody.data;
      if (!body.identifier || !body.password) {
        return jsonResponse({ error: 'Veuillez saisir un identifiant et un mot de passe (min. 8 caractères).' }, 400, corsHeaders);
      }
      const sanitizedIdentifier = normalizeIdentifier(body.identifier);
      const trimmedPassword = body.password.trim();
      if (trimmedPassword.length < 8) {
        return jsonResponse({ error: 'Le mot de passe doit comporter au moins 8 caractères.' }, 400, corsHeaders);
      }

      const isEmail = sanitizedIdentifier.includes('@');
      let username = isEmail ? sanitizedIdentifier.split('@')[0] : sanitizedIdentifier;
      const email = isEmail ? sanitizedIdentifier : `${sanitizedIdentifier}@3communes.fr`;
      username = username.replace(/[^a-z0-9_.-]/g, '');
      if (!username) {
        return jsonResponse({ error: "Format d'identifiant invalide." }, 400, corsHeaders);
      }

      const hashedPassword = await hashPasswordEdge(trimmedPassword);
      const nowIso = new Date().toISOString();
      const id = `admin-${Date.now()}`;
      const name = sanitizeInputString(body.name).slice(0, 100) || (isEmail ? username : sanitizedIdentifier);

      await db
        .prepare(
          `INSERT INTO admins (id, username, name, email, role, password, avatar_color, created_at, status)
           VALUES (?, ?, ?, ?, 'Super Admin', ?, '#1e3a24', ?, 'active')`
        )
        .bind(id, username, name, email, hashedPassword, nowIso)
        .run();

      const mfaRequired = isMfaRequiredForRole('Super Admin', env);
      const scope = mfaRequired ? 'mfa_setup' : 'full';
      const ttlMs = scope === 'mfa_setup' ? 15 * 60 * 1000 : MAX_SESSION_LIFESPAN_MS;
      const sessionId = randomHex(32);
      const expiresAtIso = new Date(Date.now() + ttlMs).toISOString();

      await db
        .prepare(
          `INSERT INTO sessions (session_id, user_id, username, email, name, role, created_at, last_activity_at, expires_at, ip_address, user_agent, is_valid, mfa_verified, scope)
           VALUES (?, ?, ?, ?, ?, 'Super Admin', ?, ?, ?, ?, ?, 1, 0, ?)`
        )
        .bind(sessionId, id, username, email, name, nowIso, nowIso, expiresAtIso, clientIp, request.headers.get('User-Agent') || '', scope)
        .run();

      const token = await signJwtEdge(
        { id, username, email, name, role: 'Super Admin', sessionId, scope },
        jwtSecret,
        Math.floor(ttlMs / 1000)
      );

      await addAuditLog(db, {
        adminId: id,
        adminUsername: username,
        adminName: name,
        adminRole: 'Super Admin',
        action: 'CREATE_ADMIN',
        summary: `Initialisation du Super Admin (@${username})`,
        details: 'Rôle : Super Admin'
      });

      const createdAdmin: AdminRow = {
        id,
        username,
        name,
        email,
        role: 'Super Admin',
        password: hashedPassword,
        avatar_color: '#1e3a24',
        created_at: nowIso,
        status: 'active',
        mfa_enabled: 0
      };

      return jsonResponse(
        {
          success: true,
          token,
          mfaSetupRequired: scope === 'mfa_setup',
          admin: mapAdminRowToPublic(createdAdmin),
          role: 'Super Admin'
        },
        201,
        { ...corsHeaders, 'Set-Cookie': buildSessionCookie(token, request.url, Math.floor(ttlMs / 1000)) }
      );
    }

    // -------------------------------------------------------------------------
    // POST /api/auth/register (Disabled)
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/auth/register') {
      return jsonResponse(
        {
          error: "L'inscription publique est désactivée. Les comptes d'équipe doivent être créés par un Super Administrateur."
        },
        403,
        corsHeaders
      );
    }

    // -------------------------------------------------------------------------
    // GET /api/auth/verify
    // -------------------------------------------------------------------------
    if (method === 'GET' && subPath === '/auth/verify') {
      const verifyRateOk = await checkEdgeRateLimit(db, `auth_verify:${clientIp}`, 120, 60 * 1000);
      if (!verifyRateOk) {
        return jsonResponse({ valid: false, error: 'Trop de requêtes.' }, 429, corsHeaders);
      }
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env, true);
      if (!auth.user || !auth.adminRow) {
        return jsonResponse({ valid: false, error: auth.error }, auth.status || 401, corsHeaders);
      }

      return jsonResponse(
        {
          valid: true,
          mfaSetupRequired: auth.user.scope === 'mfa_setup',
          admin: mapAdminRowToPublic(auth.adminRow),
          role: auth.adminRow.role,
          sessionId: auth.user.sessionId
        },
        200,
        corsHeaders
      );
    }

    // -------------------------------------------------------------------------
    // POST /api/auth/logout
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/auth/logout') {
      const cookies = parseCookies(request.headers.get('Cookie'));
      let token = cookies['session_token'];
      if (!token) {
        const authHeader = request.headers.get('Authorization');
        if (authHeader && authHeader.startsWith('Bearer ')) {
          token = authHeader.slice(7).trim();
        }
      }
      if (token) {
        const decoded = await verifyJwtEdge(token, jwtSecret);
        if (decoded?.sessionId) {
          await db.prepare('UPDATE sessions SET is_valid = 0 WHERE session_id = ?').bind(decoded.sessionId).run();
        }
      }
      return jsonResponse(
        { success: true, message: 'Déconnexion réussie.' },
        200,
        { ...corsHeaders, 'Set-Cookie': buildClearCookie(request.url) }
      );
    }

    // -------------------------------------------------------------------------
    // POST /api/auth/forgot-password & /api/auth/reset-password
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/auth/forgot-password') {
      const allowed = await checkEdgeRateLimit(db, `pwdforgot:${clientIp}`, 10, 15 * 60 * 1000);
      if (!allowed) {
        return jsonResponse({ error: 'Trop de demandes. Veuillez patienter quelques minutes.' }, 429, corsHeaders);
      }
      const parsedBody = await readBoundedJson<{ identifier?: string }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const { identifier } = parsedBody.data;
      if (!identifier) {
        return jsonResponse({ error: 'Veuillez saisir votre adresse e-mail ou identifiant.' }, 400, corsHeaders);
      }

      const generic = {
        success: true,
        message: 'Si cet identifiant correspond à un compte actif, des instructions de réinitialisation ont été envoyées par e-mail.'
      };

      const user = await findUserByOrQuery(db, identifier);
      if (!user || user.status === 'suspended') {
        return jsonResponse(generic, 200, corsHeaders);
      }

      const rawToken = randomHex(24);
      const tokenHash = await sha256Hex(rawToken);
      const expiresAt = Date.now() + 60 * 60 * 1000;
      await db.batch([
        db.prepare('DELETE FROM password_resets WHERE user_id = ?').bind(user.id),
        db
          .prepare('INSERT INTO password_resets (token_hash, user_id, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)')
          .bind(tokenHash, user.id, expiresAt, new Date().toISOString())
      ]);

      const appBase = (env.APP_URL || new URL(request.url).origin).replace(/\/$/, '');
      const emailResult = await dispatchTransactionalEmailEdge(
        {
          to: user.email,
          subject: '[3 Communes Informatique] Réinitialisation de votre mot de passe',
          text: [
            `Bonjour ${user.name},`,
            '',
            `Une demande de réinitialisation de mot de passe a été effectuée pour votre compte (@${user.username}).`,
            `Voici votre jeton unique de réinitialisation (valable 1 heure) :`,
            '',
            rawToken,
            '',
            `Rendez-vous sur ${appBase} -> Espace Administration -> Mot de passe oublié pour valider ce jeton.`,
            `Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail.`
          ].join('\n')
        },
        env
      );

      if (!emailResult.sent) {
        await addSecurityAlert(db, {
          severity: 'medium',
          type: 'EMAIL_PROVIDER_UNCONFIGURED',
          message: 'Tentative de réinitialisation sans fournisseur e-mail Resend opérationnel.',
          ip: clientIp,
          userId: user.id
        });
      }

      await addAuditLog(db, {
        adminId: user.id,
        adminUsername: user.username,
        adminName: user.name,
        adminRole: user.role,
        action: 'RESET_SYSTEM',
        summary: `Demande de réinitialisation générée pour @${user.username}`,
        details: emailResult.sent ? 'E-mail sécurisé envoyé (jeton unique valide 1h).' : 'Jeton généré (service e-mail non configuré).'
      });

      return jsonResponse(generic, 200, corsHeaders);
    }

    if (method === 'POST' && subPath === '/auth/reset-password') {
      const allowed = await checkEdgeRateLimit(db, `pwdreset:${clientIp}`, 10, 15 * 60 * 1000);
      if (!allowed) {
        return jsonResponse({ error: 'Trop de tentatives. Veuillez patienter quelques minutes.' }, 429, corsHeaders);
      }
      const parsedBody = await readBoundedJson<{ token?: string; newPassword?: string }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const { token, newPassword } = parsedBody.data;
      if (!token || !newPassword) {
        return jsonResponse({ error: 'Jeton de réinitialisation et nouveau mot de passe requis.' }, 400, corsHeaders);
      }
      if (newPassword.trim().length < 8) {
        return jsonResponse({ error: 'Le nouveau mot de passe doit comporter au moins 8 caractères.' }, 400, corsHeaders);
      }

      const tokenHash = await sha256Hex(token.trim());
      const row = await db
        .prepare('SELECT * FROM password_resets WHERE token_hash = ? AND used = 0')
        .bind(tokenHash)
        .first<{ token_hash: string; user_id: string; expires_at: number }>();

      if (!row || Date.now() > row.expires_at) {
        return jsonResponse({ error: 'Jeton invalide ou expiré.' }, 400, corsHeaders);
      }

      const newHash = await hashPasswordEdge(newPassword.trim());
      await db.batch([
        db.prepare('UPDATE password_resets SET used = 1 WHERE user_id = ?').bind(row.user_id),
        db.prepare('UPDATE admins SET password = ?, updated_at = ? WHERE id = ?').bind(newHash, new Date().toISOString(), row.user_id),
        db.prepare('UPDATE sessions SET is_valid = 0 WHERE user_id = ?').bind(row.user_id)
      ]);

      return jsonResponse({ success: true, message: 'Votre mot de passe a été réinitialisé avec succès.' }, 200, corsHeaders);
    }

    // -------------------------------------------------------------------------
    // ADMIN MANAGEMENT (/api/auth/admins*)
    // -------------------------------------------------------------------------
    if (subPath === '/auth/admins' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (!['Super Admin', 'Store Manager'].includes(auth.user.role)) {
        return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
      }
      const { results } = await db.prepare('SELECT * FROM admins ORDER BY created_at ASC').all<AdminRow>();
      return jsonResponse({ admins: (results || []).map(mapAdminRowToPublic) }, 200, corsHeaders);
    }

    if (subPath === '/auth/admins' && method === 'POST') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (auth.user.role !== 'Super Admin') {
        return jsonResponse({ error: 'Accès réservé au Super Admin.' }, 403, corsHeaders);
      }

      const parsedBody = await readBoundedJson<{
        name?: string;
        username?: string;
        email?: string;
        role?: AdminRow['role'];
        password?: string;
        avatarColor?: string;
      }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const body = parsedBody.data;
      if (!body.name || !body.username || !body.password) {
        return jsonResponse({ error: 'Tous les champs obligatoires doivent être renseignés.' }, 400, corsHeaders);
      }
      if (body.password.trim().length < 8) {
        return jsonResponse({ error: 'Le mot de passe administrateur doit contenir au moins 8 caractères.' }, 400, corsHeaders);
      }

      const cleanUsername = normalizeIdentifier(body.username).replace(/[^a-z0-9_.-]/g, '');
      if (!cleanUsername) {
        return jsonResponse({ error: 'Identifiant invalide.' }, 400, corsHeaders);
      }
      const cleanEmail = (body.email || '').trim().toLowerCase() || `${cleanUsername}@3communes.fr`;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return jsonResponse({ error: 'Adresse e-mail invalide.' }, 400, corsHeaders);
      }
      const dup = await db
        .prepare('SELECT id FROM admins WHERE LOWER(username) = ? OR LOWER(email) = ?')
        .bind(cleanUsername, cleanEmail)
        .first();
      if (dup) {
        return jsonResponse({ error: `Un compte utilise déjà cet identifiant ou cette adresse e-mail.` }, 409, corsHeaders);
      }

      const allowedRoles: AdminRow['role'][] = ['Super Admin', 'Store Manager', 'Staff'];
      const role: AdminRow['role'] = allowedRoles.includes(body.role as AdminRow['role']) ? (body.role as AdminRow['role']) : 'Staff';
      const id = `admin-${Date.now()}`;
      const createdAt = new Date().toISOString();
      const hashed = await hashPasswordEdge(body.password.trim());
      const cleanName = sanitizeInputString(body.name).slice(0, 100);
      const avatarColor = typeof body.avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.avatarColor) ? body.avatarColor : '#3f704d';

      await db
        .prepare(
          `INSERT INTO admins (id, username, name, email, role, password, avatar_color, created_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .bind(id, cleanUsername, cleanName, cleanEmail, role, hashed, avatarColor, createdAt)
        .run();

      await addAuditLog(db, {
        adminId: auth.user.id,
        adminUsername: auth.user.username,
        adminName: auth.user.name,
        adminRole: auth.user.role,
        action: 'CREATE_ADMIN',
        summary: `Création du compte administrateur "@${cleanUsername}" (${cleanName})`,
        details: `Rôle : ${role}`
      });

      return jsonResponse(
        {
          success: true,
          admin: { id, username: cleanUsername, name: cleanName, email: cleanEmail, role, avatarColor, createdAt, status: 'active', mfaEnabled: false }
        },
        201,
        corsHeaders
      );
    }

    if (subPath.startsWith('/auth/admins/') && (method === 'PUT' || method === 'DELETE')) {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      const targetId = subPath.replace('/auth/admins/', '');

      if (method === 'PUT') {
        if (auth.user.role !== 'Super Admin' && auth.user.id !== targetId) {
          return jsonResponse({ error: 'Vous ne pouvez modifier que votre propre compte.' }, 403, corsHeaders);
        }
        const existing = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(targetId).first<AdminRow>();
        if (!existing) return jsonResponse({ error: 'Administrateur introuvable.' }, 404, corsHeaders);

        const parsedBody = await readBoundedJson<Partial<AdminRow> & { currentPassword?: string }>(request);
        if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
        const body = parsedBody.data;

        const newName = body.name ? sanitizeInputString(body.name).slice(0, 100) : existing.name;
        const allowedRoles: AdminRow['role'][] = ['Super Admin', 'Store Manager', 'Staff'];
        const newRole: AdminRow['role'] =
          auth.user.role === 'Super Admin' && body.role && allowedRoles.includes(body.role) ? body.role : existing.role;
        const newStatus: AdminRow['status'] =
          auth.user.role === 'Super Admin' && (body.status === 'active' || body.status === 'suspended')
            ? body.status
            : existing.status;

        let newPassword = existing.password;
        let shouldRevokeSessions = newStatus === 'suspended' || newRole !== existing.role;
        if (body.password && typeof body.password === 'string') {
          if (auth.user.role !== 'Super Admin') {
            if (!body.currentPassword || !(await verifyPasswordEdge(body.currentPassword.trim(), existing.password))) {
              return jsonResponse({ error: 'Mot de passe actuel requis ou incorrect.' }, 401, corsHeaders);
            }
          }
          if (body.password.trim().length < 8) {
            return jsonResponse({ error: 'Le nouveau mot de passe doit comporter au moins 8 caractères.' }, 400, corsHeaders);
          }
          newPassword = await hashPasswordEdge(body.password.trim());
          shouldRevokeSessions = true;
        }

        await db
          .prepare('UPDATE admins SET name = ?, role = ?, status = ?, password = ?, updated_at = ? WHERE id = ?')
          .bind(newName, newRole, newStatus, newPassword, new Date().toISOString(), targetId)
          .run();

        if (shouldRevokeSessions) {
          await db.batch([
            db.prepare('UPDATE sessions SET is_valid = 0 WHERE user_id = ?').bind(targetId),
            db.prepare('DELETE FROM password_resets WHERE user_id = ?').bind(targetId)
          ]);
        }

        const updated = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(targetId).first<AdminRow>();
        return jsonResponse({ success: true, admin: updated ? mapAdminRowToPublic(updated) : null }, 200, corsHeaders);
      }

      if (method === 'DELETE') {
        if (auth.user.role !== 'Super Admin') {
          return jsonResponse({ error: 'Accès réservé au Super Admin.' }, 403, corsHeaders);
        }
        const target = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(targetId).first<AdminRow>();
        if (!target || target.username.toLowerCase() === 'admin' || target.email.toLowerCase() === '3communesinfo@gmail.com') {
          return jsonResponse({ error: 'Impossible de supprimer le Super Admin permanent.' }, 403, corsHeaders);
        }
        await db.batch([
          db.prepare('DELETE FROM admins WHERE id = ?').bind(targetId),
          db.prepare('UPDATE sessions SET is_valid = 0 WHERE user_id = ?').bind(targetId)
        ]);
        await addAuditLog(db, {
          adminId: auth.user.id,
          adminUsername: auth.user.username,
          adminName: auth.user.name,
          adminRole: auth.user.role,
          action: 'DELETE_ADMIN',
          summary: `Suppression du compte @${target.username}`
        });
        return jsonResponse({ success: true, message: 'Administrateur supprimé avec succès.' }, 200, corsHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // AUDIT LOGS (/api/auth/audit-logs)
    // -------------------------------------------------------------------------
    if (subPath === '/auth/audit-logs' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (!['Super Admin', 'Store Manager'].includes(auth.user.role)) {
        return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
      }
      const { results } = await db.prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT 250').all<{
        id: string;
        timestamp: string;
        formatted_time: string;
        admin_id: string;
        admin_username: string;
        admin_name: string;
        admin_role: string;
        action: string;
        summary: string;
        details?: string;
        target_item_name?: string;
      }>();

      const auditLogs = (results || []).map((r) => ({
        id: r.id,
        timestamp: r.timestamp,
        formattedTime: r.formatted_time,
        adminId: r.admin_id,
        adminUsername: r.admin_username,
        adminName: r.admin_name,
        adminRole: r.admin_role,
        action: r.action,
        summary: r.summary,
        details: r.details,
        targetItemName: r.target_item_name
      }));
      return jsonResponse({ auditLogs }, 200, corsHeaders);
    }

    if (subPath === '/auth/audit-logs' && method === 'POST') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (!['Super Admin', 'Store Manager', 'Staff'].includes(auth.user.role)) {
        return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
      }
      // Security/auth/admin/backup logs are recorded server-side only
      const allowedClientAuditActions = new Set([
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
      const parsedBody = await readBoundedJson<{
        action?: string;
        summary?: string;
        details?: string;
        targetItemName?: string;
      }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const body = parsedBody.data;
      if (!body.action || !allowedClientAuditActions.has(body.action)) {
        return jsonResponse({ error: "Action d'audit non autorisée." }, 400, corsHeaders);
      }
      await addAuditLog(db, {
        adminId: auth.user.id,
        adminUsername: auth.user.username,
        adminName: auth.user.name,
        adminRole: auth.user.role,
        action: body.action,
        summary: sanitizeInputString(body.summary || body.action).slice(0, 240),
        details: body.details ? sanitizeInputString(body.details).slice(0, 400) : undefined,
        targetItemName: body.targetItemName ? sanitizeInputString(body.targetItemName).slice(0, 120) : undefined
      });
      return jsonResponse({ success: true }, 200, corsHeaders);
    }

    // -------------------------------------------------------------------------
    // SECURITY ALERTS & ENCRYPTED AES-256-GCM BACKUPS (/api/admin/*)
    // -------------------------------------------------------------------------
    if (subPath === '/admin/security-alerts' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (auth.user.role !== 'Super Admin') return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
      const { results } = await db.prepare('SELECT * FROM security_alerts ORDER BY timestamp DESC LIMIT 100').all();
      return jsonResponse({ securityAlerts: results || [], total: (results || []).length }, 200, corsHeaders);
    }

    if (subPath === '/admin/backups' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (auth.user.role !== 'Super Admin') return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
      const { results } = await db
        .prepare('SELECT id, timestamp, filename, size_bytes, checksum, encryption_version FROM backups ORDER BY timestamp DESC LIMIT 30')
        .all<{ id: string; timestamp: string; filename: string; size_bytes: number; checksum: string; encryption_version?: number }>();
      const backups = (results || []).map((b) => ({
        id: b.id,
        timestamp: b.timestamp,
        filename: b.filename,
        sizeBytes: b.size_bytes,
        checksum: b.checksum,
        encryptionVersion: b.encryption_version ?? 1
      }));
      return jsonResponse({ backups }, 200, corsHeaders);
    }

    if (subPath === '/admin/backup-now' && method === 'POST') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (auth.user.role !== 'Super Admin') return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);

      const backupSecret = getBackupSecretFromEnv(env);
      if (!backupSecret) {
        return jsonResponse(
          { error: 'Clé BACKUP_SECRET_KEY (min. 32 caractères) non configurée dans les secrets Cloudflare.' },
          503,
          corsHeaders
        );
      }

      const adminsRes = await db
        .prepare('SELECT id, username, name, email, role, avatar_color, created_at, updated_at, last_login_at, status FROM admins')
        .all();
      const crmRes = await db.prepare('SELECT * FROM customer_requests').all();
      const auditRes = await db.prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT 250').all();

      const timestamp = new Date().toISOString();
      const safeTs = timestamp.replace(/[:.]/g, '-');
      const filename = `backup_${safeTs}.enc.json`;
      const id = `bkp-${Date.now()}-${randomHex(3)}`;

      const plaintext = JSON.stringify({
        version: 2,
        exportedAt: timestamp,
        admins: adminsRes.results || [],
        customerRequests: crmRes.results || [],
        auditLogs: auditRes.results || []
      });

      const envelope = await encryptAes256Gcm(
        plaintext,
        backupSecret,
        '3communes-backup-v1',
        `${id}|${timestamp}|${filename}`
      );
      const serializedEnvelope = JSON.stringify(envelope);
      const checksum = await sha256Hex(envelope.ciphertext);

      await db
        .prepare(
          'INSERT INTO backups (id, timestamp, filename, size_bytes, checksum, payload_json, encryption_version) VALUES (?, ?, ?, ?, ?, ?, 2)'
        )
        .bind(id, timestamp, filename, serializedEnvelope.length, checksum, serializedEnvelope)
        .run();

      await addAuditLog(db, {
        adminId: auth.user.id,
        adminUsername: auth.user.username,
        adminName: auth.user.name,
        adminRole: auth.user.role,
        action: 'BACKUP_CREATED',
        summary: `Sauvegarde chiffrée AES-256-GCM créée (${filename})`
      });

      return jsonResponse(
        {
          success: true,
          backup: { id, timestamp, filename, sizeBytes: serializedEnvelope.length, checksum, encryptionVersion: 2 }
        },
        200,
        corsHeaders
      );
    }

    if (subPath === '/admin/restore-backup' && method === 'POST') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (auth.user.role !== 'Super Admin') return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);

      const backupSecret = getBackupSecretFromEnv(env);
      if (!backupSecret) {
        return jsonResponse(
          { error: 'Clé BACKUP_SECRET_KEY (min. 32 caractères) non configurée dans les secrets Cloudflare.' },
          503,
          corsHeaders
        );
      }

      const parsedBody = await readBoundedJson<{ filename?: string; verifyOnly?: boolean }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const body = parsedBody.data;
      if (!body.filename || !/^backup_[a-zA-Z0-9_-]+(?:\.enc)?\.json$/.test(body.filename)) {
        return jsonResponse({ error: 'Nom du fichier de sauvegarde invalide.' }, 400, corsHeaders);
      }

      const backup = await db
        .prepare('SELECT id, timestamp, filename, checksum, payload_json, encryption_version FROM backups WHERE filename = ?')
        .bind(body.filename)
        .first<{
          id: string;
          timestamp: string;
          filename: string;
          checksum: string;
          payload_json: string;
          encryption_version?: number;
        }>();
      if (!backup) return jsonResponse({ error: 'Sauvegarde introuvable.' }, 404, corsHeaders);

      let restoredData: {
        admins?: Array<Record<string, unknown>>;
        customerRequests?: Array<Record<string, unknown>>;
      };
      let verifiedChecksum = '';

      if (backup.encryption_version === 2) {
        let envelope: EncryptedEnvelope;
        try {
          envelope = JSON.parse(backup.payload_json) as EncryptedEnvelope;
        } catch {
          return jsonResponse({ error: 'Format de sauvegarde chiffrée invalide.' }, 400, corsHeaders);
        }
        verifiedChecksum = await sha256Hex(envelope.ciphertext);
        if (verifiedChecksum !== backup.checksum) {
          return jsonResponse({ error: "Échec de vérification d'intégrité de la sauvegarde." }, 400, corsHeaders);
        }
        try {
          const decryptedJson = await decryptAes256Gcm(
            envelope,
            backupSecret,
            '3communes-backup-v1',
            `${backup.id}|${backup.timestamp}|${backup.filename}`
          );
          restoredData = JSON.parse(decryptedJson) as typeof restoredData;
        } catch {
          return jsonResponse({ error: 'Échec du déchiffrement AES-256-GCM (clé invalide ou données altérées).' }, 400, corsHeaders);
        }
      } else {
        verifiedChecksum = await sha256Hex(backup.payload_json);
        if (verifiedChecksum !== backup.checksum) {
          return jsonResponse({ error: "Échec de vérification d'intégrité de la sauvegarde héritée." }, 400, corsHeaders);
        }
        restoredData = JSON.parse(backup.payload_json) as typeof restoredData;
      }

      if (body.verifyOnly) {
        return jsonResponse(
          {
            success: true,
            message: 'Sauvegarde déchiffrée et vérifiée avec succès.',
            checksum: verifiedChecksum
          },
          200,
          corsHeaders
        );
      }

      // Take an encrypted pre-restore safety snapshot first (non-destructive)
      const preTs = new Date().toISOString();
      const preFilename = `backup_pre_restore_${preTs.replace(/[:.]/g, '-')}.enc.json`;
      const preId = `bkp-${Date.now()}-${randomHex(3)}`;
      const liveAdmins = await db
        .prepare('SELECT id, username, name, email, role, avatar_color, created_at, updated_at, last_login_at, status FROM admins')
        .all();
      const liveCrm = await db.prepare('SELECT * FROM customer_requests').all();
      const prePlaintext = JSON.stringify({
        version: 2,
        exportedAt: preTs,
        admins: liveAdmins.results || [],
        customerRequests: liveCrm.results || []
      });
      const preEnvelope = await encryptAes256Gcm(
        prePlaintext,
        backupSecret,
        '3communes-backup-v1',
        `${preId}|${preTs}|${preFilename}`
      );
      const preSerialized = JSON.stringify(preEnvelope);
      const preChecksum = await sha256Hex(preEnvelope.ciphertext);
      await db
        .prepare(
          'INSERT INTO backups (id, timestamp, filename, size_bytes, checksum, payload_json, encryption_version) VALUES (?, ?, ?, ?, ?, ?, 2)'
        )
        .bind(preId, preTs, preFilename, preSerialized.length, preChecksum, preSerialized)
        .run();

      // Non-destructive upsert of CRM requests and safe non-secret admin metadata
      const restoreStatements = [];
      for (const reqItem of restoredData.customerRequests || []) {
        if (!reqItem || typeof reqItem.id !== 'string') continue;
        restoreStatements.push(
          db
            .prepare(
              `INSERT INTO customer_requests (id, type, customer_name, customer_phone, customer_email, customer_location, title, details, quantity, total_price, delivery_method, payment_method, date, status, channel, created_by_user_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET status = excluded.status, details = excluded.details`
            )
            .bind(
              reqItem.id,
              String(reqItem.type || 'order'),
              String(reqItem.customer_name || reqItem.customerName || ''),
              String(reqItem.customer_phone || reqItem.customerPhone || ''),
              (reqItem.customer_email ?? reqItem.customerEmail ?? null) as string | null,
              (reqItem.customer_location ?? reqItem.customerLocation ?? null) as string | null,
              String(reqItem.title || ''),
              (reqItem.details ?? null) as string | null,
              Number(reqItem.quantity || 1),
              Number(reqItem.total_price ?? reqItem.totalPrice ?? 0),
              String(reqItem.delivery_method || reqItem.deliveryMethod || 'pickup'),
              String(reqItem.payment_method || reqItem.paymentMethod || 'counter'),
              String(reqItem.date || preTs),
              String(reqItem.status || 'new'),
              String(reqItem.channel || 'web'),
              (reqItem.created_by_user_id ?? null) as string | null
            )
        );
      }

      if (restoreStatements.length > 0) {
        await db.batch(restoreStatements.slice(0, 100));
      }

      await addAuditLog(db, {
        adminId: auth.user.id,
        adminUsername: auth.user.username,
        adminName: auth.user.name,
        adminRole: auth.user.role,
        action: 'BACKUP_RESTORED',
        summary: `Restauration vérifiée effectuée depuis ${backup.filename}`
      });

      await addSecurityAlert(db, {
        severity: 'medium',
        type: 'DATABASE_RESTORED',
        message: `Restauration effectuée par @${auth.user.username} depuis ${backup.filename}`,
        ip: clientIp,
        userId: auth.user.id
      });

      return jsonResponse(
        {
          success: true,
          message: 'Sauvegarde déchiffrée et restaurée sans perte de données.',
          checksum: verifiedChecksum,
          preRestoreSnapshot: preFilename
        },
        200,
        corsHeaders
      );
    }

    // -------------------------------------------------------------------------
    // CRM REQUESTS (/api/crm/requests*)
    // -------------------------------------------------------------------------
    if (subPath === '/crm/requests' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (!['Super Admin', 'Store Manager', 'Staff'].includes(auth.user.role)) {
        return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
      }
      const { results } = await db.prepare('SELECT * FROM customer_requests ORDER BY date DESC').all<{
        id: string;
        type: string;
        customer_name: string;
        customer_phone: string;
        customer_email?: string;
        customer_location?: string;
        title: string;
        details?: string;
        quantity: number;
        total_price: number;
        delivery_method: string;
        payment_method: string;
        date: string;
        status: string;
        channel: string;
      }>();

      const requests = (results || []).map((r) => ({
        id: r.id,
        type: r.type,
        customerName: r.customer_name,
        customerPhone: r.customer_phone,
        customerEmail: r.customer_email,
        customerLocation: r.customer_location,
        title: r.title,
        details: r.details,
        quantity: r.quantity,
        totalPrice: r.total_price,
        deliveryMethod: r.delivery_method,
        paymentMethod: r.payment_method,
        date: r.date,
        status: r.status,
        channel: r.channel
      }));
      return jsonResponse({ requests }, 200, corsHeaders);
    }

    if (subPath === '/crm/my-requests' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      // Strict owner binding (prevents IDOR via customer_name or email collisions)
      const { results } = await db
        .prepare('SELECT * FROM customer_requests WHERE created_by_user_id = ? ORDER BY date DESC')
        .bind(auth.user.id)
        .all<{
          id: string;
          type: string;
          customer_name: string;
          customer_phone: string;
          customer_email?: string;
          customer_location?: string;
          title: string;
          details?: string;
          quantity: number;
          total_price: number;
          delivery_method: string;
          payment_method: string;
          date: string;
          status: string;
          channel: string;
        }>();

      const requests = (results || []).map((r) => ({
        id: r.id,
        type: r.type,
        customerName: r.customer_name,
        customerPhone: r.customer_phone,
        customerEmail: r.customer_email,
        customerLocation: r.customer_location,
        title: r.title,
        details: r.details,
        quantity: r.quantity,
        totalPrice: r.total_price,
        deliveryMethod: r.delivery_method,
        paymentMethod: r.payment_method,
        date: r.date,
        status: r.status,
        channel: r.channel
      }));
      return jsonResponse({ requests }, 200, corsHeaders);
    }

    if (subPath === '/crm/requests' && method === 'POST') {
      const allowed = await checkEdgeRateLimit(db, `crm:${clientIp}`, 15, 15 * 60 * 1000);
      if (!allowed) {
        return jsonResponse(
          { error: 'Trop de demandes envoyées depuis cette adresse IP. Veuillez patienter quelques minutes.' },
          429,
          corsHeaders
        );
      }

      const parsedBody = await readBoundedJson<{
        id?: string;
        type?: string;
        customerName?: string;
        customerPhone?: string;
        customerEmail?: string;
        customerLocation?: string;
        title?: string;
        details?: string;
        quantity?: number;
        totalPrice?: number;
        deliveryMethod?: string;
        paymentMethod?: string;
        channel?: string;
      }>(request);
      if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
      const body = parsedBody.data;

      if (!body.customerName || !body.customerPhone || !body.title) {
        return jsonResponse({ error: 'Veuillez renseigner votre nom, téléphone et le produit/service.' }, 400, corsHeaders);
      }

      const sanitizedName = sanitizeInputString(body.customerName).slice(0, 120);
      const sanitizedPhone = sanitizeInputString(body.customerPhone).slice(0, 40);
      const sanitizedTitle = sanitizeInputString(body.title).slice(0, 200);
      if (!sanitizedName || !sanitizedPhone || !sanitizedTitle) {
        return jsonResponse({ error: 'Informations de commande invalides.' }, 400, corsHeaders);
      }

      const allowedTypes = ['order', 'repair_booking', 'product_request', 'print_order', 'money_transfer'];
      const safeType = allowedTypes.includes(body.type || '') ? body.type! : 'product_request';
      const rawId = typeof body.id === 'string' ? body.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : '';
      const id =
        rawId ||
        `${safeType === 'order' ? 'ORD-3CI-' : safeType === 'repair_booking' ? 'REP-3CI-' : 'REQ-'}${Date.now().toString().slice(-6)}-${randomHex(2)}`;

      const duplicate = await db.prepare('SELECT id FROM customer_requests WHERE id = ?').bind(id).first();
      if (duplicate) {
        return jsonResponse({ error: 'Une commande avec cette référence existe déjà.' }, 409, corsHeaders);
      }

      let createdByUserId: string | null = null;
      const maybeAuth = await authenticateEdgeRequest(request, db, jwtSecret, env, true);
      if (maybeAuth.user?.id) {
        createdByUserId = maybeAuth.user.id;
      }

      const date = new Date().toISOString();
      const allowedChannels = ['web', 'whatsapp', 'email'];
      const safeChannel = allowedChannels.includes(body.channel || '') ? body.channel! : 'web';
      const parsedQty = Math.floor(Number(body.quantity) || 1);
      const safeQty = Math.min(999, Math.max(1, Number.isFinite(parsedQty) ? parsedQty : 1));
      const parsedTotal = Number(body.totalPrice) || 0;
      const safeTotal = Number.isFinite(parsedTotal) ? Math.min(100000, Math.max(0, Math.round(parsedTotal * 100) / 100)) : 0;

      const newReq = {
        id,
        type: safeType,
        customerName: sanitizedName,
        customerPhone: sanitizedPhone,
        customerEmail:
          body.customerEmail && body.customerEmail !== 'Not specified'
            ? sanitizeInputString(body.customerEmail).slice(0, 150)
            : undefined,
        customerLocation: body.customerLocation ? sanitizeInputString(body.customerLocation).slice(0, 250) : undefined,
        title: sanitizedTitle,
        details: body.details ? sanitizeInputString(body.details).slice(0, 2000) : undefined,
        quantity: safeQty,
        totalPrice: safeTotal,
        deliveryMethod: body.deliveryMethod === 'delivery' ? 'delivery' : 'pickup',
        paymentMethod: body.paymentMethod === 'online' ? 'online' : 'counter',
        date,
        status: 'new',
        channel: safeChannel
      };

      await db
        .prepare(
          `INSERT INTO customer_requests (id, type, customer_name, customer_phone, customer_email, customer_location, title, details, quantity, total_price, delivery_method, payment_method, date, status, channel, created_by_user_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)`
        )
        .bind(
          newReq.id,
          newReq.type,
          newReq.customerName,
          newReq.customerPhone,
          newReq.customerEmail || null,
          newReq.customerLocation || null,
          newReq.title,
          newReq.details || null,
          newReq.quantity,
          newReq.totalPrice,
          newReq.deliveryMethod,
          newReq.paymentMethod,
          newReq.date,
          newReq.channel,
          createdByUserId
        )
        .run();

      const emailPromise = dispatchStoreOrderEmailEdge(newReq, env, request.url);
      if (context.waitUntil) {
        context.waitUntil(emailPromise);
      } else {
        await emailPromise;
      }

      return jsonResponse({ success: true, request: newReq, emailTarget: '3communesinfo@gmail.com' }, 201, corsHeaders);
    }

    if (subPath.startsWith('/crm/requests/') && (method === 'PATCH' || method === 'DELETE')) {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      const reqId = subPath.replace('/crm/requests/', '');

      if (method === 'PATCH') {
        if (!['Super Admin', 'Store Manager', 'Staff'].includes(auth.user.role)) {
          return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
        }
        const parsedBody = await readBoundedJson<{ status?: string }>(request);
        if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsHeaders);
        const body = parsedBody.data;
        if (!['new', 'contacted', 'completed', 'cancelled'].includes(body.status || '')) {
          return jsonResponse({ error: 'Statut de commande non valide.' }, 400, corsHeaders);
        }
        const existingReq = await db.prepare('SELECT id FROM customer_requests WHERE id = ?').bind(reqId).first();
        if (!existingReq) {
          return jsonResponse({ error: 'Demande introuvable.' }, 404, corsHeaders);
        }
        await db.prepare('UPDATE customer_requests SET status = ? WHERE id = ?').bind(body.status, reqId).run();
        return jsonResponse({ success: true }, 200, corsHeaders);
      }

      if (method === 'DELETE') {
        if (!['Super Admin', 'Store Manager'].includes(auth.user.role)) {
          return jsonResponse({ error: 'Accès interdit.' }, 403, corsHeaders);
        }
        const existingReq = await db.prepare('SELECT id FROM customer_requests WHERE id = ?').bind(reqId).first();
        if (!existingReq) {
          return jsonResponse({ error: 'Demande introuvable.' }, 404, corsHeaders);
        }
        await db.prepare('DELETE FROM customer_requests WHERE id = ?').bind(reqId).run();
        return jsonResponse({ success: true }, 200, corsHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // POST /api/upload (Authenticated, rate-limited, magic-byte validated, UUID name)
    // -------------------------------------------------------------------------
    if (method === 'POST' && subPath === '/upload') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);

      const uploadAllowed = await checkEdgeRateLimit(db, `upload:${auth.user.id}:${clientIp}`, 50, 15 * 60 * 1000);
      if (!uploadAllowed) {
        return jsonResponse({ error: "Limite d'envoi de fichiers atteinte. Réessayez plus tard." }, 429, corsHeaders);
      }

      const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
      const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
      if (!allowedMimes.some((m) => contentType.includes(m))) {
        return jsonResponse(
          { error: 'Format de fichier non autorisé. Formats acceptés : JPEG, PNG, WebP, PDF.' },
          415,
          corsHeaders
        );
      }

      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.length === 0) return jsonResponse({ error: 'Aucun contenu de fichier reçu.' }, 400, corsHeaders);
      if (buf.length > 2 * 1024 * 1024) {
        return jsonResponse({ error: 'La taille du fichier dépasse la limite de 2 Mo.' }, 413, corsHeaders);
      }

      let ext = '';
      let canonicalMime = '';
      if (contentType.includes('image/jpeg') && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        ext = '.jpg';
        canonicalMime = 'image/jpeg';
      } else if (contentType.includes('image/png') && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        ext = '.png';
        canonicalMime = 'image/png';
      } else if (contentType.includes('image/webp')) {
        const hdr = decoder.decode(buf.slice(0, 12));
        if (hdr.startsWith('RIFF') && hdr.endsWith('WEBP')) {
          ext = '.webp';
          canonicalMime = 'image/webp';
        }
      } else if (contentType.includes('application/pdf') && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
        ext = '.pdf';
        canonicalMime = 'application/pdf';
      }

      if (!ext || !canonicalMime) {
        return jsonResponse({ error: 'Signature du fichier invalide ou fichier corrompu.' }, 400, corsHeaders);
      }

      const safeFilename = `doc_${crypto.randomUUID()}${ext}`;
      let binary = '';
      for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
      const dataBase64 = btoa(binary);

      await db
        .prepare('INSERT INTO uploads (filename, content_type, data_base64, created_at, uploaded_by) VALUES (?, ?, ?, ?, ?)')
        .bind(safeFilename, canonicalMime, dataBase64, new Date().toISOString(), auth.user.id)
        .run();

      return jsonResponse({ success: true, filename: safeFilename, url: `/uploads/${safeFilename}` }, 201, corsHeaders);
    }

    // -------------------------------------------------------------------------
    // GDPR (/api/gdpr/export-my-data & /api/gdpr/delete-my-data)
    // -------------------------------------------------------------------------
    if (subPath === '/gdpr/export-my-data' && method === 'GET') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user || !auth.adminRow) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      const reqs = await db
        .prepare('SELECT * FROM customer_requests WHERE created_by_user_id = ?')
        .bind(auth.user.id)
        .all();
      const logs = await db.prepare('SELECT * FROM audit_logs WHERE admin_id = ?').bind(auth.user.id).all();
      return jsonResponse(
        {
          exportDate: new Date().toISOString(),
          subject: mapAdminRowToPublic(auth.adminRow),
          requests: reqs.results || [],
          logs: logs.results || []
        },
        200,
        corsHeaders
      );
    }

    if (subPath === '/gdpr/delete-my-data' && method === 'DELETE') {
      const auth = await authenticateEdgeRequest(request, db, jwtSecret, env);
      if (!auth.user) return jsonResponse({ error: auth.error }, auth.status || 401, corsHeaders);
      if (auth.user.username.toLowerCase() === 'admin' || auth.user.email.toLowerCase() === '3communesinfo@gmail.com') {
        return jsonResponse({ error: 'Le compte Super Admin permanent ne peut pas être supprimé.' }, 403, corsHeaders);
      }
      await db.batch([
        db.prepare('DELETE FROM admins WHERE id = ?').bind(auth.user.id),
        db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(auth.user.id)
      ]);
      return jsonResponse(
        { success: true, message: 'Vos données personnelles ont été supprimées.' },
        200,
        { ...corsHeaders, 'Set-Cookie': buildClearCookie(request.url) }
      );
    }

    return jsonResponse({ error: `Route non trouvée : ${method} /api${subPath}` }, 404, corsHeaders);
  } catch (err) {
    schemaReadyInIsolate = false;
    console.error('Edge API Error:', err instanceof Error ? err.message : 'internal error');
    return jsonResponse({ error: 'Erreur interne du serveur Edge.' }, 500, corsHeaders);
  }
};

async function dispatchStoreOrderEmailEdge(
  order: {
    id: string;
    type: string;
    customerName: string;
    customerPhone: string;
    customerEmail?: string;
    customerLocation?: string;
    title: string;
    details?: string;
    quantity: number;
    totalPrice: number;
    deliveryMethod: string;
    paymentMethod: string;
    date: string;
  },
  env: EdgeEnv,
  requestUrl: string
): Promise<void> {
  const storeEmail = '3communesinfo@gmail.com';
  const subject = `[3 Communes] Nouvelle commande ${order.id} - ${order.title}`;
  const modeLabel = order.deliveryMethod === 'delivery' ? 'Livraison express' : 'Retrait boutique';
  const paymentLabel = order.paymentMethod === 'online' ? 'En ligne / CB' : 'Au comptoir';
  const plainSummary = [
    'Nouvelle commande / demande reçue sur 3 Communes Informatique',
    `Référence : ${order.id}`,
    `Article / Service : ${order.title}`,
    `Quantité : ${order.quantity}`,
    `Montant total : ${order.totalPrice.toFixed(2)} €`,
    `Client : ${order.customerName}`,
    `Téléphone : ${order.customerPhone}`,
    `E-mail client : ${order.customerEmail || 'Non renseigné'}`,
    `Localisation / Adresse : ${order.customerLocation || 'Non renseignée'}`,
    `Mode : ${modeLabel} • Paiement : ${paymentLabel}`,
    `Détails : ${order.details || '-'}`,
    `Date : ${order.date}`
  ].join('\n');

  if (env.RESEND_API_KEY) {
    await dispatchTransactionalEmailEdge({ to: storeEmail, subject, text: plainSummary }, env);
    return;
  }

  // Never send customer PII over unconfigured third-party relay in production
  if (env.ENVIRONMENT === 'production') {
    return;
  }

  try {
    const origin = new URL(requestUrl).origin;
    await fetch(`https://formsubmit.co/ajax/${storeEmail}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: origin,
        Referer: origin
      },
      body: JSON.stringify({
        _subject: subject,
        _template: 'table',
        _captcha: 'false',
        Reference: order.id,
        Client: order.customerName,
        Telephone: order.customerPhone,
        Email: order.customerEmail || 'Non renseigné',
        Localisation: order.customerLocation || 'Non renseignée',
        Commande: order.title,
        Quantite: String(order.quantity),
        Total: `${order.totalPrice.toFixed(2)} €`,
        Mode: modeLabel,
        Paiement: paymentLabel,
        Details: order.details || '-'
      })
    });
  } catch {
    // Non-blocking warning suppressed
  }
}
