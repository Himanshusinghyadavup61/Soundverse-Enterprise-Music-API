import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError } from '@soundverse/shared';

function isBlockedIpv4(ip: string, allowPrivate: boolean): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;

  // Always block cloud metadata & link-local (169.254.0.0/16) and 0.0.0.0/8
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;

  if (allowPrivate) {
    return false;
  }

  // Loopback 127.0.0.0/8
  if (a === 127) return true;
  // Private RFC1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // CGNAT 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Benchmarking / documentation / multicast / reserved
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;

  return false;
}

function normalizeIpv4Mapped(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const tail = lower.slice('::ffff:'.length);
  if (net.isIPv4(tail)) return tail;
  const hexParts = tail.split(':');
  if (hexParts.length === 2) {
    const hi = parseInt(hexParts[0], 16);
    const lo = parseInt(hexParts[1], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

export function isBlockedIp(ip: string, allowPrivate = false): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(cleaned)) {
    return isBlockedIpv4(cleaned, allowPrivate);
  }
  if (net.isIPv6(cleaned)) {
    const mappedV4 = normalizeIpv4Mapped(cleaned);
    if (mappedV4) {
      return isBlockedIpv4(mappedV4, allowPrivate);
    }
    const lower = cleaned.toLowerCase();
    // Always block unspecified (::)
    if (lower === '::' || lower === '0:0:0:0:0:0:0:0') return true;
    // Link-local fe80::/10 (cloud metadata / local link)
    if (/^fe[89ab][0-9a-f]:/i.test(lower) || /^fe[89ab][0-9a-f]$/i.test(lower)) return true;
    if (allowPrivate) return false;
    // Loopback ::1
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
    // Unique local fc00::/7 (fc00..fdff)
    if (/^f[cd][0-9a-f]{2}:/i.test(lower)) return true;
    // Multicast ff00::/8
    if (/^ff[0-9a-f]{2}:/i.test(lower)) return true;
    return false;
  }
  return true;
}

export interface ValidateWebhookUrlOptions {
  allowPrivateWebhooks?: boolean;
  skipDnsLookup?: boolean;
}

export async function validateWebhookUrl(
  rawUrl: string,
  opts: ValidateWebhookUrlOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError({
      statusCode: 400,
      type: 'invalid_request_error',
      code: 'invalid_webhook_url',
      message: 'Webhook URL is not a valid URL.',
    });
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError({
      statusCode: 400,
      type: 'invalid_request_error',
      code: 'invalid_webhook_scheme',
      message: 'Webhook URL must use http:// or https://.',
    });
  }

  if (parsed.username || parsed.password) {
    throw new AppError({
      statusCode: 400,
      type: 'invalid_request_error',
      code: 'invalid_webhook_url',
      message: 'Webhook URL must not include embedded credentials.',
    });
  }

  const allowPrivate = opts.allowPrivateWebhooks ?? false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (!host) {
    throw new AppError({
      statusCode: 400,
      type: 'invalid_request_error',
      code: 'invalid_webhook_url',
      message: 'Webhook URL must include a hostname.',
    });
  }

  if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))) {
    throw new AppError({
      statusCode: 400,
      type: 'invalid_request_error',
      code: 'ssrf_blocked_webhook_url',
      message: 'Webhook URL targets a restricted local or private hostname.',
    });
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host, allowPrivate)) {
      throw new AppError({
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'ssrf_blocked_webhook_url',
        message: 'Webhook URL targets a blocked internal, loopback, or metadata IP address.',
      });
    }
    return parsed;
  }

  if (!opts.skipDnsLookup) {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await dns.lookup(host, { all: true, verbatim: true });
    } catch {
      throw new AppError({
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'webhook_dns_resolution_failed',
        message: 'Webhook hostname could not be resolved.',
      });
    }

    if (addresses.length === 0) {
      throw new AppError({
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'webhook_dns_resolution_failed',
        message: 'Webhook hostname did not resolve to any IP address.',
      });
    }

    for (const addr of addresses) {
      if (isBlockedIp(addr.address, allowPrivate)) {
        throw new AppError({
          statusCode: 400,
          type: 'invalid_request_error',
          code: 'ssrf_blocked_webhook_url',
          message: 'Webhook hostname resolves to a blocked internal or metadata IP address.',
        });
      }
    }
  }

  return parsed;
}
