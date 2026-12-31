const TOLERANCE_SEC = 300;

/**
 * Verifies a `Paddle-Signature: ts=...;h1=...` header against the raw body.
 * https://developer.paddle.com/webhooks/about/signature-verification
 */
export async function verifyPaddleSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = new Map<string, string[]>();
  for (const pair of header.split(';')) {
    const [k, v] = pair.split('=');
    if (!k || !v) continue;
    parts.set(k, [...(parts.get(k) ?? []), v]);
  }
  const ts = parts.get('ts')?.[0];
  const signatures = parts.get('h1') ?? [];
  if (!ts || signatures.length === 0 || !/^\d+$/.test(ts)) return false;
  if (Math.abs(nowSec - Number(ts)) > TOLERANCE_SEC) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}:${rawBody}`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');

  // Multiple h1 values appear during secret rotation; any match is valid.
  return signatures.some((sig) => constantTimeEqual(sig, expected));
}

/** Compares every byte regardless of where the first mismatch is (no early exit). */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signPaddlePayload(rawBody: string, secret: string, ts: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}:${rawBody}`)));
  return `ts=${ts};h1=${Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
