/**
 * PAN-6509 WI-5: the Rally delegation store on a temp path — separate runs per artifact, joining,
 * restart persistence, the commit rule on a failed write, the corrupt-file move, stale run ids and
 * the bounds.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RALLY_FINISHED_RETAIN_MS,
  RALLY_OWN_POSTS_MAX,
  RALLY_RUN_KEYS_MAX,
  RallyDelegationStore,
  type RallyRunStart,
} from '../rally-delegations.js';

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

const US100: RallyRunStart = {
  runId: '900',
  issueId: 'US100',
  projectKey: 'web',
  workspaceId: '12345',
  objectId: '123',
  artifactRef: '/hierarchicalrequirement/123',
  requestedBy: '501',
};
const DE100: RallyRunStart = {
  runId: '901',
  issueId: 'DE100',
  projectKey: 'web',
  workspaceId: '12345',
  objectId: '456',
  artifactRef: '/defect/456',
  requestedBy: '501',
};

describe('Rally delegation store (PAN-6509)', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6509-rally-'));
    path = join(dir, 'integrations', 'rally-delegations.json');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('holds US100 and DE100 as separate runs, and joins a second start of the same artifact', async () => {
    const store = new RallyDelegationStore(() => path);
    const us = await store.startRun(US100, NOW);
    const de = await store.startRun(DE100, NOW);
    expect(us.joined).toBe(false);
    expect(de.joined).toBe(false);
    expect(us.run).toMatchObject({ runId: '900', objectId: '123', state: 'active', startedAt: NOW, lastState: null, attentionOpen: false, keys: [] });
    expect(de.run).toMatchObject({ runId: '901', objectId: '456', artifactRef: '/defect/456' });

    const again = await store.startRun({ ...US100, runId: '950', requestedBy: '502' }, NOW + 1000);
    expect(again).toEqual({ run: us.run, joined: true });
    expect((await store.activeRuns()).map((run) => run.issueId).sort()).toEqual(['DE100', 'US100']);
  });

  it('opens a new run for another ObjectID, another workspace, or after the run finished', async () => {
    const store = new RallyDelegationStore(() => path);
    await store.startRun(US100, NOW);
    const moved = await store.startRun({ ...US100, runId: '910', objectId: '999' }, NOW + 1);
    expect(moved).toMatchObject({ joined: false, run: { runId: '910', objectId: '999' } });
    const otherWorkspace = await store.startRun({ ...US100, runId: '911', objectId: '999', workspaceId: '777' }, NOW + 2);
    expect(otherWorkspace).toMatchObject({ joined: false, run: { runId: '911' } });
    await store.finishRun('US100', '911', NOW + 3);
    const restarted = await store.startRun({ ...US100, runId: '912', objectId: '999', workspaceId: '777' }, NOW + 4);
    expect(restarted).toMatchObject({ joined: false, run: { runId: '912', state: 'active' } });
  });

  it('a second store on the same path reads the same cursor, runs and own posts; the file is 0600 in a 0700 directory', async () => {
    const first = new RallyDelegationStore(() => path);
    await first.setCursor({ workspaceId: '12345', floor: NOW - 10, at: NOW });
    await first.startRun(US100, NOW);
    await first.updateRun('US100', '900', NOW + 5, (run) => ({ ...run, lastState: 'implementing', attentionOpen: true, keys: ['pr:https://github.com/acme/web/pull/7'] }));
    await first.addOwnPost('990001');

    const second = new RallyDelegationStore(() => path);
    await expect(second.cursor()).resolves.toEqual({ workspaceId: '12345', floor: NOW - 10, at: NOW });
    await expect(second.run('US100')).resolves.toEqual(await first.run('US100'));
    await expect(second.run('US100')).resolves.toMatchObject({ lastState: 'implementing', attentionOpen: true, updatedAt: NOW + 5 });
    await expect(second.isOwnPost('990001')).resolves.toBe(true);
    await expect(second.isOwnPost('990002')).resolves.toBe(false);
    await expect(second.run('DE100')).resolves.toBeNull();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'integrations'))).mode & 0o777).toBe(0o700);

    await second.setCursor(null);
    await expect(new RallyDelegationStore(() => path).cursor()).resolves.toBeNull();
  });

  it('rejects when the file write fails and keeps the previous state', async () => {
    let target = path;
    const store = new RallyDelegationStore(() => target);
    await store.startRun(US100, NOW);
    await store.setCursor({ workspaceId: '12345', floor: NOW, at: NOW });
    // A regular file where the directory should be: mkdir fails for every later write.
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'x');
    target = join(blocker, 'rally-delegations.json');

    await expect(store.startRun(DE100, NOW + 1)).rejects.toThrow();
    await expect(store.setCursor({ workspaceId: '12345', floor: NOW, at: NOW + 99 })).rejects.toThrow();
    await expect(store.finishRun('US100', '900', NOW + 2)).rejects.toThrow();
    await expect(store.addOwnPost('990001')).rejects.toThrow();

    await expect(store.run('DE100')).resolves.toBeNull();
    await expect(store.run('US100')).resolves.toMatchObject({ state: 'active' });
    await expect(store.cursor()).resolves.toEqual({ workspaceId: '12345', floor: NOW, at: NOW });
    await expect(store.isOwnPost('990001')).resolves.toBe(false);
    // The file on disk is unchanged too.
    await expect(new RallyDelegationStore(() => path).run('DE100')).resolves.toBeNull();
  });

  it('moves an unreadable file aside and starts empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = new RallyDelegationStore(() => path);
    await first.startRun(US100, NOW);
    await writeFile(path, '{ not json');
    const store = new RallyDelegationStore(() => path);
    await expect(store.activeRuns()).resolves.toEqual([]);
    const names = await readdir(join(dir, 'integrations'));
    expect(names.some((name) => name.startsWith('rally-delegations.json.corrupt-'))).toBe(true);

    await writeFile(path, JSON.stringify({ v: 2, runs: {}, ownPosts: [] }));
    await expect(new RallyDelegationStore(() => path).cursor()).resolves.toBeNull();
  });

  it('drops invalid runs on read and keeps the valid ones', async () => {
    const first = new RallyDelegationStore(() => path);
    await first.startRun(US100, NOW);
    const file = JSON.parse(await readFile(path, 'utf8'));
    file.runs['DE100'] = { issueId: 'DE100', runId: 7 };
    file.runs['TA1'] = { ...file.runs['US100'], issueId: 'TA2' };
    await writeFile(path, JSON.stringify(file));
    const store = new RallyDelegationStore(() => path);
    expect((await store.activeRuns()).map((run) => run.issueId)).toEqual(['US100']);
  });

  it('leaves the stored run unchanged when updateRun or finishRun names a run that is not active', async () => {
    const store = new RallyDelegationStore(() => path);
    await store.startRun(US100, NOW);
    const before = await readFile(path, 'utf8');
    const change = vi.fn((run) => ({ ...run, lastState: 'merged' }));

    await store.updateRun('US100', 'old-run', NOW + 1, change);
    await store.finishRun('US100', 'old-run', NOW + 1);
    await store.updateRun('DE100', '901', NOW + 1, change);
    expect(change).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe(before);
    expect(await new RallyDelegationStore(() => path).run('US100')).toEqual(JSON.parse(before).runs['US100']);

    await store.finishRun('US100', '900', NOW + 2);
    const finished = await readFile(path, 'utf8');
    await store.updateRun('US100', '900', NOW + 3, change);
    await store.finishRun('US100', '900', NOW + 3);
    expect(change).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe(finished);
  });

  it('keeps identity fields when updateRun changes a run', async () => {
    const store = new RallyDelegationStore(() => path);
    await store.startRun(US100, NOW);
    await store.updateRun('US100', '900', NOW + 1, (run) => ({ ...run, runId: 'x', objectId: 'y', artifactRef: '/defect/1', lastState: 'review' }));
    await expect(store.run('US100')).resolves.toMatchObject({ runId: '900', objectId: '123', artifactRef: '/hierarchicalrequirement/123', lastState: 'review', updatedAt: NOW + 1 });
  });

  it('drops finished runs after 30 days and caps own posts and run keys', async () => {
    const store = new RallyDelegationStore(() => path);
    await store.startRun(US100, NOW);
    await store.finishRun('US100', '900', NOW);
    await store.startRun(DE100, NOW);
    await store.updateRun('DE100', '901', NOW, (run) => ({ ...run, keys: Array.from({ length: RALLY_RUN_KEYS_MAX + 5 }, (_, i) => `pr:${i}`) }));
    const keys = (await store.run('DE100'))!.keys;
    expect(keys).toHaveLength(RALLY_RUN_KEYS_MAX);
    expect(keys[0]).toBe('pr:5');

    await store.startRun({ ...DE100, issueId: 'TA1', runId: '902', objectId: '789' }, NOW + RALLY_FINISHED_RETAIN_MS + 1);
    await expect(store.run('US100')).resolves.toBeNull();
    await expect(store.run('DE100')).resolves.toMatchObject({ state: 'active' });

    for (let i = 0; i < RALLY_OWN_POSTS_MAX + 2; i += 1) await store.addOwnPost(String(1000 + i));
    await expect(store.isOwnPost('1000')).resolves.toBe(false);
    await expect(store.isOwnPost('1002')).resolves.toBe(true);
    await expect(store.isOwnPost(String(1000 + RALLY_OWN_POSTS_MAX + 1))).resolves.toBe(true);
  });
});
