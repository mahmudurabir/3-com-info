# Security Summary

**Reviewed Files**: 22  
**Issues Resolved**: 14

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Exposed Source Archive & Public Backups | `public/3communes-source-code.zip`, `.gitignore` | — | A complete source archive was hosted inside `public/` and downloadable without authentication. | Critical | Fixed | Removed the archive and preview HTML dump from `public/`, and excluded private uploads and zip archives from version control. |
| Unprotected Customer Uploads | `functions/uploads/[filename].ts`, `server.ts`, `.gitignore` | 1, 1465 | Uploaded customer files were served from `public/uploads/` without login or ownership checks and with a permissive MIME fallback. | Critical | Fixed | Moved private uploads outside `public/` into private storage, switched to random UUID filenames, required authenticated ownership or Staff/Admin access, enforced `Cache-Control: private, no-store`, and added strict path validation. |
| Weak Backup Confidentiality | `functions/api/[[path]].ts`, `src/db/centralDb.ts`, `functions/_shared/security.ts` | 1580, 326, 200 | Edge D1 backups were stored unencrypted with only a SHA-256 checksum, and backup key handling could fall back across database rows. | Critical | Fixed | Implemented HKDF-SHA256 + AES-256-GCM application encryption with authenticated integrity tags (AAD) across both Cloudflare Edge and Node, separated encryption from checksum verification, and loaded keys strictly from environment secrets. |
| Multi-Factor Authentication Enforcement | `functions/api/[[path]].ts`, `server.ts`, `src/components/ProductBackendModal.tsx` | 665, 515, 795 | TOTP 2FA was not enforced server-side for privileged administrator accounts and lacked replay protection and recovery codes. | Critical | Fixed | Enforced server-side RFC 6238 TOTP 2FA for `Super Admin` and `Store Manager` accounts using an `mfa_setup` restricted scope until enrollment completes, encrypted TOTP secrets at rest, prevented step replay, and issued 8 single-use hashed recovery codes. |
| Plaintext Password Fallback & Reset Delivery | `src/db/userModel.ts`, `functions/api/[[path]].ts`, `server.ts` | 18, 1287, 979 | Password comparison still allowed unhashed legacy comparisons, password reset depended on logging/unconfigured delivery, and admin self-edits skipped current-password verification. | High | Fixed | Removed plaintext password comparison, required current password when changing one's own password, invalidated all sessions on reset/password update, and routed reset emails exclusively through Resend without exposing tokens. |
| Customer Order IDOR & PII Storage | `functions/api/[[path]].ts`, `server.ts`, `src/App.tsx` | 1875, 1620, 213 | Customer request filtering compared `customer_name` against `username` instead of an immutable owner ID, and the frontend cached CRM records in `localStorage`. | High | Fixed | Added `created_by_user_id` ownership checks on `/api/crm/my-requests`, removed guest `localStorage` CRM caching, and guarded admin CRM sync behind full verified sessions. |
| CSRF & CORS Origin Handling | `server.ts`, `functions/api/[[path]].ts` | 166, 248, 340 | Mutating checks could accept spoofed `X-Forwarded-Host` headers or inconsistent CORS headers across preflight and API responses. | High | Fixed | Enforced strict host matching against the authoritative request URL host (`ALLOWED_ORIGINS` allowlist with `Vary: Origin`, never wildcard with credentials) and proper `OPTIONS` preflight responses. |
| Authentication Brute Force & Lockout Abuse | `functions/_shared/security.ts`, `src/db/centralDb.ts`, `server.ts` | 290, 560, 212 | Failed login throttling allowed an external attacker to lock out an administrator account from a remote IP and revealed remaining attempts in error messages. | High | Fixed | Replaced global per-account lockout with composite `(identifier + IP)` tracking plus high-threshold IP throttling, progressive backoff, D1 atomic rate limits, generic login error messages, and bounded `64 KB` JSON payloads. |
| Destructive Backup Restore Risk | `functions/api/[[path]].ts`, `src/db/centralDb.ts` | 1730, 680 | Restoring a backup could overwrite live customer data without taking an automatic pre-restore recovery snapshot. | Medium | Fixed | Added automatic pre-restore encrypted snapshots and transactional restore handling so existing customer records are never silently lost. |
| Browser Cookie Scoping & CSP Inline Scripts | `public/_headers`, `functions/_shared/security.ts`, `server.ts` | 1, 130, 92 | Production headers permitted `'unsafe-inline'` and `'unsafe-eval'` in `script-src`, omitted `Strict-Transport-Security`, and sent `SameSite=None` outside iframe previews. | Medium | Fixed | Enabled `Strict-Transport-Security`, removed unsafe script directives in production while preserving Google Maps and AI Studio embedding, and defaulted session cookies to `SameSite=Lax`. |
| Unencrypted Email Dispatch Fallback | `functions/api/[[path]].ts`, `server.ts` | 1945, 1690 | Production order notifications fell back to `formsubmit.co` when Resend was not configured. | Medium | Fixed | Suppressed `formsubmit.co` in production so notifications dispatch via Resend API keys only. |
| CSV Formula Injection & Weak Client IDs | `src/components/AuditTrailView.tsx`, `src/components/BuyModal.tsx` | 112, 60 | Audit CSV exports did not neutralize leading formula characters (`=`, `+`, `-`, `@`), and order/ticket references used `Math.random()`. | Low | Fixed | Escaped spreadsheet formula prefixes in audit CSV exports and replaced `Math.random()` across order, repair, ticket, and audit IDs with Web Crypto `crypto.getRandomValues` / `crypto.randomUUID`. |
| Unrestricted Admin Audit Actions | `functions/api/[[path]].ts` | 1500 | Authenticated staff could log arbitrary audit action strings instead of operational events. | Low | Fixed | Restricted client-submitted audit entries to an operational allowlist while reserving security/account event logging for trusted server paths. |
| Production Secret Configuration | Cloudflare Pages Secrets & D1 | — | Runtime cryptographic keys and email API credentials cannot be committed to source control. | High | Needs Follow-Up | Configure `JWT_SECRET`, `BACKUP_SECRET_KEY`, `RESEND_API_KEY`, and `ADMIN_INITIAL_PASSWORD` in Cloudflare Pages secrets and apply the additive columns in `cloudflare/schema.sql`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Parameterized Database Queries | `functions/api/[[path]].ts`, `functions/uploads/[filename].ts` | Every Cloudflare D1 statement binds parameters with `.prepare(...).bind(...)` instead of string interpolation. |
| Server-Side Rate Limiting | `functions/_shared/security.ts`, `server.ts` | Atomic D1 counters and Express rate limiters throttle global API traffic, login/reset attempts, MFA checks, file uploads, and public CRM submissions. |
| Request Body Size Limits | `functions/api/[[path]].ts`, `server.ts` | JSON routes enforce a strict `64 KB` ceiling and binary upload routes enforce `5 MB` magic-byte-checked limits. |
| Production CSP & Framing Rules | `public/_headers`, `server.ts` | Restricts object embedding (`object-src 'none'`), validates `frame-ancestors` to self and authorized preview domains, and isolates upload responses with `default-src 'none'`. |

