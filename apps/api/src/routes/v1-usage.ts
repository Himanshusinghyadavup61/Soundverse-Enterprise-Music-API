import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { PLANS, type UsageSummaryDTO } from '@soundverse/shared';
import { authenticateBearerKey, requireScope } from '../auth/api-keys.js';
import type { AppConfig } from '../config.js';
import { getOrCreateBillingPeriod } from '../metering/ledger.js';
import { consumeRateLimit, formatRateLimitHeaders } from '../metering/rate-limit.js';

export function registerV1UsageRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; redis: Redis; config: AppConfig },
) {
  const { pool, redis, config } = deps;

  app.get('/v1/usage', async (req, reply) => {
    const auth = await authenticateBearerKey(pool, req.headers.authorization, config.apiKeyPepper);
    const rate = await consumeRateLimit(redis, auth.accountId, auth.plan);
    reply.headers(formatRateLimitHeaders(rate));

    requireScope(auth, 'usage:read');

    const plan = PLANS[auth.plan];
    const period = await getOrCreateBillingPeriod(pool, auth.accountId, false);
    const [activeRes, ledgerSumRes] = await Promise.all([
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM generation_jobs
         WHERE account_id = $1 AND status IN ('queued', 'running')`,
        [auth.accountId],
      ),
      pool.query<{ credits: string; overage: string }>(
        `SELECT COALESCE(SUM(credits_delta), 0)::text AS credits,
                COALESCE(SUM(overage_delta), 0)::text AS overage
         FROM usage_ledger
         WHERE account_id = $1 AND billing_period_id = $2`,
        [auth.accountId, period.id],
      ),
    ]);

    const creditsUsed = Number(ledgerSumRes.rows[0]?.credits ?? 0);
    const overageCredits = Number(ledgerSumRes.rows[0]?.overage ?? 0);

    const summary: UsageSummaryDTO = {
      account_id: auth.accountId,
      plan: auth.plan,
      period_start: new Date(period.period_start).toISOString(),
      period_end: new Date(period.period_end).toISOString(),
      monthly_allowance: plan.monthlyAllowanceCredits,
      credits_used: creditsUsed,
      credits_remaining: Math.max(0, plan.monthlyAllowanceCredits - creditsUsed),
      overage_credits: overageCredits,
      beyond_allowance: plan.beyondAllowance,
      parallel_limit: plan.parallelLimit,
      active_generations: Number(activeRes.rows[0]?.count ?? 0),
      rate_limits: {
        requests_per_hour: plan.requestsPerHour,
        requests_per_day: plan.requestsPerDay,
        hour_remaining: rate.hourRemaining,
        day_remaining: rate.dayRemaining,
      },
    };

    return reply.send(summary);
  });
}
