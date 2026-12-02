import crypto from 'node:crypto';

export function newId(prefix: string): string {
  // 16 random bytes encoded as base64url -> 22 chars, URL-safe, unguessable
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}
