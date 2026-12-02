import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { verifyWebhookSignature } from '@soundverse/shared';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { runMigrations } from '../db/migrate.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { GenerationQueuePayload } from '../queue/bullmq.js';
import { processGenerationJob } from '../queue/processor.js';
import {
  processWebhookDelivery,
  type WebhookDeliveryJobPayload,
} from '../webhooks/delivery.js';
import {
  InMemoryRedisAdapter,
  InProcessQueue,
  LocalSignedAudioStorage,
  PGlitePoolAdapter,
} from './adapters.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const port = Number(process.env.PORT || 3000);
  const config = loadConfig({
    port,
    appBaseUrl: `http://localhost:${port}`,
    webBaseUrl: `http://localhost:${port}`,
    mockLatencyMs: 250,
    allowMockInLive: true,
    allowPrivateWebhooks: false,
    skipWebhookDnsLookup: true,
  });

  const pgAdapter = new PGlitePoolAdapter();
  const pool = pgAdapter.asPool();
  await runMigrations(pool);

  const redisAdapter = new InMemoryRedisAdapter();
  const redis = redisAdapter.asRedis();

  const genQueue = new InProcessQueue<GenerationQueuePayload>();
  const whQueue = new InProcessQueue<WebhookDeliveryJobPayload>();
  const generationQueue = genQueue.asGenerationQueue();
  const webhookQueue = whQueue.asWebhookQueue();

  const storage = new LocalSignedAudioStorage(config.appBaseUrl, config.sessionSecret);
  const providers = new ProviderRegistry(config);

  const receivedWebhooks: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  let whSecretForDemo = '';

  const app = await buildApp({
    pool,
    redis,
    config,
    storage,
    generationQueue,
    webhookQueue,
  });

  storage.registerRoute(app);

  // Serve built React dashboard at `/` so the entire platform runs on http://localhost:3000
  const webDistDir = path.resolve(__dirname, '../../../web/dist');
  if (fs.existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
    });
  }

  const workerDeps = {
    pool,
    redis,
    config,
    storage,
    providers,
    generationQueue,
    webhookQueue,
    skipWebhookDnsLookup: true,
    webhookFetchFn: async (_url: string, init: RequestInit) => {
      receivedWebhooks.push({
        headers: init.headers as unknown as http.IncomingHttpHeaders,
        body: String(init.body ?? ''),
      });
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    },
  };

  genQueue.onProcess(async (data) => {
    await processGenerationJob(workerDeps, data.generationId, 'wrk_demo_local');
  });
  whQueue.onProcess(async (data) => {
    await processWebhookDelivery({
      pool,
      webhookQueue,
      config,
      deliveryId: data.deliveryId,
      fetchFn: workerDeps.webhookFetchFn,
      skipDnsLookup: true,
    });
  });

  await app.listen({ port, host: '0.0.0.0' });
  console.log(`\n=============================================================`);
  console.log(` Soundverse Enterprise API Demo running on http://localhost:${port}`);
  console.log(` - Developer Dashboard : http://localhost:${port}/`);
  console.log(` - Interactive API Docs: http://localhost:${port}/docs`);
  console.log(` - OpenAPI 3.1 Spec    : http://localhost:${port}/openapi.json`);
  console.log(`=============================================================\n`);

  // Run scripted demo walkthrough if DEMO_WALKTHROUGH !== 'false'
  if (process.env.DEMO_WALKTHROUGH !== 'false') {
    await runWalkthrough(config.appBaseUrl, config.adminApiSecret, (s) => {
      whSecretForDemo = s;
    }, () => receivedWebhooks, () => whSecretForDemo);
  }

  if (process.env.DEMO_EXIT_AFTER_WALKTHROUGH === 'true') {
    await genQueue.close();
    await whQueue.close();
    await app.close();
    await pool.end();
    process.exit(0);
  }
}

