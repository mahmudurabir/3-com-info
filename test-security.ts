/**
 * Automated Security Verification Suite — 3 Communes Informatique
 * Verifies headers, private uploads, TOTP 2FA mandatory flow, anti-lockout-DoS,
 * IDOR protection, AES-256-GCM encrypted backups, CSRF rejection, and session revocation.
 * Non-destructive: restores local data/central_store.json & cleans temporary test files afterward.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { hashPassword } from './src/db/userModel';

const BASE_URL = 'http://localhost:3000';
const STORE_PATH = path.join(process.cwd(), 'data', 'central_store.json');
const UPLOADS_DIR = path.join(process.cwd(), 'data', 'private_uploads');
const BACKUPS_DIR = path.join(process.cwd(), 'data', 'backups');

interface TestResult {
  name: string;
  category: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function record(category: string, name: string, passed: boolean, details: string) {
  results.push({ category, name, passed, details });
  const status = passed ? 'PASS' : 'FAIL';
  console.log(`[${status}] [${category}] ${name}: ${details}`);
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(secretBase32: string, stepOffset = 0): string {
  const key = base32Decode(secretBase32);
  const step = Math.floor(Date.now() / 30000) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  buf.writeUInt32BE(step >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

function extractCookie(res: Response): string {
  const rawCookies =
    typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : [res.headers.get('set-cookie') || ''];
  const joined = rawCookies.join('; ');
  const m = joined.match(/session_token=[^;]+/);
  return m ? m[0] : '';
}

async function runSecurityTests() {
  console.log('====================================================');
  console.log('STARTING SECURITY VERIFICATION SUITE');
  console.log('====================================================\n');

  const originalStoreSnapshot = fs.existsSync(STORE_PATH) ? fs.readFileSync(STORE_PATH, 'utf8') : null;
  const createdFilesToCleanup: string[] = [];

  const testSuperAdminId = `sec-super-${Date.now()}`;
  const testSuperUser = `sec_super_${Date.now()}`;
  const testSuperPass = 'SuperTestPass#2026!';

  const testStaffId = `sec-staff-${Date.now()}`;
  const testStaffUser = `sec_staff_${Date.now()}`;
  const testStaffPass = 'StaffTestPass#2026!';

  try {
    // Seed temporary test accounts directly into local dev store (restored in finally)
    if (!originalStoreSnapshot) {
      throw new Error('data/central_store.json not found; start dev server once before running tests.');
    }
    const db = JSON.parse(originalStoreSnapshot);
    const superHash = await hashPassword(testSuperPass);
    const staffHash = await hashPassword(testStaffPass);
    const nowIso = new Date().toISOString();

    db.admins.push(
      {
        id: testSuperAdminId,
        username: testSuperUser,
        name: 'Security Test Super',
        email: `${testSuperUser}@example.test`,
        role: 'Super Admin',
        password: superHash,
        avatarColor: '#3f704d',
        createdAt: nowIso,
        status: 'active',
        mfaEnabled: false
      },
      {
        id: testStaffId,
        username: testStaffUser,
        name: 'Security Test Staff',
        email: `${testStaffUser}@example.test`,
        role: 'Staff',
        password: staffHash,
        avatarColor: '#2563eb',
        createdAt: nowIso,
        status: 'active',
        mfaEnabled: false
      }
    );

    db.customerRequests.push(
      {
        id: `REQ-IDOR-VICTIM-${Date.now()}`,
        type: 'order',
        customerName: testStaffUser, // Name collision trap
        customerPhone: '0600000001',
        title: 'Victim Private Order',
        details: 'Belongs to another customer',
        date: '01/01/2026',
        status: 'new',
        channel: 'web',
        createdByUserId: 'different-customer-id'
      },
      {
        id: `REQ-IDOR-OWN-${Date.now()}`,
        type: 'order',
        customerName: 'Different Display Name',
        customerPhone: '0600000002',
        title: 'Owned Order',
        details: 'Belongs to testStaffUser',
        date: '01/01/2026',
        status: 'new',
        channel: 'web',
        createdByUserId: testStaffId
      }
    );
    fs.writeFileSync(STORE_PATH, JSON.stringify(db, null, 2), 'utf8');

    // -------------------------------------------------------------------------
    // 1. Headers & Public Archive Removal
    // -------------------------------------------------------------------------
    const homeRes = await fetch(`${BASE_URL}/`);
    const csp = homeRes.headers.get('content-security-policy') || '';
    const nosniff = homeRes.headers.get('x-content-type-options');
    const poweredBy = homeRes.headers.get('x-powered-by');
    record(
      'Headers',
      'CSP, nosniff, frame-ancestors, hidden server',
      csp.includes("default-src 'self'") && csp.includes('frame-ancestors') && nosniff === 'nosniff' && poweredBy === null,
      `CSP=${Boolean(csp)}, nosniff=${nosniff}, x-powered-by=${poweredBy}`
    );

    const headersFile = fs.readFileSync(path.join(process.cwd(), 'public', '_headers'), 'utf8');
    const scriptSrcDirective = headersFile.match(/script-src[^;]+/)?.[0] || '';
    record(
      'Headers',
      'Production _headers CSP & HSTS & private uploads cache',
      headersFile.includes('Strict-Transport-Security') &&
        Boolean(scriptSrcDirective) &&
        !scriptSrcDirective.includes('unsafe-inline') &&
        !scriptSrcDirective.includes('unsafe-eval') &&
        headersFile.includes('Cache-Control: private, no-store, no-cache, must-revalidate'),
      'Verified HSTS, strict script-src, and private upload caching in public/_headers'
    );

    const zipExists = fs.existsSync(path.join(process.cwd(), 'public', '3communes-source-code.zip'));
    const publicUploadsExists = fs.existsSync(path.join(process.cwd(), 'public', 'uploads'));
    record(
      'Exposure',
      'No source-code zip or public/uploads in public/',
      !zipExists && !publicUploadsExists,
      `zipExists=${zipExists}, publicUploadsExists=${publicUploadsExists}`
    );

    // -------------------------------------------------------------------------
    // 2. Public Registration, Generic Login Errors, No Reset Token Leak
    // -------------------------------------------------------------------------
    const regRes = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'attacker', password: 'Password123!', role: 'Super Admin' })
    });
    record('Auth', 'Public registration disabled (403)', regRes.status === 403, `HTTP ${regRes.status}`);

    const quickRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
      body: JSON.stringify({ identifier: testSuperUser, isQuickLogin: true })
    });
    record('Auth', 'Quick-login bypass rejected without password', quickRes.status === 401, `HTTP ${quickRes.status}`);

    const unknownLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.12' },
      body: JSON.stringify({ identifier: 'nonexistent_user_xyz', password: 'WrongPassword!' })
    });
    const unknownBody = (await unknownLogin.json()) as { error?: string };
    const realWrongLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.13' },
      body: JSON.stringify({ identifier: testSuperUser, password: 'WrongPassword!' })
    });
    const realWrongBody = (await realWrongLogin.json()) as { error?: string };
    record(
      'Auth',
      'Generic non-enumerating login error',
      unknownLogin.status === 401 && realWrongLogin.status === 401 && unknownBody.error === realWrongBody.error,
      `Identical error: "${unknownBody.error}"`
    );

    const forgotRes = await fetch(`${BASE_URL}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.14' },
      body: JSON.stringify({ identifier: `${testSuperUser}@example.test` })
    });
    const forgotData = (await forgotRes.json()) as Record<string, unknown>;
    record(
      'Auth',
      'Forgot-password never exposes resetToken',
      forgotRes.ok && !('resetToken' in forgotData),
      `Keys returned: ${Object.keys(forgotData).join(', ')}`
    );

    // -------------------------------------------------------------------------
    // 3. Brute-Force Composite Lockout & Anti-Lockout-DoS
    // -------------------------------------------------------------------------
    let lockoutTriggered = false;
    for (let i = 1; i <= 6; i++) {
      const r = await fetch(`${BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42' },
        body: JSON.stringify({ identifier: testSuperUser, password: `wrong_${i}` })
      });
      if (r.status === 429) lockoutTriggered = true;
    }

    // Legitimate login from a different IP must still work (anti-lockout-DoS)
    const loginStep1 = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ identifier: testSuperUser, password: testSuperPass })
    });
    const loginStep1Data = (await loginStep1.json()) as {
      success?: boolean;
      mfaSetupRequired?: boolean;
    };
    const mfaSetupCookie = extractCookie(loginStep1);
    record(
      'Abuse Protection',
      'Composite (user+IP) lockout without remote IP DoS',
      lockoutTriggered && loginStep1.ok && Boolean(loginStep1Data.mfaSetupRequired),
      `Attacker IP locked=${lockoutTriggered}, Legit IP login ok=${loginStep1.ok}, mfaSetupRequired=${loginStep1Data.mfaSetupRequired}`
    );

    // -------------------------------------------------------------------------
    // 4. Mandatory 2FA TOTP Enforcement, Replay Protection & Recovery Codes
    // -------------------------------------------------------------------------
    const blockedAdminsRes = await fetch(`${BASE_URL}/api/auth/admins`, {
      headers: { Cookie: mfaSetupCookie }
    });
    record(
      'MFA',
      'Restricted mfa_setup session blocks admin APIs',
      blockedAdminsRes.status === 403,
      `HTTP ${blockedAdminsRes.status}`
    );

    // Cookie mutation without Origin or X-Requested-With must be blocked (403)
    const missingCsrfRes = await fetch(`${BASE_URL}/api/auth/mfa/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mfaSetupCookie }
    });
    record(
      'CSRF',
      'Cookie mutation without Origin or X-Requested-With blocked',
      missingCsrfRes.status === 403,
      `HTTP ${missingCsrfRes.status}`
    );

    const mfaSetupRes = await fetch(`${BASE_URL}/api/auth/mfa/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: mfaSetupCookie
      }
    });
    const mfaSetupData = (await mfaSetupRes.json()) as {
      secret?: string;
      recoveryCodes?: string[];
    };
    const totpSecret = mfaSetupData.secret || '';
    const recoveryCodes = mfaSetupData.recoveryCodes || [];

    const enrollCode = generateTotp(totpSecret, -1); // use -1 step so current step remains unused for challenge test
    const mfaConfirmRes = await fetch(`${BASE_URL}/api/auth/mfa/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: mfaSetupCookie
      },
      body: JSON.stringify({ code: enrollCode })
    });
    const fullCookie = extractCookie(mfaConfirmRes);
    const unlockedAdminsRes = await fetch(`${BASE_URL}/api/auth/admins`, {
      headers: { Cookie: fullCookie }
    });
    record(
      'MFA',
      'TOTP enrollment unlocks full admin session',
      mfaConfirmRes.ok && unlockedAdminsRes.ok && recoveryCodes.length === 8,
      `confirm=${mfaConfirmRes.status}, admins=${unlockedAdminsRes.status}, recoveryCount=${recoveryCodes.length}`
    );

    // Login again -> must require MFA challenge (no debugCode)
    const loginMfaChallenge = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ identifier: testSuperUser, password: testSuperPass })
    });
    const challengeBody = (await loginMfaChallenge.json()) as {
      requireMfa?: boolean;
      mfaChallengeToken?: string;
      debugCode?: string;
    };

    const currentTotp = generateTotp(totpSecret, 0);
    const verifyTotpRes = await fetch(`${BASE_URL}/api/auth/mfa-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ challengeToken: challengeBody.mfaChallengeToken, code: currentTotp })
    });
    const superCookie = extractCookie(verifyTotpRes);

    // Replay same TOTP step on a new challenge -> MUST fail
    const challenge2 = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ identifier: testSuperUser, password: testSuperPass })
    });
    const ch2Body = (await challenge2.json()) as { mfaChallengeToken?: string };
    const replayRes = await fetch(`${BASE_URL}/api/auth/mfa-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ challengeToken: ch2Body.mfaChallengeToken, code: currentTotp })
    });

    // Single-use recovery code works once, fails on reuse
    const recOkRes = await fetch(`${BASE_URL}/api/auth/mfa-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ challengeToken: ch2Body.mfaChallengeToken, code: recoveryCodes[0] })
    });
    const challenge3 = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ identifier: testSuperUser, password: testSuperPass })
    });
    const ch3Body = (await challenge3.json()) as { mfaChallengeToken?: string };
    const recReuseRes = await fetch(`${BASE_URL}/api/auth/mfa-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ challengeToken: ch3Body.mfaChallengeToken, code: recoveryCodes[0] })
    });

    record(
      'MFA',
      'TOTP challenge, replay prevention & single-use recovery code',
      Boolean(challengeBody.requireMfa) &&
        !challengeBody.debugCode &&
        verifyTotpRes.ok &&
        replayRes.status === 401 &&
        recOkRes.ok &&
        recReuseRes.status === 401,
      `verify=${verifyTotpRes.status}, replay=${replayRes.status}, recOnce=${recOkRes.status}, recReuse=${recReuseRes.status}`
    );

    // -------------------------------------------------------------------------
    // 5. Staff Login, IDOR Check & Private Upload Protection
    // -------------------------------------------------------------------------
    const staffLoginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.55' },
      body: JSON.stringify({ identifier: testStaffUser, password: testStaffPass })
    });
    const staffCookie = extractCookie(staffLoginRes);

    const myReqsRes = await fetch(`${BASE_URL}/api/crm/my-requests`, {
      headers: { Cookie: staffCookie }
    });
    const myReqsData = (await myReqsRes.json()) as { requests?: Array<{ id: string; customerName: string }> };
    const reqList = myReqsData.requests || [];
    record(
      'Access Control',
      'IDOR prevented on /api/crm/my-requests',
      myReqsRes.ok && reqList.length === 1 && !reqList.some((r) => r.customerName === testStaffUser),
      `Returned ${reqList.length} request(s) strictly matching user ID`
    );

    // Upload validation & authorization
    const badUpload = await fetch(`${BASE_URL}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/html', 'X-Requested-With': 'XMLHttpRequest', Cookie: superCookie },
      body: '<script>alert(1)</script>'
    });
    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const goodUpload = await fetch(`${BASE_URL}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'X-Requested-With': 'XMLHttpRequest', Cookie: superCookie },
      body: jpegBuf
    });
    const upBody = (await goodUpload.json()) as { filename?: string; url?: string };
    const uploadedFilename = upBody.filename || '';
    if (uploadedFilename) {
      createdFilesToCleanup.push(path.join(UPLOADS_DIR, uploadedFilename));
    }

    const unauthGet = await fetch(`${BASE_URL}/uploads/${uploadedFilename}`);
    const wrongStaffGet = await fetch(`${BASE_URL}/uploads/${uploadedFilename}`, {
      headers: { Cookie: staffCookie }
    });
    const ownerGet = await fetch(`${BASE_URL}/uploads/${uploadedFilename}`, {
      headers: { Cookie: superCookie }
    });
    const traversalGet = await fetch(`${BASE_URL}/uploads/..%2Fcentral_store.json`, {
      headers: { Cookie: superCookie }
    });

    record(
      'File Security',
      'Private upload auth, owner check, no-store headers, traversal blocked',
      badUpload.status === 415 &&
        goodUpload.ok &&
        /^doc_[a-zA-Z0-9_-]+\.jpg$/.test(uploadedFilename) &&
        unauthGet.status === 401 &&
        wrongStaffGet.status === 403 &&
        ownerGet.status === 200 &&
        (ownerGet.headers.get('cache-control') || '').includes('no-store') &&
        !traversalGet.ok,
      `bad=${badUpload.status}, unauth=${unauthGet.status}, staff=${wrongStaffGet.status}, owner=${ownerGet.status}, traversal=${traversalGet.status}`
    );

    // -------------------------------------------------------------------------
    // 6. AES-256-GCM Backup Encryption & Non-Destructive Restore
    // -------------------------------------------------------------------------
    const backupRes = await fetch(`${BASE_URL}/api/admin/backup-now`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest', Cookie: superCookie }
    });
    const backupBody = (await backupRes.json()) as { backup?: { filename: string } };
    const backupFile = backupBody.backup?.filename || '';
    if (backupFile) {
      createdFilesToCleanup.push(path.join(BACKUPS_DIR, backupFile));
    }
    const rawEnc = backupFile ? fs.readFileSync(path.join(BACKUPS_DIR, backupFile), 'utf8') : '';
    const isEncryptedPayload = rawEnc.includes('"alg":"AES-256-GCM"') && !rawEnc.includes(testSuperUser);

    const restoreRes = await fetch(`${BASE_URL}/api/admin/restore-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: superCookie },
      body: JSON.stringify({ filename: backupFile })
    });
    const restoreBody = (await restoreRes.json()) as { checksum?: string };
    // Clean up any pre-restore snapshot created by restore-backup
    if (fs.existsSync(BACKUPS_DIR)) {
      for (const f of fs.readdirSync(BACKUPS_DIR)) {
        if (f.startsWith('pre-restore-')) {
          createdFilesToCleanup.push(path.join(BACKUPS_DIR, f));
        }
      }
    }
    record(
      'Database Security',
      'AES-256-GCM encrypted backup & authenticated restore',
      backupRes.ok && isEncryptedPayload && restoreRes.ok && Boolean(restoreBody.checksum),
      `Encrypted=${isEncryptedPayload}, restore=${restoreRes.status}`
    );

    // -------------------------------------------------------------------------
    // 7. Cross-Origin CSRF & Session Revocation
    // -------------------------------------------------------------------------
    const csrfRes = await fetch(`${BASE_URL}/api/crm/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.run.app'
      },
      body: JSON.stringify({ customerName: 'CSRF Test', customerPhone: '0600000000', title: 'Test' })
    });
    record('CSRF', 'Untrusted cross-origin mutation rejected (403)', csrfRes.status === 403, `HTTP ${csrfRes.status}`);

    const logoutRes = await fetch(`${BASE_URL}/api/auth/logout`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest', Cookie: superCookie }
    });
    const postLogoutVerify = await fetch(`${BASE_URL}/api/auth/verify`, {
      headers: { Cookie: superCookie }
    });
    record(
      'Session',
      'Immediate session invalidation on logout',
      logoutRes.ok && postLogoutVerify.status === 401,
      `verify after logout=${postLogoutVerify.status}`
    );
  } finally {
    if (originalStoreSnapshot) {
      fs.writeFileSync(STORE_PATH, originalStoreSnapshot, 'utf8');
    }
    for (const fp of createdFilesToCleanup) {
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {}
    }
  }

  console.log('\n====================================================');
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  console.log(`VERIFICATION RESULTS: ${passed}/${total} CHECKS PASSED`);
  console.log('====================================================\n');
  if (passed !== total) {
    process.exitCode = 1;
  }
}

void runSecurityTests();
