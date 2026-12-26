import { createHmac, timingSafeEqual } from 'node:crypto';

const SHA256_HEADER_RE = /^sha256=([0-9a-f]{64})$/i;

export interface HmacVerificationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

/**
 * Generates a GitHub-compatible X-Hub-Signature-256 header value for a raw payload Buffer.
 */
export function signGitHubPayload(rawBody: Buffer | string, secret: string): string {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const digest = createHmac('sha256', secret).update(buf).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verifies GitHub's X-Hub-Signature-256 header against exact raw request bytes
 * using constant-time comparison (crypto.timingSafeEqual).
 */
export function verifyGitHubWebhookSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | string[] | undefined,
  secret: string
): HmacVerificationResult {
  if (!secret || secret.trim().length === 0) {
    return { valid: false, reason: 'Webhook secret is not configured.' };
  }

  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    return { valid: false, reason: 'Missing raw request body buffer.' };
  }

  const headerValue = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!headerValue) {
    return { valid: false, reason: 'Missing X-Hub-Signature-256 header.' };
  }

  const match = SHA256_HEADER_RE.exec(headerValue.trim());
  if (!match?.[1]) {
    return { valid: false, reason: 'Malformed X-Hub-Signature-256 header format.' };
  }

  const providedDigest = Buffer.from(match[1].toLowerCase(), 'hex');
  const expectedDigest = createHmac('sha256', secret).update(rawBody).digest();

  if (providedDigest.length !== expectedDigest.length) {
    return { valid: false, reason: 'Signature digest length mismatch.' };
  }

  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    return { valid: false, reason: 'HMAC SHA-256 signature mismatch.' };
  }

  return { valid: true };
}
