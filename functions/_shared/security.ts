// Shared Web-Standards Security, Crypto, Auth, TOTP MFA & Rate-Limit Module for Cloudflare Pages Functions
// Uses exclusively Web Crypto APIs (no Node built-ins) for full Edge Workers compatibility.

export interface D1Result<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  meta?: Record<string, unknown>;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface EdgeEnv {
  DB: D1Database;
  JWT_SECRET?: string;
  BACKUP_SECRET_KEY?: string;
  ADMIN_INITIAL_PASSWORD?: string;
  ENVIRONMENT?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  MFA_REQUIRED_ROLES?: string;
  APP_URL?: string;
  ALLOWED_ORIGINS?: string;
}

export interface AdminRow {
  id: string;
  username: string;
  name: string;
  email: string;
  role: 'Super Admin' | 'Store Manager' | 'Staff';
  password: string;
  avatar_color?: string;
  created_at: string;
  updated_at?: string;
  last_login_at?: string;
  status: 'active' | 'suspended';
  mfa_enabled?: number;
  mfa_secret_enc?: string | null;
  mfa_recovery_hashes?: string | null;
  mfa_last_used_step?: number | null;
}

export type SessionScope = 'full' | 'mfa_setup';

export interface JwtPayload {
  id: string;
  username: string;
  email: string;
  name: string;
  role: string;
  sessionId: string;
  scope?: SessionScope;
  iat: number;
  exp: number;
}

export interface EncryptedEnvelope {
  version: 2;
  alg: 'AES-256-GCM';
  kdf: 'HKDF-SHA256';
  iv: string;
  ciphertext: string;
  aad?: string;
}

export const MAX_SESSION_LIFESPAN_MS = 24 * 60 * 60 * 1000;
export const ADMIN_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const USER_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const MAX_FAILED_ATTEMPTS = 5;
export const MAX_IP_FAILED_ATTEMPTS = 20;
export const FAILED_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
export const PBKDF2_ITERATIONS = 100000;
export const MAX_JSON_BODY_BYTES = 64 * 1024;

const HKDF_SALT = '3communes-edge-hkdf-salt-v2';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomHex(byteLength = 16): string {
  return toHex(randomBytes(byteLength));
}

export function constantTimeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const bytesA = typeof a === 'string' ? encoder.encode(a) : a;
  const bytesB = typeof b === 'string' ? encoder.encode(b) : b;
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const ba = i < bytesA.length ? bytesA[i] : 0;
    const bb = i < bytesB.length ? bytesB[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(new Uint8Array(hash));
}

export function maskIdentifier(identifier: string): string {
  const clean = (identifier || '').trim();
  if (!clean) return '***';
  const atIdx = clean.indexOf('@');
  if (atIdx > 0) {
    const local = clean.slice(0, atIdx);
    const domain = clean.slice(atIdx + 1);
    const visible = local.slice(0, Math.min(2, local.length));
    return `${visible}***@${domain}`;
  }
  return `${clean.slice(0, Math.min(2, clean.length))}***`;
}

