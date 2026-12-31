import { describe, expect, it } from 'vitest';
import { signPaddlePayload, verifyPaddleSignature } from './paddle';

const SECRET = 'pdl_ntfset_test_secret';
const BODY = '{"event_id":"evt_1","event_type":"transaction.completed"}';

describe('Paddle webhook signature', () => {
  it('accepts a valid signature within the replay window', async () => {
    const ts = 1_800_000_000;
    const header = await signPaddlePayload(BODY, SECRET, ts);
    expect(await verifyPaddleSignature(BODY, header, SECRET, ts + 10)).toBe(true);
  });

  it('rejects a tampered body, wrong secret, stale timestamp, or malformed header', async () => {
    const ts = 1_800_000_000;
    const header = await signPaddlePayload(BODY, SECRET, ts);
    expect(await verifyPaddleSignature(BODY.replace('evt_1', 'evt_2'), header, SECRET, ts)).toBe(false);
    expect(await verifyPaddleSignature(BODY, header, 'other', ts)).toBe(false);
    expect(await verifyPaddleSignature(BODY, header, SECRET, ts + 3600)).toBe(false);
    expect(await verifyPaddleSignature(BODY, 'garbage', SECRET, ts)).toBe(false);
    expect(await verifyPaddleSignature(BODY, null, SECRET, ts)).toBe(false);
  });

  it('accepts any matching h1 during secret rotation', async () => {
    const ts = 1_800_000_000;
    const good = (await signPaddlePayload(BODY, SECRET, ts)).split(';h1=')[1];
    const header = `ts=${ts};h1=${'0'.repeat(64)};h1=${good}`;
    expect(await verifyPaddleSignature(BODY, header, SECRET, ts)).toBe(true);
  });
});
