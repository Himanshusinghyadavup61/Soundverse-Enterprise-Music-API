export type PlanId = 'sandbox' | 'starter' | 'growth';
export type LicenseLevel = 'royalty_free' | 'sync' | 'full_ownership';
export type BeyondAllowancePolicy = 'none' | 'hard_stop' | 'overage';

export interface PlanDefinition {
  id: PlanId;
  name: string;
  monthlyAllowanceCredits: number;
  parallelLimit: number;
  requestsPerHour: number;
  requestsPerDay: number;
  licensesAvailable: readonly LicenseLevel[];
  beyondAllowance: BeyondAllowancePolicy;
  liveKeysAllowed: boolean;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  sandbox: {
    id: 'sandbox',
    name: 'Sandbox',
    monthlyAllowanceCredits: 0,
    parallelLimit: 1,
    requestsPerHour: 60,
    requestsPerDay: 500,
    licensesAvailable: ['royalty_free'],
    beyondAllowance: 'none',
    liveKeysAllowed: false,
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    monthlyAllowanceCredits: 200,
    parallelLimit: 3,
    requestsPerHour: 300,
    requestsPerDay: 3000,
    licensesAvailable: ['royalty_free', 'sync'],
    beyondAllowance: 'hard_stop',
    liveKeysAllowed: true,
  },
  growth: {
    id: 'growth',
    name: 'Growth',
    monthlyAllowanceCredits: 2000,
    parallelLimit: 10,
    requestsPerHour: 2000,
    requestsPerDay: 30000,
    licensesAvailable: ['royalty_free', 'sync', 'full_ownership'],
    beyondAllowance: 'overage',
    liveKeysAllowed: true,
  },
};

export const LICENSE_CREDIT_COST: Record<LicenseLevel, number> = {
  royalty_free: 1,
  sync: 6,
  full_ownership: 14,
};

export const MAX_GENERATION_DURATION_SEC = 300;
export const DEFAULT_GENERATION_DURATION_SEC = 30;
export const BILLING_UNIT_SECONDS = 60;

/**
 * Computes credit cost for a generation request.
 * One generation covers up to 60 seconds; longer generations cost the same
 * again for each started 60 seconds. Test keys never consume allowance.
 */
export function calculateCreditCost(
  license: LicenseLevel,
  durationSec: number,
  keyMode: 'live' | 'test',
): number {
  if (keyMode === 'test') {
    return 0;
  }
  const units = Math.ceil(durationSec / BILLING_UNIT_SECONDS);
  return units * LICENSE_CREDIT_COST[license];
}

export function isPlanId(value: string): value is PlanId {
  return value === 'sandbox' || value === 'starter' || value === 'growth';
}

export function isLicenseLevel(value: string): value is LicenseLevel {
  return value === 'royalty_free' || value === 'sync' || value === 'full_ownership';
}
