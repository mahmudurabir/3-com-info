import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { AdminAccount, AuditLogEntry, CustomerRequest } from '../types';
import { INITIAL_AUDIT_LOGS } from '../data/initialAuditLogs';

export interface StoredAdminRecord extends AdminAccount {
  mfaSecretEnc?: string | null;
  mfaRecoveryHashes?: string[];
  mfaLastUsedStep?: number | null;
}

export interface ServerSession {
  sessionId: string;
  userId: string;
  username: string;
  email: string;
  name: string;
  role: string;
  createdAt: string;
  lastActivityAt: string;
  expiresAt: string;
  ipAddress?: string;
  userAgent?: string;
  isValid: boolean;
  mfaVerified?: boolean;
  scope?: 'full' | 'mfa_setup';
}

export interface FailedLoginAttempt {
  key: string; // composite idip:<id>:<ip> or ip:<ip>
  count: number;
  firstAttemptAt: number;
  lockedUntil?: number;
}

export interface PasswordResetToken {
  tokenHash: string;
  userId: string;
  expiresAt: number;
  used: boolean;
  createdAt: string;
}

export interface MfaChallenge {
  challengeToken: string;
  userId: string;
  codeHash: string;
  ipAddress?: string;
  expiresAt: number;
  attempts: number;
}

export interface SecurityAlert {
  id: string;
  timestamp: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  type: string;
  message: string;
  ip?: string;
  userAgent?: string;
  userId?: string;
  metadata?: Record<string, unknown>;
}

export interface BackupMetadata {
  id: string;
  timestamp: string;
  filename: string;
  sizeBytes: number;
  checksum: string;
  encryptionVersion?: number;
}

export interface UploadMetadata {
  filename: string;
  contentType: string;
  uploadedBy: string;
  createdAt: string;
}

export interface CentralDatabaseSchema {
  version: number;
  updatedAt: string;
  admins: StoredAdminRecord[];
  auditLogs: AuditLogEntry[];
  sessions: ServerSession[];
  failedLogins: FailedLoginAttempt[];
  passwordResets: PasswordResetToken[];
  mfaChallenges: MfaChallenge[];
  securityAlerts: SecurityAlert[];
  customerRequests: CustomerRequest[];
  backups: BackupMetadata[];
  uploadsMeta?: UploadMetadata[];
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const BACKUPS_DIR = path.resolve(DATA_DIR, 'backups');
const DB_FILE = path.resolve(DATA_DIR, 'central_store.json');
const RUNTIME_BACKUP_SECRET = crypto.randomBytes(32).toString('hex');
const HKDF_SALT = Buffer.from('3communes-node-hkdf-salt-v2', 'utf8');

let warnedMissingNodeBackupKey = false;
let warnedMissingNodeMfaKey = false;

function resolveNodeBackupSecret(): string {
  const configured = (process.env.BACKUP_SECRET_KEY || '').trim();
  if (configured.length >= 32) {
    return configured;
  }
  if (process.env.NODE_ENV === 'production' && !warnedMissingNodeBackupKey) {
    warnedMissingNodeBackupKey = true;
    console.warn(
      '[Security] BACKUP_SECRET_KEY (min 32 chars) is not set; using an ephemeral in-memory 256-bit backup key for this instance.'
    );
  }
  return RUNTIME_BACKUP_SECRET;
}

function resolveNodeMfaSecret(): string {
  const backup = (process.env.BACKUP_SECRET_KEY || '').trim();
  if (backup.length >= 32) return backup;
  const jwtSec = (process.env.JWT_SECRET || '').trim();
  if (jwtSec.length >= 16) return jwtSec;
  if (process.env.NODE_ENV === 'production' && !warnedMissingNodeMfaKey) {
    warnedMissingNodeMfaKey = true;
    console.warn(
      '[Security] JWT_SECRET or BACKUP_SECRET_KEY is not set; using an ephemeral in-memory 256-bit MFA encryption key for this instance.'
    );
  }
  return RUNTIME_BACKUP_SECRET;
}

export const ADMIN_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const USER_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const MAX_SESSION_LIFESPAN_MS = 24 * 60 * 60 * 1000;

export const MAX_FAILED_ATTEMPTS = 5;
export const MAX_IP_FAILED_ATTEMPTS = 20;
export const FAILED_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

function ensureDbDirs() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(BACKUPS_DIR)) {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  }
}

