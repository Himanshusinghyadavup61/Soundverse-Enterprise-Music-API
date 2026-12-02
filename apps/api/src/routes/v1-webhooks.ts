import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError } from '@soundverse/shared';
import { authenticateBearerKey, requireScope } from '../auth/api-keys.js';
import type { AppConfig } from '../config.js';
import { consumeRateLimit, formatRateLimitHeaders } from '../metering/rate-limit.js';
import { newId } from '../utils/ids.js';
import { validateWebhookUrl } from '../webhooks/ssrf.js';

export function registerV1WebhookRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; redis: Redis; config: AppConfig },
) {
  const { pool, redis, config } = deps;

  app.post('/v1/webhook_endpoints', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'webhooks:write');

    const body = z
      .object({
        url: z.string().url().max(2048),
        events: z
          .array(z.enum(['generation.succeeded', 'generation.failed', 'generation.canceled']))
          .min(1)
          .default(['generation.succeeded', 'generation.failed']),
      })
      .parse(req.body ?? {});

    await validateWebhookUrl(body.url, {
      allowPrivateWebhooks: config.allowPrivateWebhooks,
      skipDnsLookup: config.skipWebhookDnsLookup,
    });

    const id = newId('wh');
    const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;

    const res = await pool.query(
      `INSERT INTO webhook_endpoints (id, account_id, url, secret, events)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, url, events, active, created_at`,
      [id, auth.accountId, body.url, secret, [...new Set(body.events)]],
    );

    return reply.status(201).send({
      ...res.rows[0],
      secret,
    });
  });

  app.get('/v1/webhook_endpoints', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'webhooks:read');

    const res = await pool.query(
      `SELECT id, url, events, active, created_at
       FROM webhook_endpoints
       WHERE account_id = $1
       ORDER BY created_at DESC`,
      [auth.accountId],
    );

    return reply.send({ data: res.rows });
  });

  app.delete('/v1/webhook_endpoints/:id', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'webhooks:write');

    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const res = await pool.query(
      `DELETE FROM webhook_endpoints WHERE id = $1 AND account_id = $2 RETURNING id`,
      [id, auth.accountId],
    );

    if ((res.rowCount ?? 0) === 0) {
      throw new AppError({
        statusCode: 404,
        type: 'not_found_error',
        code: 'webhook_endpoint_not_found',
        message: `Webhook endpoint '${id}' was not found.`,
      });
    }

    return reply.send({ id, deleted: true });
  });
}
