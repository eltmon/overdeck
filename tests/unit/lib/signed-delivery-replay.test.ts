/**
 * PAN-5701: the replay guard for signed webhook deliveries.
 */
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { REPLAY_SCOPES, SignedReplayGuard, signedDeliveryKey, type ReplayScopeConfig } from '../../../src/lib/signed-delivery-replay.js';

const NOW = Date.UTC(2026, 10, 30, 12);
const SMALL: ReplayScopeConfig = { filename: 'replays.jsonl', windowMs: 60_000, maxKeys: 3 };
let home = '';
const file = () => join(home, 'replays.jsonl');
const lines = async () => (await readFile(file(), 'utf8')).split('\n').filter(Boolean);

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'pan-5701-replay-')); });
afterEach(async () => {
  await chmod(file(), 0o600).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
});

describe('signedDeliveryKey', () => {
  it('depends on the scope and the body only', () => {
    expect(signedDeliveryKey('a', 'body')).toBe(signedDeliveryKey('a', Buffer.from('body')));
    expect(signedDeliveryKey('a', 'body')).not.toBe(signedDeliveryKey('b', 'body'));
    expect(signedDeliveryKey('a', 'body')).not.toBe(signedDeliveryKey('a', 'body2'));
  });
});

describe('SignedReplayGuard (PAN-5701)', () => {
  it('answers duplicate for a confirmed key and keeps it across a restart, in a 0600 file', async () => {
    const guard = new SignedReplayGuard(SMALL, file);
    expect(await guard.claim('k', NOW)).toBe('claimed');
    await guard.confirm('k', NOW);
    expect(await guard.claim('k', NOW + 1)).toBe('duplicate');
    expect(await new SignedReplayGuard(SMALL, file).claim('k', NOW + 2)).toBe('duplicate');
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  });

  it('answers in-flight to a second copy until the first is confirmed or released', async () => {
    const guard = new SignedReplayGuard(SMALL, file);
    expect(await Promise.all([guard.claim('k', NOW), guard.claim('k', NOW)])).toEqual(['claimed', 'in-flight']);
    guard.release('k');
    expect(await guard.claim('k', NOW)).toBe('claimed');
  });

  it('forgets an unconfirmed claim on restart, so a redelivery runs', async () => {
    await new SignedReplayGuard(SMALL, file).claim('k', NOW);
    expect(await new SignedReplayGuard(SMALL, file).claim('k', NOW)).toBe('claimed');
  });

  it('accepts a key again after the window, and drops the oldest past the cap', async () => {
    const guard = new SignedReplayGuard(SMALL, file);
    await guard.confirm('old', NOW);
    expect(await guard.claim('old', NOW + SMALL.windowMs)).toBe('claimed');
    const capped = new SignedReplayGuard(SMALL, join(home, 'capped.jsonl'));
    for (const key of ['a', 'b', 'c', 'd']) await capped.confirm(key, NOW);
    expect(await capped.claim('a', NOW)).toBe('claimed');
    expect(await capped.claim('d', NOW)).toBe('duplicate');
  });

  it('appends one line per accepted delivery and compacts the file once it doubles', async () => {
    const guard = new SignedReplayGuard({ ...SMALL, maxKeys: 10_000, windowMs: 3_600_000 }, file);
    await guard.confirm('a', NOW);
    await guard.confirm('b', NOW + 1);
    expect(await lines()).toEqual([JSON.stringify({ k: 'a', at: NOW }), JSON.stringify({ k: 'b', at: NOW + 1 })]);
    // Re-confirming the same key 1,100 times leaves one live key; the file is compacted, not grown.
    for (let i = 0; i < 1_100; i++) await guard.confirm('a', NOW + 2 + i);
    expect((await lines()).length).toBeLessThan(1_100);
    expect(await new SignedReplayGuard(SMALL, file).claim('b', NOW + 2)).toBe('duplicate');
  }, 60_000);

  it('skips a corrupt line, as after a crash mid-append', async () => {
    await writeFile(file(), `${JSON.stringify({ k: 'a', at: NOW })}\n{"k":"b","a\n`, { mode: 0o600 });
    const guard = new SignedReplayGuard(SMALL, file);
    expect(await guard.claim('a', NOW)).toBe('duplicate');
    expect(await guard.claim('b', NOW)).toBe('claimed');
  });

  it('keeps keys in memory only, and never overwrites the file, when it cannot be read', async () => {
    if (process.getuid?.() === 0) return; // root reads a 000 file
    const original = `${JSON.stringify({ k: 'a', at: NOW })}\n`;
    await writeFile(file(), original, { mode: 0o600 });
    await chmod(file(), 0o000);
    const warnings: string[] = [];
    const guard = new SignedReplayGuard(SMALL, file, (line) => warnings.push(line));
    expect(await guard.claim('b', NOW)).toBe('claimed');
    await guard.confirm('b', NOW);
    expect(await guard.claim('b', NOW)).toBe('duplicate');
    expect(warnings).toHaveLength(1);
    // Even once the file is readable again, this guard writes nothing to it.
    await chmod(file(), 0o600);
    await guard.confirm('c', NOW);
    expect(await readFile(file(), 'utf8')).toBe(original);
  });

  it('gives triggers and the GitHub webhook route separate files', () => {
    expect(REPLAY_SCOPES.triggers.filename).not.toBe(REPLAY_SCOPES.githubWebhook.filename);
  });
});
