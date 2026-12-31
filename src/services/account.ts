import type { Plan, PlanId } from '../../worker/plans';

export type { Plan, PlanId };

const ACCOUNT_KEY = 'sokgisa:account:v1';

export interface QuotaStatus {
  plan: PlanId;
  remainingSec: number;
  periodEndsAt: number | null;
  trialUsed: boolean;
}

export interface BillingConfig {
  plans: Plan[];
  paddle: {
    environment: 'sandbox' | 'production';
    clientToken: string | null;
    prices: Record<'starter' | 'pro' | 'studio' | 'topup', string | null>;
  };
  sponsorUrl: string | null;
  portalUrl: string | null;
}

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function getStoredAccountId(): string | null {
  try {
    return window.localStorage.getItem(ACCOUNT_KEY);
  } catch {
    return null;
  }
}

/** Moves a purchased quota to this browser. Returns false for a malformed key. */
export function restoreAccountId(key: string): boolean {
  const id = key.trim().toLowerCase();
  if (!ACCOUNT_ID.test(id)) return false;
  window.localStorage.setItem(ACCOUNT_KEY, id);
  return true;
}

/** Returns the existing account, or creates one (grants the one-time trial quota). */
export async function ensureAccount(): Promise<{ accountId: string; quota: QuotaStatus } | { error: string }> {
  const existing = getStoredAccountId();
  if (existing) {
    // Never replace a stored key on a failed lookup: it may hold purchased quota
    const quota = await fetchQuota(existing);
    return quota ? { accountId: existing, quota } : { error: 'quota_unavailable' };
  }
  const res = await fetch('/api/account', { method: 'POST' }).catch(() => null);
  if (!res?.ok) return { error: res ? `http_${res.status}` : 'offline' };
  const data = (await res.json()) as { accountId: string; quota: QuotaStatus };
  window.localStorage.setItem(ACCOUNT_KEY, data.accountId);
  return data;
}

export async function fetchQuota(accountId: string): Promise<QuotaStatus | null> {
  const res = await fetch('/api/quota', { headers: { Authorization: `Bearer ${accountId}` } }).catch(() => null);
  return res?.ok ? ((await res.json()) as QuotaStatus) : null;
}

export async function fetchBillingConfig(): Promise<BillingConfig | null> {
  const res = await fetch('/api/config').catch(() => null);
  return res?.ok ? ((await res.json()) as BillingConfig) : null;
}

export function formatQuota(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}시간 ${m}분` : `${m}분`;
}
