import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import type { Queue } from 'bullmq';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { ZodError } from 'zod';
import { AppError } from '@soundverse/shared';
import type { AppConfig } from './config.js';
import type { GenerationQueuePayload } from './queue/bullmq.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerDocsRoutes } from './routes/docs.js';
import { registerV1GenerationRoutes } from './routes/v1-generations.js';
import { registerV1UsageRoutes } from './routes/v1-usage.js';
import { registerV1WebhookRoutes } from './routes/v1-webhooks.js';
import type { AudioStorage } from './storage/s3.js';
import { newId } from './utils/ids.js';
import type { WebhookDeliveryJobPayload } from './webhooks/delivery.js';

export interface AppDeps {
  pool: Pool;
  redis: Redis;
  config: AppConfig;
  storage: AudioStorage;
  generationQueue: Queue<GenerationQueuePayload>;
  webhookQueue: Queue<WebhookDeliveryJobPayload>;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { pool, redis, config, storage, generationQueue, webhookQueue } = deps;

  const app = Fastify({
    logger: config.nodeEnv !== 'test',
    genReqId: () => newId('req'),
  });

  await app.register(cors, {
    origin: [config.webBaseUrl, config.appBaseUrl, 'http://localhost:5173', 'http://localhost:3000'],
    credentials: true,
  });

  await app.register(cookie);

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
  });

  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id;

    if (err instanceof AppError) {
      if (err.headers) {
        reply.headers(err.headers);
      }
      return reply.status(err.statusCode).send(err.toBody(requestId));
    }

    if (err instanceof ZodError) {
      const firstIssue = err.issues[0];
      const field = firstIssue?.path.join('.') || 'body';
      return reply.status(400).send({
        error: {
          type: 'invalid_request_error',
          code: 'validation_error',
          message: `Invalid '${field}': ${firstIssue?.message ?? 'validation failed'}`,
          request_id: requestId,
        },
      });
    }

    if (typeof err === 'object' && err !== null && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 400) {
      return reply.status(400).send({
        error: {
          type: 'invalid_request_error',
          code: 'malformed_request',
          message: err instanceof Error ? err.message : 'Malformed request.',
          request_id: requestId,
        },
      });
    }

    req.log.error(err);
    return reply.status(500).send({
      error: {
        type: 'internal_error',
        code: 'internal_server_error',
        message: 'An unexpected internal error occurred.',
        request_id: requestId,
      },
    });
  });

  app.get('/health', async (_req, reply) => {
    await pool.query('SELECT 1');
    await redis.ping();
    return reply.send({ ok: true, service: 'soundverse-enterprise-api' });
  });

  registerDocsRoutes(app);
  registerAuthRoutes(app, { pool, config });
  registerDashboardRoutes(app, { pool, redis, config, storage });
  registerAdminRoutes(app, { pool, config });
  registerV1GenerationRoutes(app, {
    pool,
    redis,
    config,
    storage,
    generationQueue,
    webhookQueue,
  });
  registerV1UsageRoutes(app, { pool, redis, config });
  registerV1WebhookRoutes(app, { pool, redis, config });

  return app;
}
