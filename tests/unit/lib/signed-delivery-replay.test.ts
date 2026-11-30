/**
 * PAN-5701: the replay guard for signed webhook deliveries.
 */
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { REPLAY_SCOPES, SignedReplayGuard, signedDeliveryKey, type ReplayScopeConfig } from '../../../src/lib/signed-delivery-replay.js';
import { TRIGGER_CONVERSATION_MESSAGES_PER_HOUR } from '../../../src/lib/triggers/deliver.js';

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

  it('caps keys per group, so one busy trigger cannot push out the others (PAN-5701)', async () => {
    const grouped: ReplayScopeConfig = { filename: 'g.jsonl', windowMs: 3_600_000, maxKeys: 100, maxKeysPerGroup: 2 };
    const guard = new SignedReplayGuard(grouped, file);
    await guard.confirm('quiet', NOW, 'trg_quiet');
    for (const key of ['b1', 'b2', 'b3', 'b4']) await guard.confirm(key, NOW + 1, 'trg_busy');
    expect(await guard.claim('quiet', NOW + 2)).toBe('duplicate');
    expect(await guard.claim('b1', NOW + 2)).toBe('claimed');
    expect(await guard.claim('b2', NOW + 2)).toBe('claimed');
    expect(await guard.claim('b4', NOW + 2)).toBe('duplicate');
    // The groups survive a restart, so the cap keeps applying to the busy trigger only.
    const restarted = new SignedReplayGuard(grouped, file);
    await restarted.confirm('b5', NOW + 3, 'trg_busy');
    expect(await restarted.claim('quiet', NOW + 4)).toBe('duplicate');
    expect(await restarted.claim('b3', NOW + 4)).toBe('claimed');
    expect(await restarted.claim('b5', NOW + 4)).toBe('duplicate');
  });

  it('keeps the per-trigger cap after a compaction and a restart (PAN-5701)', async () => {
    const grouped: ReplayScopeConfig = { filename: 'g.jsonl', windowMs: 3_600_000, maxKeys: 100, maxKeysPerGroup: 2 };
    const guard = new SignedReplayGuard(grouped, file);
    await guard.confirm('b1', NOW, 'trg_busy');
    await guard.confirm('b2', NOW + 1, 'trg_busy');
    // Re-confirming one ungrouped key 1,100 times forces a compaction, which must keep the groups.
    for (let i = 0; i < 1_100; i++) await guard.confirm('other', NOW + 2 + i);
    expect((await lines()).length).toBeLessThan(1_100);
    const restarted = new SignedReplayGuard(grouped, file);
    await restarted.confirm('b3', NOW + 2_000, 'trg_busy');
    expect(await restarted.claim('b1', NOW + 2_001)).toBe('claimed');
    expect(await restarted.claim('b2', NOW + 2_001)).toBe('duplicate');
  }, 60_000);

  it('sizes the per-trigger cap for a conversation trigger at its rate limit for the whole window', () => {
    const { maxKeys, maxKeysPerGroup, windowMs } = REPLAY_SCOPES.triggers;
    expect(maxKeysPerGroup).toBeGreaterThanOrEqual(TRIGGER_CONVERSATION_MESSAGES_PER_HOUR * (windowMs / 3_600_000));
    expect(maxKeys).toBeGreaterThan(maxKeysPerGroup);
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
