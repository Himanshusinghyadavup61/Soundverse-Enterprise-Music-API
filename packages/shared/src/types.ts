import type { LicenseLevel, PlanId } from './plans.js';

export type KeyMode = 'live' | 'test';
export type ApiKeyScope =
  | 'generations:write'
  | 'generations:read'
  | 'usage:read'
  | 'webhooks:write'
  | 'webhooks:read';

export const ALL_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  'generations:write',
  'generations:read',
  'usage:read',
  'webhooks:write',
  'webhooks:read',
] as const;

export type TeamRole = 'owner' | 'developer' | 'viewer';

export type GenerationStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface GenerationOutput {
  audio_url: string;
  expires_at: string;
  duration_sec: number;
  format: 'mp3' | 'wav';
}

export interface GenerationError {
  code: string;
  message: string;
}

export interface GenerationJobDTO {
  id: string;
  status: GenerationStatus;
  mode: KeyMode;
  prompt: string;
  duration_sec: number;
  license: LicenseLevel;
  instrumental: boolean;
  credits_charged: number;
  model: string | null;
  metadata: Record<string, unknown>;
  output?: GenerationOutput;
  error?: GenerationError;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface UsageSummaryDTO {
  account_id: string;
  plan: PlanId;
  period_start: string;
  period_end: string;
  monthly_allowance: number;
  credits_used: number;
  credits_remaining: number;
  overage_credits: number;
  beyond_allowance: 'none' | 'hard_stop' | 'overage';
  parallel_limit: number;
  active_generations: number;
  rate_limits: {
    requests_per_hour: number;
    requests_per_day: number;
    hour_remaining: number;
    day_remaining: number;
  };
}

export type WebhookEventType = 'generation.succeeded' | 'generation.failed' | 'generation.canceled';
