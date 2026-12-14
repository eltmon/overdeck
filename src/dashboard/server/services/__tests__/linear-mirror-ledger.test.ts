/**
 * PAN-6148 WI-3: the Linear mirror ledger on a temp path — restart persistence, the key cap, the
 * 30-day retention, the corrupt-file move, file mode, and the commit rule on a failed write.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  emptyMirrorEntry,
  LINEAR_MIRROR_MAX_KEYS,
  LINEAR_MIRROR_MAX_SESSIONS,
  LINEAR_MIRROR_RETAIN_MS,
  LinearMirrorLedger,
  type MirrorEntry,
  withKey,
} from '../linear-mirror-ledger.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const DAY = 24 * 3_600_000;

describe('linear mirror ledger (PAN-6148)', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6148-mirror-'));
    path = join(dir, 'integrations', 'linear-mirror.json');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('survives a restart and writes the file 0600 in a 0700 directory', async () => {
    const first = new LinearMirrorLedger(() => path);
    const written = await first.update('sess-1', NOW, (entry) => ({
      ...withKey(entry, 'pr:https://github.com/acme/web/pull/7'),
      planHash: 'hash-1',
      lastState: 'implementing',
      lastPostAt: NOW - 5,
    }));
    expect(written).toEqual({
      sessionId: 'sess-1',
      keys: ['pr:https://github.com/acme/web/pull/7'],
      planHash: 'hash-1',
      lastState: 'implementing',
      lastPostAt: NOW - 5,
      updatedAt: NOW,
    });
    const second = new LinearMirrorLedger(() => path);
    await expect(second.get('sess-1')).resolves.toEqual(written);
    await expect(second.get('sess-missing')).resolves.toBeNull();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'integrations'))).mode & 0o777).toBe(0o700);
  });

  it('adds a key once and keeps the newest 200', () => {
    let entry: MirrorEntry = emptyMirrorEntry('sess-1', NOW);
    for (let i = 0; i <= LINEAR_MIRROR_MAX_KEYS; i += 1) entry = withKey(entry, `k${i}`);
    expect(entry.keys).toHaveLength(LINEAR_MIRROR_MAX_KEYS);
    expect(entry.keys[0]).toBe('k1');
    expect(entry.keys.at(-1)).toBe(`k${LINEAR_MIRROR_MAX_KEYS}`);
    const again = withKey(entry, 'k5');
    expect(again.keys.filter((key) => key === 'k5')).toHaveLength(1);
    expect(again.keys).toEqual(entry.keys);
  });

  it('drops entries not updated for 30 days and keeps the newest 1000 on the next write', async () => {
    const sessions: Record<string, MirrorEntry> = {};
    for (let i = 0; i < LINEAR_MIRROR_MAX_SESSIONS + 5; i += 1) {
      const sessionId = `sess-${i}`;
      sessions[sessionId] = emptyMirrorEntry(sessionId, NOW - (LINEAR_MIRROR_MAX_SESSIONS + 5 - i) * 1000);
    }
    sessions['sess-old'] = emptyMirrorEntry('sess-old', NOW - LINEAR_MIRROR_RETAIN_MS - DAY);
    await new LinearMirrorLedger(() => path).update('seed', NOW, (entry) => entry);
    await writeFile(path, JSON.stringify({ v: 1, sessions }));

    const ledger = new LinearMirrorLedger(() => path);
    await ledger.update('sess-new', NOW, (entry) => withKey(entry, 'terminal'));
    const file = JSON.parse(await readFile(path, 'utf8')) as { sessions: Record<string, unknown> };
    expect(file.sessions['sess-old']).toBeUndefined();
    expect(Object.keys(file.sessions)).toHaveLength(LINEAR_MIRROR_MAX_SESSIONS);
    expect(file.sessions['sess-new']).toBeDefined();
    expect(file.sessions['sess-0']).toBeUndefined();
    expect(file.sessions[`sess-${LINEAR_MIRROR_MAX_SESSIONS + 4}`]).toBeDefined();
  });

  it('drops a 31-day-old entry when another session is updated', async () => {
    const ledger = new LinearMirrorLedger(() => path);
    await ledger.update('sess-stale', NOW - 31 * DAY, (entry) => withKey(entry, 'terminal'));
    await ledger.update('sess-fresh', NOW, (entry) => entry);
    await expect(ledger.get('sess-stale')).resolves.toBeNull();
    const file = JSON.parse(await readFile(path, 'utf8')) as { sessions: Record<string, unknown> };
    expect(Object.keys(file.sessions)).toEqual(['sess-fresh']);
  });

  it('moves a corrupt file aside and starts empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await new LinearMirrorLedger(() => path).update('sess-1', NOW, (entry) => entry);
    await writeFile(path, '{ not json');
    const ledger = new LinearMirrorLedger(() => path);
    await expect(ledger.get('sess-1')).resolves.toBeNull();
    const names = await readdir(join(dir, 'integrations'));
    expect(names.some((name) => name.startsWith('linear-mirror.json.corrupt-'))).toBe(true);

    await writeFile(path, JSON.stringify({ v: 2, sessions: {} }));
    await expect(new LinearMirrorLedger(() => path).get('sess-1')).resolves.toBeNull();
  });

  it('drops invalid entries on read', async () => {
    await new LinearMirrorLedger(() => path).update('sess-1', NOW, (entry) => entry);
    const file = JSON.parse(await readFile(path, 'utf8')) as { sessions: Record<string, unknown> };
    file.sessions['sess-bad'] = { sessionId: 'sess-bad', keys: 'not a list' };
    await writeFile(path, JSON.stringify(file));
    const ledger = new LinearMirrorLedger(() => path);
    await expect(ledger.get('sess-bad')).resolves.toBeNull();
    await expect(ledger.get('sess-1')).resolves.toEqual(emptyMirrorEntry('sess-1', NOW));
  });

  it('rejects a failed write and leaves get() unchanged', async () => {
    let target = path;
    const ledger = new LinearMirrorLedger(() => target);
    const before = await ledger.update('sess-1', NOW, (entry) => ({ ...withKey(entry, 'terminal'), lastState: 'merged' }));
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'a file where a directory should be');
    target = join(blocker, 'linear-mirror.json');
    await expect(ledger.update('sess-1', NOW + 1, (entry) => ({ ...entry, lastState: 'closed' }))).rejects.toThrow();
    await expect(ledger.update('sess-2', NOW + 2, (entry) => entry)).rejects.toThrow();
    await expect(ledger.get('sess-1')).resolves.toEqual(before);
    await expect(ledger.get('sess-2')).resolves.toBeNull();
  });

  it('rejects a read error other than a missing file', async () => {
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'a file where a directory should be');
    const ledger = new LinearMirrorLedger(() => join(blocker, 'linear-mirror.json'));
    await expect(ledger.get('sess-1')).rejects.toThrow();
  });
});
