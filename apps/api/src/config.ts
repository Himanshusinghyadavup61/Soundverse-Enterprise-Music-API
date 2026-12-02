import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });
// Also check repo root .env when running inside workspace
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

export interface AppConfig {
  nodeEnv: string;
  port: number;
  appBaseUrl: string;
  webBaseUrl: string;
  databaseUrl: string;
  redisUrl: string;
  sessionSecret: string;
  apiKeyPepper: string;
  adminApiSecret: string;
  s3Endpoint: string;
  s3PublicEndpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3ForcePathStyle: boolean;
  audioUrlTtlSeconds: number;
  falKey: string;
  falModelPrimary: string;
  falModelFailover: string;
  providerTimeoutMs: number;
  allowMockInLive: boolean;
  mockLatencyMs: number;
  mockFailureRate: number;
  webhookTimeoutMs: number;
  webhookMaxAttempts: number;
  webhookRetryDelaysMs: number[];
  allowPrivateWebhooks: boolean;
  skipWebhookDnsLookup: boolean;
  workerConcurrency: number;
  sweeperIntervalMs: number;
  jobHeartbeatTimeoutMs: number;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const retryDelaysRaw =
    process.env.WEBHOOK_RETRY_DELAYS_MS || '5000,30000,120000,300000,600000,1800000';
  const webhookRetryDelaysMs = retryDelaysRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);

  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: Number(process.env.PORT || 3000),
    appBaseUrl: process.env.APP_BASE_URL || 'http://localhost:3000',
    webBaseUrl: process.env.WEB_BASE_URL || 'http://localhost:5173',
    databaseUrl:
      process.env.DATABASE_URL || 'postgresql://soundverse:soundverse@localhost:5432/soundverse',
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
    sessionSecret:
      process.env.SESSION_SECRET || 'dev-session-secret-change-in-production-32chars',
    apiKeyPepper:
      process.env.API_KEY_PEPPER || 'dev-api-key-pepper-change-in-production-32chars',
    adminApiSecret: process.env.ADMIN_API_SECRET || 'dev-admin-secret-change-in-production',
    s3Endpoint: process.env.S3_ENDPOINT || 'http://localhost:9000',
    s3PublicEndpoint:
      process.env.S3_PUBLIC_ENDPOINT || process.env.S3_ENDPOINT || 'http://localhost:9000',
    s3Region: process.env.S3_REGION || 'us-east-1',
    s3Bucket: process.env.S3_BUCKET || 'soundverse-audio',
    s3AccessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
    s3SecretKey: process.env.S3_SECRET_KEY || 'minioadmin',
    s3ForcePathStyle: (process.env.S3_FORCE_PATH_STYLE || 'true') === 'true',
    audioUrlTtlSeconds: Number(process.env.AUDIO_URL_TTL_SECONDS || 900),
    falKey: process.env.FAL_KEY || '',
    falModelPrimary: process.env.FAL_MODEL_PRIMARY || 'fal-ai/minimax-music/v2.6',
    falModelFailover: process.env.FAL_MODEL_FAILOVER || 'fal-ai/minimax-music',
    providerTimeoutMs: Number(process.env.PROVIDER_TIMEOUT_MS || 120000),
    allowMockInLive: process.env.ALLOW_MOCK_IN_LIVE === 'true',
    mockLatencyMs: Number(process.env.MOCK_LATENCY_MS || 300),
    mockFailureRate: Number(process.env.MOCK_FAILURE_RATE || 0),
    webhookTimeoutMs: Number(process.env.WEBHOOK_TIMEOUT_MS || 5000),
    webhookMaxAttempts: Number(process.env.WEBHOOK_MAX_ATTEMPTS || 6),
    webhookRetryDelaysMs:
      webhookRetryDelaysMs.length > 0 ? webhookRetryDelaysMs : [5000, 30000, 120000],
    allowPrivateWebhooks: process.env.ALLOW_PRIVATE_WEBHOOKS === 'true',
    skipWebhookDnsLookup: false,
    workerConcurrency: Number(process.env.WORKER_CONCURRENCY || 5),
    sweeperIntervalMs: Number(process.env.SWEEPER_INTERVAL_MS || 5000),
    jobHeartbeatTimeoutMs: Number(process.env.JOB_HEARTBEAT_TIMEOUT_MS || 30000),
    ...overrides,
  };
}
