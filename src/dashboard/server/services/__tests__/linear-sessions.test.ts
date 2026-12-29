/**
 * PAN-6147 WI-4: the Linear session map on a temp path — restart persistence, runs (D-8), the
 * corrupt-file move, file mode, the commit rule on a failed write, and the retention cap.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LINEAR_SESSIONS_MAX,
  LINEAR_SESSIONS_RETAIN_MS,
  LinearSessionStore,
  type LinearSessionRecord,
} from '../linear-sessions.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const DAY = 24 * 3_600_000;

function base(sessionId: string, issueId = 'ENG-42'): Omit<LinearSessionRecord, 'runId' | 'state' | 'startedAt' | 'updatedAt'> {
  return { sessionId, installationId: 'ws-1', issueId, teamKey: issueId.split('-')[0] ?? 'ENG', projectKey: 'myn', createdAt: NOW };
}

function record(sessionId: string, overrides: Partial<LinearSessionRecord> = {}): LinearSessionRecord {
  return { ...base(sessionId), projectKey: null, runId: null, state: 'awaiting-project', updatedAt: NOW, startedAt: null, ...overrides };
}

describe('linear session map (PAN-6147)', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6147-sessions-'));
    path = join(dir, 'integrations', 'linear-sessions.json');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('survives a restart and writes the file 0600', async () => {
    const first = new LinearSessionStore(() => path);
    await first.upsert(record('sess-1'));
    const second = new LinearSessionStore(() => path);
    await expect(second.get('sess-1')).resolves.toEqual(record('sess-1'));
    await expect(second.get('sess-missing')).resolves.toBeNull();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'integrations'))).mode & 0o777).toBe(0o700);
  });

  it('joins the active run, stops the whole run, then opens a new run', async () => {
    const store = new LinearSessionStore(() => path);
    const firstRun = await store.startInRun(base('sess-a', 'eng-42'), NOW, true);
    expect(firstRun).toBe('sess-a');
    const joined = await store.startInRun(base('sess-b'), NOW + 1000);
    expect(joined).toBe('sess-a');
    await expect(store.runOf('ENG-42')).resolves.toEqual({ runId: 'sess-a', state: 'active', startedAt: NOW, startedByOwner: true });
    expect((await store.activeForIssue('ENG-42'))?.sessionId).toBe('sess-b');

    // A stop of a run that is not the active one changes nothing.
    await store.stopRun('ENG-42', 'sess-other', NOW + 2000);
    expect((await store.get('sess-a'))?.state).toBe('started');

    await store.stopRun('ENG-42', 'sess-a', NOW + 3000);
    expect((await store.get('sess-a'))?.state).toBe('stopped');
    expect((await store.get('sess-b'))?.state).toBe('stopped');
    await expect(store.runOf('ENG-42')).resolves.toMatchObject({ runId: 'sess-a', state: 'stopped' });
    await expect(store.activeForIssue('ENG-42')).resolves.toBeNull();

    const nextRun = await store.startInRun(base('sess-c'), NOW + 4000);
    expect(nextRun).toBe('sess-c');
    expect(await store.get('sess-c')).toMatchObject({ runId: 'sess-c', state: 'started', startedAt: NOW + 4000 });
    // The old run's sessions stay stopped.
    expect((await store.get('sess-a'))?.state).toBe('stopped');

    const reread = new LinearSessionStore(() => path);
    await expect(reread.runOf('eng-42')).resolves.toEqual({ runId: 'sess-c', state: 'active', startedAt: NOW + 4000, startedByOwner: false });
  });

  it('moves a corrupt file aside and starts empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await new LinearSessionStore(() => path).upsert(record('sess-1'));
    await writeFile(path, '{ not json');
    const store = new LinearSessionStore(() => path);
    await expect(store.get('sess-1')).resolves.toBeNull();
    const names = await readdir(join(dir, 'integrations'));
    expect(names.some((name) => name.startsWith('linear-sessions.json.corrupt-'))).toBe(true);

    await writeFile(path, JSON.stringify({ v: 2, sessions: {}, runs: {} }));
    await expect(new LinearSessionStore(() => path).get('sess-1')).resolves.toBeNull();
  });

  it('drops invalid records on read', async () => {
    await new LinearSessionStore(() => path).upsert(record('sess-1'));
    const file = JSON.parse(await readFile(path, 'utf8')) as { sessions: Record<string, unknown> };
    file.sessions['sess-bad'] = { sessionId: 'sess-bad', state: 'exploded' };
    await writeFile(path, JSON.stringify(file));
    const store = new LinearSessionStore(() => path);
    await expect(store.get('sess-bad')).resolves.toBeNull();
    await expect(store.get('sess-1')).resolves.toEqual(record('sess-1'));
  });

  it('leaves memory unchanged when a write fails', async () => {
    let target = path;
    const store = new LinearSessionStore(() => target);
    await store.upsert(record('sess-1'));
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'a file where a directory should be');
    target = join(blocker, 'linear-sessions.json');
    await expect(store.upsert(record('sess-1', { state: 'refused', updatedAt: NOW + 1 }))).rejects.toThrow();
    await expect(store.startInRun(base('sess-2'), NOW + 2)).rejects.toThrow();
    await expect(store.get('sess-1')).resolves.toEqual(record('sess-1'));
    await expect(store.get('sess-2')).resolves.toBeNull();
    await expect(store.runOf('ENG-42')).resolves.toBeNull();
  });

  it('keeps the newest 1000 sessions and drops ended ones older than 30 days', async () => {
    const sessions: Record<string, LinearSessionRecord> = {};
    for (let i = 0; i < LINEAR_SESSIONS_MAX + 5; i += 1) {
      const sessionId = `sess-${i}`;
      sessions[sessionId] = record(sessionId, { state: 'awaiting-project', updatedAt: NOW - (LINEAR_SESSIONS_MAX + 5 - i) * 1000 });
    }
    sessions['sess-old-stopped'] = record('sess-old-stopped', { state: 'stopped', updatedAt: NOW - LINEAR_SESSIONS_RETAIN_MS - DAY });
    sessions['sess-old-waiting'] = record('sess-old-waiting', { updatedAt: NOW - LINEAR_SESSIONS_RETAIN_MS - DAY });
    const runs = {
      'ENG-1': { runId: 'r1', state: 'stopped', startedAt: NOW - LINEAR_SESSIONS_RETAIN_MS - DAY },
      'ENG-2': { runId: 'r2', state: 'active', startedAt: NOW - LINEAR_SESSIONS_RETAIN_MS - DAY },
    };
    await new LinearSessionStore(() => path).upsert(record('seed'));
    await writeFile(path, JSON.stringify({ v: 1, sessions, runs }));

    const store = new LinearSessionStore(() => path);
    await store.upsert(record('sess-new', { updatedAt: NOW }));
    const file = JSON.parse(await readFile(path, 'utf8')) as { sessions: Record<string, unknown>; runs: Record<string, unknown> };
    expect(Object.keys(file.sessions)).toHaveLength(LINEAR_SESSIONS_MAX);
    expect(file.sessions['sess-new']).toBeDefined();
    expect(file.sessions['sess-old-stopped']).toBeUndefined();
    // The oldest by updatedAt fall off the cap, including the old waiting one.
    expect(file.sessions['sess-old-waiting']).toBeUndefined();
    expect(file.sessions['sess-0']).toBeUndefined();
    expect(file.sessions[`sess-${LINEAR_SESSIONS_MAX + 4}`]).toBeDefined();
    expect(file.runs['ENG-1']).toBeUndefined();
    expect(file.runs['ENG-2']).toBeDefined();
  });
});

describe('PAN-6148 activeSessions', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6148-sessions-'));
    path = join(dir, 'integrations', 'linear-sessions.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('lists the latest-started session of every active run and skips stopped runs', async () => {
    const store = new LinearSessionStore(() => path);
    await store.startInRun(base('sess-a1', 'ENG-1'), NOW);
    await store.startInRun(base('sess-a2', 'ENG-1'), NOW + 1000);
    await store.startInRun(base('sess-b1', 'ENG-2'), NOW + 2000);
    await store.startInRun(base('sess-c1', 'ENG-3'), NOW + 3000);
    await store.stopRun('ENG-3', 'sess-c1', NOW + 4000);

    const active = await store.activeSessions();
    expect(active.map((record) => record.sessionId).sort()).toEqual(['sess-a2', 'sess-b1']);
    for (const record of active) {
      await expect(store.activeForIssue(record.issueId)).resolves.toEqual(record);
    }
    await expect(store.activeForIssue('ENG-3')).resolves.toBeNull();
  });
});


describe('PAN-6149 conversation and mention sessions', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6149-sessions-'));
    path = join(dir, 'integrations', 'linear-sessions.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const conversation = (sessionId: string, overrides: Partial<LinearSessionRecord> = {}): LinearSessionRecord =>
    record(sessionId, {
      projectKey: 'myn',
      state: 'conversation',
      conversationName: 'brave-otter',
      pendingTurn: { sentAt: NOW, baselineMessageId: null, attempts: 0 },
      ...overrides,
    });

  it('round-trips a conversation record with its name and pending turn through a fresh store', async () => {
    await new LinearSessionStore(() => path).upsert(conversation('sess-c'));
    const restored = await new LinearSessionStore(() => path).get('sess-c');
    expect(restored).toEqual(conversation('sess-c'));
    expect(restored?.conversationName).toBe('brave-otter');
    expect(restored?.pendingTurn).toEqual({ sentAt: NOW, baselineMessageId: null, attempts: 0 });
  });

  it('keeps absent fields absent and drops a record whose pending turn is invalid', async () => {
    await new LinearSessionStore(() => path).upsert(record('sess-1'));
    const file = JSON.parse(await readFile(path, 'utf8')) as { sessions: Record<string, unknown> };
    file.sessions['sess-bad'] = { ...conversation('sess-bad'), pendingTurn: { sentAt: 'x', baselineMessageId: null, attempts: 0 } };
    file.sessions['sess-bad-name'] = { ...conversation('sess-bad-name'), conversationName: '' };
    await writeFile(path, JSON.stringify(file));
    const store = new LinearSessionStore(() => path);
    await expect(store.get('sess-bad')).resolves.toBeNull();
    await expect(store.get('sess-bad-name')).resolves.toBeNull();
    const kept = await store.get('sess-1');
    expect(kept).toEqual(record('sess-1'));
    expect(kept !== null && 'pendingTurn' in kept).toBe(false);
    expect(kept !== null && 'conversationName' in kept).toBe(false);
  });

  it('sets and clears the pending turn, and lists only conversations that wait', async () => {
    const store = new LinearSessionStore(() => path);
    await store.upsert(conversation('sess-c'));
    await store.upsert(record('sess-m', { state: 'mention' }));
    expect((await store.pendingConversationTurns()).map((r) => r.sessionId)).toEqual(['sess-c']);

    await store.setPendingTurn('sess-c', null, NOW + 5);
    const cleared = await store.get('sess-c');
    expect(cleared !== null && 'pendingTurn' in cleared).toBe(false);
    expect(cleared?.updatedAt).toBe(NOW + 5);
    expect(cleared?.conversationName).toBe('brave-otter');
    await expect(store.pendingConversationTurns()).resolves.toEqual([]);

    await store.setPendingTurn('sess-c', { sentAt: NOW + 6, baselineMessageId: 'm1', attempts: 0 }, NOW + 6);
    expect((await new LinearSessionStore(() => path).get('sess-c'))?.pendingTurn).toEqual({ sentAt: NOW + 6, baselineMessageId: 'm1', attempts: 0 });
    await store.setPendingTurn('sess-unknown', null, NOW + 7);
    await expect(store.get('sess-unknown')).resolves.toBeNull();
  });

  it('never returns a conversation or mention record as the active session, and prunes old ones', async () => {
    const store = new LinearSessionStore(() => path);
    const runId = await store.startInRun(base('sess-s'), NOW);
    await store.upsert(conversation('sess-c', { runId, startedAt: NOW + 10, updatedAt: NOW + 10 }));
    await store.upsert(record('sess-m', { state: 'mention', runId, startedAt: NOW + 20, updatedAt: NOW + 20 }));

    expect((await store.activeForIssue('ENG-42'))?.sessionId).toBe('sess-s');
    expect((await store.activeSessions()).map((r) => r.sessionId)).toEqual(['sess-s']);

    const old = NOW - LINEAR_SESSIONS_RETAIN_MS - DAY;
    await store.upsert(record('sess-old-m', { state: 'mention', updatedAt: old }));
    await store.upsert(record('sess-trigger', { updatedAt: NOW + 30 }));
    await expect(store.get('sess-old-m')).resolves.toBeNull();
    expect(await store.get('sess-c')).not.toBeNull();
  });
});