// -----------------------------------------------------------------------------
// PBKDF2-SHA256 PASSWORD HASHING (NO PLAINTEXT FALLBACK)
// -----------------------------------------------------------------------------
export async function hashPasswordEdge(plainText: string): Promise<string> {
  const salt = randomHex(16);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(plainText),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(salt),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt}$${toHex(new Uint8Array(derived))}`;
}

export async function verifyPasswordEdge(plainText: string, storedHash: string): Promise<boolean> {
  if (!plainText || !storedHash || !storedHash.startsWith('pbkdf2_sha256$')) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 4) return false;
  const iterations = parseInt(parts[1], 10);
  const salt = parts[2];
  const expectedHex = parts[3];
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 100000 || !salt || !expectedHex) {
    return false;
  }

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(plainText),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(salt),
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return constantTimeEqual(toHex(new Uint8Array(derived)), expectedHex);
}

export function needsPasswordUpgrade(storedHash: string): boolean {
  if (!storedHash.startsWith('pbkdf2_sha256$')) return false;
  const parts = storedHash.split('$');
  const iterations = parseInt(parts[1] || '0', 10);
  return iterations < PBKDF2_ITERATIONS;
}

// -----------------------------------------------------------------------------
// HKDF-SHA256 + AES-256-GCM APPLICATION ENCRYPTION (BACKUPS & MFA SECRETS)
// -----------------------------------------------------------------------------
async function deriveAesGcmKey(masterSecret: string, info: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(masterSecret),
    { name: 'HKDF' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(HKDF_SALT),
      info: encoder.encode(info)
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptAes256Gcm(
  plaintext: string,
  masterSecret: string,
  info: string,
  aad?: string
): Promise<EncryptedEnvelope> {
  const iv = randomBytes(12);
  const key = await deriveAesGcmKey(masterSecret, info);
  const ivBuffer = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
  const params: AesGcmParams = {
    name: 'AES-GCM',
    iv: ivBuffer,
    tagLength: 128
  };
  if (aad) {
    const aadBytes = encoder.encode(aad);
    params.additionalData = aadBytes.buffer.slice(aadBytes.byteOffset, aadBytes.byteOffset + aadBytes.byteLength) as ArrayBuffer;
  }
  const encryptedBuffer = await crypto.subtle.encrypt(params, key, encoder.encode(plaintext));
  return {
    version: 2,
    alg: 'AES-256-GCM',
    kdf: 'HKDF-SHA256',
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(new Uint8Array(encryptedBuffer)),
    ...(aad ? { aad } : {})
  };
}

export async function decryptAes256Gcm(
  envelope: EncryptedEnvelope,
  masterSecret: string,
  info: string,
  expectedAad?: string
): Promise<string> {
  if (!envelope || envelope.version !== 2 || envelope.alg !== 'AES-256-GCM') {
    throw new Error('Unsupported or legacy encryption envelope');
  }
  const iv = fromBase64Url(envelope.iv);
  const ciphertext = fromBase64Url(envelope.ciphertext);
  if (iv.length !== 12 || ciphertext.length < 16) {
    throw new Error('Corrupted encrypted payload');
  }

  const key = await deriveAesGcmKey(masterSecret, info);
  const ivBuffer = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
  const ctBuffer = ciphertext.buffer.slice(ciphertext.byteOffset, ciphertext.byteOffset + ciphertext.byteLength) as ArrayBuffer;
  const params: AesGcmParams = {
    name: 'AES-GCM',
    iv: ivBuffer,
    tagLength: 128
  };
  const aadValue = expectedAad ?? envelope.aad;
  if (aadValue) {
    const aadBytes = encoder.encode(aadValue);
    params.additionalData = aadBytes.buffer.slice(aadBytes.byteOffset, aadBytes.byteOffset + aadBytes.byteLength) as ArrayBuffer;
  }

  const decrypted = await crypto.subtle.decrypt(params, key, ctBuffer);
  return decoder.decode(decrypted);
}

export function getJwtSecretFromEnv(env: EdgeEnv): string | null {
  const s = (env.JWT_SECRET || '').trim();
  return s.length >= 16 ? s : null;
}

export function getBackupSecretFromEnv(env: EdgeEnv): string | null {
  const s = (env.BACKUP_SECRET_KEY || '').trim();
  return s.length >= 32 ? s : null;
}

export function getMfaEncryptionSecret(env: EdgeEnv): string | null {
  return getBackupSecretFromEnv(env) || getJwtSecretFromEnv(env);
}

// -----------------------------------------------------------------------------
// RFC 6238 TOTP & SINGLE-USE RECOVERY CODES (WEB CRYPTO NATIVE)
// -----------------------------------------------------------------------------
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function buildOtpAuthUri(accountName: string, secretBase32: string, issuer = '3 Communes Informatique'): string {
  const encIssuer = encodeURIComponent(issuer);
  const encAccount = encodeURIComponent(accountName);
  return `otpauth://totp/${encIssuer}:${encAccount}?secret=${secretBase32}&issuer=${encIssuer}&algorithm=SHA1&digits=6&period=30`;
}