function hashPasswordSync(plain: string): string {
  if (/^\$2[aby]\$\d{2}\$/.test(plain)) {
    return plain;
  }
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(plain, salt);
}

export function sanitizeAdminPublic(adm: StoredAdminRecord): AdminAccount {
  const {
    password: _p,
    mfaSecretEnc: _m,
    mfaRecoveryHashes: _r,
    mfaLastUsedStep: _s,
    ...safe
  } = adm;
  return {
    ...safe,
    password: '',
    mfaEnabled: Boolean(adm.mfaEnabled)
  };
}

export function maskIdentifier(identifier: string): string {
  const clean = (identifier || '').trim();
  if (!clean) return '***';
  const atIdx = clean.indexOf('@');
  if (atIdx > 0) {
    const local = clean.slice(0, atIdx);
    const domain = clean.slice(atIdx + 1);
    return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
  }
  return `${clean.slice(0, Math.min(2, clean.length))}***`;
}

function getInitialDb(): CentralDatabaseSchema {
  const envPass = (process.env.ADMIN_INITIAL_PASSWORD || '').trim();
  const initialAdmins: StoredAdminRecord[] = envPass
    ? [
        {
          id: 'admin-1',
          username: 'admin',
          name: 'Direction Boutique',
          email: '3communesinfo@gmail.com',
          role: 'Super Admin',
          password: hashPasswordSync(envPass),
          avatarColor: '#3f704d',
          createdAt: new Date().toISOString(),
          status: 'active',
          mfaEnabled: false
        }
      ]
    : [];

  return {
    version: 4,
    updatedAt: new Date().toISOString(),
    admins: initialAdmins,
    auditLogs: INITIAL_AUDIT_LOGS,
    sessions: [],
    failedLogins: [],
    passwordResets: [],
    mfaChallenges: [],
    securityAlerts: [],
    customerRequests: [],
    backups: [],
    uploadsMeta: []
  };
}

export function readDatabase(): CentralDatabaseSchema {
  ensureDbDirs();
  if (!fs.existsSync(DB_FILE)) {
    const initial = getInitialDb();
    writeDatabase(initial);
    return initial;
  }

  try {
    const content = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(content) as CentralDatabaseSchema;
    let modified = false;

    if (!parsed.admins) parsed.admins = [];
    if (!parsed.auditLogs) parsed.auditLogs = [];
    if (!parsed.sessions) parsed.sessions = [];
    if (!parsed.failedLogins) parsed.failedLogins = [];
    if (!parsed.passwordResets) parsed.passwordResets = [];
    if (!parsed.mfaChallenges) parsed.mfaChallenges = [];
    if (!parsed.securityAlerts) parsed.securityAlerts = [];
    if (!parsed.customerRequests) parsed.customerRequests = [];
    if (!parsed.backups) parsed.backups = [];
    if (!parsed.uploadsMeta) parsed.uploadsMeta = [];

    for (const admin of parsed.admins) {
      if (admin.password && !/^\$2[aby]\$\d{2}\$/.test(admin.password)) {
        admin.password = hashPasswordSync(admin.password);
        modified = true;
      }
    }

    const envPass = (process.env.ADMIN_INITIAL_PASSWORD || '').trim();
    if (envPass) {
      const rootAdmin = parsed.admins.find(
        (a) => a.username.toLowerCase() === 'admin' || (a.email && a.email.toLowerCase() === '3communesinfo@gmail.com')
      );
      if (!rootAdmin) {
        parsed.admins.unshift({
          id: 'admin-1',
          username: 'admin',
          name: 'Direction Boutique',
          email: '3communesinfo@gmail.com',
          role: 'Super Admin',
          password: hashPasswordSync(envPass),
          avatarColor: '#3f704d',
          createdAt: new Date().toISOString(),
          status: 'active',
          mfaEnabled: false
        });
        modified = true;
      }
    }

    if (modified) {
      writeDatabase(parsed);
    }

    return parsed;
  } catch (err) {
    console.error('Error reading central database:', err);
    const initial = getInitialDb();
    writeDatabase(initial);
    return initial;
  }
}

