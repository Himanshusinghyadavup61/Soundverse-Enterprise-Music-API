import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '@soundverse/shared';
import { buildApp } from '../../src/app.js';
import { loadConfig, type AppConfig } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { createQueues, createRedisClient } from '../../src/queue/bullmq.js';
import {
  processGenerationJob,
  recoverOrphanedJobs,
  startWorkers,
} from '../../src/queue/processor.js';
import type { AudioStorage } from '../../src/storage/s3.js';
import {
  processWebhookDelivery,
  type WebhookFetchFn,
} from '../../src/webhooks/delivery.js';
import {
  InMemoryRedisAdapter,
  InProcessQueue,
  PGlitePoolAdapter,
} from '../../src/demo/adapters.js';

class InMemoryAudioStorage implements AudioStorage {
  public objects = new Map<string, { body: Buffer; contentType: string }>();

  async ensureBucket(): Promise<void> {}

  async uploadAudio(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }

  async getSignedAudioUrl(key: string, ttlSeconds = 900) {
    const expiresEpoch = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = crypto.createHash('sha256').update(`${key}:${expiresEpoch}`).digest('hex').slice(0, 16);
    return {
      url: `http://localhost:9000/soundverse-audio/${key}?X-Amz-Expires=${ttlSeconds}&sig=${sig}`,
      expiresAt: new Date(expiresEpoch * 1000).toISOString(),
    };
  }
}

