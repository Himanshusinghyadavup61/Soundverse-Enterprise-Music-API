import crypto from 'node:crypto';

export const SIGNATURE_HEADER = 'x-soundverse-signature';
export const DEFAULT_REPLAY_TOLERANCE_SECONDS = 300;

/**
 * Computes Stripe-style timestamped HMAC-SHA256 signature:
 * `t=<unix_seconds>,v1=<hex_hmac_sha256(secret, "${t}.${rawBody}")>`
 */
export function signWebhookPayload(
  secret: string,
  rawBody: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const signedPayload = `${timestampSeconds}.${rawBody}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${signature}`;
}

export interface VerifyWebhookResult {
  valid: boolean;
  reason?: 'missing_header' | 'malformed_header' | 'timestamp_expired' | 'signature_mismatch';
  timestampSeconds?: number;
}

/**
 * Verifies a webhook signature and rejects replayed payloads outside the
 * configured timestamp tolerance window.
 */
export function verifyWebhookSignature(params: {
  secret: string;
  rawBody: string;
  signatureHeader: string | undefined;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): VerifyWebhookResult {
  const {
    secret,
    rawBody,
    signatureHeader,
    toleranceSeconds = DEFAULT_REPLAY_TOLERANCE_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = params;

  if (!signatureHeader) {
    return { valid: false, reason: 'missing_header' };
  }

  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(',')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx === -1) continue;
    parts.set(segment.slice(0, eqIdx).trim(), segment.slice(eqIdx + 1).trim());
  }

  const tRaw = parts.get('t');
  const v1 = parts.get('v1');
  if (!tRaw || !v1 || !/^\d+$/.test(tRaw) || !/^[a-f0-9]{64}$/i.test(v1)) {
    return { valid: false, reason: 'malformed_header' };
  }

  const timestampSeconds = Number(tRaw);
  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp_expired', timestampSeconds };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(v1, 'hex');

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, reason: 'signature_mismatch', timestampSeconds };
  }

  return { valid: true, timestampSeconds };
}
