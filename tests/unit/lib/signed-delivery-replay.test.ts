/**
 * PAN-5701: the replay guard for signed webhook deliveries.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { REPLAY_MAX_KEYS, REPLAY_WINDOW_MS, SignedReplayGuard, signedDeliveryKey } from '../../../src/lib/signed-delivery-replay.js';

const NOW = Date.UTC(2026, 10, 30, 12);
let home = '';
const file = () => join(home, 'webhook-replays.json');

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'pan-5701-replay-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe('signedDeliveryKey', () => {
  it('depends on the scope and the body only', () => {
    expect(signedDeliveryKey('a', 'body')).toBe(signedDeliveryKey('a', Buffer.from('body')));
    expect(signedDeliveryKey('a', 'body')).not.toBe(signedDeliveryKey('b', 'body'));
    expect(signedDeliveryKey('a', 'body')).not.toBe(signedDeliveryKey('a', 'body2'));
  });
});

describe('SignedReplayGuard (PAN-5701)', () => {
  it('refuses a confirmed key, and keeps it across a restart in a 0600 file', async () => {
    const guard = new SignedReplayGuard(file);
    expect(await guard.claim('k', NOW)).toBe(true);
    await guard.confirm('k', NOW);
    expect(await guard.claim('k', NOW + 1)).toBe(false);
    expect(await new SignedReplayGuard(file).claim('k', NOW + 2)).toBe(false);
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  });

  it('lets only one of two concurrent claims through', async () => {
    const guard = new SignedReplayGuard(file);
    expect(await Promise.all([guard.claim('k', NOW), guard.claim('k', NOW)])).toEqual([true, false]);
  });

  it('frees a released claim and a forgotten key', async () => {
    const guard = new SignedReplayGuard(file);
    await guard.claim('k', NOW);
    guard.release('k');
    expect(await guard.claim('k', NOW)).toBe(true);
    await guard.confirm('k', NOW);
    await guard.forget('k', NOW);
    expect(await new SignedReplayGuard(file).claim('k', NOW)).toBe(true);
  });

  it('accepts a key again after the window', async () => {
    const guard = new SignedReplayGuard(file);
    await guard.claim('k', NOW);
    await guard.confirm('k', NOW);
    expect(await guard.claim('k', NOW + REPLAY_WINDOW_MS)).toBe(true);
  });

  it(`keeps at most ${REPLAY_MAX_KEYS} keys, dropping the oldest`, async () => {
    const guard = new SignedReplayGuard(file);
    for (let i = 0; i <= REPLAY_MAX_KEYS; i++) await guard.confirm(`k${i}`, NOW + i);
    const stored = JSON.parse(await readFile(file(), 'utf8')) as { accepted: Array<{ key: string }> };
    expect(stored.accepted).toHaveLength(REPLAY_MAX_KEYS);
    expect(stored.accepted[0]?.key).toBe('k1');
  }, 60_000);
});
