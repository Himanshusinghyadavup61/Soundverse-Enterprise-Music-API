import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, type PlanId } from '@soundverse/shared';
import { recordAuditLog } from '../auth/rbac.js';
import type { AppConfig } from '../config.js';
import { withTransaction } from '../db/pool.js';

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; config: AppConfig },
) {
  const { pool, config } = deps;

  app.post('/admin/accounts/:id/plan', async (req, reply) => {
    const provided = req.headers['x-admin-secret'];
    if (typeof provided !== 'string' || !provided) {
      throw new AppError({
        statusCode: 401,
        type: 'authentication_error',
        code: 'missing_admin_secret',
        message: 'X-Admin-Secret header is required.',
      });
    }

    const expectedBuf = Buffer.from(config.adminApiSecret, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      throw new AppError({
        statusCode: 403,
        type: 'authorization_error',
        code: 'invalid_admin_secret',
        message: 'Invalid admin secret.',
      });
    }

    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const body = z.object({ plan: z.enum(['sandbox', 'starter', 'growth']) }).parse(req.body);

    const updated = await withTransaction(pool, async (client) => {
      const existingRes = await client.query<{ id: string; plan: PlanId }>(
        `SELECT id, plan FROM accounts WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new AppError({
          statusCode: 404,
          type: 'not_found_error',
          code: 'account_not_found',
          message: `Account '${id}' not found.`,
        });
      }

      const updRes = await client.query(
        `UPDATE accounts SET plan = $2, updated_at = NOW() WHERE id = $1 RETURNING id, name, plan, updated_at`,
        [id, body.plan],
      );

      await recordAuditLog(client, {
        accountId: id,
        actorUserId: null,
        actorEmail: 'admin@soundverse.internal',
        action: 'account.plan_changed',
        targetType: 'account',
        targetId: id,
        metadata: { previous_plan: existing.plan, new_plan: body.plan },
      });

      return updRes.rows[0];
    });

    return reply.send({ account: updated });
  });
}
