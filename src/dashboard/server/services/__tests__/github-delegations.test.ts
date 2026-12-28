import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GITHUB_DELEGATIONS_MAX,
  GITHUB_DELEGATIONS_RETAIN_MS,
  GitHubDelegationStore,
  githubDelegationKey,
  type GitHubDelegationRecord,
} from '../github-delegations.js';

const NOW = 1_765_800_000_000;

function record(number: number, overrides: Partial<GitHubDelegationRecord> = {}): GitHubDelegationRecord {
  return {
    key: githubDelegationKey('9001', 'acme/web', number),
    installationId: '9001',
    repository: 'acme/web',
    number,
    isPrivate: false,
    issueId: `WEB-${number}`,
    projectKey: 'web',
    runId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    state: 'started',
    note: 'starting',
    requestedBy: 'alice',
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
let store: GitHubDelegationStore;
const open = () => new GitHubDelegationStore(() => path);
const put = (target: GitHubDelegationStore, value: GitHubDelegationRecord, now = value.updatedAt) => target.update(value.key, () => value, now);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'github-delegations-'));
  path = join(directory, 'integrations', 'github-delegations.json');
  store = open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('GitHubDelegationStore', () => {
  it('keeps the open checks next to the records, and reads a file that has none (PAN-7796)', async () => {
    const check = (id: string) => ({ id, installationId: '9001', repository: 'acme/web', number: 42, isPrivate: false, login: 'alice' });
    await store.openCheck(check('a'));
    await put(store, record(42));
    await store.openCheck(check('b'));
    await store.closeCheck('a');
    await expect(open().openChecks()).resolves.toEqual([check('b')]);
    await expect(open().get(record(42).key)).resolves.toMatchObject({ number: 42 });

    const { checks: _none, ...older } = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify(older));
    await expect(open().openChecks()).resolves.toEqual([]);
    await writeFile(path, JSON.stringify({ ...older, checks: [{ id: 'c' }, check('d')] }));
    await expect(open().openChecks()).resolves.toEqual([check('d')]);
  });

  it('keys a record by installation, lower-case repository and number', () => {
    expect(githubDelegationKey('9001', 'Acme/Web', 42)).toBe('9001:acme/web#42');
  });

  it('reads back the same record from a new store on the same path, in a private file', async () => {
    const written = record(42, {
      statusCommentId: 91,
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
    await expect(store.get('9001:acme/web#1')).resolves.toBeNull();
    await expect(store.update('9001:acme/web#1', () => null, NOW)).resolves.toBeNull();
    await expect(stat(path)).rejects.toThrow(/ENOENT/);
  });

  it('keeps the previous record when a write fails', async () => {
    await put(store, record(42));
    // A directory in the file's place makes the rename fail.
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

  it.each(['{not json', '{"v":2,"records":{}}'])('moves an unreadable file aside and starts empty: %s', async (text) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, text);
    await expect(store.pending()).resolves.toEqual([]);
    const aside = (await readdir(join(directory, 'integrations'))).filter((name) => name.includes('.corrupt-'));
    expect(aside).toHaveLength(1);
    await expect(readFile(join(directory, 'integrations', aside[0]!), 'utf8')).resolves.toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops a record with a field of the wrong shape and keeps the others', async () => {
    const bad = { ...record(41), state: 'sleeping' };
    await mkdir(join(directory, 'integrations'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records: { [bad.key]: bad, [record(42).key]: record(42) } }));
    await expect(store.pending()).resolves.toEqual([record(42)]);
  });

  it('lists running records and ended ones whose status is out of date', async () => {
    await put(store, record(1, { statusDirty: false }));
    await put(store, record(2, { state: 'refused', statusDirty: true }));
    await put(store, record(3, { state: 'finished', statusDirty: false }));
    expect((await store.pending()).map((entry) => entry.number)).toEqual([1, 2]);
  });

  it('drops ended records older than 30 days and keeps started ones', async () => {
    const old = NOW - GITHUB_DELEGATIONS_RETAIN_MS - 1;
    await put(store, record(1, { updatedAt: old }));
    await put(store, record(2, { state: 'finished', updatedAt: old }));
    await put(store, record(3));
    await expect(store.get(record(1).key)).resolves.not.toBeNull();
    await expect(store.get(record(2).key)).resolves.toBeNull();
  });

  it('keeps at most 1000 records, started ones first, and the newest 50 posted keys', async () => {
    const records = Object.fromEntries(
      Array.from({ length: GITHUB_DELEGATIONS_MAX }, (_, i) => record(i + 1, { state: i === 0 ? 'started' : 'finished', updatedAt: NOW - 1000 + i }))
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
