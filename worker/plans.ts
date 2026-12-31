/** Quota plans. Prices are KRW; quota is seconds of managed (server-key) STT per billing period. */
export type PlanId = 'trial' | 'starter' | 'pro' | 'studio' | 'topup';

export interface Plan {
  id: PlanId;
  name: string;
  priceKrw: number;
  quotaSec: number;
  recurring: boolean;
}

export const PLANS: Record<PlanId, Plan> = {
  trial: { id: 'trial', name: '체험', priceKrw: 0, quotaSec: 30 * 60, recurring: false },
  starter: { id: 'starter', name: 'Starter', priceKrw: 9900, quotaSec: 5 * 3600, recurring: true },
  pro: { id: 'pro', name: 'Pro', priceKrw: 19900, quotaSec: 12 * 3600, recurring: true },
  studio: { id: 'studio', name: 'Studio', priceKrw: 39900, quotaSec: 30 * 3600, recurring: true },
  topup: { id: 'topup', name: '충전팩', priceKrw: 5900, quotaSec: 3 * 3600, recurring: false },
};

export const PAID_PLAN_IDS = ['starter', 'pro', 'studio', 'topup'] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

export function isPaidPlanId(value: unknown): value is PaidPlanId {
  return typeof value === 'string' && (PAID_PLAN_IDS as readonly string[]).includes(value);
}
