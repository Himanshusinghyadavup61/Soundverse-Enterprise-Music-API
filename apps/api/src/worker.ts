import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { ProviderRegistry } from './providers/registry.js';
import { createQueues, createRedisClient } from './queue/bullmq.js';
import { startWorkers } from './queue/processor.js';
import { S3AudioStorage } from './storage/s3.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await runMigrations(pool);

  const redis = createRedisClient(config.redisUrl);
  const { generationQueue, webhookQueue } = createQueues(redis);
  const storage = new S3AudioStorage(config);
  await storage.ensureBucket();

  const providers = new ProviderRegistry(config);

  const runtime = startWorkers({
    pool,
    redis,
    config,
    storage,
    providers,
    generationQueue,
    webhookQueue,
  });

  console.log(`[worker] Started worker ${runtime.workerId} (concurrency=${config.workerConcurrency})`);

  const shutdown = async () => {
    console.log('[worker] Shutting down gracefully...');
    await runtime.close();
    await generationQueue.close();
    await webhookQueue.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[worker] Fatal error:', err);
  process.exit(1);
});
