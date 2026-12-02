import { AdminAccount, AuditLogEntry, CustomerRequest } from '../types';

// Clean up any legacy tokens or cached admin/audit records from localStorage
try {
  localStorage.removeItem('3communes_central_auth_token');
  localStorage.removeItem('3communes_active_admin_session');
  localStorage.removeItem('3communes_admin_accounts_v2');
  localStorage.removeItem('3communes_admin_accounts_v1');
  localStorage.removeItem('3communes_admin_accounts');
  localStorage.removeItem('3communes_admins');
  localStorage.removeItem('3communes_audit_logs_v1');
  localStorage.removeItem('3communes_active_admin_v2');
} catch {}

// In-memory-only fallback token for environments where cross-origin cookies are restricted (never written to localStorage/sessionStorage)
let inMemorySessionToken: string | null = null;

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
    ...extra
  };
  if (inMemorySessionToken) {
    headers['Authorization'] = `Bearer ${inMemorySessionToken}`;
  }
  return headers;
}

async function safeParseJson<T = Record<string, unknown>>(response: Response): Promise<{ okJson: boolean; data: T | null; rawText: string }> {
  const rawText = await response.text();
  if (!rawText) {
    return { okJson: false, data: null, rawText: '' };
  }
  try {
    return { okJson: true, data: JSON.parse(rawText) as T, rawText };
  } catch {
    return { okJson: false, data: null, rawText };
  }
}

export interface LoginResponse {
  success: boolean;
  token?: string;
  admin?: AdminAccount;
  role?: string;
  requireMfa?: boolean;
  mfaSetupRequired?: boolean;
  mfaChallengeToken?: string;
  error?: string;
}

export interface MfaSetupResponse {
  success: boolean;
  secret?: string;
  otpauthUrl?: string;
  recoveryCodes?: string[];
  error?: string;
}

export interface SecurityAlertItem {
  id: string;
  timestamp: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  type: string;
  message: string;
  ip?: string;
  userId?: string;
}

export interface BackupItem {
  id: string;
  timestamp: string;
  filename: string;
  sizeBytes: number;
  checksum: string;
}

