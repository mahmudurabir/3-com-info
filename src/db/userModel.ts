import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { readDatabase, writeDatabase, normalizeIdentifier } from './centralDb';
import { AdminAccount } from '../types';

export interface IUser {
  id: string;
  username: string;
  email: string;
  password: string; // bcrypt hash
  role: string;
  name: string;
  avatarColor?: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
  status: 'active' | 'suspended';
}

const SALT_ROUNDS = 10;

/**
 * Hash plain-text password using bcrypt
 */
export async function hashPassword(plainText: string): Promise<string> {
  const salt = await bcrypt.genSalt(SALT_ROUNDS);
  return bcrypt.hash(plainText, salt);
}

/**
 * Verify password strictly against bcrypt hash (zero plaintext fallback)
 */
export async function comparePassword(plainText: string, storedHash: string): Promise<boolean> {
  if (!plainText || !storedHash || !/^\$2[aby]\$\d{2}\$/.test(storedHash)) {
    return false;
  }
  return bcrypt.compare(plainText, storedHash);
}

/**
 * Query database using exact normalized match on username or email
 */
export function findUserByOrQuery(rawIdentifier: string): AdminAccount | null {
  const db = readDatabase();
  const sanitized = normalizeIdentifier(rawIdentifier);
  if (!sanitized) return null;

  const matched = db.admins.find((user) => {
    const u = user.username.trim().toLowerCase();
    const e = (user.email || '').trim().toLowerCase();
    return u === sanitized || e === sanitized;
  });

  return matched || null;
}

/**
 * Create/register admin or bootstrap first Super Admin cleanly.
 * Never overwrites existing accounts and never elevates public signups.
 */
export async function registerUser(params: {
  identifier: string;
  password: string;
  name?: string;
  role?: string;
  isInternalAdminCreation?: boolean;
  isBootstrap?: boolean;
}): Promise<{ user?: AdminAccount; error?: string }> {
  const { identifier, password, isInternalAdminCreation, isBootstrap } = params;

  if (!identifier || !password) {
    return { error: 'Identifiant et mot de passe requis.' };
  }

  const sanitizedIdentifier = normalizeIdentifier(identifier);
  const trimmedPassword = password.trim();

  if (trimmedPassword.length < 8) {
    return { error: 'Le mot de passe doit comporter au moins 8 caractères pour des raisons de sécurité.' };
  }

  const isEmail = sanitizedIdentifier.includes('@');
  let username = isEmail ? sanitizedIdentifier.split('@')[0] : sanitizedIdentifier;
  const email = isEmail ? sanitizedIdentifier : `${sanitizedIdentifier}@3communes.fr`;

  username = username.replace(/[^a-z0-9_.-]/g, '');

  if (!username) {
    return { error: "Format d'identifiant invalide." };
  }

  const db = readDatabase();
  const existingUser = db.admins.find(
    (a) =>
      a.username.toLowerCase() === username.toLowerCase() ||
      (a.email && a.email.toLowerCase() === email.toLowerCase())
  );

  if (existingUser) {
    return { error: `Un compte existe déjà avec l'identifiant ou l'e-mail "${sanitizedIdentifier}".` };
  }

  let assignedRole: AdminAccount['role'] = 'Staff';
  if (isBootstrap && db.admins.length === 0) {
    assignedRole = 'Super Admin';
  } else if (isInternalAdminCreation) {
    if (params.role === 'Store Manager' || params.role === 'Super Admin' || params.role === 'Staff') {
      assignedRole = params.role;
    }
  } else {
    return { error: 'La création de comptes est réservée au Super Admin.' };
  }

  const hashedPassword = await hashPassword(trimmedPassword);

  const newUser: AdminAccount = {
    id: `user-${crypto.randomUUID()}`,
    username,
    email,
    name: params.name?.trim() || (isEmail ? username : sanitizedIdentifier),
    role: assignedRole,
    password: hashedPassword,
    avatarColor: assignedRole === 'Super Admin' ? '#1e3a24' : '#3f704d',
    createdAt: new Date().toISOString(),
    status: 'active',
    mfaEnabled: false
  };

  db.admins.push(newUser);
  writeDatabase(db);

  return { user: newUser };
}