async function waitForJobTerminal(
  app: FastifyInstance,
  apiKey: string,
  jobId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/generations/${jobId}`,
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const body = res.json();
    if (body.status === 'succeeded' || body.status === 'failed' || body.status === 'canceled') {
      return body;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe('Acceptance scenarios & concurrency integration suite', () => {
  let config: AppConfig;
  let pool: Pool;
  let redis: Redis;
  let app: FastifyInstance;
  let storage: InMemoryAudioStorage;
  let providers: ProviderRegistry;
  let workerRuntime: { close: () => Promise<void> };
  let generationQueue: ReturnType<typeof createQueues>['generationQueue'];
  let webhookQueue: ReturnType<typeof createQueues>['webhookQueue'];
  const usePglite = process.env.USE_PGLITE === 'true';

  // Programmable webhook sink for Scenario 10
  let webhookResponder: (url: string, init: RequestInit) => Promise<Response> = async () =>
    new Response('ok', { status: 200 });

  const capturedWebhooks: Array<{
    url: string;
    headers: Record<string, string>;
    body: string;
  }> = [];

  const mockWebhookFetch: WebhookFetchFn = async (url, init) => {
    const headersObj: Record<string, string> = {};
    if (init.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headersObj[k.toLowerCase()] = v;
      }
    }
    capturedWebhooks.push({
      url,
      headers: headersObj,
      body: String(init.body ?? ''),
    });
    return webhookResponder(url, init);
  };

  beforeAll(async () => {
    config = loadConfig({
      nodeEnv: 'test',
      mockLatencyMs: 80,
      mockFailureRate: 0,
      allowMockInLive: true,
      webhookRetryDelaysMs: [80, 120, 200, 300],
      webhookMaxAttempts: 5,
      workerConcurrency: 10,
      jobHeartbeatTimeoutMs: 500,
      sweeperIntervalMs: 60_000,
      skipWebhookDnsLookup: true,
    });

    storage = new InMemoryAudioStorage();
    providers = new ProviderRegistry(config);

    if (usePglite) {
      const pgAdapter = new PGlitePoolAdapter();
      pool = pgAdapter.asPool();
      await runMigrations(pool);
      const redisAdapter = new InMemoryRedisAdapter();
      redis = redisAdapter.asRedis();
      const genQ = new InProcessQueue<{ generationId: string }>();
      const whQ = new InProcessQueue<{ deliveryId: string }>();
      generationQueue = genQ.asGenerationQueue();
      webhookQueue = whQ.asWebhookQueue();

      app = await buildApp({
        pool,
        redis,
        config,
        storage,
        generationQueue,
        webhookQueue,
      });

      const deps = {
        pool,
        redis,
        config,
        storage,
        providers,
        generationQueue,
        webhookQueue,
        webhookFetchFn: mockWebhookFetch,
        skipWebhookDnsLookup: true,
      };
      genQ.onProcess(async (d) => {
        await processGenerationJob(deps, d.generationId, 'wrk_pglite');
      });
      whQ.onProcess(async (d) => {
        await processWebhookDelivery({
          pool,
          webhookQueue,
          config,
          deliveryId: d.deliveryId,
          fetchFn: mockWebhookFetch,
          skipDnsLookup: true,
        });
      });
      workerRuntime = {
        close: async () => {
          await genQ.close();
          await whQ.close();
        },
      };
    } else {
      pool = createPool(config.databaseUrl);
      await runMigrations(pool);
      redis = createRedisClient(config.redisUrl);
      ({ generationQueue, webhookQueue } = createQueues(redis));

      app = await buildApp({
        pool,
        redis,
        config,
        storage,
        generationQueue,
        webhookQueue,
      });

      workerRuntime = startWorkers({
        pool,
        redis,
        config,
        storage,
        providers,
        generationQueue,
        webhookQueue,
        webhookFetchFn: mockWebhookFetch,
        skipWebhookDnsLookup: true,
      });
    }
  });

  afterAll(async () => {
    await workerRuntime?.close();
    await generationQueue?.close();
    await webhookQueue?.close();
    await app?.close();
    await redis?.quit();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE TABLE webhook_deliveries, webhook_endpoints, idempotency_keys,
                      generation_jobs, billing_periods, api_keys, audit_logs,
                      account_members, users, accounts RESTART IDENTITY CASCADE`,
    );
    await redis.flushdb();
    capturedWebhooks.length = 0;
    webhookResponder = async () => new Response('ok', { status: 200 });
    providers.mockProvider.setBehavior({ latencyMs: 80, failureRate: 0 });
  });

  async function setupAccount(opts: {
    email: string;
    plan?: 'sandbox' | 'starter' | 'growth';
    mode?: 'test' | 'live';
    scopes?: string[];
  }) {
    const signupRes = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: {
        email: opts.email,
        password: 'StrongPassword123!',
        name: 'Test User',
        account_name: `Org ${opts.email}`,
      },
    });
    expect(signupRes.statusCode).toBe(201);
    const signupBody = signupRes.json();

    const verifyRes = await app.inject({
      method: 'POST',
      url: '/auth/verify-email',
      payload: { token: signupBody.verification_token },
    });
    expect(verifyRes.statusCode).toBe(200);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: opts.email, password: 'StrongPassword123!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const { token: sessionToken, account } = loginRes.json();

    if (opts.plan && opts.plan !== 'sandbox') {
      const planRes = await app.inject({
        method: 'POST',
        url: `/admin/accounts/${account.id}/plan`,
        headers: { 'X-Admin-Secret': config.adminApiSecret },
        payload: { plan: opts.plan },
      });
      expect(planRes.statusCode).toBe(200);
    }

    const keyRes = await app.inject({
      method: 'POST',
      url: '/dashboard-api/keys',
      headers: { Authorization: `Bearer ${sessionToken}` },
      payload: {
        name: 'Primary Key',
        mode: opts.mode ?? 'test',
        scopes: opts.scopes,
      },
    });
    expect(keyRes.statusCode).toBe(201);
    const keyBody = keyRes.json();

    return {
      sessionToken,
      accountId: account.id as string,
      keyId: keyBody.key.id as string,
      secret: keyBody.secret as string,
    };
  }

  it('Scenario 1: key secret is never retrievable again after creation', async () => {
    const { sessionToken, keyId, secret } = await setupAccount({ email: 's1@acme.test' });
    const listRes = await app.inject({
      method: 'GET',
      url: '/dashboard-api/keys',
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(JSON.stringify(listRes.json())).not.toContain(secret);

    const dbRes = await pool.query('SELECT * FROM api_keys WHERE id = $1', [keyId]);
    expect(JSON.stringify(dbRes.rows[0])).not.toContain(secret);
    expect(dbRes.rows[0].key_hash).toHaveLength(64);
  });

  it('Scenario 2: revoked key fails on its very next request', async () => {
    const { sessionToken, keyId, secret } = await setupAccount({ email: 's2@acme.test' });
    const okRes = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(okRes.statusCode).toBe(200);

    const revRes = await app.inject({
      method: 'DELETE',
      url: `/dashboard-api/keys/${keyId}`,
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    expect(revRes.statusCode).toBe(200);

    const nextRes = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(nextRes.statusCode).toBe(401);
    expect(nextRes.json().error.code).toBe('api_key_revoked');
  });

  it('Scenario 3: customer rotates key without any failed requests in integration', async () => {
    const { sessionToken, keyId, secret: oldSecret } = await setupAccount({
      email: 's3@acme.test',
    });

    const rotRes = await app.inject({
      method: 'POST',
      url: `/dashboard-api/keys/${keyId}/rotate`,
      headers: { Authorization: `Bearer ${sessionToken}` },
      payload: { grace_period_seconds: 3600 },
    });
    expect(rotRes.statusCode).toBe(201);
    const { secret: newSecret } = rotRes.json();
    expect(newSecret).not.toBe(oldSecret);

    // Both old and new keys succeed seamlessly during the grace window
    const [oldCall, newCall] = await Promise.all([
      app.inject({
        method: 'GET',
        url: '/v1/usage',
        headers: { Authorization: `Bearer ${oldSecret}` },
      }),
      app.inject({
        method: 'GET',
        url: '/v1/usage',
        headers: { Authorization: `Bearer ${newSecret}` },
      }),
    ]);
    expect(oldCall.statusCode).toBe(200);
    expect(newCall.statusCode).toBe(200);
  });

  it('Scenario 4: Starter account fires 20 generation requests at the exact same instant', async () => {
    const { secret } = await setupAccount({
      email: 's4@acme.test',
      plan: 'starter',
      mode: 'live',
    });
    providers.mockProvider.setBehavior({ latencyMs: 600 });

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/v1/generations',
          headers: { Authorization: `Bearer ${secret}` },
          payload: { prompt: `track ${i}`, duration_sec: 30, license: 'royalty_free' },
        }),
      ),
    );

    const accepted = responses.filter((r) => r.statusCode === 202);
    const rejected = responses.filter((r) => r.statusCode === 429);

    expect(accepted).toHaveLength(3);
    expect(rejected).toHaveLength(17);
    expect(rejected[0].json().error).toMatchObject({
      type: 'rate_limit_error',
      code: 'parallel_limit_reached',
    });
    expect(rejected[0].headers['x-ratelimit-limit-hour']).toBe('300');
  });

  it('Scenario 5: Starter account with 5 credits left fires 10 concurrent royalty_free requests', async () => {
    const { accountId, secret } = await setupAccount({
      email: 's5@acme.test',
      plan: 'starter',
      mode: 'live',
    });
    // Set current period credits_used to 195 so exactly 5 credits remain out of 200
    await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { Authorization: `Bearer ${secret}` },
    });
    await pool.query(`UPDATE billing_periods SET credits_used = 195 WHERE account_id = $1`, [
      accountId,
    ]);
    // Keep ledger reconciled with the seeded 195 credits
    const bp = await pool.query(`SELECT id FROM billing_periods WHERE account_id = $1`, [
      accountId,
    ]);
    await pool.query(
      `INSERT INTO usage_ledger (id, account_id, billing_period_id, entry_type, credits_delta, overage_delta, license, key_mode, description)
       VALUES ('led_seed', $1, $2, 'debit', 195, 0, 'royalty_free', 'live', 'Seeded usage')`,
      [accountId, bp.rows[0].id],
    );

    providers.mockProvider.setBehavior({ latencyMs: 40 });

    // First wave of 10 concurrent requests (parallel limit 3 -> max 3 accepted, 2 credits left)
    const wave1 = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/v1/generations',
          headers: { Authorization: `Bearer ${secret}` },
          payload: { prompt: `wave1 ${i}`, duration_sec: 30, license: 'royalty_free' },
        }),
      ),
    );
    const wave1Ok = wave1.filter((r) => r.statusCode === 202);
    expect(wave1Ok).toHaveLength(3);
    await Promise.all(wave1Ok.map((r) => waitForJobTerminal(app, secret, r.json().id)));

    // Second wave of 10 concurrent requests (2 credits left -> only 2 accepted!)
    const wave2 = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/v1/generations',
          headers: { Authorization: `Bearer ${secret}` },
          payload: { prompt: `wave2 ${i}`, duration_sec: 30, license: 'royalty_free' },
        }),
      ),
    );
    const wave2Ok = wave2.filter((r) => r.statusCode === 202);
    expect(wave2Ok).toHaveLength(2);
    expect(wave2.some((r) => r.statusCode === 402 && r.json().error.code === 'allowance_exceeded')).toBe(
      true,
    );

    const usageRes = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(usageRes.json().credits_used).toBe(200);
    expect(usageRes.json().credits_remaining).toBe(0);
  });

  it('Scenario 6: Idempotency-Key deduplicates concurrent & sequential retries and rejects payload mismatch', async () => {
    const { accountId, secret } = await setupAccount({
      email: 's6@acme.test',
      plan: 'starter',
      mode: 'live',
    });

    const body = { prompt: 'lo-fi study beat', duration_sec: 30, license: 'royalty_free' };
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/v1/generations',
        headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': 'idem-key-1' },
        payload: body,
      }),
      app.inject({
        method: 'POST',
        url: '/v1/generations',
        headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': 'idem-key-1' },
        payload: body,
      }),
    ]);

    const r3 = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': 'idem-key-1' },
      payload: body,
    });

    expect(r1.statusCode).toBe(202);
    expect(r2.statusCode).toBe(202);
    expect(r3.statusCode).toBe(202);
    expect(r2.json().id).toBe(r1.json().id);
    expect(r3.json().id).toBe(r1.json().id);

    // Only 1 job and 1 credit billed
    const jobsRes = await pool.query('SELECT id FROM generation_jobs WHERE account_id = $1', [
      accountId,
    ]);
    expect(jobsRes.rows).toHaveLength(1);

    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': 'idem-key-1' },
      payload: { ...body, prompt: 'different prompt!' },
    });
    expect(mismatchRes.statusCode).toBe(422);
    expect(mismatchRes.json().error.code).toBe('idempotency_key_reused_with_different_payload');
  });

  it('Scenario 7: music model timeout/failure marks job failed and refunds credits in ledger', async () => {
    const { secret } = await setupAccount({
      email: 's7@acme.test',
      plan: 'starter',
      mode: 'live',
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'ambient synth [mock:timeout]', duration_sec: 30, license: 'sync' },
    });
    expect(createRes.statusCode).toBe(202);
    expect(createRes.json().credits_charged).toBe(6);

    const terminal = await waitForJobTerminal(app, secret, createRes.json().id);
    expect(terminal.status).toBe('failed');
    expect(terminal.error.code).toBe('provider_timeout');

    const usageRes = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(usageRes.json().credits_used).toBe(0);
    expect(usageRes.json().credits_remaining).toBe(200);
  });

  it('Scenario 8: Account B cannot access Account A job', async () => {
    const accA = await setupAccount({ email: 'a@acme.test' });
    const accB = await setupAccount({ email: 'b@acme.test' });

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${accA.secret}` },
      payload: { prompt: 'secret jingle', duration_sec: 15 },
    });
    const jobId = createRes.json().id;

    const getFromB = await app.inject({
      method: 'GET',
      url: `/v1/generations/${jobId}`,
      headers: { Authorization: `Bearer ${accB.secret}` },
    });
    expect(getFromB.statusCode).toBe(404);
    expect(getFromB.json().error.code).toBe('generation_not_found');
  });

  it('Scenario 9: full quickstart flow with a test key succeeds without consuming allowance', async () => {
    const { secret } = await setupAccount({ email: 's9@acme.test', plan: 'sandbox', mode: 'test' });

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: {
        prompt: 'uplifting acoustic pop for a travel vlog, warm guitars',
        duration_sec: 30,
        license: 'royalty_free',
        instrumental: true,
        metadata: { customer_ref: 'vid_8812' },
      },
    });
    expect(createRes.statusCode).toBe(202);
    const job = await waitForJobTerminal(app, secret, createRes.json().id);
    expect(job.status).toBe('succeeded');
    expect(job.credits_charged).toBe(0);
    expect(job.output.audio_url).toContain('X-Amz-Expires=');
    expect(job.output.format).toBe('wav');
  });

  it('Scenario 10: webhook endpoint down recovers with retries and signature verifies', async () => {
    const { secret } = await setupAccount({ email: 's10@acme.test' });

    const whRes = await app.inject({
      method: 'POST',
      url: '/v1/webhook_endpoints',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { url: 'https://hooks.acme.example/soundverse' },
    });
    expect(whRes.statusCode).toBe(201);
    const whSecret = whRes.json().secret as string;

    let attempts = 0;
    webhookResponder = async () => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response('down', { status: 503 });
      }
      return new Response('recovered', { status: 200 });
    };

    const genRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'webhook test song', duration_sec: 10 },
    });
    await waitForJobTerminal(app, secret, genRes.json().id);

    // Wait for retries to complete
    const deadline = Date.now() + 5000;
    let deliveryStatus = '';
    while (Date.now() < deadline) {
      const dRes = await pool.query('SELECT status, attempt_count FROM webhook_deliveries LIMIT 1');
      deliveryStatus = dRes.rows[0]?.status ?? '';
      if (deliveryStatus === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(deliveryStatus).toBe('succeeded');
    expect(attempts).toBe(3);

    const lastHook = capturedWebhooks[capturedWebhooks.length - 1];
    const verified = verifyWebhookSignature({
      secret: whSecret,
      rawBody: lastHook.body,
      signatureHeader: lastHook.headers['x-soundverse-signature'],
    });
    expect(verified.valid).toBe(true);
  });

  it('Scenario 11: registering http://169.254.169.254/latest/meta-data/ is blocked', async () => {
    const { secret } = await setupAccount({ email: 's11@acme.test' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/webhook_endpoints',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { url: 'http://169.254.169.254/latest/meta-data/' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ssrf_blocked_webhook_url');
  });

  it('Scenario 12: Growth account with 1,500 used credits downgraded to Starter hits hard stop', async () => {
    const { accountId, secret } = await setupAccount({
      email: 's12@acme.test',
      plan: 'growth',
      mode: 'live',
    });

    await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { Authorization: `Bearer ${secret}` },
    });
    const bp = await pool.query(`SELECT id FROM billing_periods WHERE account_id = $1`, [
      accountId,
    ]);
    await pool.query(`UPDATE billing_periods SET credits_used = 1500 WHERE id = $1`, [
      bp.rows[0].id,
    ]);
    await pool.query(
      `INSERT INTO usage_ledger (id, account_id, billing_period_id, entry_type, credits_delta, overage_delta, license, key_mode, description)
       VALUES ('led_1500', $1, $2, 'debit', 1500, 0, 'royalty_free', 'live', 'Prior Growth usage')`,
      [accountId, bp.rows[0].id],
    );

    // Downgrade mid-month without deploy
    const downRes = await app.inject({
      method: 'POST',
      url: `/admin/accounts/${accountId}/plan`,
      headers: { 'X-Admin-Secret': config.adminApiSecret },
      payload: { plan: 'starter' },
    });
    expect(downRes.statusCode).toBe(200);

    // New live request immediately blocked by Starter hard stop (1500 >= 200)
    const genRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'post-downgrade', duration_sec: 30, license: 'royalty_free' },
    });
    expect(genRes.statusCode).toBe(402);
    expect(genRes.json().error.code).toBe('allowance_exceeded');
  });

  it('Scenario 13: Starter account requesting full_ownership license is rejected', async () => {
    const { secret } = await setupAccount({
      email: 's13@acme.test',
      plan: 'starter',
      mode: 'live',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'tv commercial', duration_sec: 30, license: 'full_ownership' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('license_not_in_plan');
  });

  it('Scenario 14: client polls running job while generating at plan parallel limit', async () => {
    const { secret } = await setupAccount({
      email: 's14@acme.test',
      plan: 'sandbox',
      mode: 'test',
    });
    providers.mockProvider.setBehavior({ latencyMs: 350 });

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'long track', duration_sec: 20, license: 'royalty_free' },
    });
    expect(createRes.statusCode).toBe(202);
    const jobId = createRes.json().id;

    // Sandbox parallel limit is 1; a 2nd concurrent POST must be rejected,
    // while polling GET /v1/generations/{id} repeatedly succeeds!
    const blockedPost = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'second concurrent', duration_sec: 20 },
    });
    expect(blockedPost.statusCode).toBe(429);
    expect(blockedPost.json().error.code).toBe('parallel_limit_reached');

    for (let i = 0; i < 4; i++) {
      const pollRes = await app.inject({
        method: 'GET',
        url: `/v1/generations/${jobId}`,
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(pollRes.statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
    }

    const done = await waitForJobTerminal(app, secret, jobId);
    expect(done.status).toBe('succeeded');
  });

  it('Enforces append-only ledger trigger, scope checks, and worker crash recovery', async () => {
    const { accountId, secret } = await setupAccount({
      email: 'extra@acme.test',
      plan: 'starter',
      mode: 'live',
      scopes: ['generations:read'],
    });

    // Scope enforcement: read-only key cannot start a generation
    const forbidden = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { Authorization: `Bearer ${secret}` },
      payload: { prompt: 'denied' },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('insufficient_scope');

    // Append-only trigger prevents UPDATE/DELETE on usage_ledger
    const bp = await pool.query(
      `INSERT INTO billing_periods (id, account_id, period_start, period_end, credits_used, overage_used)
       VALUES ('bp_imm', $1, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 1, 0)
       ON CONFLICT (account_id, period_start) DO UPDATE SET credits_used = 1
       RETURNING id`,
      [accountId],
    );
    await pool.query(
      `INSERT INTO usage_ledger (id, account_id, billing_period_id, entry_type, credits_delta, overage_delta, license, key_mode, description)
       VALUES ('led_imm', $1, $2, 'debit', 1, 0, 'royalty_free', 'live', 'Immutable test')`,
      [accountId, bp.rows[0].id],
    );

    await expect(
      pool.query(`UPDATE usage_ledger SET credits_delta = 0 WHERE id = 'led_imm'`),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM usage_ledger WHERE id = 'led_imm'`)).rejects.toThrow(
      /append-only/,
    );

    // Worker restart recovery: simulate a crashed worker leaving a stale running job
    const staleJobId = 'gen_stale_worker_crash';
    await pool.query(
      `INSERT INTO generation_jobs (id, account_id, billing_period_id, mode, status, prompt, duration_sec, license, instrumental, credits_charged, attempts, worker_id, heartbeat_at)
       VALUES ($1, $2, $3, 'test', 'running', 'recover me', 10, 'royalty_free', true, 0, 1, 'wrk_dead', NOW() - INTERVAL '10 seconds')`,
      [staleJobId, accountId, bp.rows[0].id],
    );

    const recovered = await recoverOrphanedJobs({
      pool,
      redis,
      config,
      storage,
      providers,
      generationQueue,
      webhookQueue,
    });
    expect(recovered).toBeGreaterThanOrEqual(1);

    // Wait for recovered job to finish on live worker
    const deadline = Date.now() + 5000;
    let status = '';
    while (Date.now() < deadline) {
      const check = await pool.query(`SELECT status FROM generation_jobs WHERE id = $1`, [
        staleJobId,
      ]);
      status = check.rows[0]?.status ?? '';
      if (status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(status).toBe('succeeded');
  });
});