export const authService = {
  // Clear session state (cookies are cleared server-side via HttpOnly + memory token reset)
  async clearSession(): Promise<void> {
    inMemorySessionToken = null;
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders()
      });
    } catch {}
  },

  // Check whether first-run Super Admin setup is needed
  async checkSetupStatus(): Promise<boolean> {
    try {
      const response = await fetch('/api/auth/setup-status', {
        method: 'GET',
        credentials: 'include'
      });
      const parsed = await safeParseJson<{ needsSetup?: boolean }>(response);
      return Boolean(parsed.okJson && parsed.data?.needsSetup);
    } catch {
      return false;
    }
  },

  // Claim initial Super Admin account on a fresh installation
  async bootstrapAdmin(identifier: string, password: string, name?: string): Promise<LoginResponse> {
    try {
      const response = await fetch('/api/auth/bootstrap-admin', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          identifier: identifier.trim(),
          password: password.trim(),
          name: (name || '').trim()
        })
      });

      const parsed = await safeParseJson<{
        success?: boolean;
        token?: string;
        mfaSetupRequired?: boolean;
        admin?: AdminAccount;
        role?: string;
        error?: string;
      }>(response);
      if (!parsed.okJson || !parsed.data) {
        return {
          success: false,
          error: `Le serveur API (/api/auth/bootstrap-admin) a répondu HTTP ${response.status} sans JSON valide.`
        };
      }

      const data = parsed.data;
      if (!response.ok || !data.success) {
        return {
          success: false,
          error: data.error || 'Erreur lors de l\'initialisation du compte Super Admin.'
        };
      }

      if (data.token) {
        inMemorySessionToken = data.token;
      }

      return {
        success: true,
        mfaSetupRequired: Boolean(data.mfaSetupRequired),
        admin: data.admin,
        role: data.role
      };
    } catch {
      return {
        success: false,
        error: 'Impossible de joindre le serveur central. Vérifiez votre connexion.'
      };
    }
  },

  // Perform central login request to backend with HttpOnly cookie + memory Bearer fallback
  async login(identifier: string, password?: string, mfaCode?: string, mfaChallengeToken?: string): Promise<LoginResponse> {
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          identifier,
          password: password || '',
          mfaCode,
          mfaChallengeToken
        })
      });

      const parsed = await safeParseJson<{
        success?: boolean;
        token?: string;
        mfaSetupRequired?: boolean;
        admin?: AdminAccount;
        role?: string;
        requireMfa?: boolean;
        mfaChallengeToken?: string;
        message?: string;
        error?: string;
      }>(response);

      if (!parsed.okJson || !parsed.data) {
        return {
          success: false,
          error: `Le serveur API (/api/auth/login) a répondu HTTP ${response.status} sans JSON valide. Vérifiez que le site est bien déployé en Cloudflare Pages (pas Workers) avec le binding D1 "DB".`
        };
      }

      const data = parsed.data;

      if (!response.ok || !data.success) {
        if (data.requireMfa) {
          return {
            success: false,
            requireMfa: true,
            mfaChallengeToken: data.mfaChallengeToken,
            error: data.message || 'Authentification à deux facteurs requise.'
          };
        }
        return {
          success: false,
          error: data.error || `Identifiant ou mot de passe incorrect (HTTP ${response.status}).`
        };
      }

      if (data.token) {
        inMemorySessionToken = data.token;
      }

      return {
        success: true,
        mfaSetupRequired: Boolean(data.mfaSetupRequired),
        admin: data.admin,
        role: data.role
      };
    } catch (err) {
      console.error('Network error during login:', err);
      return {
        success: false,
        error: 'Impossible de joindre le serveur d\'authentification sécurisé. Vérifiez votre connexion.'
      };
    }
  },

  // Verify 2FA challenge code
  async verifyMfa(challengeToken: string, code: string): Promise<LoginResponse> {
    try {
      const response = await fetch('/api/auth/mfa-verify', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ challengeToken, code })
      });

      const parsed = await safeParseJson<{ success?: boolean; token?: string; admin?: AdminAccount; role?: string; error?: string }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { success: false, error: `Réponse invalide du serveur MFA (HTTP ${response.status}).` };
      }

      const data = parsed.data;
      if (!response.ok || !data.success) {
        return {
          success: false,
          error: data.error || 'Code MFA invalide.'
        };
      }

      if (data.token) {
        inMemorySessionToken = data.token;
      }

      return {
        success: true,
        admin: data.admin,
        role: data.role
      };
    } catch {
      return {
        success: false,
        error: 'Erreur réseau lors de la validation du code MFA.'
      };
    }
  },

  // Start TOTP 2FA enrollment (returns Base32 secret, otpauth URI, and single-use recovery codes)
  async setupMfa(): Promise<MfaSetupResponse> {
    try {
      const response = await fetch('/api/auth/mfa/setup', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' })
      });
      const parsed = await safeParseJson<{
        success?: boolean;
        secret?: string;
        otpauthUrl?: string;
        recoveryCodes?: string[];
        error?: string;
      }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { success: false, error: `Réponse invalide du serveur (HTTP ${response.status}).` };
      }
      if (!response.ok || !parsed.data.success) {
        return { success: false, error: parsed.data.error || 'Impossible de préparer la 2FA.' };
      }
      return {
        success: true,
        secret: parsed.data.secret,
        otpauthUrl: parsed.data.otpauthUrl,
        recoveryCodes: parsed.data.recoveryCodes || []
      };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la préparation 2FA.' };
    }
  },

  // Confirm TOTP 2FA enrollment with 6-digit code and upgrade session to full scope
  async confirmMfa(code: string): Promise<LoginResponse & { message?: string }> {
    try {
      const response = await fetch('/api/auth/mfa/confirm', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ code })
      });
      const parsed = await safeParseJson<{
        success?: boolean;
        token?: string;
        admin?: AdminAccount;
        message?: string;
        error?: string;
      }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { success: false, error: `Réponse invalide du serveur (HTTP ${response.status}).` };
      }
      if (!response.ok || !parsed.data.success) {
        return { success: false, error: parsed.data.error || 'Code de validation 2FA incorrect.' };
      }
      if (parsed.data.token) {
        inMemorySessionToken = parsed.data.token;
      }
      return {
        success: true,
        token: parsed.data.token,
        admin: parsed.data.admin,
        role: parsed.data.admin?.role,
        message: parsed.data.message
      };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la confirmation 2FA.' };
    }
  },

  // Disable TOTP 2FA (only permitted for non-mandatory roles with current password + TOTP code)
  async disableMfa(currentPassword: string, code: string): Promise<{ success: boolean; message?: string; error?: string }> {
    try {
      const response = await fetch('/api/auth/mfa/disable', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ currentPassword, code })
      });
      const parsed = await safeParseJson<{ success?: boolean; message?: string; error?: string }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { success: false, error: `Réponse invalide du serveur (HTTP ${response.status}).` };
      }
      if (!response.ok || !parsed.data.success) {
        return { success: false, error: parsed.data.error || 'Impossible de désactiver la 2FA.' };
      }
      return { success: true, message: parsed.data.message };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la désactivation 2FA.' };
    }
  },

  // Request password reset token (1-hour expiring single-use)
  async forgotPassword(identifier: string): Promise<{ success: boolean; message: string }> {
    try {
      const response = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ identifier })
      });
      const parsed = await safeParseJson<{ success?: boolean; message?: string; error?: string }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { success: false, message: `Réponse invalide du serveur (HTTP ${response.status}).` };
      }
      const data = parsed.data;
      return {
        success: data.success ?? response.ok,
        message: data.message || data.error || 'Demande prise en compte.'
      };
    } catch {
      return { success: false, message: 'Erreur réseau lors de la demande de réinitialisation.' };
    }
  },

  // Complete password reset using single-use token
  async resetPassword(token: string, newPassword: string): Promise<{ success: boolean; error?: string; message?: string }> {
    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ token, newPassword })
      });
      const parsed = await safeParseJson<{ error?: string; message?: string }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { success: false, error: `Réponse invalide du serveur (HTTP ${response.status}).` };
      }
      const data = parsed.data;
      if (!response.ok) {
        return { success: false, error: data.error || 'Échec de la réinitialisation.' };
      }
      return { success: true, message: data.message };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la réinitialisation.' };
    }
  },

  // Verify central session token via HttpOnly cookie or in-memory Bearer token
  async verifySession(): Promise<{ valid: boolean; mfaSetupRequired?: boolean; admin?: AdminAccount }> {
    try {
      const response = await fetch('/api/auth/verify', {
        method: 'GET',
        credentials: 'include',
        headers: authHeaders()
      });

      if (!response.ok) {
        return { valid: false };
      }

      const parsed = await safeParseJson<{ valid?: boolean; mfaSetupRequired?: boolean; admin?: AdminAccount }>(response);
      if (!parsed.okJson || !parsed.data) {
        return { valid: false };
      }
      return {
        valid: Boolean(parsed.data.valid),
        mfaSetupRequired: Boolean(parsed.data.mfaSetupRequired),
        admin: parsed.data.admin
      };
    } catch {
      return { valid: false };
    }
  },

  // Fetch all admins from central database (protected endpoint)
  async fetchAdmins(): Promise<AdminAccount[]> {
    try {
      const response = await fetch('/api/auth/admins', {
        credentials: 'include',
        headers: authHeaders()
      });
      if (response.ok) {
        const data = await response.json();
        if (Array.isArray(data.admins)) {
          return data.admins;
        }
      }
    } catch (err) {
      console.warn('Failed to fetch central admins:', err);
    }
    return [];
  },

  // Add a new admin to central database
  async createAdmin(account: Omit<AdminAccount, 'id'>): Promise<{ success: boolean; admin?: AdminAccount; error?: string }> {
    try {
      const response = await fetch('/api/auth/admins', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(account)
      });

      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Erreur lors de la création du compte.' };
      }

      return { success: true, admin: data.admin };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la création du compte.' };
    }
  },

  // Update an existing admin in central database
  async updateAdmin(
    id: string,
    updates: Partial<AdminAccount> & { currentPassword?: string }
  ): Promise<{ success: boolean; admin?: AdminAccount; error?: string }> {
    try {
      const response = await fetch(`/api/auth/admins/${id}`, {
        method: 'PUT',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(updates)
      });

      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Erreur lors de la mise à jour.' };
      }

      return { success: true, admin: data.admin };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la mise à jour.' };
    }
  },

  // Delete an admin from central database
  async deleteAdmin(id: string): Promise<{ success: boolean; error?: string }> {
    try {
      const response = await fetch(`/api/auth/admins/${id}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: authHeaders()
      });

      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Erreur lors de la suppression.' };
      }

      return { success: true };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la suppression.' };
    }
  },

  // Fetch central audit logs
  async fetchAuditLogs(): Promise<AuditLogEntry[]> {
    try {
      const response = await fetch('/api/auth/audit-logs', {
        credentials: 'include',
        headers: authHeaders()
      });
      if (response.ok) {
        const data = await response.json();
        if (Array.isArray(data.auditLogs)) {
          return data.auditLogs;
        }
      }
    } catch (err) {
      console.warn('Failed to fetch central audit logs:', err);
    }
    return [];
  },

  // Record an audit log in central database
  async recordAuditLog(entry: AuditLogEntry): Promise<void> {
    try {
      await fetch('/api/auth/audit-logs', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(entry)
      });
    } catch {}
  },

  // Fetch security alerts (Super Admin only)
  async fetchSecurityAlerts(): Promise<SecurityAlertItem[]> {
    try {
      const response = await fetch('/api/admin/security-alerts', {
        credentials: 'include',
        headers: authHeaders()
      });
      if (response.ok) {
        const data = await response.json();
        return data.securityAlerts || [];
      }
    } catch {}
    return [];
  },

  // Backups management
  async fetchBackups(): Promise<BackupItem[]> {
    try {
      const response = await fetch('/api/admin/backups', {
        credentials: 'include',
        headers: authHeaders()
      });
      if (response.ok) {
        const data = await response.json();
        return data.backups || [];
      }
    } catch {}
    return [];
  },

  async createBackupNow(): Promise<{ success: boolean; backup?: BackupItem; error?: string }> {
    try {
      const response = await fetch('/api/admin/backup-now', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders()
      });
      const data = await response.json();
      if (!response.ok) return { success: false, error: data.error };
      return { success: true, backup: data.backup };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la création de la sauvegarde.' };
    }
  },

  async restoreBackup(filename: string): Promise<{ success: boolean; error?: string; message?: string }> {
    try {
      const response = await fetch('/api/admin/restore-backup', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ filename })
      });
      const data = await response.json();
      if (!response.ok) return { success: false, error: data.error };
      return { success: true, message: data.message };
    } catch {
      return { success: false, error: 'Erreur réseau lors de la restauration.' };
    }
  },

  // CRM Requests
  async fetchCrmRequests(): Promise<CustomerRequest[]> {
    try {
      const response = await fetch('/api/crm/requests', {
        credentials: 'include',
        headers: authHeaders()
      });
      if (response.ok) {
        const data = await response.json();
        return data.requests || [];
      }
    } catch {}
    return [];
  },

  async updateCrmRequestStatus(id: string, status: CustomerRequest['status']): Promise<boolean> {
    try {
      const response = await fetch(`/api/crm/requests/${id}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status })
      });
      return response.ok;
    } catch {
      return false;
    }
  },

  async deleteCrmRequest(id: string): Promise<boolean> {
    try {
      const response = await fetch(`/api/crm/requests/${id}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: authHeaders()
      });
      return response.ok;
    } catch {
      return false;
    }
  },

  async submitCustomerRequest(req: Partial<CustomerRequest>): Promise<{ success: boolean; request?: CustomerRequest; emailTarget?: string }> {
    try {
      const response = await fetch('/api/crm/requests', {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(req)
      });
      const parsed = await safeParseJson<{ success?: boolean; request?: CustomerRequest; emailTarget?: string }>(response);
      if (response.ok && parsed.okJson && parsed.data?.success) {
        return { success: true, request: parsed.data.request, emailTarget: parsed.data.emailTarget };
      }
    } catch {}
    return { success: false };
  }
};
