import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { Queue } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import type { GenerationQueuePayload } from '../queue/bullmq.js';
import type { AudioStorage } from '../storage/s3.js';
import type { WebhookDeliveryJobPayload } from '../webhooks/delivery.js';

/**
 * Wraps PGlite (real PostgreSQL 16 WASM) with a pg.Pool-compatible interface.
 * Uses an async checkout mutex on connect() & query() so concurrent Promise.all
 * calls safely serialize transactions without overlapping BEGIN blocks on the
 * single underlying WASM connection.
 */
export class PGlitePoolAdapter {
  private readonly db: PGlite;
  private lockQueue: Array<() => void> = [];
  private locked = false;

  constructor(dataDir?: string) {
    this.db = dataDir ? new PGlite(dataDir) : new PGlite();
  }

  private acquireLock(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.lockQueue.push(resolve);
    });
  }

  private releaseLock(): void {
    const next = this.lockQueue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    await this.acquireLock();
    try {
      return await this.execRaw<T>(sql, params);
    } finally {
      this.releaseLock();
    }
  }

  private async execRaw<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    // Support multi-statement SQL migrations (no params) via db.exec
    if (!params || params.length === 0) {
      const trimmed = sql.trim();
      if (trimmed.includes(';') && !/^(SELECT|INSERT|UPDATE|DELETE|TRUNCATE|BEGIN|COMMIT|ROLLBACK)/i.test(trimmed)) {
        await this.db.exec(sql);
        return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] };
      }
      // Migration files may start with SQL comments before CREATE TABLE / CREATE FUNCTION
      if (trimmed.startsWith('--') || trimmed.includes('$$')) {
        await this.db.exec(sql);
        return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] };
      }
    }

    const res = await this.db.query<T>(sql, params);
    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
      command: '',
      oid: 0,
      fields: [],
    };
  }

  async connect(): Promise<PoolClient> {
    await this.acquireLock();
    let released = false;
    const self = this;
    const client = {
      query: <T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]) =>
        self.execRaw<T>(sql, params),
      release: () => {
        if (!released) {
          released = true;
          self.releaseLock();
        }
      },
    };
    return client as unknown as PoolClient;
  }

  async end(): Promise<void> {
    await this.db.close();
  }

  asPool(): Pool {
    return this as unknown as Pool;
  }
}

/**
 * In-memory Redis adapter implementing atomic hour/day rate-limit Lua eval,
 * mget, ping, flushdb, and quit for zero-Docker local demos and tests.
 */
export class InMemoryRedisAdapter {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  private getValid(key: string): string | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async ping(): Promise<'PONG'> {
    return 'PONG';
  }

  async flushdb(): Promise<'OK'> {
    this.store.clear();
    return 'OK';
  }

  async mget(...keys: string[]): Promise<Array<string | null>> {
    return keys.map((k) => this.getValid(k) ?? null);
  }

  async eval(
    _script: string,
    _numKeys: number,
    hourKey: string,
    dayKey: string,
    hourLimitRaw: string,
    dayLimitRaw: string,
    hourTtlRaw: string,
    dayTtlRaw: string,
  ): Promise<[number, number, number, number]> {
    const hourLimit = Number(hourLimitRaw);
    const dayLimit = Number(dayLimitRaw);
    const hourTtl = Number(hourTtlRaw);
    const dayTtl = Number(dayTtlRaw);

    const hourCount = Number(this.getValid(hourKey) ?? '0');
    const dayCount = Number(this.getValid(dayKey) ?? '0');

    if (hourCount >= hourLimit) {
      return [0, 1, hourCount, dayCount];
    }
    if (dayCount >= dayLimit) {
      return [0, 2, hourCount, dayCount];
    }

    const newHour = hourCount + 1;
    const newDay = dayCount + 1;

    this.store.set(hourKey, {
      value: String(newHour),
      expiresAt:
        this.store.get(hourKey)?.expiresAt ?? Date.now() + hourTtl * 1000,
    });
    this.store.set(dayKey, {
      value: String(newDay),
      expiresAt:
        this.store.get(dayKey)?.expiresAt ?? Date.now() + dayTtl * 1000,
    });

    return [1, 0, newHour, newDay];
  }

