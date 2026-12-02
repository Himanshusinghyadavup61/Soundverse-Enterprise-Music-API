import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ALL_API_KEY_SCOPES,
  AppError,
  type ApiKeyScope,
  type KeyMode,
  type PlanId,
} from '@soundverse/shared';
import { newId } from '../utils/ids.js';

export interface ApiKeyRecord {
  id: string;
  account_id: string;
  name: string;
  mode: KeyMode;
  prefix: string;
  scopes: ApiKeyScope[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  rotated_from_key_id: string | null;
  created_at: string;
}

export interface AuthenticatedApiKey {
  keyId: string;
  accountId: string;
  accountName: string;
  plan: PlanId;
  mode: KeyMode;
  scopes: ApiKeyScope[];
  prefix: string;
}

export function hashApiKey(secret: string, pepper: string): string {
  return crypto.createHmac('sha256', pepper).update(secret, 'utf8').digest('hex');
}

export function generateApiKeySecret(mode: KeyMode): { secret: string; prefix: string } {
  const randomPart = crypto.randomBytes(24).toString('base64url');
  const secret = `sv_${mode}_${randomPart}`;
  const prefix = secret.slice(0, 16);
  return { secret, prefix };
}

export function validateScopes(scopes: string[]): ApiKeyScope[] {
  const allowed = new Set<string>(ALL_API_KEY_SCOPES);
  if (scopes.length === 0) {
    throw new AppError({
      statusCode: 400,
      type: 'invalid_request_error',
      code: 'invalid_scopes',
      message: 'At least one scope must be provided.',
    });
  }
  const unique = [...new Set(scopes)];
  for (const s of unique) {
    if (!allowed.has(s)) {
      throw new AppError({
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'invalid_scopes',
        message: `Unsupported scope: ${s}`,
      });
    }
  }
  return unique as ApiKeyScope[];
}

export async function createApiKey(
  client: Pool | PoolClient,
  params: {
    accountId: string;
    createdByUserId: string | null;
    name: string;
    mode: KeyMode;
    scopes: ApiKeyScope[];
    pepper: string;
    rotatedFromKeyId?: string | null;
  },
): Promise<{ key: ApiKeyRecord; secret: string }> {
  const id = newId('key');
  const { secret, prefix } = generateApiKeySecret(params.mode);
  const keyHash = hashApiKey(secret, params.pepper);

  const res = await client.query<ApiKeyRecord>(
    `INSERT INTO api_keys (
       id, account_id, created_by_user_id, name, mode, prefix, key_hash, scopes, rotated_from_key_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, account_id, name, mode, prefix, scopes, last_used_at, expires_at, revoked_at, rotated_from_key_id, created_at`,
    [
      id,
      params.accountId,
      params.createdByUserId,
      params.name,
      params.mode,
      prefix,
      keyHash,
      params.scopes,
      params.rotatedFromKeyId ?? null,
    ],
  );

  return { key: res.rows[0], secret };
}

export async function listApiKeys(pool: Pool, accountId: string): Promise<ApiKeyRecord[]> {
  const res = await pool.query<ApiKeyRecord>(
    `SELECT id, account_id, name, mode, prefix, scopes, last_used_at, expires_at, revoked_at, rotated_from_key_id, created_at
     FROM api_keys
     WHERE account_id = $1
     ORDER BY created_at DESC`,
    [accountId],
  );
  return res.rows;
}

export async function revokeApiKey(
  client: Pool | PoolClient,
  accountId: string,
  keyId: string,
): Promise<ApiKeyRecord | null> {
  const res = await client.query<ApiKeyRecord>(
    `UPDATE api_keys
     SET revoked_at = COALESCE(revoked_at, NOW())
     WHERE id = $1 AND account_id = $2
     RETURNING id, account_id, name, mode, prefix, scopes, last_used_at, expires_at, revoked_at, rotated_from_key_id, created_at`,
    [keyId, accountId],
  );
  return res.rows[0] ?? null;
}

/**
 * Zero-downtime rotation: creates a replacement key with the same mode & scopes,
 * and marks the previous key to expire after `gracePeriodSeconds` (default 24h)
 * so existing integrations never fail mid-deploy.
 */
export async function rotateApiKey(
  client: PoolClient,
  params: {
    accountId: string;
    keyId: string;
    actorUserId: string | null;
    pepper: string;
    gracePeriodSeconds?: number;
  },
): Promise<{ newKey: ApiKeyRecord; secret: string; oldKey: ApiKeyRecord }> {
  const existingRes = await client.query<ApiKeyRecord>(
    `SELECT id, account_id, name, mode, prefix, scopes, last_used_at, expires_at, revoked_at, rotated_from_key_id, created_at
     FROM api_keys
     WHERE id = $1 AND account_id = $2
     FOR UPDATE`,
    [params.keyId, params.accountId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new AppError({
      statusCode: 404,
      type: 'not_found_error',
      code: 'api_key_not_found',
      message: 'API key not found.',
    });
  }
  if (existing.revoked_at) {
    throw new AppError({
      statusCode: 409,
      type: 'invalid_request_error',
      code: 'api_key_revoked',
      message: 'Cannot rotate an already revoked API key.',
    });
  }

  const graceSeconds = Math.max(0, Math.min(params.gracePeriodSeconds ?? 86400, 604800));

  const oldRes = await client.query<ApiKeyRecord>(
    `UPDATE api_keys
     SET expires_at = CASE
       WHEN $3 = 0 THEN NOW()
       ELSE NOW() + ($3 || ' seconds')::interval
     END,
     revoked_at = CASE
       WHEN $3 = 0 THEN NOW()
       ELSE revoked_at
     END
     WHERE id = $1 AND account_id = $2
     RETURNING id, account_id, name, mode, prefix, scopes, last_used_at, expires_at, revoked_at, rotated_from_key_id, created_at`,
    [existing.id, params.accountId, graceSeconds],
  );

  const { key: newKey, secret } = await createApiKey(client, {
    accountId: params.accountId,
    createdByUserId: params.actorUserId,
    name: `${existing.name} (rotated)`,
    mode: existing.mode,
    scopes: existing.scopes,
    pepper: params.pepper,
    rotatedFromKeyId: existing.id,
  });

  return { newKey, secret, oldKey: oldRes.rows[0] };
}

export async function authenticateBearerKey(
  pool: Pool,
  authHeader: string | undefined,
  pepper: string,
): Promise<AuthenticatedApiKey> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'missing_api_key',
      message: 'Authorization header must use Bearer <secret_key>.',
    });
  }

  const secret = authHeader.slice('Bearer '.length).trim();
  if (!secret || (!secret.startsWith('sv_live_') && !secret.startsWith('sv_test_'))) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'invalid_api_key',
      message: 'Invalid API key.',
    });
  }

  const keyHash = hashApiKey(secret, pepper);
  const res = await pool.query<{
    key_id: string;
    account_id: string;
    account_name: string;
    plan: PlanId;
    mode: KeyMode;
    scopes: ApiKeyScope[];
    prefix: string;
    revoked_at: Date | null;
    expires_at: Date | null;
  }>(
    `SELECT
       k.id AS key_id,
       k.account_id,
       a.name AS account_name,
       a.plan,
       k.mode,
       k.scopes,
       k.prefix,
       k.revoked_at,
       k.expires_at
     FROM api_keys k
     JOIN accounts a ON a.id = k.account_id
     WHERE k.key_hash = $1`,
    [keyHash],
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'invalid_api_key',
      message: 'Invalid API key.',
    });
  }

  if (row.revoked_at) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'api_key_revoked',
      message: 'This API key has been revoked.',
    });
  }

  if (row.expires_at && row.expires_at.getTime() <= Date.now()) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'api_key_expired',
      message: 'This API key has expired.',
    });
  }

  // Update last_used_at synchronously so listing immediately reflects usage
  await pool.query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [row.key_id]);

  return {
    keyId: row.key_id,
    accountId: row.account_id,
    accountName: row.account_name,
    plan: row.plan,
    mode: row.mode,
    scopes: row.scopes,
    prefix: row.prefix,
  };
}

export function requireScope(auth: AuthenticatedApiKey, scope: ApiKeyScope): void {
  if (!auth.scopes.includes(scope)) {
    throw new AppError({
      statusCode: 403,
      type: 'authorization_error',
      code: 'insufficient_scope',
      message: `API key lacks required scope '${scope}'.`,
    });
  }
}
