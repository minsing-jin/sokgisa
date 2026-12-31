import { DurableObject } from 'cloudflare:workers';
import { PLANS, type PaidPlanId, type PlanId } from './plans';

export interface QuotaStatus {
  plan: PlanId;
  remainingSec: number;
  periodEndsAt: number | null;
  trialUsed: boolean;
}

/** Meter granularity: usage is persisted at least this often during a live session. */
const METER_FLUSH_MS = 15_000;
/** Unused allowance survives this long past the billing period, covering slow renewal webhooks. */
const RENEWAL_GRACE_MS = 3 * 24 * 3600 * 1000;
const LLM_CALLS_PER_MINUTE = 60;

/** The only upstream options a client may set; anything else could add billable add-ons. */
const RELAY_PARAMS = ['sample_rate', 'format_turns', 'min_turn_silence', 'max_turn_silence', 'keyterms_prompt'];
const RELAY_MODEL = 'assemblyai-stt-3-7-realtime-agent';

/**
 * One Durable Object per account. Holds the quota ledger and relays managed STT
 * sessions so the server-side AssemblyAI key never reaches the browser and the
 * billed WebSocket time is the time that gets metered.
 */
export class AccountDO extends DurableObject<Env> {
  private llmWindowStart = 0;
  private llmCalls = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS account (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          plan TEXT NOT NULL,
          period_quota_sec INTEGER NOT NULL,
          period_used_sec INTEGER NOT NULL,
          topup_sec INTEGER NOT NULL,
          period_ends_at INTEGER,
          trial_used INTEGER NOT NULL,
          paddle_subscription_id TEXT
        );
        CREATE TABLE IF NOT EXISTS paddle_events (
          event_id TEXT PRIMARY KEY,
          received_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at INTEGER NOT NULL,
          seconds INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO account VALUES (1, 'trial', 0, 0, 0, NULL, 0, NULL);
      `);
    });
  }

  private row() {
    return this.ctx.storage.sql
      .exec<{
        plan: PlanId;
        period_quota_sec: number;
        period_used_sec: number;
        topup_sec: number;
        period_ends_at: number | null;
        trial_used: number;
      }>('SELECT plan, period_quota_sec, period_used_sec, topup_sec, period_ends_at, trial_used FROM account WHERE id = 1')
      .one();
  }

  private periodLeft(r: { period_quota_sec: number; period_used_sec: number; period_ends_at: number | null }): number {
    if (r.period_ends_at !== null && Date.now() > r.period_ends_at + RENEWAL_GRACE_MS) return 0;
    return Math.max(0, r.period_quota_sec - r.period_used_sec);
  }

  private remaining(): number {
    const r = this.row();
    return this.periodLeft(r) + r.topup_sec;
  }

  /** One-time free trial. Only the server calls this, after the per-IP gate. */
  async grantTrial(): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE account SET period_quota_sec = ? WHERE id = 1 AND plan = 'trial' AND trial_used = 0`,
      PLANS.trial.quotaSec,
    );
  }

  /** Keeps a leaked or scripted account from using the server LLM key without bound. */
  async allowLlmCall(): Promise<boolean> {
    const now = Date.now();
    if (now - this.llmWindowStart >= 60_000) {
      this.llmWindowStart = now;
      this.llmCalls = 0;
    }
    this.llmCalls += 1;
    return this.llmCalls <= LLM_CALLS_PER_MINUTE;
  }

  async status(): Promise<QuotaStatus> {
    const r = this.row();
    return {
      plan: r.plan,
      remainingSec: this.periodLeft(r) + r.topup_sec,
      periodEndsAt: r.period_ends_at,
      trialUsed: r.trial_used === 1,
    };
  }

  /** Consumes seconds from the period allowance first, then from top-ups. Returns seconds actually charged. */
  private charge(seconds: number, startedAt: number): number {
    if (seconds <= 0) return 0;
    const r = this.row();
    const fromPeriod = Math.min(seconds, this.periodLeft(r));
    const fromTopup = Math.min(seconds - fromPeriod, r.topup_sec);
    this.ctx.storage.sql.exec(
      `UPDATE account SET period_used_sec = period_used_sec + ?, topup_sec = topup_sec - ?,
         trial_used = CASE WHEN plan = 'trial' THEN 1 ELSE trial_used END WHERE id = 1`,
      fromPeriod,
      fromTopup,
    );
    this.ctx.storage.sql.exec('INSERT INTO usage (started_at, seconds) VALUES (?, ?)', startedAt, fromPeriod + fromTopup);
    return fromPeriod + fromTopup;
  }

  /**
   * Applies a verified Paddle payment exactly once.
   * Subscriptions reset the period allowance; top-ups add rollover seconds.
   */
  async applyPayment(params: {
    eventId: string;
    plan: PaidPlanId;
    subscriptionId: string | null;
    periodEndsAt: number | null;
    quantity: number;
  }): Promise<{ applied: boolean }> {
    const seen = this.ctx.storage.sql
      .exec('SELECT 1 FROM paddle_events WHERE event_id = ?', params.eventId)
      .toArray();
    if (seen.length > 0) return { applied: false };
    this.ctx.storage.sql.exec('INSERT INTO paddle_events VALUES (?, ?)', params.eventId, Date.now());
    if (params.plan === 'topup') {
      this.ctx.storage.sql.exec('UPDATE account SET topup_sec = topup_sec + ? WHERE id = 1', PLANS.topup.quotaSec * params.quantity);
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE account SET plan = ?, period_quota_sec = ?, period_used_sec = 0,
           period_ends_at = ?, paddle_subscription_id = ? WHERE id = 1`,
        params.plan,
        PLANS[params.plan].quotaSec,
        params.periodEndsAt,
        params.subscriptionId,
      );
    }
    return { applied: true };
  }

  /** Subscription ended: keep unused top-ups, drop the recurring allowance. */
  async cancelSubscription(eventId: string, subscriptionId: string | null): Promise<{ applied: boolean }> {
    const seen = this.ctx.storage.sql.exec('SELECT 1 FROM paddle_events WHERE event_id = ?', eventId).toArray();
    if (seen.length > 0) return { applied: false };
    this.ctx.storage.sql.exec('INSERT INTO paddle_events VALUES (?, ?)', eventId, Date.now());
    // A plan change cancels the old subscription; that must not wipe the new one
    const updated = this.ctx.storage.sql.exec(
      `UPDATE account SET plan = 'trial', period_quota_sec = 0, period_used_sec = 0, trial_used = 1,
         period_ends_at = NULL, paddle_subscription_id = NULL WHERE id = 1 AND paddle_subscription_id = ?`,
      subscriptionId,
    );
    return { applied: updated.rowsWritten > 0 };
  }

  /**
   * Browser ⇄ DO ⇄ AssemblyAI relay. The DO opens the upstream socket with the
   * server key, forwards frames both ways, meters wall-clock socket time, and
   * closes both sides when quota runs out.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }
    const quota = await this.status();
    if (quota.remainingSec <= 0) {
      return Response.json({ error: 'quota_exhausted' }, { status: 402 });
    }
    const apiKey = this.env.ASSEMBLYAI_API_KEY;
    if (!apiKey) return Response.json({ error: 'managed_stt_unavailable' }, { status: 503 });

    const incoming = new URL(request.url);
    const upstreamUrl = new URL('https://streaming.assemblyai.com/v3/ws');
    for (const k of RELAY_PARAMS) {
      const v = incoming.searchParams.get(k);
      if (v !== null) upstreamUrl.searchParams.set(k, v);
    }
    upstreamUrl.searchParams.set('speech_model', RELAY_MODEL);
    upstreamUrl.searchParams.set('speaker_labels', 'true');
    const upstreamRes = await fetch(upstreamUrl.toString(), {
      headers: { Upgrade: 'websocket', Authorization: apiKey },
    });
    const upstream = upstreamRes.webSocket;
    if (!upstream) {
      return Response.json({ error: 'upstream_rejected', status: upstreamRes.status }, { status: 502 });
    }
    upstream.binaryType = 'arraybuffer';
    upstream.accept();

    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = 'arraybuffer';
    server.accept();

    const startedAt = Date.now();
    let lastFlush = startedAt;
    let closed = false;

    const flush = (): boolean => {
      const now = Date.now();
      const seconds = Math.round((now - lastFlush) / 1000);
      if (seconds <= 0) return true;
      this.charge(seconds, lastFlush);
      lastFlush += seconds * 1000;
      return this.remaining() > 0;
    };

    // Metering runs on a clock, not on audio frames: AssemblyAI bills an open socket even when silent
    const meter = setInterval(() => {
      if (flush()) return;
      server.send(JSON.stringify({ type: 'QuotaExhausted' }));
      shutdown(4002, 'quota_exhausted');
    }, METER_FLUSH_MS);

    const shutdown = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      clearInterval(meter);
      flush();
      try {
        upstream.send(JSON.stringify({ type: 'Terminate' }));
      } catch {
        // upstream already gone
      }
      try {
        upstream.close(1000, 'client done');
      } catch {
        // already closed
      }
      try {
        server.close(code, reason);
      } catch {
        // already closed
      }
    };

    server.addEventListener('message', (ev) => {
      if (closed) return;
      upstream.send(ev.data as ArrayBuffer | string);
    });
    upstream.addEventListener('message', (ev) => {
      if (!closed) server.send(ev.data as ArrayBuffer | string);
    });
    server.addEventListener('close', () => shutdown(1000, 'client closed'));
    upstream.addEventListener('close', () => shutdown(1011, 'upstream closed'));
    server.addEventListener('error', () => shutdown(1011, 'client error'));
    upstream.addEventListener('error', () => shutdown(1011, 'upstream error'));

    return new Response(null, { status: 101, webSocket: client });
  }
}
