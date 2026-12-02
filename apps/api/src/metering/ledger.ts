import type { Pool, PoolClient } from 'pg';
import type { KeyMode, LicenseLevel } from '@soundverse/shared';
import { newId } from '../utils/ids.js';

export interface BillingPeriodRow {
  id: string;
  account_id: string;
  period_start: string;
  period_end: string;
  credits_used: number;
  overage_used: number;
}

export function getMonthWindowUtc(now = new Date()): { periodStart: Date; periodEnd: Date } {
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const periodEnd = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0),
  );
  return { periodStart, periodEnd };
}

export async function getOrCreateBillingPeriod(
  client: Pool | PoolClient,
  accountId: string,
  lockForUpdate = false,
  now = new Date(),
): Promise<BillingPeriodRow> {
  const { periodStart, periodEnd } = getMonthWindowUtc(now);
  await client.query(
    `INSERT INTO billing_periods (id, account_id, period_start, period_end, credits_used, overage_used)
     VALUES ($1, $2, $3, $4, 0, 0)
     ON CONFLICT (account_id, period_start) DO NOTHING`,
    [newId('bp'), accountId, periodStart.toISOString(), periodEnd.toISOString()],
  );

  const suffix = lockForUpdate ? 'FOR UPDATE' : '';
  const res = await client.query<BillingPeriodRow>(
    `SELECT id, account_id, period_start, period_end, credits_used, overage_used
     FROM billing_periods
     WHERE account_id = $1 AND period_start = $2
     ${suffix}`,
    [accountId, periodStart.toISOString()],
  );
  return res.rows[0];
}

export async function appendLedgerEntry(
  client: Pool | PoolClient,
  params: {
    accountId: string;
    billingPeriodId: string;
    apiKeyId: string | null;
    generationId: string | null;
    entryType: 'debit' | 'refund' | 'test_usage';
    creditsDelta: number;
    overageDelta: number;
    license: LicenseLevel;
    keyMode: KeyMode;
    description: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO usage_ledger (
       id, account_id, billing_period_id, api_key_id, generation_id,
       entry_type, credits_delta, overage_delta, license, key_mode, description
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      newId('led'),
      params.accountId,
      params.billingPeriodId,
      params.apiKeyId,
      params.generationId,
      params.entryType,
      params.creditsDelta,
      params.overageDelta,
      params.license,
      params.keyMode,
      params.description,
    ],
  );
}

/**
 * Refunds credits for a failed or queued-canceled generation job idempotently.
 * Safe under retries: checks if a refund entry already exists for the job.
 */
export async function refundJobCredits(
  client: PoolClient,
  jobId: string,
  reason: string,
): Promise<boolean> {
  const jobRes = await client.query<{
    id: string;
    account_id: string;
    api_key_id: string | null;
    billing_period_id: string;
    mode: KeyMode;
    license: LicenseLevel;
    credits_charged: number;
    overage_charged: number;
  }>(
    `SELECT id, account_id, api_key_id, billing_period_id, mode, license, credits_charged, overage_charged
     FROM generation_jobs
     WHERE id = $1
     FOR UPDATE`,
    [jobId],
  );
  const job = jobRes.rows[0];
  if (!job || job.mode === 'test' || job.credits_charged <= 0) {
    return false;
  }

  const existingRefund = await client.query(
    `SELECT 1 FROM usage_ledger WHERE generation_id = $1 AND entry_type = 'refund' LIMIT 1`,
    [job.id],
  );
  if ((existingRefund.rowCount ?? 0) > 0) {
    return false;
  }

  await client.query(
    `SELECT id FROM billing_periods WHERE id = $1 FOR UPDATE`,
    [job.billing_period_id],
  );

  await client.query(
    `UPDATE billing_periods
     SET credits_used = GREATEST(0, credits_used - $2),
         overage_used = GREATEST(0, overage_used - $3)
     WHERE id = $1`,
    [job.billing_period_id, job.credits_charged, job.overage_charged],
  );

  await appendLedgerEntry(client, {
    accountId: job.account_id,
    billingPeriodId: job.billing_period_id,
    apiKeyId: job.api_key_id,
    generationId: job.id,
    entryType: 'refund',
    creditsDelta: -job.credits_charged,
    overageDelta: -job.overage_charged,
    license: job.license,
    keyMode: job.mode,
    description: reason,
  });

  return true;
}

