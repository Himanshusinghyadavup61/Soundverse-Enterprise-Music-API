import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { createQueues, createRedisClient } from './queue/bullmq.js';
import { S3AudioStorage } from './storage/s3.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await runMigrations(pool);

  const redis = createRedisClient(config.redisUrl);
  const { generationQueue, webhookQueue } = createQueues(redis);
  const storage = new S3AudioStorage(config);
  await storage.ensureBucket();

  const app = await buildApp({
    pool,
    redis,
    config,
    storage,
    generationQueue,
    webhookQueue,
  });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[api] Listening on http://0.0.0.0:${config.port}`);

  const shutdown = async () => {
    console.log('[api] Shutting down gracefully...');
    await app.close();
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
  console.error('[api] Fatal startup error:', err);
  process.exit(1);
});
