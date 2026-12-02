import type { Pool, PoolClient } from 'pg';
import { AppError, type TeamRole } from '@soundverse/shared';
import { newId } from '../utils/ids.js';

export type Permission =
  | 'usage:read'
  | 'keys:read'
  | 'keys:manage'
  | 'webhooks:manage'
  | 'team:read'
  | 'team:manage'
  | 'audit:read'
  | 'plan:manage';

const ROLE_PERMISSIONS: Record<TeamRole, Set<Permission>> = {
  owner: new Set([
    'usage:read',
    'keys:read',
    'keys:manage',
    'webhooks:manage',
    'team:read',
    'team:manage',
    'audit:read',
    'plan:manage',
  ]),
  developer: new Set([
    'usage:read',
    'keys:read',
    'keys:manage',
    'webhooks:manage',
    'team:read',
    'audit:read',
  ]),
  viewer: new Set(['usage:read', 'keys:read', 'team:read', 'audit:read']),
};

export function hasPermission(role: TeamRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

export function assertPermission(role: TeamRole, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    throw new AppError({
      statusCode: 403,
      type: 'authorization_error',
      code: 'insufficient_role_permissions',
      message: `Role '${role}' does not have permission '${permission}'.`,
    });
  }
}

export async function recordAuditLog(
  client: Pool | PoolClient,
  params: {
    accountId: string;
    actorUserId: string | null;
    actorEmail: string | null;
    action: string;
    targetType: string;
    targetId: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (id, account_id, actor_user_id, actor_email, action, target_type, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      newId('aud'),
      params.accountId,
      params.actorUserId,
      params.actorEmail,
      params.action,
      params.targetType,
      params.targetId,
      JSON.stringify(params.metadata ?? {}),
    ],
  );
}
