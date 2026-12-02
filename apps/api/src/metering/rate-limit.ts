import type { Redis } from 'ioredis';
import { AppError, PLANS, type PlanId } from '@soundverse/shared';

export interface RateLimitResult {
  allowed: boolean;
  exceededWindow: 'hour' | 'day' | null;
  hourLimit: number;
  hourRemaining: number;
  hourResetUnix: number;
  dayLimit: number;
  dayRemaining: number;
  dayResetUnix: number;
}

const CONSUME_LUA = `
local hourKey = KEYS[1]
local dayKey = KEYS[2]
local hourLimit = tonumber(ARGV[1])
local dayLimit = tonumber(ARGV[2])
local hourTtl = tonumber(ARGV[3])
local dayTtl = tonumber(ARGV[4])

local hourCount = tonumber(redis.call('GET', hourKey) or '0')
local dayCount = tonumber(redis.call('GET', dayKey) or '0')

if hourCount >= hourLimit then
  return {0, 1, hourCount, dayCount}
end

if dayCount >= dayLimit then
  return {0, 2, hourCount, dayCount}
end

local newHour = redis.call('INCR', hourKey)
if newHour == 1 then
  redis.call('EXPIRE', hourKey, hourTtl)
end

local newDay = redis.call('INCR', dayKey)
if newDay == 1 then
  redis.call('EXPIRE', dayKey, dayTtl)
end

return {1, 0, newHour, newDay}
`;

function getWindowKeys(accountId: string, now = new Date()) {
  const iso = now.toISOString();
  const hourBucket = iso.slice(0, 13); // YYYY-MM-DDTHH
  const dayBucket = iso.slice(0, 10); // YYYY-MM-DD

  const nextHour = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours() + 1,
      0,
      0,
      0,
    ),
  );
  const nextDay = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
  );

  const nowSec = Math.floor(now.getTime() / 1000);
  const hourResetUnix = Math.floor(nextHour.getTime() / 1000);
  const dayResetUnix = Math.floor(nextDay.getTime() / 1000);

  return {
    hourKey: `rl:hr:${accountId}:${hourBucket}`,
    dayKey: `rl:day:${accountId}:${dayBucket}`,
    hourTtl: Math.max(1, hourResetUnix - nowSec + 5),
    dayTtl: Math.max(1, dayResetUnix - nowSec + 5),
    hourResetUnix,
    dayResetUnix,
    nowSec,
  };
}

export function formatRateLimitHeaders(res: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit-Hour': String(res.hourLimit),
    'X-RateLimit-Remaining-Hour': String(Math.max(0, res.hourRemaining)),
    'X-RateLimit-Reset-Hour': String(res.hourResetUnix),
    'X-RateLimit-Limit-Day': String(res.dayLimit),
    'X-RateLimit-Remaining-Day': String(Math.max(0, res.dayRemaining)),
    'X-RateLimit-Reset-Day': String(res.dayResetUnix),
  };

  if (!res.allowed) {
    const nowSec = Math.floor(Date.now() / 1000);
    const resetAt = res.exceededWindow === 'day' ? res.dayResetUnix : res.hourResetUnix;
    headers['Retry-After'] = String(Math.max(1, resetAt - nowSec));
  }

  return headers;
}

export async function consumeRateLimit(
  redis: Redis,
  accountId: string,
  planId: PlanId,
  now = new Date(),
): Promise<RateLimitResult> {
  const plan = PLANS[planId];
  const win = getWindowKeys(accountId, now);

  let raw: unknown;
  try {
    raw = await redis.eval(
      CONSUME_LUA,
      2,
      win.hourKey,
      win.dayKey,
      String(plan.requestsPerHour),
      String(plan.requestsPerDay),
      String(win.hourTtl),
      String(win.dayTtl),
    );
  } catch {
    throw new AppError({
      statusCode: 503,
      type: 'internal_error',
      code: 'rate_limiter_unavailable',
      message: 'Rate limit service temporarily unavailable.',
    });
  }

  const [allowedFlag, exceededCode, hourCount, dayCount] = raw as [
    number,
    number,
    number,
    number,
  ];

  const allowed = allowedFlag === 1;
  const exceededWindow = exceededCode === 1 ? 'hour' : exceededCode === 2 ? 'day' : null;

  const result: RateLimitResult = {
    allowed,
    exceededWindow,
    hourLimit: plan.requestsPerHour,
    hourRemaining: Math.max(0, plan.requestsPerHour - hourCount),
    hourResetUnix: win.hourResetUnix,
    dayLimit: plan.requestsPerDay,
    dayRemaining: Math.max(0, plan.requestsPerDay - dayCount),
    dayResetUnix: win.dayResetUnix,
  };

  if (!allowed) {
    throw new AppError({
      statusCode: 429,
      type: 'rate_limit_error',
      code: exceededWindow === 'day' ? 'daily_rate_limit_exceeded' : 'hourly_rate_limit_exceeded',
      message: `Account ${exceededWindow === 'day' ? 'daily' : 'hourly'} request limit exceeded.`,
      headers: formatRateLimitHeaders(result),
    });
  }

  return result;
}

export async function peekRateLimit(
  redis: Redis,
  accountId: string,
  planId: PlanId,
  now = new Date(),
): Promise<{ hourRemaining: number; dayRemaining: number }> {
  const plan = PLANS[planId];
  const win = getWindowKeys(accountId, now);
  try {
    const [hr, day] = await redis.mget(win.hourKey, win.dayKey);
    return {
      hourRemaining: Math.max(0, plan.requestsPerHour - Number(hr || 0)),
      dayRemaining: Math.max(0, plan.requestsPerDay - Number(day || 0)),
    };
  } catch {
    return {
      hourRemaining: plan.requestsPerHour,
      dayRemaining: plan.requestsPerDay,
    };
  }
}