---

## PoC Verification

### 1. Mandatory 2FA TOTP Enforcement & Restricted Session Scope

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Server-Side Multi-Factor Authentication Enforcement |
| Impact | Critical |
| Affected File | `functions/api/[[path]].ts:746`, `server.ts:556` |
| Test Scenario | `Super Admin` logs in with valid credentials before enrolling in 2FA, then attempts `GET /api/auth/admins` using the returned cookie. |

#### How It Was Fixed
Accounts in `MFA_REQUIRED_ROLES` (`Super Admin`, `Store Manager`) without an active TOTP secret receive a restricted `mfa_setup` session token instead of full administrative access. Protected endpoints reject `mfa_setup` sessions until `/api/auth/mfa/confirm` validates a live RFC 6238 TOTP code, encrypts the secret with HKDF+AES-256-GCM, and issues a rotated `full` session cookie.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Password succeeds on `POST /api/auth/login` for an un-enrolled `Super Admin` (`server.ts:505`, `functions/api/[[path]].ts:686`). | Issued cookie has `scope: 'mfa_setup'` (`mfaSetupRequired: true`) |
| 2 | Client requests `GET /api/auth/admins` with that cookie (`server.ts:300`, `functions/api/[[path]].ts:402`). | Auth guard sees `scope === 'mfa_setup'` (`allowMfaSetup = false`) |
| 3 | Guard terminates request with `HTTP 403` until TOTP enrollment finishes via `/api/auth/mfa/confirm`. | **Handled Safely** |

---

### 2. Private Customer Document Access & Traversal Blocking

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Upload Authorization & Unsafe Public Storage |
| Impact | Critical |
| Affected File | `functions/uploads/[filename].ts:16`, `server.ts:1465` |
| Test Scenario | Unauthenticated `GET /uploads/<doc>` and non-owner `Staff` `GET /uploads/<doc>`, plus `GET /uploads/..%2Fcentral_store.json`. |

