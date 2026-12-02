import { Worker, type Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { withTransaction } from '../db/pool.js';
import { mapJobRowToDto, type GenerationJobRow } from '../jobs/job-mapper.js';
import { refundJobCredits } from '../metering/ledger.js';
import { ProviderRegistry } from '../providers/registry.js';
import { ProviderError } from '../providers/types.js';
import type { AudioStorage } from '../storage/s3.js';
import { newId } from '../utils/ids.js';
import {
  enqueueWebhookEventsForJob,
  processWebhookDelivery,
  type WebhookDeliveryJobPayload,
  type WebhookFetchFn,
} from '../webhooks/delivery.js';
import {
  GENERATION_QUEUE_NAME,
  WEBHOOK_QUEUE_NAME,
  type GenerationQueuePayload,
} from './bullmq.js';

export interface WorkerRuntimeDeps {
  pool: Pool;
  redis: Redis;
  config: AppConfig;
  storage: AudioStorage;
  providers: ProviderRegistry;
  generationQueue: Queue<GenerationQueuePayload>;
  webhookQueue: Queue<WebhookDeliveryJobPayload>;
  webhookFetchFn?: WebhookFetchFn;
  skipWebhookDnsLookup?: boolean;
}

export async function processGenerationJob(
  deps: WorkerRuntimeDeps,
  generationId: string,
  workerId: string,
): Promise<void> {
  const { pool, storage, providers, webhookQueue } = deps;

  // Atomically claim the job if it is still queued
  const claimedRes = await pool.query<GenerationJobRow>(
    `UPDATE generation_jobs
     SET status = 'running',
         worker_id = $2,
         attempts = attempts + 1,
         started_at = COALESCE(started_at, NOW()),
         heartbeat_at = NOW()
     WHERE id = $1 AND status = 'queued'
     RETURNING *`,
    [generationId, workerId],
  );

  const job = claimedRes.rows[0];
  if (!job) {
    // Already running, succeeded, failed, or canceled
    return;
  }

  const abortController = new AbortController();

  // Periodically update heartbeat & detect mid-flight cancellation
  const heartbeatTimer = setInterval(async () => {
    try {
      const checkRes = await pool.query<{ status: string }>(
        `UPDATE generation_jobs
         SET heartbeat_at = NOW()
         WHERE id = $1 AND status = 'running'
         RETURNING status`,
        [job.id],
      );
      if ((checkRes.rowCount ?? 0) === 0) {
        abortController.abort();
      }
    } catch {
      // Non-fatal heartbeat error
    }
  }, 2000);

  try {
    const result = await providers.execute(job.mode, {
      jobId: job.id,
      prompt: job.prompt,
      durationSec: job.duration_sec,
      instrumental: job.instrumental,
      license: job.license,
      signal: abortController.signal,
    });

    const storageKey = `generations/${job.account_id}/${job.id}.${result.format}`;
    await storage.uploadAudio(storageKey, result.audioBuffer, result.contentType);

    // Finalize only if still running (hasn't been canceled in the meantime)
    const completedRes = await pool.query<GenerationJobRow>(
      `UPDATE generation_jobs
       SET status = 'succeeded',
           model = $2,
           storage_key = $3,
           output_duration_sec = $4,
           output_format = $5,
           heartbeat_at = NULL,
           completed_at = NOW()
       WHERE id = $1 AND status = 'running'
       RETURNING *`,
      [job.id, result.model, storageKey, result.actualDurationSec, result.format],
    );

    const completedRow = completedRes.rows[0];
    if (completedRow) {
      const dto = await mapJobRowToDto(completedRow, storage);
      await enqueueWebhookEventsForJob({
        pool,
        webhookQueue,
        accountId: completedRow.account_id,
        eventType: 'generation.succeeded',
        jobDto: dto,
      });
    }
  } catch (err) {
    // Check if job was canceled while running
    const statusCheck = await pool.query<{ status: string }>(
      `SELECT status FROM generation_jobs WHERE id = $1`,
      [job.id],
    );
    if (statusCheck.rows[0]?.status === 'canceled') {
      return;
    }

    const errorCode = err instanceof ProviderError ? err.code : 'generation_failed';
    const errorMessage = err instanceof Error ? err.message : String(err);

    const failedRow = await withTransaction(pool, async (client) => {
      const updRes = await client.query<GenerationJobRow>(
        `UPDATE generation_jobs
         SET status = 'failed',
             error_code = $2,
             error_message = $3,
             heartbeat_at = NULL,
             completed_at = NOW()
         WHERE id = $1 AND status = 'running'
         RETURNING *`,
        [job.id, errorCode, errorMessage],
      );
      const row = updRes.rows[0];
      if (!row) return null;

      await refundJobCredits(client, row.id, `Automatic refund for failed job (${errorCode})`);
      return row;
    });

    if (failedRow) {
      const dto = await mapJobRowToDto(failedRow, storage);
      await enqueueWebhookEventsForJob({
        pool,
        webhookQueue,
        accountId: failedRow.account_id,
        eventType: 'generation.failed',
        jobDto: dto,
      });
    }
  } finally {
    clearInterval(heartbeatTimer);
  }
}

/**
 * Recovers jobs orphaned by a crashed/restarted worker or missed Redis enqueue:
 * 1. `running` jobs whose heartbeat expired -> reset to `queued` (up to 3 attempts) or fail+refund.
 * 2. `queued` jobs older than 5s -> ensure they are in BullMQ.
 */
export async function recoverOrphanedJobs(deps: WorkerRuntimeDeps): Promise<number> {
  const { pool, config, generationQueue, storage, webhookQueue } = deps;
  let recovered = 0;

  const staleRunning = await pool.query<{ id: string; attempts: number }>(
    `SELECT id, attempts
     FROM generation_jobs
     WHERE status = 'running'
       AND heartbeat_at IS NOT NULL
       AND heartbeat_at < NOW() - ($1 || ' milliseconds')::interval`,
    [config.jobHeartbeatTimeoutMs],
  );

  for (const row of staleRunning.rows) {
    if (row.attempts >= 3) {
      const failedRow = await withTransaction(pool, async (client) => {
        const res = await client.query<GenerationJobRow>(
          `UPDATE generation_jobs
           SET status = 'failed',
               error_code = 'worker_crashed_max_attempts',
               error_message = 'Generation failed after repeated worker interruptions.',
               heartbeat_at = NULL,
               completed_at = NOW()
           WHERE id = $1 AND status = 'running'
           RETURNING *`,
          [row.id],
        );
        const failed = res.rows[0];
        if (failed) {
          await refundJobCredits(client, failed.id, 'Refund after worker crash max attempts');
        }
        return failed ?? null;
      });
      if (failedRow) {
        const dto = await mapJobRowToDto(failedRow, storage);
        await enqueueWebhookEventsForJob({
          pool,
          webhookQueue,
          accountId: failedRow.account_id,
          eventType: 'generation.failed',
          jobDto: dto,
        });
      }
    } else {
      const resetRes = await pool.query(
        `UPDATE generation_jobs
         SET status = 'queued',
             worker_id = NULL,
             heartbeat_at = NULL
         WHERE id = $1 AND status = 'running'`,
        [row.id],
      );
      if ((resetRes.rowCount ?? 0) > 0) {
        await generationQueue.add(
          'generate-music',
          { generationId: row.id },
          { jobId: `${row.id}_retry_${row.attempts}` },
        );
        recovered += 1;
      }
    }
  }

  const unqueued = await pool.query<{ id: string }>(
    `SELECT id
     FROM generation_jobs
     WHERE status = 'queued'
       AND created_at < NOW() - INTERVAL '5 seconds'
     LIMIT 100`,
  );

  for (const row of unqueued.rows) {
    const existing = await generationQueue.getJob(row.id);
    if (!existing) {
      await generationQueue.add('generate-music', { generationId: row.id }, { jobId: row.id });
      recovered += 1;
    }
  }

  return recovered;
}

export function startWorkers(deps: WorkerRuntimeDeps) {
  const workerId = newId('wrk');

  const generationWorker = new Worker<GenerationQueuePayload>(
    GENERATION_QUEUE_NAME,
    async (bullJob) => {
      await processGenerationJob(deps, bullJob.data.generationId, workerId);
    },
    {
      connection: deps.redis,
      concurrency: deps.config.workerConcurrency,
    },
  );

  const webhookWorker = new Worker<WebhookDeliveryJobPayload>(
    WEBHOOK_QUEUE_NAME,
    async (bullJob) => {
      await processWebhookDelivery({
        pool: deps.pool,
        webhookQueue: deps.webhookQueue,
        config: deps.config,
        deliveryId: bullJob.data.deliveryId,
        fetchFn: deps.webhookFetchFn,
        skipDnsLookup: deps.skipWebhookDnsLookup,
      });
    },
    {
      connection: deps.redis,
      concurrency: deps.config.workerConcurrency,
    },
  );

  const sweeperHandle = setInterval(() => {
    recoverOrphanedJobs(deps).catch((err) => {
      console.error('[sweeper] Error recovering orphaned jobs:', err);
    });
  }, deps.config.sweeperIntervalMs);

  // Run immediate sweep on startup so jobs from a dead worker resume right away
  recoverOrphanedJobs(deps).catch((err) => {
    console.error('[sweeper] Initial sweep error:', err);
  });

  return {
    workerId,
    generationWorker,
    webhookWorker,
    async close() {
      clearInterval(sweeperHandle);
      await Promise.all([generationWorker.close(), webhookWorker.close()]);
    },
  };
}
