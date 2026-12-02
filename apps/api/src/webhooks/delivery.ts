import type { Queue } from 'bullmq';
import type { Pool } from 'pg';
import {
  SIGNATURE_HEADER,
  signWebhookPayload,
  type GenerationJobDTO,
  type WebhookEventType,
} from '@soundverse/shared';
import type { AppConfig } from '../config.js';
import { newId } from '../utils/ids.js';
import { validateWebhookUrl } from './ssrf.js';

export type WebhookFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface WebhookDeliveryJobPayload {
  deliveryId: string;
}

export async function enqueueWebhookEventsForJob(params: {
  pool: Pool;
  webhookQueue: Queue<WebhookDeliveryJobPayload>;
  accountId: string;
  eventType: WebhookEventType;
  jobDto: GenerationJobDTO;
}): Promise<void> {
  const { pool, webhookQueue, accountId, eventType, jobDto } = params;

  const endpointsRes = await pool.query<{
    id: string;
    url: string;
    events: string[];
  }>(
    `SELECT id, url, events
     FROM webhook_endpoints
     WHERE account_id = $1 AND active = true`,
    [accountId],
  );

  for (const ep of endpointsRes.rows) {
    if (!ep.events.includes(eventType)) continue;

    const deliveryId = newId('del');
    const payload = {
      id: deliveryId,
      type: eventType,
      created_at: new Date().toISOString(),
      data: jobDto,
    };

    await pool.query(
      `INSERT INTO webhook_deliveries (
         id, account_id, webhook_endpoint_id, generation_id, event_type, payload, status, next_attempt_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', NOW())`,
      [deliveryId, accountId, ep.id, jobDto.id, eventType, JSON.stringify(payload)],
    );

    await webhookQueue.add('deliver-webhook', { deliveryId }, { jobId: deliveryId });
  }
}

export async function processWebhookDelivery(params: {
  pool: Pool;
  webhookQueue: Queue<WebhookDeliveryJobPayload>;
  config: AppConfig;
  deliveryId: string;
  fetchFn?: WebhookFetchFn;
  skipDnsLookup?: boolean;
}): Promise<void> {
  const {
    pool,
    webhookQueue,
    config,
    deliveryId,
    fetchFn = fetch,
    skipDnsLookup = false,
  } = params;

  const res = await pool.query<{
    id: string;
    event_type: string;
    payload: unknown;
    attempt_count: number;
    status: string;
    url: string;
    secret: string;
    active: boolean;
  }>(
    `SELECT d.id, d.event_type, d.payload, d.attempt_count, d.status,
            e.url, e.secret, e.active
     FROM webhook_deliveries d
     JOIN webhook_endpoints e ON e.id = d.webhook_endpoint_id
     WHERE d.id = $1`,
    [deliveryId],
  );

  const row = res.rows[0];
  if (!row || !row.active || row.status === 'succeeded') {
    return;
  }

  const nextAttempt = row.attempt_count + 1;
  const rawBody = JSON.stringify(row.payload);
  const signature = signWebhookPayload(row.secret, rawBody);

  let statusCode: number | null = null;
  let errorMsg: string | null = null;
  let delivered = false;

  try {
    // Re-validate SSRF right before connecting to prevent DNS rebinding
    await validateWebhookUrl(row.url, {
      allowPrivateWebhooks: config.allowPrivateWebhooks,
      skipDnsLookup,
    });

    const response = await fetchFn(row.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Soundverse-Webhooks/1.0',
        'X-Soundverse-Event': row.event_type,
        'X-Soundverse-Delivery-Id': row.id,
        [SIGNATURE_HEADER]: signature,
      },
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(config.webhookTimeoutMs),
    });

    statusCode = response.status;
    if (response.status >= 200 && response.status < 300) {
      delivered = true;
    } else {
      errorMsg = `HTTP ${response.status}`;
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  }

  if (delivered) {
    await pool.query(
      `UPDATE webhook_deliveries
       SET status = 'succeeded',
           attempt_count = $2,
           last_status_code = $3,
           last_error = NULL,
           next_attempt_at = NULL,
           delivered_at = NOW()
       WHERE id = $1`,
      [row.id, nextAttempt, statusCode],
    );
    return;
  }

  if (nextAttempt >= config.webhookMaxAttempts) {
    await pool.query(
      `UPDATE webhook_deliveries
       SET status = 'failed',
           attempt_count = $2,
           last_status_code = $3,
           last_error = $4,
           next_attempt_at = NULL
       WHERE id = $1`,
      [row.id, nextAttempt, statusCode, errorMsg],
    );
    return;
  }

  const delayIdx = Math.min(nextAttempt - 1, config.webhookRetryDelaysMs.length - 1);
  const delayMs = config.webhookRetryDelaysMs[delayIdx] ?? 5000;

  await pool.query(
    `UPDATE webhook_deliveries
     SET status = 'retrying',
         attempt_count = $2,
         last_status_code = $3,
         last_error = $4,
         next_attempt_at = NOW() + ($5 || ' milliseconds')::interval
     WHERE id = $1`,
    [row.id, nextAttempt, statusCode, errorMsg, delayMs],
  );

  await webhookQueue.add(
    'deliver-webhook',
    { deliveryId: row.id },
    {
      jobId: `${row.id}_attempt_${nextAttempt + 1}`,
      delay: delayMs,
    },
  );
}
