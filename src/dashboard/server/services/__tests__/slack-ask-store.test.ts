/** PAN-6602 WI-3: the records of the questions and permission requests sent as direct messages. */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SLACK_ASKS_MAX, SLACK_ASKS_RETAIN_MS, SlackAskStore, type SlackAskRecord } from '../slack-ask-store.js';

const NOW = 1_766_800_000_000;
const COMMAND = 'curl https://example.test/the-confidential-command';

function record(id: string, overrides: Partial<SlackAskRecord> = {}): SlackAskRecord {
  return {
    id, installationId: 'T1', person: 'U1',
    thread: { key: 'T1|C1-1700000000_000100', channel: 'C1', threadTs: '1700000000.000100' },
    subject: { kind: 'agent', name: 'agent-pan-1', issueId: 'PAN-1' },
    kind: 'permission', ref: 'sha256:ab', state: 'open', dm: { channel: 'D1', ts: '1700000001.000100' },
    confirmSince: null, line: null, edit: null, createdAt: NOW, closedAt: null, ...overrides,
  };
}

let directory: string;
let path: string;
let store: SlackAskStore;
const open = (): SlackAskStore => new SlackAskStore(() => path);
const put = (value: SlackAskRecord, now = NOW): Promise<SlackAskRecord | null> => store.update(value.id, () => value, now);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'slack-asks-'));
  path = join(directory, 'integrations', 'slack-asks.json');
  store = open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('SlackAskStore', () => {
  it('survives a restart, in a private file', async () => {
    const asks = [
      record('a', { line: 'asked', confirmSince: '2026-12-27T08:00:00.000Z' }),
      record('b', { state: 'closed', closedAt: NOW, edit: { outcome: 'allowed', attempts: 2 } }),
      record('c', { state: 'sending', dm: null, kind: 'question', ref: 'toolu_1', subject: { kind: 'conversation', name: 'otter-1', issueId: null } }),
    ];
    for (const ask of asks) await put(ask);
    expect(await open().all()).toEqual(asks);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('keeps no text: a field it does not know is dropped on read', async () => {
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records: { a: { ...record('a'), details: COMMAND, subject: { ...record('a').subject, question: COMMAND } } } }));
    expect(await store.all()).toEqual([record('a')]);
    await put(record('b'));
    expect(await readFile(path, 'utf8')).not.toContain('confidential');
  });

  it('drops closed asks after 30 days, and the oldest closed ones above the limit, but never one that is not closed', async () => {
    const old = NOW - SLACK_ASKS_RETAIN_MS - 1;
    const records = Object.fromEntries(
      [
        record('open', { createdAt: old }),
        record('late', { state: 'closed', closedAt: old }),
        ...Array.from({ length: SLACK_ASKS_MAX }, (_, i) => record(`c${i}`, { state: 'closed', closedAt: NOW - SLACK_ASKS_MAX + i })),
      ].map((ask) => [ask.id, ask]),
    );
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records }));
    await put(record('new'));
    const ids = (await store.all()).map((ask) => ask.id);
    expect(ids).toHaveLength(SLACK_ASKS_MAX);
    expect(ids).toEqual(expect.arrayContaining(['open', 'new', 'c999']));
    for (const gone of ['late', 'c0', 'c1']) expect(ids).not.toContain(gone);
  });

  it('writes nothing when the change returns null, and keeps the previous record when a write fails', async () => {
    expect(await store.update('a', () => null, NOW)).toBeNull();
    await expect(stat(path)).rejects.toThrow(/ENOENT/);
    const kept = await put(record('a'));
    await rm(path);
    await mkdir(join(path, 'blocker'), { recursive: true });
    await expect(store.update('a', (ask) => ({ ...ask!, state: 'answering' }), NOW)).rejects.toThrow();
    expect(await store.get('a')).toBe(kept);
  });

  it('moves a file it cannot parse aside, and drops a record of the wrong shape', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, '{not json');
    expect(await store.all()).toEqual([]);
    expect((await readdir(join(directory, 'integrations'))).some((name) => /^slack-asks\.json\.corrupt-\d+$/.test(name))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    const bad = [record('b', { state: 'odd' as never }), record('c', { dm: { channel: 'D1' } as never }), record('d', { edit: { outcome: 'no', attempts: 0 } as never }), { ...record('e'), id: 'other' }];
    await writeFile(path, JSON.stringify({ v: 1, records: Object.fromEntries([record('a'), ...bad].map((ask, i) => [['a', 'b', 'c', 'd', 'e'][i], ask])) }));
    expect((await open().all()).map((ask) => ask.id)).toEqual(['a']);
  });
});