export async function generateTotpCode(secretBase32: string, counterStep: number): Promise<string> {
  const secretBytes = base32Decode(secretBase32);
  const secretBuf = secretBytes.buffer.slice(secretBytes.byteOffset, secretBytes.byteOffset + secretBytes.byteLength) as ArrayBuffer;
  const key = await crypto.subtle.importKey(
    'raw',
    secretBuf,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );

  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  const high = Math.floor(counterStep / 0x100000000);
  const low = counterStep >>> 0;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBuf));
  const offset = sig[sig.length - 1] & 0x0f;
  const binCode =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return String(binCode % 1000000).padStart(6, '0');
}

export async function verifyTotpCode(
  secretBase32: string,
  codeInput: string,
  lastUsedStep: number | null | undefined
): Promise<{ valid: boolean; matchedStep?: number }> {
  const cleanCode = (codeInput || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false };
  }
  const currentStep = Math.floor(Date.now() / 30000);
  const minAllowedStep = typeof lastUsedStep === 'number' ? lastUsedStep + 1 : -1;

  for (const delta of [-1, 0, 1]) {
    const candidateStep = currentStep + delta;
    if (candidateStep < minAllowedStep) continue;
    const expected = await generateTotpCode(secretBase32, candidateStep);
    if (constantTimeEqual(cleanCode, expected)) {
      return { valid: true, matchedStep: candidateStep };
    }
  }
  return { valid: false };
}

export async function generateRecoveryCodes(count = 8): Promise<{ plainCodes: string[]; hashedCodes: string[] }> {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const plainCodes: string[] = [];
  const hashedCodes: string[] = [];
  for (let i = 0; i < count; i++) {
    const rnd = randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += chars[rnd[j] % chars.length];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    plainCodes.push(formatted);
    hashedCodes.push(await sha256Hex(raw));
  }
  return { plainCodes, hashedCodes };
}

export async function verifyAndConsumeRecoveryCode(
  inputCode: string,
  storedHashesJson: string | null | undefined
): Promise<{ valid: boolean; remainingHashesJson?: string }> {
  if (!storedHashesJson) return { valid: false };
  let hashes: string[] = [];
  try {
    const parsed = JSON.parse(storedHashesJson);
    if (!Array.isArray(parsed)) return { valid: false };
    hashes = parsed.filter((h): h is string => typeof h === 'string');
  } catch {
    return { valid: false };
  }
  const normalized = (inputCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (normalized.length < 8) return { valid: false };
  const candidateHash = await sha256Hex(normalized);

  let matchedIdx = -1;
  for (let i = 0; i < hashes.length; i++) {
    if (constantTimeEqual(candidateHash, hashes[i])) {
      matchedIdx = i;
    }
  }
  if (matchedIdx === -1) return { valid: false };
  const remaining = hashes.filter((_, idx) => idx !== matchedIdx);
  return { valid: true, remainingHashesJson: JSON.stringify(remaining) };
}

const DEFAULT_MFA_REQUIRED_ROLES = ['Super Admin', 'Store Manager'] as const;
const KNOWN_ADMIN_ROLES = new Set(['Super Admin', 'Store Manager', 'Staff']);

export function getMfaRequiredRoles(env: EdgeEnv): string[] {
  const raw = (env.MFA_REQUIRED_ROLES || '').trim();
  const validConfigured = raw
    .split(',')
    .map((r) => r.trim())
    .filter((r) => KNOWN_ADMIN_ROLES.has(r));

  if (validConfigured.length === 0) {
    return [...DEFAULT_MFA_REQUIRED_ROLES];
  }
  return validConfigured.includes('Super Admin')
    ? validConfigured
    : ['Super Admin', ...validConfigured];
}

export function isMfaRequiredForRole(role: string, env: EdgeEnv): boolean {
  return getMfaRequiredRoles(env).includes(role);
}

// -----------------------------------------------------------------------------
// JWT SIGNING & VERIFICATION
// -----------------------------------------------------------------------------
export async function signJwtEdge(
  payload: Omit<JwtPayload, 'iat' | 'exp'>,
  secret: string,
  ttlSeconds = 24 * 60 * 60
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload: JwtPayload = {
    ...payload,
    scope: payload.scope || 'full',
    iat: nowSec,
    exp: nowSec + ttlSeconds
  };
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(fullPayload)));
  const signingInput = `${headerB64}.${payloadB64}`;

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput));
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyJwtEdge(token: string, secret: string): Promise<JwtPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const signingInput = `${headerB64}.${payloadB64}`;

    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = fromBase64Url(sigB64);
    const sigArrayBuffer = sigBytes.buffer.slice(
      sigBytes.byteOffset,
      sigBytes.byteOffset + sigBytes.byteLength
    ) as ArrayBuffer;
    const valid = await crypto.subtle.verify('HMAC', key, sigArrayBuffer, encoder.encode(signingInput));
    if (!valid) return null;

    const payloadJson = decoder.decode(fromBase64Url(payloadB64));
    const payload = JSON.parse(payloadJson) as JwtPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// COOKIES, CORS, INPUT NORMALIZATION & RESPONSE HELPERS
