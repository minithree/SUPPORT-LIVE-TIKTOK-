import crypto from 'node:crypto';

function safeStringEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Manages admin authentication:
 * - If process.env.ADMIN_PASSWORD is set (non-empty), verifies against it via timingSafeEqual.
 * - If process.env.ADMIN_PASSWORD is unset/empty, supports a one-time first-run setup claim
 *   that hashes the user-chosen passcode in memory with scrypt + salt.
 * - Issues HMAC-SHA256 Bearer tokens for the browser console (stored in JS memory only),
 *   and also validates direct `x-admin-password` headers for API/automation clients.
 */
export class AdminAuthManager {
  constructor({ envPassword = '', tokenSecret = null } = {}) {
    this.envPassword = String(envPassword || '').trim();
    this.claimedHash = null; // { salt, hash }
    this.tokenSecret = tokenSecret || crypto.randomBytes(32);
    this.tokenTtlMs = 12 * 60 * 60 * 1000;
  }

  setEnvPassword(password) {
    this.envPassword = String(password || '').trim();
  }

  isConfiguredViaEnv() {
    return this.envPassword.length > 0;
  }

  needsFirstRunSetup() {
    return !this.isConfiguredViaEnv() && !this.claimedHash;
  }

  claimInitialPassword(password) {
    if (!this.needsFirstRunSetup()) {
      return { ok: false, error: 'Mật khẩu quản trị đã được thiết lập trước đó.' };
    }
    const clean = String(password || '').trim();
    if (clean.length < 4) {
      return { ok: false, error: 'Mật khẩu phải có ít nhất 4 ký tự.' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(clean, salt, 64).toString('hex');
    this.claimedHash = { salt, hash };
    return { ok: true, token: this.issueToken() };
  }

  verifyPassword(candidate) {
    const input = String(candidate || '').trim();
    if (!input) return false;

    if (this.isConfiguredViaEnv()) {
      return safeStringEqual(input, this.envPassword);
    }

    if (this.claimedHash) {
      const derived = crypto.scryptSync(input, this.claimedHash.salt, 64);
      const expected = Buffer.from(this.claimedHash.hash, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    }

    return false;
  }

  issueToken() {
    const exp = Date.now() + this.tokenTtlMs;
    const nonce = crypto.randomBytes(12).toString('hex');
    const payload = Buffer.from(JSON.stringify({ exp, nonce })).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.tokenSecret)
      .update(payload)
      .digest('base64url');
    return `${payload}.${sig}`;
  }

  verifyToken(token) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [payload, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.tokenSecret)
      .update(payload)
      .digest('base64url');

    if (!safeStringEqual(sig, expectedSig)) return false;

    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return Number(parsed.exp) > Date.now();
    } catch {
      return false;
    }
  }

  authorizeHeaders(headers = {}) {
    const adminHeader = headers['x-admin-password'];
    if (adminHeader && this.verifyPassword(adminHeader)) {
      return true;
    }
    const authHeader = String(headers['authorization'] || '');
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      return this.verifyToken(token);
    }
    return false;
  }
}

export function verifyWebhookSecret(providedSecret, expectedSecret) {
  const expected = String(expectedSecret || '').trim();
  const provided = String(providedSecret || '').trim();
  if (!expected || !provided) return false;
  return safeStringEqual(provided, expected);
}