export function writeDatabase(data: CentralDatabaseSchema): void {
  ensureDbDirs();
  data.updatedAt = new Date().toISOString();
  const tempFile = `${DB_FILE}.tmp.${Date.now()}`;
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tempFile, DB_FILE);
}

// -----------------------------------------------------------------------------
// INPUT NORMALIZATION & SANITIZATION
// -----------------------------------------------------------------------------
export function normalizeIdentifier(identifier: string): string {
  let sanitized = (identifier || '').trim().toLowerCase();
  if (sanitized.startsWith('@')) {
    sanitized = sanitized.slice(1);
  }
  return sanitized;
}

export function sanitizeInputString(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/javascript:/gi, '')
    .trim();
}

// -----------------------------------------------------------------------------
// HKDF + AES-256-GCM HELPERS (FOR MFA SECRETS & BACKUPS)
// -----------------------------------------------------------------------------
function deriveHkdfKeyNode(masterSecret: string, info: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(masterSecret, 'utf8'), HKDF_SALT, Buffer.from(info, 'utf8'), 32)
  );
}

export function encryptNodeAesGcm(plaintext: string, masterSecret: string, info: string, aad?: string): string {
  const iv = crypto.randomBytes(12);
  const key = deriveHkdfKeyNode(masterSecret, info);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return JSON.stringify({
    version: 2,
    alg: 'AES-256-GCM',
    kdf: 'HKDF-SHA256',
    iv: iv.toString('base64url'),
    ciphertext: Buffer.concat([encrypted, authTag]).toString('base64url'),
    ...(aad ? { aad } : {})
  });
}

export function decryptNodeAesGcm(serialized: string, masterSecret: string, info: string, expectedAad?: string): string {
  const envelope = JSON.parse(serialized) as {
    version: number;
    alg: string;
    iv: string;
    ciphertext: string;
    aad?: string;
  };
  if (envelope.version !== 2 || envelope.alg !== 'AES-256-GCM') {
    throw new Error('Unsupported encryption format');
  }
  const iv = Buffer.from(envelope.iv, 'base64url');
  const raw = Buffer.from(envelope.ciphertext, 'base64url');
  if (iv.length !== 12 || raw.length < 16) {
    throw new Error('Corrupted encrypted payload');
  }
  const encrypted = raw.subarray(0, raw.length - 16);
  const authTag = raw.subarray(raw.length - 16);
  const key = deriveHkdfKeyNode(masterSecret, info);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const aadVal = expectedAad ?? envelope.aad;
  if (aadVal) decipher.setAAD(Buffer.from(aadVal, 'utf8'));
  return decipher.update(encrypted, undefined, 'utf8') + decipher.final('utf8');
}

// -----------------------------------------------------------------------------
// RFC 6238 TOTP & RECOVERY CODES (NODE)
// -----------------------------------------------------------------------------
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32EncodeNode(bytes: Buffer): string {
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

function base32DecodeNode(input: string): Buffer {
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
  return Buffer.from(out);
}

export function generateTotpSecretNode(): string {
  return base32EncodeNode(crypto.randomBytes(20));
}

export function buildOtpAuthUriNode(accountName: string, secretBase32: string, issuer = '3 Communes Informatique'): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateTotpCodeNode(secretBase32: string, counterStep: number): string {
  const key = base32DecodeNode(secretBase32);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counterStep / 0x100000000), 0);
  counterBuf.writeUInt32BE(counterStep >>> 0, 4);
  const sig = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = sig[sig.length - 1] & 0x0f;
  const binCode =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return String(binCode % 1000000).padStart(6, '0');
}

export function verifyTotpCodeNode(
  secretBase32: string,
  codeInput: string,
  lastUsedStep: number | null | undefined
): { valid: boolean; matchedStep?: number } {
  const cleanCode = (codeInput || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false };
  }
  const currentStep = Math.floor(Date.now() / 30000);
  const minAllowed = typeof lastUsedStep === 'number' ? lastUsedStep + 1 : -1;
  const inputBuf = Buffer.from(cleanCode, 'utf8');

  for (const delta of [-1, 0, 1]) {
    const candidateStep = currentStep + delta;
    if (candidateStep < minAllowed) continue;
    const expected = generateTotpCodeNode(secretBase32, candidateStep);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (crypto.timingSafeEqual(inputBuf, expectedBuf)) {
      return { valid: true, matchedStep: candidateStep };
    }
  }
  return { valid: false };
}