// -----------------------------------------------------------------------------
export function normalizeIdentifier(identifier: string): string {
  let s = (identifier || '').trim().toLowerCase();
  if (s.startsWith('@')) s = s.slice(1);
  return s;
}

export function sanitizeInputString(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/javascript:/gi, '')
    .trim();
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        cookies[k] = decodeURIComponent(v);
      } catch {
        cookies[k] = v;
      }
    }
  }
  return cookies;
}

function resolveCookiePolicy(requestUrl: string): { isHttps: boolean; sameSite: 'Lax' | 'None'; partitioned: boolean } {
  const parsed = new URL(requestUrl);
  const isHttps = parsed.protocol === 'https:';
  const isIframePreview = parsed.hostname.endsWith('.run.app');
  if (isHttps && isIframePreview) {
    return { isHttps: true, sameSite: 'None', partitioned: true };
  }
  return { isHttps, sameSite: 'Lax', partitioned: false };
}

export function buildSessionCookie(token: string, requestUrl: string, maxAgeSec = Math.floor(MAX_SESSION_LIFESPAN_MS / 1000)): string {
  const policy = resolveCookiePolicy(requestUrl);
  const flags = [
    `session_token=${encodeURIComponent(token)}`,
    'HttpOnly',
    `SameSite=${policy.sameSite}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`
  ];
  if (policy.isHttps) flags.push('Secure');
  if (policy.partitioned) flags.push('Partitioned');
  return flags.join('; ');
}

export function buildClearCookie(requestUrl: string): string {
  const policy = resolveCookiePolicy(requestUrl);
  const flags = [
    'session_token=',
    'HttpOnly',
    `SameSite=${policy.sameSite}`,
    'Path=/',
    'Max-Age=0'
  ];
  if (policy.isHttps) flags.push('Secure');
  if (policy.partitioned) flags.push('Partitioned');
  return flags.join('; ');
}