export async function getLedgerUsageBreakdowns(
  pool: Pool,
  accountId: string,
  billingPeriodId: string,
) {
  const [byKeyRes, byDayRes, totalsRes, recentRes] = await Promise.all([
    pool.query<{
      api_key_id: string | null;
      key_prefix: string | null;
      key_name: string | null;
      key_mode: KeyMode;
      net_credits: string;
      overage_credits: string;
      generation_count: string;
    }>(
      `SELECT
         l.api_key_id,
         k.prefix AS key_prefix,
         k.name AS key_name,
         l.key_mode,
         COALESCE(SUM(l.credits_delta), 0)::text AS net_credits,
         COALESCE(SUM(l.overage_delta), 0)::text AS overage_credits,
         COUNT(*) FILTER (WHERE l.entry_type IN ('debit', 'test_usage'))::text AS generation_count
       FROM usage_ledger l
       LEFT JOIN api_keys k ON k.id = l.api_key_id
       WHERE l.account_id = $1 AND l.billing_period_id = $2
       GROUP BY l.api_key_id, k.prefix, k.name, l.key_mode
       ORDER BY net_credits DESC`,
      [accountId, billingPeriodId],
    ),
    pool.query<{
      day: string;
      live_credits: string;
      overage_credits: string;
      test_generations: string;
    }>(
      `SELECT
         TO_CHAR(DATE_TRUNC('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
         COALESCE(SUM(credits_delta) FILTER (WHERE key_mode = 'live'), 0)::text AS live_credits,
         COALESCE(SUM(overage_delta) FILTER (WHERE key_mode = 'live'), 0)::text AS overage_credits,
         COUNT(*) FILTER (WHERE entry_type = 'test_usage')::text AS test_generations
       FROM usage_ledger
       WHERE account_id = $1 AND billing_period_id = $2
       GROUP BY 1
       ORDER BY 1 DESC
       LIMIT 31`,
      [accountId, billingPeriodId],
    ),
    pool.query<{
      ledger_credits: string;
      ledger_overage: string;
    }>(
      `SELECT
         COALESCE(SUM(credits_delta), 0)::text AS ledger_credits,
         COALESCE(SUM(overage_delta), 0)::text AS ledger_overage
       FROM usage_ledger
       WHERE account_id = $1 AND billing_period_id = $2`,
      [accountId, billingPeriodId],
    ),
    pool.query<{
      id: string;
      entry_type: string;
      credits_delta: number;
      overage_delta: number;
      license: string;
      key_mode: string;
      generation_id: string | null;
      api_key_id: string | null;
      description: string;
      created_at: string;
    }>(
      `SELECT id, entry_type, credits_delta, overage_delta, license, key_mode,
              generation_id, api_key_id, description, created_at
       FROM usage_ledger
       WHERE account_id = $1 AND billing_period_id = $2
       ORDER BY created_at DESC
       LIMIT 50`,
      [accountId, billingPeriodId],
    ),
  ]);

  return {
    byKey: byKeyRes.rows.map((r) => ({
      api_key_id: r.api_key_id,
      key_prefix: r.key_prefix,
      key_name: r.key_name,
      key_mode: r.key_mode,
      credits_used: Number(r.net_credits),
      overage_credits: Number(r.overage_credits),
      generation_count: Number(r.generation_count),
    })),
    byDay: byDayRes.rows.map((r) => ({
      day: r.day,
      credits_used: Number(r.live_credits),
      overage_credits: Number(r.overage_credits),
      test_generations: Number(r.test_generations),
    })),
    ledgerTotals: {
      credits_used: Number(totalsRes.rows[0]?.ledger_credits ?? 0),
      overage_used: Number(totalsRes.rows[0]?.ledger_overage ?? 0),
    },
    recentEntries: recentRes.rows,
  };
}