async function runWalkthrough(
  baseUrl: string,
  adminSecret: string,
  setWhSecret: (s: string) => void,
  getHooks: () => Array<{ headers: http.IncomingHttpHeaders; body: string }>,
  getWhSecret: () => string,
) {
  const api = async (p: string, init: RequestInit = {}) => {
    const res = await fetch(`${baseUrl}${p}`, {
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  };

  console.log('1) Signing up demo developer account (demo@acme.ai / DemoPass123!)...');
  const signup = await api('/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      email: 'demo@acme.ai',
      password: 'DemoPass123!',
      name: 'Demo Developer',
      account_name: 'Acme Studio',
    }),
  });
  await api('/auth/verify-email', {
    method: 'POST',
    body: JSON.stringify({ token: signup.json.verification_token }),
  });
  const login = await api('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'demo@acme.ai', password: 'DemoPass123!' }),
  });
  const sess = login.json.token as string;
  const accountId = login.json.account.id as string;

  // Upgrade demo account to Starter so we can demo both test & live/parallel limits
  await api(`/admin/accounts/${accountId}/plan`, {
    method: 'POST',
    headers: { 'X-Admin-Secret': adminSecret },
    body: JSON.stringify({ plan: 'starter' }),
  });

  const testKeyRes = await api('/dashboard-api/keys', {
    method: 'POST',
    headers: { Authorization: `Bearer ${sess}` },
    body: JSON.stringify({ name: 'Demo Test Key', mode: 'test' }),
  });
  const testKey = testKeyRes.json.secret as string;
  console.log(`   Created test key: ${testKeyRes.json.key.prefix}... (secret shown once)`);

  // Register webhook
  const whRes = await api('/v1/webhook_endpoints', {
    method: 'POST',
    headers: { Authorization: `Bearer ${testKey}` },
    body: JSON.stringify({ url: 'https://hooks.acme.example/soundverse' }),
  });
  setWhSecret(whRes.json.secret as string);

  console.log('2) Submitting async generation with Idempotency-Key...');
  const g1 = await api('/v1/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${testKey}`, 'Idempotency-Key': 'demo-idem-1' },
    body: JSON.stringify({
      prompt: 'uplifting acoustic pop for a travel vlog, warm guitars',
      duration_sec: 15,
      license: 'royalty_free',
    }),
  });
  const g1Retry = await api('/v1/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${testKey}`, 'Idempotency-Key': 'demo-idem-1' },
    body: JSON.stringify({
      prompt: 'uplifting acoustic pop for a travel vlog, warm guitars',
      duration_sec: 15,
      license: 'royalty_free',
    }),
  });
  console.log(`   Job ${g1.json.id} -> retry returned identical id=${g1Retry.json.id} (status ${g1.status})`);

  // Poll until succeeded
  let finalJob = g1.json;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 80));
    const poll = await api(`/v1/generations/${g1.json.id}`, {
      headers: { Authorization: `Bearer ${testKey}` },
    });
    finalJob = poll.json;
    if (finalJob.status === 'succeeded') break;
  }
  console.log(`   Completed! status=${finalJob.status}, audio_url=${finalJob.output?.audio_url}`);

  await new Promise((r) => setTimeout(r, 80));
  const hooks = getHooks();
  if (hooks.length > 0) {
    const sigHeader = String(hooks[0].headers['x-soundverse-signature'] ?? '');
    const verified = verifyWebhookSignature({
      secret: getWhSecret(),
      rawBody: hooks[0].body,
      signatureHeader: sigHeader,
    });
    console.log(`3) Webhook arrived and verified: valid=${verified.valid}`);
  }

  console.log('4) Testing SSRF protection (http://169.254.169.254/latest/meta-data/)...');
  const ssrf = await api('/v1/webhook_endpoints', {
    method: 'POST',
    headers: { Authorization: `Bearer ${testKey}` },
    body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
  });
  console.log(`   Blocked with HTTP ${ssrf.status}: ${ssrf.json.error.code}`);

  console.log('5) Firing 20 concurrent generation requests on Starter (parallel limit = 3)...');
  const burst = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      api('/v1/generations', {
        method: 'POST',
        headers: { Authorization: `Bearer ${testKey}` },
        body: JSON.stringify({ prompt: `burst ${i} [mock:latency=600]`, duration_sec: 10 }),
      }),
    ),
  );
  const okCount = burst.filter((r) => r.status === 202).length;
  const rejectedCount = burst.filter((r) => r.status === 429).length;
  console.log(`   Burst result: ${okCount} accepted (202), ${rejectedCount} rejected (429 parallel_limit_reached)`);

  console.log('6) Testing immediate API key revocation...');
  const tempKeyRes = await api('/dashboard-api/keys', {
    method: 'POST',
    headers: { Authorization: `Bearer ${sess}` },
    body: JSON.stringify({ name: 'Revoke Test Key', mode: 'test' }),
  });
  await api(`/dashboard-api/keys/${tempKeyRes.json.key.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${sess}` },
  });
  const afterRevoke = await api('/v1/usage', {
    headers: { Authorization: `Bearer ${tempKeyRes.json.secret}` },
  });
  console.log(`   Request immediately after revoke: HTTP ${afterRevoke.status} (${afterRevoke.json.error.code})`);

  console.log('\nDemo walkthrough finished! You can log into the dashboard at:');
  console.log(`  URL     : ${baseUrl}`);
  console.log('  Email   : demo@acme.ai');
  console.log('  Password: DemoPass123!\n');
}

main().catch((err) => {
  console.error('[demo] Error:', err);
  process.exit(1);
});