export function getCorsHeaders(request: Request, env: EdgeEnv): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  try {
    const originUrl = new URL(origin);
    const reqHost = new URL(request.url).host;
    const extraAllowed = (env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (originUrl.host === reqHost || extraAllowed.includes(originUrl.origin)) {
      return {
        'Access-Control-Allow-Origin': originUrl.origin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
        Vary: 'Origin'
      };
    }
  } catch {
    // Ignore invalid Origin
  }
  return { Vary: 'Origin' };
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

// -----------------------------------------------------------------------------
// ATOMIC D1 RATE LIMITING
// -----------------------------------------------------------------------------
export async function checkEdgeRateLimit(
  db: D1Database,
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<boolean> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_start)
       VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN ? - rate_limits.window_start >= ? THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN ? - rate_limits.window_start >= ? THEN ? ELSE rate_limits.window_start END
       RETURNING count`
    )
    .bind(key, now, now, windowMs, now, windowMs, now)
    .first<{ count: number }>();

  return (row?.count ?? 1) <= maxRequests;
}

// -----------------------------------------------------------------------------
// AUTHENTICATION CONTEXT (ENFORCES MFA SCOPE, LIVE STATUS, IDLE TIMEOUT)
// -----------------------------------------------------------------------------
export interface AuthResult {
  user?: JwtPayload & { mfaEnabled: boolean; mfaRequired: boolean };
  adminRow?: AdminRow;
  error?: string;
  status?: number;
}

export async function authenticateEdgeRequest(
  request: Request,
  db: D1Database,
  jwtSecret: string,
  env: EdgeEnv,
  allowMfaSetupScope = false
): Promise<AuthResult> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  let token = cookies['session_token'];
  if (!token) {
    const authHeader = request.headers.get('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    }
  }
  if (!token) {
    return { error: 'Session non authentifiée. Veuillez vous connecter.', status: 401 };
  }

  const decoded = await verifyJwtEdge(token, jwtSecret);
  if (!decoded || !decoded.sessionId) {
    return { error: 'Session invalide ou expirée.', status: 401 };
  }

  const session = await db
    .prepare('SELECT session_id, user_id, role, last_activity_at, expires_at, is_valid, scope FROM sessions WHERE session_id = ?')
    .bind(decoded.sessionId)
    .first<{
      session_id: string;
      user_id: string;
      role: string;
      last_activity_at: string;
      expires_at: string;
      is_valid: number;
      scope?: string;
    }>();

  if (!session || session.is_valid !== 1) {
    return { error: 'Votre session a expiré ou a été révoquée. Veuillez vous reconnecter.', status: 401 };
  }

  const now = Date.now();
  if (now > new Date(session.expires_at).getTime()) {
    await db.prepare('UPDATE sessions SET is_valid = 0 WHERE session_id = ?').bind(decoded.sessionId).run();
    return { error: 'Session expirée.', status: 401 };
  }

  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(session.user_id).first<AdminRow>();
  if (!admin || admin.status === 'suspended') {
    await db.prepare('UPDATE sessions SET is_valid = 0 WHERE session_id = ?').bind(decoded.sessionId).run();
    return { error: "Ce compte est suspendu ou n'existe plus.", status: 403 };
  }

  const isAdminRole = admin.role === 'Super Admin' || admin.role === 'Store Manager' || admin.role === 'Staff';
  const idleLimit = isAdminRole ? ADMIN_IDLE_TIMEOUT_MS : USER_IDLE_TIMEOUT_MS;
  if (now - new Date(session.last_activity_at).getTime() > idleLimit) {
    await db.prepare('UPDATE sessions SET is_valid = 0 WHERE session_id = ?').bind(decoded.sessionId).run();
    return { error: 'Session expirée pour inactivité.', status: 401 };
  }

  const mfaEnabled = admin.mfa_enabled === 1;
  const mfaRequired = isMfaRequiredForRole(admin.role, env);
  const effectiveScope: SessionScope =
    session.scope === 'mfa_setup' || decoded.scope === 'mfa_setup' || (mfaRequired && !mfaEnabled)
      ? 'mfa_setup'
      : 'full';

  if (effectiveScope === 'mfa_setup' && !allowMfaSetupScope) {
    return {
      error: "Authentification à deux facteurs (2FA) requise pour ce rôle. Veuillez configurer votre 2FA d'abord.",
      status: 403
    };
  }

  await db
    .prepare('UPDATE sessions SET last_activity_at = ? WHERE session_id = ?')
    .bind(new Date().toISOString(), decoded.sessionId)
    .run();

  return {
    user: {
      ...decoded,
      id: admin.id,
      username: admin.username,
      email: admin.email,
      name: admin.name,
      role: admin.role,
      scope: effectiveScope,
      mfaEnabled,
      mfaRequired
    },
    adminRow: admin
  };
}

export async function dispatchTransactionalEmailEdge(
  params: {
    to: string;
    subject: string;
    text: string;
  },
  env: EdgeEnv
): Promise<{ sent: boolean; provider: 'resend' | 'none' }> {
  const apiKey = (env.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    return { sent: false, provider: 'none' };
  }
  const from = (env.RESEND_FROM_EMAIL || '').trim() || '3 Communes Boutique <onboarding@resend.dev>';
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject: params.subject,
        text: params.text
      })
    });
    return { sent: resp.ok, provider: 'resend' };
  } catch {
    return { sent: false, provider: 'resend' };
  }
}
