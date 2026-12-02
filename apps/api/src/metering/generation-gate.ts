import crypto from 'node:crypto';
import type { Pool } from 'pg';
import {
  AppError,
  PLANS,
  calculateCreditCost,
  type GenerationJobDTO,
  type KeyMode,
  type LicenseLevel,
  type PlanId,
} from '@soundverse/shared';
import type { AuthenticatedApiKey } from '../auth/api-keys.js';
import { withTransaction } from '../db/pool.js';
import { newId } from '../utils/ids.js';
import { appendLedgerEntry, getOrCreateBillingPeriod } from './ledger.js';

export interface CreateGenerationInput {
  prompt: string;
  duration_sec: number;
  license: LicenseLevel;
  instrumental: boolean;
  metadata: Record<string, unknown>;
}

export interface CreateGenerationResult {
  job: GenerationJobDTO;
  replayed: boolean;
}

function canonicalHash(input: CreateGenerationInput & { mode: KeyMode }): string {
  const normalized = JSON.stringify({
    prompt: input.prompt,
    duration_sec: input.duration_sec,
    license: input.license,
    instrumental: input.instrumental,
    metadata: sortObjectKeys(input.metadata),
    mode: input.mode,
  });
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function sortObjectKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(sortObjectKeys);
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
      out[key] = sortObjectKeys((obj as Record<string, unknown>)[key]);
    }
    return out;
  }
  return obj;
}

/**
 * Atomically enforces:
 * 1. Idempotency-Key deduplication & payload mismatch rejection (under advisory lock)
 * 2. Plan mode check (live keys blocked on Sandbox)
 * 3. License entitlement check
 * 4. Account-wide parallel generation concurrency limit
 * 5. Monthly allowance & overage policy
 * 6. Durable job creation + append-only ledger debit
 */
