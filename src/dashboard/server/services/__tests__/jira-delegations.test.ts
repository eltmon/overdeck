/**
 * PAN-6508 WI-4: the Jira delegation records — round trip through a new store, no write on a null
 * change, pending(), corrupt files moved aside, per-site keys, retention and bounds.
 */
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  JIRA_DELEGATIONS_MAX,
  JIRA_DELEGATIONS_RETAIN_MS,
  JiraDelegationStore,
  jiraDelegationKey,
  type JiraDelegationRecord,
} from '../jira-delegations.js';

const NOW = 1_765_800_000_000;
const SITE = 'https://acme.atlassian.net';

function record(number: number, overrides: Partial<JiraDelegationRecord> = {}): JiraDelegationRecord {
  const site = overrides.site ?? SITE;
  return {
    key: jiraDelegationKey(site, `ACME-${number}`),
    site,
    projectKey: 'web',
    issueId: `ACME-${number}`,
    runId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    runStartedAt: NOW,
    state: 'started',
    note: 'starting',
    requestedBy: { id: 'acc-dana', name: 'Dana Kim' },
    statusCommentId: null,
    statusHash: null,
    statusDirty: true,
    question: null,
    postedKeys: [],
    lastState: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

let directory: string;
let path: string;
let store: JiraDelegationStore;
const open = () => new JiraDelegationStore(() => path);
const put = (target: JiraDelegationStore, value: JiraDelegationRecord, now = value.updatedAt) => target.update(value.key, () => value, now);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'jira-delegations-'));
  path = join(directory, 'integrations', 'jira-delegations.json');
  store = open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('JiraDelegationStore', () => {
  it('keys a record by site and upper-case issue key, so two sites with the same key differ', () => {
    expect(jiraDelegationKey(SITE, 'acme-12')).toBe('https://acme.atlassian.net|ACME-12');
    expect(jiraDelegationKey(SITE, 'ACME-12')).not.toBe(jiraDelegationKey('https://jira.example.com', 'ACME-12'));
  });

  it('reads back the same record from a new store on the same path, in a private file', async () => {
    const written = record(12, {
      statusCommentId: '10091',
      statusHash: 'abc',
      question: { toolId: 'toolu_1', postedAt: NOW },
      postedKeys: ['q:toolu_1'],
      lastState: 'working',
    });
    await put(store, written);
    await expect(open().get(written.key)).resolves.toEqual(written);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('returns null for an unknown key and writes nothing when the change returns null', async () => {
    await expect(store.get(record(1).key)).resolves.toBeNull();
    await expect(store.update(record(1).key, () => null, NOW)).resolves.toBeNull();
    await expect(stat(path)).rejects.toThrow(/ENOENT/);

    const kept = await put(store, record(2));
    const before = await readFile(path, 'utf8');
    await expect(store.update(record(2).key, () => null, NOW + 5)).resolves.toEqual(kept);
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('keeps the previous record when a write fails', async () => {
    await put(store, record(42));
    await rm(path);
    await mkdir(join(path, 'blocker'), { recursive: true });
    await expect(store.update(record(42).key, (now) => ({ ...now!, state: 'stopped' }), NOW + 1)).rejects.toThrow();
    await expect(store.get(record(42).key)).resolves.toEqual(record(42));
    expect((await readdir(join(directory, 'integrations'))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('applies both of two updates made at the same time', async () => {
    const { key } = await put(store, record(42)).then((value) => value!);
    await Promise.all([
      store.update(key, (now) => ({ ...now!, postedKeys: [...now!.postedKeys, 'a'] }), NOW + 1),
      store.update(key, (now) => ({ ...now!, postedKeys: [...now!.postedKeys, 'b'] }), NOW + 2),
    ]);
    expect(await open().get(key)).toMatchObject({ postedKeys: ['a', 'b'], updatedAt: NOW + 2 });
  });

  it.each(['{not json', '{"v":2,"records":{}}'])('moves an unreadable file to jira-delegations.json.corrupt-<ms> and starts empty: %s', async (text) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, text);
    await expect(store.pending()).resolves.toEqual([]);
    const aside = (await readdir(join(directory, 'integrations'))).filter((name) => /^jira-delegations\.json\.corrupt-\d+$/.test(name));
    expect(aside).toHaveLength(1);
    await expect(readFile(join(directory, 'integrations', aside[0]!), 'utf8')).resolves.toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops a record with a field of the wrong shape and keeps the others', async () => {
    const badState = { ...record(41), state: 'sleeping' };
    const badCommentId = { ...record(43), statusCommentId: 10091 };
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records: { [badState.key]: badState, [badCommentId.key]: badCommentId, [record(42).key]: record(42) } }));
    await expect(store.pending()).resolves.toEqual([record(42)]);
  });

  it('lists started records and ended ones whose status is out of date', async () => {
    await put(store, record(1, { statusDirty: false }));
    await put(store, record(2, { state: 'refused', statusDirty: true }));
    await put(store, record(3, { state: 'finished', statusDirty: false }));
    expect((await store.pending()).map((entry) => entry.issueId)).toEqual(['ACME-1', 'ACME-2']);
  });

  it('drops ended records older than 30 days and keeps started ones', async () => {
    const old = NOW - JIRA_DELEGATIONS_RETAIN_MS - 1;
    await put(store, record(1, { updatedAt: old }));
    await put(store, record(2, { state: 'finished', updatedAt: old }));
    await put(store, record(3));
    await expect(store.get(record(1).key)).resolves.not.toBeNull();
    await expect(store.get(record(2).key)).resolves.toBeNull();
  });

  it('keeps at most 1000 records, started ones first, and the newest 50 posted keys', async () => {
    const records = Object.fromEntries(
      Array.from({ length: JIRA_DELEGATIONS_MAX }, (_, i) => record(i + 1, { state: i === 0 ? 'started' : 'finished', updatedAt: NOW - 1000 + i }))
        .map((entry) => [entry.key, entry]),
    );
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records }));
    const added = await put(store, record(5000, { postedKeys: Array.from({ length: 60 }, (_, i) => `q:${i}`) }));
    expect(added?.postedKeys).toHaveLength(50);
    expect(added?.postedKeys.at(-1)).toBe('q:59');
    await expect(store.get(record(1).key)).resolves.not.toBeNull();
    await expect(store.get(record(2).key)).resolves.toBeNull();
    await expect(store.get(record(3).key)).resolves.not.toBeNull();
  });
});
