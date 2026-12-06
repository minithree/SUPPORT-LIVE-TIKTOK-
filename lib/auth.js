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
 * Verifies webhook secret only when expectedSecret is configured (non-empty).
 * If expectedSecret is empty, webhooks are accepted directly as requested.
 */
export function verifyWebhookRequest(providedSecret, expectedSecret) {
  const expected = String(expectedSecret || '').trim();
  if (!expected) {
    return true;
  }
  const provided = String(providedSecret || '').trim();
  if (!provided) {
    return false;
  }
  return safeStringEqual(provided, expected);
}

export function maskSecret(secret) {
  const clean = String(secret || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}