  async quit(): Promise<'OK'> {
    return 'OK';
  }

  asRedis(): Redis {
    return this as unknown as Redis;
  }
}

/**
 * In-process queue shim matching BullMQ Queue.add / getJob / close for
 * zero-Docker local demos and tests.
 */
export class InProcessQueue<T> {
  private readonly handlers: Array<(data: T) => Promise<void>> = [];
  private readonly activeJobIds = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();

  onProcess(handler: (data: T) => Promise<void>) {
    this.handlers.push(handler);
  }

  async add(
    _name: string,
    data: T,
    opts?: { jobId?: string; delay?: number },
  ): Promise<{ id: string }> {
    const jobId = opts?.jobId ?? crypto.randomUUID();
    this.activeJobIds.add(jobId);

    const run = () => {
      void (async () => {
        try {
          for (const h of this.handlers) {
            await h(data);
          }
        } catch (err) {
          console.error('[in-process-queue] job error:', err);
        } finally {
          this.activeJobIds.delete(jobId);
        }
      })();
    };

    const delayMs = opts?.delay ?? 0;
    const t = setTimeout(() => {
      this.timers.delete(t);
      run();
    }, delayMs);
    this.timers.add(t);

    return { id: jobId };
  }

  async getJob(jobId: string) {
    return this.activeJobIds.has(jobId) ? { id: jobId } : null;
  }

  async close(): Promise<void> {
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
  }

  asGenerationQueue(): Queue<GenerationQueuePayload> {
    return this as unknown as Queue<GenerationQueuePayload>;
  }

  asWebhookQueue(): Queue<WebhookDeliveryJobPayload> {
    return this as unknown as Queue<WebhookDeliveryJobPayload>;
  }
}

/**
 * Local in-memory storage with genuine HMAC-signed expiring URLs served via
 * Fastify `/demo-audio/*` so browser <audio> playback works with zero MinIO.
 */
export class LocalSignedAudioStorage implements AudioStorage {
  private readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly defaultTtlSeconds = 900,
  ) {}

  async ensureBucket(): Promise<void> {}

  async uploadAudio(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }

  async getSignedAudioUrl(
    key: string,
    ttlSeconds = this.defaultTtlSeconds,
  ): Promise<{ url: string; expiresAt: string }> {
    const expiresEpoch = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = crypto
      .createHmac('sha256', this.secret)
      .update(`${key}:${expiresEpoch}`)
      .digest('hex');

    const encodedKey = encodeURIComponent(key);
    return {
      url: `${this.baseUrl}/demo-audio/${encodedKey}?expires=${expiresEpoch}&sig=${sig}`,
      expiresAt: new Date(expiresEpoch * 1000).toISOString(),
    };
  }

  registerRoute(app: FastifyInstance): void {
    app.get('/demo-audio/:key', async (req, reply) => {
      const { key } = req.params as { key: string };
      const { expires, sig } = req.query as { expires?: string; sig?: string };
      const decodedKey = decodeURIComponent(key);

      if (!expires || !sig || !/^\d+$/.test(expires)) {
        return reply.status(403).send({ error: 'Invalid signature parameters' });
      }
      if (Number(expires) < Math.floor(Date.now() / 1000)) {
        return reply.status(403).send({ error: 'Signed audio URL has expired' });
      }
      const expected = crypto
        .createHmac('sha256', this.secret)
        .update(`${decodedKey}:${expires}`)
        .digest('hex');
      if (sig !== expected) {
        return reply.status(403).send({ error: 'Signature mismatch' });
      }

      const obj = this.objects.get(decodedKey);
      if (!obj) {
        return reply.status(404).send({ error: 'Audio object not found' });
      }

      return reply.type(obj.contentType).send(obj.body);
    });
  }
}
