import { DurableObject } from 'cloudflare:workers';
import { AccountDO } from './account';
import { verifyPaddleSignature } from './paddle';
import { PLANS, isPaidPlanId, type PaidPlanId } from './plans';

export { AccountDO };

/** Request limits for the server-key LLM proxy. */
const LLM_MAX_BODY_CHARS = 200_000;
const LLM_MAX_TOKENS = 4_000;

/** Max free-trial accounts per IP per window. */
const TRIALS_PER_IP = 2;
const TRIAL_WINDOW_MS = 30 * 24 * 3600 * 1000;

/** Per-IP gate so trial quota can't be farmed by creating accounts in a loop. */
export class TrialGate extends DurableObject<Env> {
  async claim(): Promise<boolean> {
    const now = Date.now();
    const recent = ((await this.ctx.storage.get<number[]>('claims')) ?? []).filter((t) => now - t < TRIAL_WINDOW_MS);
    if (recent.length >= TRIALS_PER_IP) return false;
    recent.push(now);
    await this.ctx.storage.put('claims', recent);
    return true;
  }
}

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function accountFrom(request: Request, url: URL): string | null {
  const bearer = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  const id = bearer || url.searchParams.get('account') || '';
  return ACCOUNT_ID.test(id) ? id : null;
}

function priceToPlan(env: Env, priceId: string): PaidPlanId | null {
  const map: Record<string, PaidPlanId> = {};
  if (env.PADDLE_PRICE_STARTER) map[env.PADDLE_PRICE_STARTER] = 'starter';
  if (env.PADDLE_PRICE_PRO) map[env.PADDLE_PRICE_PRO] = 'pro';
  if (env.PADDLE_PRICE_STUDIO) map[env.PADDLE_PRICE_STUDIO] = 'studio';
  if (env.PADDLE_PRICE_TOPUP) map[env.PADDLE_PRICE_TOPUP] = 'topup';
  return map[priceId] ?? null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

interface PaddleEvent {
  event_id?: string;
  event_type?: string;
  data?: {
    id?: string;
    subscription_id?: string | null;
    custom_data?: { account_id?: string } | null;
    billing_period?: { ends_at?: string } | null;
    items?: Array<{ price?: { id?: string }; price_id?: string; quantity?: number }>;
  };
}

async function handlePaddleWebhook(request: Request, env: Env): Promise<Response> {
  const raw = await request.text();
  const ok = await verifyPaddleSignature(raw, request.headers.get('Paddle-Signature'), env.PADDLE_WEBHOOK_SECRET ?? '');
  if (!ok) return Response.json({ error: 'invalid_signature' }, { status: 401 });

  const event = JSON.parse(raw) as PaddleEvent;
  const accountId = event.data?.custom_data?.account_id;
  if (!event.event_id || !accountId || !ACCOUNT_ID.test(accountId)) {
    // Acknowledge so Paddle stops retrying events that aren't ours
    return Response.json({ ignored: true });
  }
  const stub = env.ACCOUNT.getByName(accountId);

  if (event.event_type === 'transaction.completed') {
    // Plan comes from the price actually paid, never from client-supplied custom data
    const plans = (event.data?.items ?? [])
      .map((i) => priceToPlan(env, i.price?.id ?? i.price_id ?? ''))
      .filter((p): p is PaidPlanId => p !== null);
    const plan = plans.find((p) => p !== 'topup') ?? plans[0];
    if (!plan || !isPaidPlanId(plan)) return Response.json({ ignored: true, reason: 'unknown_price' });
    const endsAt = event.data?.billing_period?.ends_at ? Date.parse(event.data.billing_period.ends_at) : null;
    const res = await stub.applyPayment({
      eventId: event.event_id,
      plan,
      subscriptionId: event.data?.subscription_id ?? null,
      periodEndsAt: Number.isFinite(endsAt) ? endsAt : null,
      quantity: Math.max(1, Math.floor(event.data?.items?.[0]?.quantity ?? 1)),
    });
    console.log(JSON.stringify({ msg: 'paddle_payment', plan, applied: res.applied }));
    return Response.json(res);
  }
  if (event.event_type === 'subscription.canceled') {
    return Response.json(await stub.cancelSubscription(event.event_id, event.data?.id ?? null));
  }
  return Response.json({ ignored: true });
}

async function handleLlmProxy(request: Request, env: Env, accountId: string): Promise<Response> {
  const account = env.ACCOUNT.getByName(accountId);
  if ((await account.status()).remainingSec <= 0) return Response.json({ error: 'quota_exhausted' }, { status: 402 });
  if (!(await account.allowLlmCall())) return Response.json({ error: 'rate_limited' }, { status: 429 });
  if (!env.MYPROXY_API_KEY) return Response.json({ error: 'llm_unavailable' }, { status: 503 });

  const raw = await request.text();
  if (raw.length > LLM_MAX_BODY_CHARS) return Response.json({ error: 'request_too_large' }, { status: 413 });
  const input = JSON.parse(raw) as { messages?: unknown; temperature?: number; max_tokens?: number };
  // Forward only these fields: the gateway rejects OpenRouter extras, and the server picks the model
  const body = {
    model: env.MYPROXY_LLM_MODEL || 'claude-sonnet-4.5',
    messages: input.messages,
    temperature: input.temperature,
    max_tokens: Math.min(input.max_tokens ?? LLM_MAX_TOKENS, LLM_MAX_TOKENS),
  };
  const upstream = await fetch(`${env.MYPROXY_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.MYPROXY_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json' },
  });
}

/** BYOK only: mints a short-lived AssemblyAI token from the user's own key. */
async function handleByokToken(request: Request): Promise<Response> {
  const key = request.headers.get('x-assemblyai-key')?.trim();
  if (!key) return Response.json({ error: 'byok_key_required' }, { status: 401 });
  const upstream = await fetch('https://streaming.assemblyai.com/v3/token?expires_in_seconds=60', {
    headers: { Authorization: key },
  });
  return new Response(upstream.body, { status: upstream.status, headers: { 'Content-Type': 'application/json' } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case '/api/health':
          return Response.json({
            hasAssemblyAi: false,
            hasOpenAi: false,
            hasOpenRouter: false,
            hasMyProxy: Boolean(env.MYPROXY_API_KEY),
            hasManagedStt: Boolean(env.ASSEMBLYAI_API_KEY),
          });
        case '/api/config':
          return Response.json({
            plans: Object.values(PLANS),
            paddle: {
              environment: env.PADDLE_ENV,
              clientToken: env.PADDLE_CLIENT_TOKEN || null,
              prices: {
                starter: env.PADDLE_PRICE_STARTER || null,
                pro: env.PADDLE_PRICE_PRO || null,
                studio: env.PADDLE_PRICE_STUDIO || null,
                topup: env.PADDLE_PRICE_TOPUP || null,
              },
            },
            sponsorUrl: env.SPONSOR_URL || null,
            portalUrl: env.PADDLE_PORTAL_URL || null,
          });
        case '/api/account': {
          if (request.method !== 'POST') break;
          const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
          const id = crypto.randomUUID();
          const account = env.ACCOUNT.getByName(id);
          // Past the per-IP trial limit the account still exists (so it can buy), just with no free minutes
          if (await env.TRIAL_GATE.getByName(await sha256Hex(`trial:${ip}`)).claim()) await account.grantTrial();
          return Response.json({ accountId: id, quota: await account.status() });
        }
        case '/api/quota': {
          const id = accountFrom(request, url);
          if (!id) return Response.json({ error: 'account_required' }, { status: 401 });
          return Response.json(await env.ACCOUNT.getByName(id).status());
        }
        case '/api/stt/managed': {
          const id = accountFrom(request, url);
          if (!id) return Response.json({ error: 'account_required' }, { status: 401 });
          return env.ACCOUNT.getByName(id).fetch(request);
        }
        case '/api/stt/assemblyai-token':
          if (request.method !== 'POST') break;
          return handleByokToken(request);
        case '/api/llm/chat': {
          if (request.method !== 'POST') break;
          const id = accountFrom(request, url);
          if (!id) return Response.json({ error: 'account_required' }, { status: 401 });
          return handleLlmProxy(request, env, id);
        }
        case '/api/paddle/webhook':
          if (request.method !== 'POST') break;
          return handlePaddleWebhook(request, env);
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (err) {
      console.error(JSON.stringify({ msg: 'unhandled', path: url.pathname, error: String(err) }));
      return Response.json({ error: 'internal_error' }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
