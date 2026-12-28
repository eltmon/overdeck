/**
 * PAN-6601 WI-4: the Slack thread records — round trip through a new store, pending(), retention,
 * corrupt files moved aside and read errors that change nothing.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SLACK_POSTED_KEYS_MAX,
  SLACK_THREADS_MAX,
  SLACK_THREADS_RETAIN_MS,
  slackRecordKey,
  SlackThreadStore,
  type SlackThreadRecord,
} from '../slack-threads.js';

const NOW = 1_766_800_000_000;
const RUN = { issueId: 'PAN-123', runId: 'run-1', startedBy: { user: 'U1', at: NOW }, lastState: null, postedKeys: [] };
const TURN = { sentAt: NOW, baselineMessageId: 'm1', attempts: 2 };

function record(number: number, overrides: Partial<SlackThreadRecord> = {}): SlackThreadRecord {
  const threadTs = `1700000000.${String(number).padStart(6, '0')}`;
  return {
    key: slackRecordKey('T1', 'C1', threadTs)!,
    installationId: 'T1',
    channel: 'C1',
    threadTs,
    requestedBy: 'U1',
    projectKey: 'myn',
    starting: null,
    choice: null,
    issue: null,
    conversation: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

let directory: string;
let path: string;
let store: SlackThreadStore;
const open = () => new SlackThreadStore(() => path);
const put = (value: SlackThreadRecord, now = value.updatedAt) => store.update(value.key, () => value, now);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'slack-threads-'));
  path = join(directory, 'integrations', 'slack-threads.json');
  store = open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('SlackThreadStore', () => {
  it('keys a record by workspace and thread', () => {
    expect(slackRecordKey('T1', 'C1', '1700000000.000100')).toBe('T1|C1-1700000000_000100');
    expect(slackRecordKey('T1', 'not a channel', '1700000000.000100')).toBeNull();
  });

  it('reads back the same record from a new store on the same path, in a private file', async () => {
    const written = record(1, {
      starting: { id: 's1', at: NOW },
      choice: { id: 'c1', at: NOW },
      issue: { ...RUN, lastState: 'working', postedKeys: ['pr:7'] },
      conversation: { name: 'brave-otter', startedBy: 'U1', turn: { ...TURN, waitedUntil: NOW } },
    });
    await put(written);
    await expect(open().get(written.key)).resolves.toEqual(written);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('lists the records with starting, an issue or a waiting turn, and no others', async () => {
    await put(record(1, { starting: { id: 's1', at: NOW } }));
    await put(record(2, { issue: RUN }));
    await put(record(3, { conversation: { name: 'a', startedBy: null, turn: TURN } }));
    await put(record(4, { conversation: { name: 'b', startedBy: null, turn: null } }));
    await put(record(5, { choice: { id: 'c1', at: NOW } }));
    await put(record(6));
    expect((await store.pending()).map((entry) => entry.threadTs.slice(-1)).sort()).toEqual(['1', '2', '3']);
  });

  it('drops records that are not live 30 days after their last change, and keeps live ones', async () => {
    const old = NOW - SLACK_THREADS_RETAIN_MS - 1;
    await put(record(1, { issue: RUN, updatedAt: old }));
    await put(record(2, { conversation: { name: 'b', startedBy: null, turn: null }, updatedAt: old }));
    await put(record(3, { updatedAt: old + 1 }));
    await put(record(4));
    await expect(store.get(record(1).key)).resolves.not.toBeNull();
    await expect(store.get(record(2).key)).resolves.toBeNull();
    await expect(store.get(record(3).key)).resolves.not.toBeNull();
  });

  it('keeps at most 1000 records, live ones first, and the newest 50 posted keys', async () => {
    const records = Object.fromEntries(
      Array.from({ length: SLACK_THREADS_MAX }, (_, i) => record(i + 1, { issue: i === 0 ? RUN : null, updatedAt: NOW - 1000 + i }))
        .map((entry) => [entry.key, entry]),
    );
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records }));
    const keys = Array.from({ length: SLACK_POSTED_KEYS_MAX + 1 }, (_, i) => `pr:${i}`);
    const added = await put(record(5000, { issue: { ...RUN, postedKeys: keys } }));
    expect(added?.issue?.postedKeys).toEqual(keys.slice(1));
    await expect(store.get(record(1).key)).resolves.not.toBeNull();
    await expect(store.get(record(2).key)).resolves.toBeNull();
    await expect(store.get(record(3).key)).resolves.not.toBeNull();
  });

  it('writes nothing when the change returns null, and keeps the previous record when a write fails', async () => {
    await expect(store.update(record(1).key, () => null, NOW)).resolves.toBeNull();
    await expect(stat(path)).rejects.toThrow(/ENOENT/);
    const kept = await put(record(1));
    await rm(path);
    await mkdir(join(path, 'blocker'), { recursive: true });
    await expect(store.update(record(1).key, (now) => ({ ...now!, projectKey: 'krux' }), NOW + 1)).rejects.toThrow();
    expect(await store.get(record(1).key)).toBe(kept);
    expect((await readdir(join(directory, 'integrations'))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it.each(['{not json', '{"v":2,"records":{}}'])('moves an unreadable file aside and starts empty: %s', async (text) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, text);
    await expect(store.pending()).resolves.toEqual([]);
    const aside = (await readdir(join(directory, 'integrations'))).filter((name) => /^slack-threads\.json\.corrupt-\d+$/.test(name));
    expect(aside).toHaveLength(1);
    await expect(readFile(join(directory, 'integrations', aside[0]!), 'utf8')).resolves.toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rejects on another read error and leaves the file as it was', async () => {
    await mkdir(join(path, 'inside'), { recursive: true });
    await expect(store.get(record(1).key)).rejects.toThrow(/EISDIR/);
    await expect(put(record(1))).rejects.toThrow(/EISDIR/);
    expect(await readdir(join(directory, 'integrations'))).toEqual(['slack-threads.json']);
    expect(await readdir(path)).toEqual(['inside']);
  });

  it('a record without `startedBy` is kept, and nobody started it', async () => {
    const { startedBy: _run, ...oldRun } = RUN;
    const old = { ...record(1), issue: oldRun, conversation: { name: 'a', turn: TURN } };
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records: { [old.key]: old } }));
    await expect(store.pending()).resolves.toEqual([{ ...old, issue: { ...oldRun, startedBy: null }, conversation: { name: 'a', startedBy: null, turn: TURN } }]);
  });

  it('drops a record with a field of the wrong shape and keeps the others', async () => {
    const good = record(1, { issue: RUN });
    const bad = [
      { ...record(2), issue: { ...RUN, postedKeys: [7] } },
      { ...record(3), conversation: { name: 'a', turn: { sentAt: 'now' } } },
      { ...record(4), starting: { id: '' } },
      { ...record(5, { issue: RUN }), key: 'T1|C9-1_1' },
    ];
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records: Object.fromEntries([good, ...bad].map((entry) => [entry.key, entry])) }));
    await expect(store.pending()).resolves.toEqual([good]);
    for (const entry of bad) await expect(store.get(entry.key)).resolves.toBeNull();
  });
});