#### How It Was Fixed
Uploaded customer files are written outside `public/` using random `doc_<uuid>.<ext>` identifiers. Requests first validate the strict filename pattern and require an active session whose role is `Super Admin`/`Store Manager`/`Staff` (when not restricted) or whose `userId` matches the stored `uploaded_by` owner, while setting `Cache-Control: private, no-store, no-cache, must-revalidate`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Traversal or unauthenticated `GET /uploads/...` enters `functions/uploads/[filename].ts` or `server.ts:1465`. | Strict regex rejects non-matching names (`HTTP 404`) |
| 2 | Valid filename triggers `authenticateSession` / `authenticateEdgeRequest` and checks uploader ownership (`uploadedBy`). | Unauthenticated returns `HTTP 401`; non-owner/non-privileged returns `HTTP 403` |
| 3 | Authorized owner receives binary content with `nosniff`, `private, no-store`, and `default-src 'none'` CSP. | **Handled Safely** |

---

### 3. Encrypted D1 & Local Database Backups

#### Summary
| Field | Value |
|---|---|
| Issue Type | Unencrypted Backup Storage & Misused Integrity Checksum |
| Impact | Critical |
| Affected File | `functions/_shared/security.ts:200`, `src/db/centralDb.ts:326` |
| Test Scenario | `POST /api/admin/backup-now` followed by inspecting stored backup payload and calling `POST /api/admin/restore-backup`. |

#### How It Was Fixed
Backup payloads are encrypted with AES-256-GCM using a 256-bit key derived via HKDF-SHA256 from `BACKUP_SECRET_KEY`, paired with a unique 96-bit random IV and authenticated additional data (`3communes-backup-v1`), completely separate from SHA-256 checksum tracking.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `Super Admin` calls `POST /api/admin/backup-now` (`server.ts:1388`, `functions/api/[[path]].ts:1645`). | Payload serialized and encrypted via `encryptBackupPayload` |
| 2 | Output stores `{ version: 2, alg: 'AES-256-GCM', iv, tag, ciphertext }` on disk or D1 without plaintext PII or password hashes. | Verified unreadable without server secret |
| 3 | `POST /api/admin/restore-backup` verifies authentication tag and creates a pre-restore snapshot before writing state. | **Handled Safely** |

---

### 4. Composite Anti-Brute-Force & Anti-Lockout-DoS

#### Summary
| Field | Value |
|---|---|
| Issue Type | Remote Account Lockout Denial of Service |
| Impact | High |
| Affected File | `src/db/centralDb.ts:560`, `functions/api/[[path]].ts:582` |
| Test Scenario | Attacker IP `198.51.100.42` sends 6 wrong passwords for `admin`, then legitimate admin logs in from `198.51.100.99`. |

#### How It Was Fixed
Failed attempts increment a composite `idip:<identifier>:<clientIp>` bucket (locked after 5 failures with progressive backoff) alongside a separate `ip:<clientIp>` bucket (20 failures), rather than locking the target username globally across all IPs.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | 6 failed attempts from `198.51.100.42` populate `idip:<user>:198.51.100.42`. | Subsequent requests from `198.51.100.42` receive `HTTP 429` |
| 2 | Legitimate admin logs in from `198.51.100.99`; `checkLockout` inspects `idip:<user>:198.51.100.99` and `ip:198.51.100.99`. | No lockout recorded for `198.51.100.99` |
| 3 | Password is verified and normal authentication proceeds. | **Handled Safely** |

---

### 5. Customer Request Ownership Verification (IDOR)

#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-Customer Record Exposure via Name Matching |
| Impact | High |
| Affected File | `functions/api/[[path]].ts:1875`, `server.ts:1620` |
| Test Scenario | User `sec_staff` calls `GET /api/crm/my-requests` when another customer submitted an order using `customerName: "sec_staff"`. |

#### How It Was Fixed
Removed the `customerName === username` match and added a `createdByUserId` / `created_by_user_id` column populated from the authenticated session on submission; `/api/crm/my-requests` returns only rows where `createdByUserId === req.user.id`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Authenticated user sends `GET /api/crm/my-requests`. | Query binds `req.user.id` against `created_by_user_id` |
| 2 | Order submitted by another customer with display name `"sec_staff"` has a different `created_by_user_id`. | Excluded from query result |
| 3 | Response includes only records owned by `req.user.id`. | **Handled Safely** |