export function generateRecoveryCodesNode(count = 8): { plainCodes: string[]; hashedCodes: string[] } {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const plainCodes: string[] = [];
  const hashedCodes: string[] = [];
  for (let i = 0; i < count; i++) {
    const rnd = crypto.randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += chars[rnd[j] % chars.length];
    }
    plainCodes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
    hashedCodes.push(crypto.createHash('sha256').update(raw).digest('hex'));
  }
  return { plainCodes, hashedCodes };
}

export function verifyAndConsumeRecoveryCodeNode(
  inputCode: string,
  hashes: string[] | undefined
): { valid: boolean; remainingHashes?: string[] } {
  if (!Array.isArray(hashes) || hashes.length === 0) return { valid: false };
  const normalized = (inputCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (normalized.length < 8) return { valid: false };
  const candidateBuf = Buffer.from(crypto.createHash('sha256').update(normalized).digest('hex'), 'utf8');

  let matchedIdx = -1;
  for (let i = 0; i < hashes.length; i++) {
    const hBuf = Buffer.from(hashes[i], 'utf8');
    if (hBuf.length === candidateBuf.length && crypto.timingSafeEqual(candidateBuf, hBuf)) {
      matchedIdx = i;
    }
  }
  if (matchedIdx === -1) return { valid: false };
  return { valid: true, remainingHashes: hashes.filter((_, idx) => idx !== matchedIdx) };
}

export function encryptMfaSecretNode(secret: string, userId: string): string {
  return encryptNodeAesGcm(secret, resolveNodeMfaSecret(), '3communes-mfa-secret-v1', userId);
}

export function decryptMfaSecretNode(enc: string, aad: string): string {
  return decryptNodeAesGcm(enc, resolveNodeMfaSecret(), '3communes-mfa-secret-v1', aad);
}

const DEFAULT_MFA_REQUIRED_ROLES = ['Super Admin', 'Store Manager'] as const;
const KNOWN_ADMIN_ROLES = new Set(['Super Admin', 'Store Manager', 'Staff']);

export function getMfaRequiredRolesNode(): string[] {
  const raw = (process.env.MFA_REQUIRED_ROLES || '').trim();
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

export function isMfaRequiredForRoleNode(role: string): boolean {
  return getMfaRequiredRolesNode().includes(role);
}

// -----------------------------------------------------------------------------
// USER & ADMIN ACCESS HELPERS
// -----------------------------------------------------------------------------
export function findAdminByIdentifier(identifier: string): StoredAdminRecord | null {
  const db = readDatabase();
  const sanitized = normalizeIdentifier(identifier);
  if (!sanitized) return null;

  return (
    db.admins.find((a) => {
      const u = a.username.trim().toLowerCase();
      const e = (a.email || '').trim().toLowerCase();
      return u === sanitized || e === sanitized;
    }) || null
  );
}

export function updateAdmin(id: string, updates: Partial<StoredAdminRecord>): StoredAdminRecord | null {
  const db = readDatabase();
  const idx = db.admins.findIndex((a) => a.id === id);
  if (idx === -1) return null;

  db.admins[idx] = {
    ...db.admins[idx],
    ...updates
  };

  writeDatabase(db);
  return db.admins[idx];
}

export function addAdmin(admin: StoredAdminRecord): StoredAdminRecord {
  const db = readDatabase();
  db.admins.push(admin);
  writeDatabase(db);
  return admin;
}

export function deleteAdmin(id: string): boolean {
  const db = readDatabase();
  const target = db.admins.find((a) => a.id === id);
  if (!target) return false;

  if (target.username.toLowerCase() === 'admin' || target.email.toLowerCase() === '3communesinfo@gmail.com') {
    return false;
  }

  db.admins = db.admins.filter((a) => a.id !== id);
  writeDatabase(db);
  return true;
}

// -----------------------------------------------------------------------------
// SERVER-MANAGED SESSIONS
// -----------------------------------------------------------------------------
export function createServerSession(params: {
  userId: string;
  username: string;
  email: string;
  name: string;
  role: string;
  ipAddress?: string;
  userAgent?: string;
  mfaVerified?: boolean;
  scope?: 'full' | 'mfa_setup';
  ttlMs?: number;
}): ServerSession {
  const db = readDatabase();
  const now = new Date();
  const nowIso = now.toISOString();
  const ttl = params.ttlMs ?? MAX_SESSION_LIFESPAN_MS;
  const expiresAt = new Date(now.getTime() + ttl).toISOString();

  const sessionId = crypto.randomBytes(32).toString('hex');

  const newSession: ServerSession = {
    sessionId,
    userId: params.userId,
    username: params.username,
    email: params.email,
    name: params.name,
    role: params.role,
    createdAt: nowIso,
    lastActivityAt: nowIso,
    expiresAt,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    isValid: true,
    mfaVerified: Boolean(params.mfaVerified),
    scope: params.scope || 'full'
  };

  db.sessions = [newSession, ...db.sessions.filter((s) => s.isValid && new Date(s.expiresAt) > now)].slice(0, 200);
  writeDatabase(db);

  return newSession;
}

export function getSession(sessionId: string): ServerSession | null {
  if (!sessionId) return null;
  const db = readDatabase();
  const session = db.sessions.find((s) => s.sessionId === sessionId && s.isValid);
  if (!session) return null;

  const now = Date.now();
  const expiresTimestamp = new Date(session.expiresAt).getTime();
  if (now > expiresTimestamp) {
    session.isValid = false;
    writeDatabase(db);
    return null;
  }

  const lastActiveTimestamp = new Date(session.lastActivityAt).getTime();
  const idleTimeout =
    session.role === 'Super Admin' || session.role === 'Store Manager' || session.role === 'Staff'
      ? ADMIN_IDLE_TIMEOUT_MS
      : USER_IDLE_TIMEOUT_MS;

  if (now - lastActiveTimestamp > idleTimeout) {
    session.isValid = false;
    writeDatabase(db);
    addSecurityAlert({
      severity: 'low',
      type: 'SESSION_IDLE_TIMEOUT',
      message: `Session inactive expirée (${session.role})`,
      userId: session.userId
    });
    return null;
  }

  session.lastActivityAt = new Date().toISOString();
  writeDatabase(db);

  return session;
}

export function invalidateSession(sessionId: string): boolean {
  const db = readDatabase();
  const session = db.sessions.find((s) => s.sessionId === sessionId);
  if (!session) return false;
  session.isValid = false;
  writeDatabase(db);
  return true;
}

export function invalidateAllUserSessions(userId: string): void {
  const db = readDatabase();
  let changed = false;
  for (const s of db.sessions) {
    if (s.userId === userId && s.isValid) {
      s.isValid = false;
      changed = true;
    }
  }
  if (changed) writeDatabase(db);
}

// -----------------------------------------------------------------------------
// FAILED LOGIN & COMPOSITE BRUTE-FORCE LOCKOUT (ANTI-LOCKOUT-DOS)
// -----------------------------------------------------------------------------
export function checkLockout(identifier: string, ip: string): { isLocked: boolean; remainingSeconds: number } {
  const db = readDatabase();
  const now = Date.now();
  const cleanId = normalizeIdentifier(identifier);

  if (cleanId) {
    const compositeKey = `idip:${cleanId}:${ip}`;
    const idRecord = db.failedLogins.find((item) => item.key === compositeKey);
    if (idRecord && idRecord.lockedUntil && idRecord.lockedUntil > now) {
      return { isLocked: true, remainingSeconds: Math.ceil((idRecord.lockedUntil - now) / 1000) };
    }
  }

  if (ip) {
    const ipKey = `ip:${ip}`;
    const ipRecord = db.failedLogins.find((item) => item.key === ipKey);
    if (ipRecord && ipRecord.lockedUntil && ipRecord.lockedUntil > now) {
      return { isLocked: true, remainingSeconds: Math.ceil((ipRecord.lockedUntil - now) / 1000) };
    }
  }

  return { isLocked: false, remainingSeconds: 0 };
}

export function recordFailedLogin(
  identifier: string,
  ip: string
): { isNowLocked: boolean; attemptsCount: number; backoffSeconds: number } {
  const db = readDatabase();
  const now = Date.now();
  const cleanId = normalizeIdentifier(identifier);

  let isNowLocked = false;
  let identifierAttempts = 0;

  if (cleanId) {
    const compositeKey = `idip:${cleanId}:${ip}`;
    let rec = db.failedLogins.find((r) => r.key === compositeKey);
    if (!rec) {
      rec = { key: compositeKey, count: 1, firstAttemptAt: now };
      db.failedLogins.push(rec);
    } else if (now - rec.firstAttemptAt > FAILED_ATTEMPT_WINDOW_MS) {
      rec.count = 1;
      rec.firstAttemptAt = now;
      delete rec.lockedUntil;
    } else {
      rec.count += 1;
    }

    if (rec.count >= MAX_FAILED_ATTEMPTS) {
      rec.lockedUntil = now + LOCKOUT_DURATION_MS;
      isNowLocked = true;
    }
    identifierAttempts = rec.count;
  }

  if (ip) {
    const ipKey = `ip:${ip}`;
    let ipRec = db.failedLogins.find((r) => r.key === ipKey);
    if (!ipRec) {
      ipRec = { key: ipKey, count: 1, firstAttemptAt: now };
      db.failedLogins.push(ipRec);
    } else if (now - ipRec.firstAttemptAt > FAILED_ATTEMPT_WINDOW_MS) {
      ipRec.count = 1;
      ipRec.firstAttemptAt = now;
      delete ipRec.lockedUntil;
    } else {
      ipRec.count += 1;
    }

    if (ipRec.count >= MAX_IP_FAILED_ATTEMPTS) {
      ipRec.lockedUntil = now + LOCKOUT_DURATION_MS;
      isNowLocked = true;
    }
  }

  db.failedLogins = db.failedLogins.filter((r) => {
    if (r.lockedUntil && r.lockedUntil > now) return true;
    return now - r.firstAttemptAt <= FAILED_ATTEMPT_WINDOW_MS;
  });

  writeDatabase(db);

  if (isNowLocked) {
    addSecurityAlert({
      severity: 'high',
      type: 'ACCOUNT_LOCKOUT_TRIGGERED',
      message: `Verrouillage de sécurité déclenché après ${identifierAttempts} tentatives (${maskIdentifier(identifier)})`,
      ip
    });
  }

  const backoffSeconds = identifierAttempts >= 3 && !isNowLocked ? Math.min(30, 2 ** (identifierAttempts - 2)) : 0;
  return { isNowLocked, attemptsCount: identifierAttempts, backoffSeconds };
}

export function resetFailedLogins(identifier: string, ip?: string): void {
  const db = readDatabase();
  const cleanId = normalizeIdentifier(identifier);
  const compositeKey = `idip:${cleanId}:${ip || ''}`;
  const ipKey = ip ? `ip:${ip}` : '';
  db.failedLogins = db.failedLogins.filter((r) => r.key !== compositeKey && (!ipKey || r.key !== ipKey));
  writeDatabase(db);
}

// -----------------------------------------------------------------------------
// MFA CHALLENGE MANAGEMENT (LOGIN & SETUP)
// -----------------------------------------------------------------------------
export function createMfaLoginChallengeNode(userId: string, ipAddress?: string): string {
  const db = readDatabase();
  const challengeToken = crypto.randomBytes(32).toString('hex');
  const challenge: MfaChallenge = {
    challengeToken,
    userId,
    codeHash: 'totp',
    ipAddress,
    expiresAt: Date.now() + 5 * 60 * 1000,
    attempts: 0
  };
  db.mfaChallenges = [challenge, ...db.mfaChallenges.filter((c) => c.expiresAt > Date.now())].slice(0, 100);
  writeDatabase(db);
  return challengeToken;
}

export function savePendingMfaSetupNode(sessionId: string, userId: string, payloadJson: string, ipAddress?: string): void {
  const db = readDatabase();
  const setupKey = `setup:${sessionId}`;
  const challenge: MfaChallenge = {
    challengeToken: setupKey,
    userId,
    codeHash: payloadJson,
    ipAddress,
    expiresAt: Date.now() + 15 * 60 * 1000,
    attempts: 0
  };
  db.mfaChallenges = [
    challenge,
    ...db.mfaChallenges.filter((c) => c.challengeToken !== setupKey && c.expiresAt > Date.now())
  ].slice(0, 100);
  writeDatabase(db);
}

// -----------------------------------------------------------------------------
// PASSWORD RESET TOKENS
// -----------------------------------------------------------------------------
export function createPasswordResetToken(userId: string): string {
  const db = readDatabase();
  const rawToken = crypto.randomBytes(24).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  const record: PasswordResetToken = {
    tokenHash,
    userId,
    expiresAt: Date.now() + 60 * 60 * 1000,
    used: false,
    createdAt: new Date().toISOString()
  };

  db.passwordResets = [
    record,
    ...db.passwordResets.filter((r) => r.userId !== userId && !r.used && r.expiresAt > Date.now())
  ].slice(0, 50);
  writeDatabase(db);

  return rawToken;
}

export function verifyAndUsePasswordResetToken(rawToken: string): { success: boolean; userId?: string; error?: string } {
  const db = readDatabase();
  const tokenHash = crypto.createHash('sha256').update(rawToken.trim()).digest('hex');

  const record = db.passwordResets.find((r) => r.tokenHash === tokenHash);
  if (!record || record.used || Date.now() > record.expiresAt) {
    return { success: false, error: 'Jeton invalide ou expiré.' };
  }

  for (const r of db.passwordResets) {
    if (r.userId === record.userId) {
      r.used = true;
    }
  }
  writeDatabase(db);

  return { success: true, userId: record.userId };
}

export function purgeUserPasswordResets(userId: string): void {
  const db = readDatabase();
  db.passwordResets = db.passwordResets.filter((r) => r.userId !== userId);
  writeDatabase(db);
}

// -----------------------------------------------------------------------------
// AUDIT LOGS & SECURITY ALERTS
// -----------------------------------------------------------------------------
export function addAuditLog(entry: AuditLogEntry): void {
  const db = readDatabase();
  if (!db.auditLogs) db.auditLogs = [];
  db.auditLogs.unshift(entry);
  if (db.auditLogs.length > 500) {
    db.auditLogs = db.auditLogs.slice(0, 500);
  }
  writeDatabase(db);
}

export function addSecurityAlert(alert: Omit<SecurityAlert, 'id' | 'timestamp'>): SecurityAlert {
  const db = readDatabase();
  if (!db.securityAlerts) db.securityAlerts = [];

  const fullAlert: SecurityAlert = {
    ...alert,
    id: 'alert-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'),
    timestamp: new Date().toISOString()
  };

  db.securityAlerts.unshift(fullAlert);
  if (db.securityAlerts.length > 200) {
    db.securityAlerts = db.securityAlerts.slice(0, 200);
  }
  writeDatabase(db);

  return fullAlert;
}

// -----------------------------------------------------------------------------
// ENCRYPTED DATABASE BACKUPS (HKDF + AES-256-GCM + AAD) & NON-DESTRUCTIVE RESTORE
// -----------------------------------------------------------------------------
export function createDatabaseBackup(prefix = 'backup'): BackupMetadata {
  ensureDbDirs();
  const db = readDatabase();
  const timestampIso = new Date().toISOString();
  const safeTs = timestampIso.replace(/[:.]/g, '-');
  const id = `backup-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const filename = `${prefix}_${safeTs}.enc`;
  const backupPath = path.resolve(BACKUPS_DIR, filename);

  // Exclude live secrets/tokens from backups
  const snapshot = {
    version: 4,
    exportedAt: timestampIso,
    admins: db.admins.map((a) => ({
      id: a.id,
      username: a.username,
      name: a.name,
      email: a.email,
      role: a.role,
      avatarColor: a.avatarColor,
      createdAt: a.createdAt,
      lastLoginAt: a.lastLoginAt,
      status: a.status
    })),
    customerRequests: db.customerRequests,
    auditLogs: db.auditLogs
  };

  const jsonString = JSON.stringify(snapshot);
  const backupSecret = resolveNodeBackupSecret();
  const envelopeStr = encryptNodeAesGcm(jsonString, backupSecret, '3communes-backup-v1', `${id}|${timestampIso}|${filename}`);
  const envelopeParsed = JSON.parse(envelopeStr) as { ciphertext: string };
  const checksum = crypto.createHash('sha256').update(envelopeParsed.ciphertext).digest('hex');

  fs.writeFileSync(backupPath, envelopeStr, 'utf8');

  const meta: BackupMetadata = {
    id,
    timestamp: timestampIso,
    filename,
    sizeBytes: Buffer.byteLength(envelopeStr, 'utf8'),
    checksum,
    encryptionVersion: 2
  };

  db.backups.unshift(meta);
  db.backups = db.backups.slice(0, 30);
  writeDatabase(db);
  return meta;
}

export function restoreDatabaseBackup(
  backupFilename: string,
  verifyOnly = false
): { success: boolean; error?: string; restoredChecksum?: string; preRestoreSnapshot?: string } {
  ensureDbDirs();
  const safeFilename = path.basename(backupFilename);
  if (!/^(?:backup|pre_restore)_[a-zA-Z0-9_-]+\.enc$/.test(safeFilename)) {
    return { success: false, error: 'Nom de fichier de sauvegarde invalide.' };
  }
  const backupPath = path.resolve(BACKUPS_DIR, safeFilename);
  if (!backupPath.startsWith(BACKUPS_DIR + path.sep)) {
    return { success: false, error: 'Chemin de sauvegarde non autorisé.' };
  }
  if (!fs.existsSync(backupPath)) {
    return { success: false, error: 'Fichier de sauvegarde introuvable.' };
  }

  try {
    const db = readDatabase();
    const meta = db.backups.find((b) => b.filename === safeFilename);
    const fileContent = fs.readFileSync(backupPath);
    const backupSecret = resolveNodeBackupSecret();

    let decryptedJson = '';
    let verifiedChecksum = '';

    // Support both v2 HKDF JSON envelope and legacy raw binary .enc files cleanly
    const asText = fileContent.toString('utf8').trim();
    if (asText.startsWith('{')) {
      const parsedEnv = JSON.parse(asText) as { ciphertext?: string };
      verifiedChecksum = crypto
        .createHash('sha256')
        .update(parsedEnv.ciphertext || '')
        .digest('hex');
      if (meta && meta.checksum && verifiedChecksum !== meta.checksum) {
        return { success: false, error: "Échec de vérification d'intégrité de la sauvegarde." };
      }
      const expectedAad = meta ? `${meta.id}|${meta.timestamp}|${meta.filename}` : undefined;
      decryptedJson = decryptNodeAesGcm(asText, backupSecret, '3communes-backup-v1', expectedAad);
    } else {
      if (fileContent.length < 28) {
        return { success: false, error: 'Fichier de sauvegarde corrompu ou incomplet.' };
      }
      const iv = fileContent.subarray(0, 12);
      const authTag = fileContent.subarray(12, 28);
      const encrypted = fileContent.subarray(28);
      const legacyKey = crypto.createHash('sha256').update(backupSecret).digest();
      const decipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, iv);
      decipher.setAuthTag(authTag);
      decryptedJson = decipher.update(encrypted, undefined, 'utf8') + decipher.final('utf8');
      verifiedChecksum = crypto.createHash('sha256').update(decryptedJson).digest('hex');
    }

    const parsed = JSON.parse(decryptedJson) as {
      admins?: StoredAdminRecord[];
      customerRequests?: CustomerRequest[];
    };
    if (!parsed || !Array.isArray(parsed.customerRequests)) {
      return { success: false, error: 'Format de sauvegarde non valide.' };
    }

    if (verifyOnly) {
      return { success: true, restoredChecksum: verifiedChecksum };
    }

    // Create automatic pre-restore snapshot so existing records are never lost
    const preSnap = createDatabaseBackup('pre_restore');
    const liveDb = readDatabase();
    const existingIds = new Set((liveDb.customerRequests || []).map((r) => r.id));
    for (const reqItem of parsed.customerRequests) {
      if (!reqItem?.id) continue;
      if (!existingIds.has(reqItem.id)) {
        liveDb.customerRequests.push(reqItem);
      }
    }
    writeDatabase(liveDb);

    addSecurityAlert({
      severity: 'medium',
      type: 'DATABASE_RESTORED',
      message: `Restauration non destructive effectuée depuis ${safeFilename}`
    });

    return { success: true, restoredChecksum: verifiedChecksum, preRestoreSnapshot: preSnap.filename };
  } catch {
    return { success: false, error: 'Échec du déchiffrement de la sauvegarde.' };
  }
}