export async function createGenerationJobAtomically(
  pool: Pool,
  auth: AuthenticatedApiKey,
  input: CreateGenerationInput,
  idempotencyKey?: string,
): Promise<CreateGenerationResult> {
  const reqHash = canonicalHash({ ...input, mode: auth.mode });

  return withTransaction(pool, async (client) => {
    if (idempotencyKey) {
      // Serialize concurrent retries sharing the same (account_id, idempotency_key)
      await client.query(
        `SELECT pg_advisory_xact_lock(('x' || substr(md5($1), 1, 15))::bit(60)::bigint)`,
        [`${auth.accountId}:${idempotencyKey}`],
      );

      const existingRes = await client.query<{
        request_hash: string;
        status: 'in_progress' | 'completed';
        response_status: number | null;
        response_body: GenerationJobDTO | null;
        expires_at: Date;
      }>(
        `SELECT request_hash, status, response_status, response_body, expires_at
         FROM idempotency_keys
         WHERE account_id = $1 AND idempotency_key = $2`,
        [auth.accountId, idempotencyKey],
      );

      const existing = existingRes.rows[0];
      if (existing && existing.expires_at.getTime() > Date.now()) {
        if (existing.request_hash !== reqHash) {
          throw new AppError({
            statusCode: 422,
            type: 'idempotency_error',
            code: 'idempotency_key_reused_with_different_payload',
            message:
              'This Idempotency-Key was already used with a different request payload.',
          });
        }
        if (existing.status === 'completed' && existing.response_body) {
          return {
            job: existing.response_body,
            replayed: true,
          };
        }
      } else if (existing) {
        // Expired key: clear before re-using
        await client.query(
          `DELETE FROM idempotency_keys WHERE account_id = $1 AND idempotency_key = $2`,
          [auth.accountId, idempotencyKey],
        );
      }
    }

    // Lock the account row so concurrent generation requests for the same account
    // serialize on plan, parallel count, and billing checks.
    const accountRes = await client.query<{ id: string; plan: PlanId }>(
      `SELECT id, plan FROM accounts WHERE id = $1 FOR UPDATE`,
      [auth.accountId],
    );
    const account = accountRes.rows[0];
    if (!account) {
      throw new AppError({
        statusCode: 401,
        type: 'authentication_error',
        code: 'account_not_found',
        message: 'Account not found.',
      });
    }

    const plan = PLANS[account.plan];

    if (auth.mode === 'live' && !plan.liveKeysAllowed) {
      throw new AppError({
        statusCode: 403,
        type: 'billing_error',
        code: 'live_keys_not_allowed_on_plan',
        message:
          'Sandbox plan only supports test keys. Upgrade to Starter or Growth to use live keys.',
      });
    }

    if (!plan.licensesAvailable.includes(input.license)) {
      throw new AppError({
        statusCode: 403,
        type: 'authorization_error',
        code: 'license_not_in_plan',
        message: `License '${input.license}' is not available on the '${plan.id}' plan.`,
      });
    }

    // Parallel generation limit across the entire account (queued + running)
    const activeRes = await client.query<{ active_count: string }>(
      `SELECT COUNT(*)::text AS active_count
       FROM generation_jobs
       WHERE account_id = $1 AND status IN ('queued', 'running')`,
      [auth.accountId],
    );
    const activeCount = Number(activeRes.rows[0]?.active_count ?? 0);
    if (activeCount >= plan.parallelLimit) {
      throw new AppError({
        statusCode: 429,
        type: 'rate_limit_error',
        code: 'parallel_limit_reached',
        message: `Parallel generation limit reached (${activeCount}/${plan.parallelLimit} active jobs for ${plan.name} plan).`,
      });
    }

    const period = await getOrCreateBillingPeriod(client, auth.accountId, true);
    const creditCost = calculateCreditCost(input.license, input.duration_sec, auth.mode);

    let overageDelta = 0;
    if (auth.mode === 'live') {
      const oldUsed = period.credits_used;
      const newUsed = oldUsed + creditCost;

      if (newUsed > plan.monthlyAllowanceCredits) {
        if (plan.beyondAllowance === 'hard_stop' || plan.beyondAllowance === 'none') {
          const remaining = Math.max(0, plan.monthlyAllowanceCredits - oldUsed);
          throw new AppError({
            statusCode: 402,
            type: 'billing_error',
            code: 'allowance_exceeded',
            message: `Insufficient monthly credits: need ${creditCost}, remaining ${remaining}.`,
          });
        }
        // Growth overage: charge only the incremental portion above allowance
        const prevOverage = Math.max(0, oldUsed - plan.monthlyAllowanceCredits);
        const nextOverage = Math.max(0, newUsed - plan.monthlyAllowanceCredits);
        overageDelta = nextOverage - prevOverage;
      }

      await client.query(
        `UPDATE billing_periods
         SET credits_used = credits_used + $2,
             overage_used = overage_used + $3
         WHERE id = $1`,
        [period.id, creditCost, overageDelta],
      );
    }

    const jobId = newId('gen');
    const jobRes = await client.query<{
      id: string;
      status: 'queued';
      mode: KeyMode;
      prompt: string;
      duration_sec: number;
      license: LicenseLevel;
      instrumental: boolean;
      metadata: Record<string, unknown>;
      credits_charged: number;
      model: string | null;
      created_at: Date;
      started_at: Date | null;
      completed_at: Date | null;
    }>(
      `INSERT INTO generation_jobs (
         id, account_id, api_key_id, billing_period_id, mode, status,
         prompt, duration_sec, license, instrumental, metadata,
         credits_charged, overage_charged
       )
       VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8, $9, $10::jsonb, $11, $12)
       RETURNING id, status, mode, prompt, duration_sec, license, instrumental,
                 metadata, credits_charged, model, created_at, started_at, completed_at`,
      [
        jobId,
        auth.accountId,
        auth.keyId,
        period.id,
        auth.mode,
        input.prompt,
        input.duration_sec,
        input.license,
        input.instrumental,
        JSON.stringify(input.metadata),
        creditCost,
        overageDelta,
      ],
    );
    const row = jobRes.rows[0];

    await appendLedgerEntry(client, {
      accountId: auth.accountId,
      billingPeriodId: period.id,
      apiKeyId: auth.keyId,
      generationId: jobId,
      entryType: auth.mode === 'test' ? 'test_usage' : 'debit',
      creditsDelta: creditCost,
      overageDelta,
      license: input.license,
      keyMode: auth.mode,
      description:
        auth.mode === 'test'
          ? `Test generation (${input.license}, ${input.duration_sec}s)`
          : `Generation debit (${input.license}, ${input.duration_sec}s${overageDelta > 0 ? `, ${overageDelta} overage` : ''})`,
    });

    const jobDto: GenerationJobDTO = {
      id: row.id,
      status: row.status,
      mode: row.mode,
      prompt: row.prompt,
      duration_sec: row.duration_sec,
      license: row.license,
      instrumental: row.instrumental,
      credits_charged: row.credits_charged,
      model: row.model,
      metadata: row.metadata ?? {},
      created_at: row.created_at.toISOString(),
      started_at: null,
      completed_at: null,
    };

    if (idempotencyKey) {
      await client.query(
        `INSERT INTO idempotency_keys (
           account_id, idempotency_key, request_hash, status, response_status, response_body
         )
         VALUES ($1, $2, $3, 'completed', 202, $4::jsonb)`,
        [auth.accountId, idempotencyKey, reqHash, JSON.stringify(jobDto)],
      );
    }

    return { job: jobDto, replayed: false };
  });
}
