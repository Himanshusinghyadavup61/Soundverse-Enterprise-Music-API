import type { Queue } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  AppError,
  DEFAULT_GENERATION_DURATION_SEC,
  MAX_GENERATION_DURATION_SEC,
} from '@soundverse/shared';
import { authenticateBearerKey, requireScope } from '../auth/api-keys.js';
import type { AppConfig } from '../config.js';
import { withTransaction } from '../db/pool.js';
import { mapJobRowToDto, type GenerationJobRow } from '../jobs/job-mapper.js';
import { createGenerationJobAtomically } from '../metering/generation-gate.js';
import { refundJobCredits } from '../metering/ledger.js';
import { consumeRateLimit, formatRateLimitHeaders } from '../metering/rate-limit.js';
import type { GenerationQueuePayload } from '../queue/bullmq.js';
import type { AudioStorage } from '../storage/s3.js';
import {
  enqueueWebhookEventsForJob,
  type WebhookDeliveryJobPayload,
} from '../webhooks/delivery.js';

const createGenerationSchema = z.object({
  prompt: z.string().trim().min(1).max(2000),
  duration_sec: z
    .number()
    .int()
    .min(1)
    .max(MAX_GENERATION_DURATION_SEC)
    .default(DEFAULT_GENERATION_DURATION_SEC),
  license: z.enum(['royalty_free', 'sync', 'full_ownership']).default('royalty_free'),
  instrumental: z.boolean().default(true),
  metadata: z.record(z.unknown()).default({}),
});

export function registerV1GenerationRoutes(
  app: FastifyInstance,
  deps: {
    pool: Pool;
    redis: Redis;
    config: AppConfig;
    storage: AudioStorage;
    generationQueue: Queue<GenerationQueuePayload>;
    webhookQueue: Queue<WebhookDeliveryJobPayload>;
  },
) {
  const { pool, redis, config, storage, generationQueue, webhookQueue } = deps;

  app.post('/v1/generations', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'generations:write');

    const body = createGenerationSchema.parse(req.body ?? {});
    const rawIdem = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof rawIdem === 'string' && rawIdem.trim().length > 0 ? rawIdem.trim() : undefined;

    if (idempotencyKey && idempotencyKey.length > 255) {
      throw new AppError({
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'invalid_idempotency_key',
        message: 'Idempotency-Key must be 255 characters or fewer.',
      });
    }

    const { job, replayed } = await createGenerationJobAtomically(
      pool,
      auth,
      body,
      idempotencyKey,
    );

    if (!replayed) {
      await generationQueue.add(
        'generate-music',
        { generationId: job.id },
        { jobId: job.id },
      );
    } else {
      reply.header('X-Idempotent-Replayed', 'true');
    }

    return reply.status(202).send(job);
  });

  app.get('/v1/generations/:id', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'generations:read');

    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const res = await pool.query<GenerationJobRow>(
      `SELECT * FROM generation_jobs WHERE id = $1 AND account_id = $2`,
      [id, auth.accountId],
    );

    const row = res.rows[0];
    if (!row) {
      throw new AppError({
        statusCode: 404,
        type: 'not_found_error',
        code: 'generation_not_found',
        message: `Generation job '${id}' was not found.`,
      });
    }

    const dto = await mapJobRowToDto(row, storage);
    return reply.send(dto);
  });

  app.get('/v1/generations', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'generations:read');

    const query = z
      .object({
        status: z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled']).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query);

    const params: unknown[] = [auth.accountId];
    let whereSql = 'WHERE account_id = $1';
    if (query.status) {
      params.push(query.status);
      whereSql += ` AND status = $${params.length}`;
    }

    const countRes = await pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM generation_jobs ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    params.push(query.limit, query.offset);
    const listRes = await pool.query<GenerationJobRow>(
      `SELECT * FROM generation_jobs ${whereSql}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    const data = await Promise.all(listRes.rows.map((r) => mapJobRowToDto(r, storage)));
    return reply.send({
      data,
      pagination: {
        total,
        limit: query.limit,
        offset: query.offset,
        has_more: query.offset + data.length < total,
      },
    });
  });

  app.post('/v1/generations/:id/cancel', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'generations:write');

    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);

    const canceledRow = await withTransaction(pool, async (client) => {
      const res = await client.query<GenerationJobRow>(
        `SELECT * FROM generation_jobs WHERE id = $1 AND account_id = $2 FOR UPDATE`,
        [id, auth.accountId],
      );
      const existing = res.rows[0];
      if (!existing) {
        throw new AppError({
          statusCode: 404,
          type: 'not_found_error',
          code: 'generation_not_found',
          message: `Generation job '${id}' was not found.`,
        });
      }

      if (existing.status !== 'queued' && existing.status !== 'running') {
        throw new AppError({
          statusCode: 409,
          type: 'invalid_request_error',
          code: 'cannot_cancel_terminal_job',
          message: `Cannot cancel job in '${existing.status}' status.`,
        });
      }

      const updRes = await client.query<GenerationJobRow>(
        `UPDATE generation_jobs
         SET status = 'canceled',
             heartbeat_at = NULL,
             completed_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [existing.id],
      );

      // Refund credits when canceled while still queued (before provider compute starts)
      if (existing.status === 'queued') {
        await refundJobCredits(client, existing.id, 'Refund for job canceled while queued');
      }

      return updRes.rows[0];
    });

    const dto = await mapJobRowToDto(canceledRow, storage);
    await enqueueWebhookEventsForJob({
      pool,
      webhookQueue,
      accountId: auth.accountId,
      eventType: 'generation.canceled',
      jobDto: dto,
    });

    return reply.send(dto);
  });
}
