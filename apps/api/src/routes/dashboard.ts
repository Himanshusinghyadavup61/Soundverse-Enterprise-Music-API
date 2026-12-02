import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import {
  ALL_API_KEY_SCOPES,
  AppError,
  PLANS,
  type KeyMode,
  type TeamRole,
} from '@soundverse/shared';
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
  rotateApiKey,
  validateScopes,
} from '../auth/api-keys.js';
import { hashPassword, hashToken } from '../auth/password.js';
import { assertPermission, recordAuditLog } from '../auth/rbac.js';
import type { AppConfig } from '../config.js';
import { withTransaction } from '../db/pool.js';
import { mapJobRowToDto, type GenerationJobRow } from '../jobs/job-mapper.js';
import { getLedgerUsageBreakdowns, getOrCreateBillingPeriod } from '../metering/ledger.js';
import { peekRateLimit } from '../metering/rate-limit.js';
import type { AudioStorage } from '../storage/s3.js';
import { newId } from '../utils/ids.js';
import { validateWebhookUrl } from '../webhooks/ssrf.js';
import { requireSession } from './auth.js';

export function registerDashboardRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; redis: Redis; config: AppConfig; storage: AudioStorage },
) {
  const { pool, redis, config, storage } = deps;

  // ---- API Keys ----
  app.get('/dashboard-api/keys', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'keys:read');
    const keys = await listApiKeys(pool, auth.accountId);
    return reply.send({ keys });
  });

  app.post('/dashboard-api/keys', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'keys:manage');

    const body = z
      .object({
        name: z.string().min(1).max(100),
        mode: z.enum(['live', 'test']),
        scopes: z.array(z.string()).default([...ALL_API_KEY_SCOPES]),
      })
      .parse(req.body);

    const scopes = validateScopes(body.scopes);

    const created = await withTransaction(pool, async (client) => {
      const result = await createApiKey(client, {
        accountId: auth.accountId,
        createdByUserId: auth.userId,
        name: body.name.trim(),
        mode: body.mode as KeyMode,
        scopes,
        pepper: config.apiKeyPepper,
      });

      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'api_key.created',
        targetType: 'api_key',
        targetId: result.key.id,
        metadata: { name: result.key.name, prefix: result.key.prefix, mode: result.key.mode, scopes },
      });

      return result;
    });

    return reply.status(201).send({
      key: created.key,
      secret: created.secret,
    });
  });

  app.post('/dashboard-api/keys/:id/rotate', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'keys:manage');

    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const body = z
      .object({
        grace_period_seconds: z.number().int().min(0).max(604800).optional(),
      })
      .optional()
      .parse(req.body);

    const rotated = await withTransaction(pool, async (client) => {
      const res = await rotateApiKey(client, {
        accountId: auth.accountId,
        keyId: id,
        actorUserId: auth.userId,
        pepper: config.apiKeyPepper,
        gracePeriodSeconds: body?.grace_period_seconds,
      });

      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'api_key.rotated',
        targetType: 'api_key',
        targetId: res.newKey.id,
        metadata: {
          previous_key_id: res.oldKey.id,
          previous_prefix: res.oldKey.prefix,
          new_prefix: res.newKey.prefix,
          grace_period_seconds: body?.grace_period_seconds ?? 86400,
        },
      });

      return res;
    });

    return reply.status(201).send({
      key: rotated.newKey,
      secret: rotated.secret,
      previous_key: rotated.oldKey,
    });
  });

  const handleRevoke = async (req: Parameters<typeof requireSession>[0], keyId: string) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'keys:manage');

    const revoked = await withTransaction(pool, async (client) => {
      const key = await revokeApiKey(client, auth.accountId, keyId);
      if (!key) {
        throw new AppError({
          statusCode: 404,
          type: 'not_found_error',
          code: 'api_key_not_found',
          message: 'API key not found.',
        });
      }

      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'api_key.revoked',
        targetType: 'api_key',
        targetId: key.id,
        metadata: { name: key.name, prefix: key.prefix },
      });
      return key;
    });

    return revoked;
  };

  app.delete('/dashboard-api/keys/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const key = await handleRevoke(req, id);
    return reply.send({ key });
  });

  app.post('/dashboard-api/keys/:id/revoke', async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const key = await handleRevoke(req, id);
    return reply.send({ key });
  });

  // ---- Usage & Ledger Breakdown ----
  app.get('/dashboard-api/usage', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'usage:read');

    const plan = PLANS[auth.plan];
    const period = await getOrCreateBillingPeriod(pool, auth.accountId, false);
    const [activeRes, rateLimits, breakdowns] = await Promise.all([
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM generation_jobs
         WHERE account_id = $1 AND status IN ('queued', 'running')`,
        [auth.accountId],
      ),
      peekRateLimit(redis, auth.accountId, auth.plan),
      getLedgerUsageBreakdowns(pool, auth.accountId, period.id),
    ]);

    const creditsUsed = breakdowns.ledgerTotals.credits_used;
    const overageCredits = breakdowns.ledgerTotals.overage_used;

    return reply.send({
      summary: {
        account_id: auth.accountId,
        plan: auth.plan,
        period_start: new Date(period.period_start).toISOString(),
        period_end: new Date(period.period_end).toISOString(),
        monthly_allowance: plan.monthlyAllowanceCredits,
        credits_used: creditsUsed,
        credits_remaining: Math.max(0, plan.monthlyAllowanceCredits - creditsUsed),
        overage_credits: overageCredits,
        beyond_allowance: plan.beyondAllowance,
        parallel_limit: plan.parallelLimit,
        active_generations: Number(activeRes.rows[0]?.count ?? 0),
        rate_limits: {
          requests_per_hour: plan.requestsPerHour,
          requests_per_day: plan.requestsPerDay,
          hour_remaining: rateLimits.hourRemaining,
          day_remaining: rateLimits.dayRemaining,
        },
      },
      by_key: breakdowns.byKey,
      by_day: breakdowns.byDay,
      recent_entries: breakdowns.recentEntries,
      reconciliation: {
        billing_period_credits: period.credits_used,
        ledger_sum_credits: creditsUsed,
        balanced: period.credits_used === creditsUsed,
      },
    });
  });

  // ---- Audit Logs ----
  app.get('/dashboard-api/audit-logs', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'audit:read');

    const res = await pool.query(
      `SELECT id, actor_user_id, actor_email, action, target_type, target_id, metadata, created_at
       FROM audit_logs
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [auth.accountId],
    );
    return reply.send({ logs: res.rows });
  });

  // ---- Generations Overview ----
  app.get('/dashboard-api/generations', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'usage:read');

    const res = await pool.query<GenerationJobRow>(
      `SELECT * FROM generation_jobs
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 30`,
      [auth.accountId],
    );

    const jobs = await Promise.all(res.rows.map((r) => mapJobRowToDto(r, storage)));
    return reply.send({ jobs });
  });

  // ---- Webhooks (Dashboard View) ----
  app.get('/dashboard-api/webhooks', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'usage:read');

    const [endpointsRes, deliveriesRes] = await Promise.all([
      pool.query(
        `SELECT id, url, events, active, created_at
         FROM webhook_endpoints
         WHERE account_id = $1
         ORDER BY created_at DESC`,
        [auth.accountId],
      ),
      pool.query(
        `SELECT id, webhook_endpoint_id, generation_id, event_type, status,
                attempt_count, last_status_code, last_error, next_attempt_at, created_at, delivered_at
         FROM webhook_deliveries
         WHERE account_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [auth.accountId],
      ),
    ]);

    return reply.send({
      endpoints: endpointsRes.rows,
      deliveries: deliveriesRes.rows,
    });
  });

  app.post('/dashboard-api/webhooks', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'webhooks:manage');

    const body = z
      .object({
        url: z.string().url().max(2048),
        events: z
          .array(z.enum(['generation.succeeded', 'generation.failed', 'generation.canceled']))
          .min(1)
          .default(['generation.succeeded', 'generation.failed']),
      })
      .parse(req.body);

    await validateWebhookUrl(body.url, {
      allowPrivateWebhooks: config.allowPrivateWebhooks,
      skipDnsLookup: config.skipWebhookDnsLookup,
    });

    const id = newId('wh');
    const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;

    const endpoint = await withTransaction(pool, async (client) => {
      const res = await client.query(
        `INSERT INTO webhook_endpoints (id, account_id, url, secret, events)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, url, events, active, created_at`,
        [id, auth.accountId, body.url, secret, [...new Set(body.events)]],
      );
      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'webhook_endpoint.created',
        targetType: 'webhook_endpoint',
        targetId: id,
        metadata: { url: body.url, events: body.events },
      });
      return res.rows[0];
    });

    return reply.status(201).send({ endpoint, secret });
  });

  app.delete('/dashboard-api/webhooks/:id', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'webhooks:manage');
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);

    await withTransaction(pool, async (client) => {
      const res = await client.query(
        `DELETE FROM webhook_endpoints WHERE id = $1 AND account_id = $2 RETURNING id, url`,
        [id, auth.accountId],
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new AppError({
          statusCode: 404,
          type: 'not_found_error',
          code: 'webhook_endpoint_not_found',
          message: 'Webhook endpoint not found.',
        });
      }
      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'webhook_endpoint.deleted',
        targetType: 'webhook_endpoint',
        targetId: id,
        metadata: { url: res.rows[0].url },
      });
    });

    return reply.send({ deleted: true, id });
  });

  // ---- Team Members & RBAC ----
  app.get('/dashboard-api/team', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'team:read');

    const res = await pool.query(
      `SELECT u.id AS user_id, u.email, u.name, m.role, u.email_verified_at, m.created_at
       FROM account_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.account_id = $1
       ORDER BY m.created_at ASC`,
      [auth.accountId],
    );
    return reply.send({ members: res.rows });
  });

  app.post('/dashboard-api/team/invite', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'team:manage');

    const body = z
      .object({
        email: z.string().email().max(255),
        name: z.string().min(1).max(120),
        role: z.enum(['owner', 'developer', 'viewer']),
        temporary_password: z.string().min(8).max(128).optional(),
      })
      .parse(req.body);

    const email = body.email.toLowerCase().trim();
    const tempPassword = body.temporary_password || crypto.randomBytes(12).toString('base64url');
    const rawVerifyToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = hashToken(rawVerifyToken, config.sessionSecret);

    const result = await withTransaction(pool, async (client) => {
      const existingUser = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE email = $1`,
        [email],
      );

      let userId: string;
      let isNewUser = false;

      if (existingUser.rows[0]) {
        userId = existingUser.rows[0].id;
        const alreadyMember = await client.query(
          `SELECT 1 FROM account_members WHERE account_id = $1 AND user_id = $2`,
          [auth.accountId, userId],
        );
        if ((alreadyMember.rowCount ?? 0) > 0) {
          throw new AppError({
            statusCode: 409,
            type: 'invalid_request_error',
            code: 'already_team_member',
            message: 'User is already a member of this account.',
          });
        }
      } else {
        isNewUser = true;
        userId = newId('usr');
        const passwordHash = await hashPassword(tempPassword);
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, verification_token_hash, verification_expires_at)
           VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '7 days')`,
          [userId, email, passwordHash, body.name.trim(), tokenHash],
        );
      }

      await client.query(
        `INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`,
        [auth.accountId, userId, body.role as TeamRole],
      );

      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'team_member.added',
        targetType: 'user',
        targetId: userId,
        metadata: { email, role: body.role },
      });

      return { userId, isNewUser };
    });

    const verifyUrl = `${config.appBaseUrl}/auth/verify-email?token=${rawVerifyToken}`;
    if (result.isNewUser) {
      console.log(`[team] Invite verification link for ${email}: ${verifyUrl}`);
    }

    return reply.status(201).send({
      member: {
        user_id: result.userId,
        email,
        name: body.name.trim(),
        role: body.role,
      },
      ...(result.isNewUser && config.nodeEnv !== 'production'
        ? { verification_url: verifyUrl, verification_token: rawVerifyToken, temporary_password: tempPassword }
        : {}),
    });
  });

  app.patch('/dashboard-api/team/:userId', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'team:manage');

    const { userId } = z.object({ userId: z.string().min(1) }).parse(req.params);
    const body = z.object({ role: z.enum(['owner', 'developer', 'viewer']) }).parse(req.body);

    await withTransaction(pool, async (client) => {
      const ownersRes = await client.query<{ user_id: string }>(
        `SELECT user_id FROM account_members WHERE account_id = $1 AND role = 'owner' FOR UPDATE`,
        [auth.accountId],
      );
      if (
        body.role !== 'owner' &&
        ownersRes.rows.length <= 1 &&
        ownersRes.rows[0]?.user_id === userId
      ) {
        throw new AppError({
          statusCode: 400,
          type: 'invalid_request_error',
          code: 'cannot_demote_last_owner',
          message: 'Account must retain at least one owner.',
        });
      }

      const upd = await client.query(
        `UPDATE account_members SET role = $3 WHERE account_id = $1 AND user_id = $2 RETURNING role`,
        [auth.accountId, userId, body.role],
      );
      if ((upd.rowCount ?? 0) === 0) {
        throw new AppError({
          statusCode: 404,
          type: 'not_found_error',
          code: 'member_not_found',
          message: 'Team member not found.',
        });
      }

      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'team_member.role_updated',
        targetType: 'user',
        targetId: userId,
        metadata: { new_role: body.role },
      });
    });

    return reply.send({ user_id: userId, role: body.role });
  });

  app.delete('/dashboard-api/team/:userId', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    assertPermission(auth.role, 'team:manage');
    const { userId } = z.object({ userId: z.string().min(1) }).parse(req.params);

    await withTransaction(pool, async (client) => {
      const ownersRes = await client.query<{ user_id: string }>(
        `SELECT user_id FROM account_members WHERE account_id = $1 AND role = 'owner' FOR UPDATE`,
        [auth.accountId],
      );
      if (ownersRes.rows.length <= 1 && ownersRes.rows[0]?.user_id === userId) {
        throw new AppError({
          statusCode: 400,
          type: 'invalid_request_error',
          code: 'cannot_remove_last_owner',
          message: 'Cannot remove the last owner of an account.',
        });
      }

      const del = await client.query(
        `DELETE FROM account_members WHERE account_id = $1 AND user_id = $2`,
        [auth.accountId, userId],
      );
      if ((del.rowCount ?? 0) === 0) {
        throw new AppError({
          statusCode: 404,
          type: 'not_found_error',
          code: 'member_not_found',
          message: 'Team member not found.',
        });
      }

      await recordAuditLog(client, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        actorEmail: auth.email,
        action: 'team_member.removed',
        targetType: 'user',
        targetId: userId,
        metadata: {},
      });
    });

    return reply.send({ removed: true, user_id: userId });
  });
}
