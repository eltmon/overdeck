import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn((issueId: string) => (issueId.startsWith('WEB-') ? { projectKey: 'web' } : null)),
  getProjectSync: vi.fn(() => null),
}));

import {
  acquireReleaseLock,
  clearReleaseHold,
  currentDeployment,
  deriveDeploymentState,
  listCheckRuns,
  listReleaseHolds,
  listReleaseRecords,
  mergeStatuses,
  newestTerminalDeployment,
  placeReleaseHold,
  readReleaseHold,
  readReleaseRecord,
  readSnapshot,
  releaseAutoMergeHold,
  releaseStoreRoot,
  writeCheckRun,
  writeRegressionDraft,
  writeSnapshot,
  type CheckRun,
  type DeploymentSnapshot,
  type ForgeDeploymentStatus,
  type ReleaseHold,
} from '../factory-release-store.js';

const SHA = 'a'.repeat(40);
let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  savedHome = process.env.OVERDECK_HOME;
  home = await mkdtemp(join(tmpdir(), 'release-store-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

function status(id: number, state: ForgeDeploymentStatus['state']): ForgeDeploymentStatus {
  return { id, state, createdAt: `2026-12-14T10:00:${String(id % 60).padStart(2, '0')}Z`, description: null, logUrl: null };
}

function snapshot(overrides: Partial<DeploymentSnapshot> = {}): DeploymentSnapshot {
  return {
    version: 1,
    projectKey: 'web',
    repo: 'acme/web',
    deploymentId: 12,
    environment: 'production',
    sha: SHA,
    ref: 'main',
    createdAt: '2026-12-14T10:00:00Z',
    statuses: [],
    correlation: { baseBranch: 'main', onBase: true, previousSha: null, changes: [], truncated: false },
    effects: null,
    observedAt: '2026-12-14T10:00:00Z',
    ...overrides,
  };
}

function checkRun(overrides: Partial<CheckRun> = {}): CheckRun {
  return {
    version: 1,
    checkRunId: '11111111-1111-4111-8111-111111111111',
    projectKey: 'web',
    deploymentId: 12,
    environment: 'production',
    sha: SHA,
    trigger: 'deployment',
    outcome: 'failed',
    reason: 'status-mismatch',
    results: [],
    startedAt: '2026-12-14T10:01:00Z',
    finishedAt: '2026-12-14T10:01:05Z',
    ...overrides,
  };
}

function hold(overrides: Partial<ReleaseHold> = {}): ReleaseHold {
  return {
    projectKey: 'web',
    environment: 'production',
    deploymentId: 12,
    sha: SHA,
    reason: 'status-mismatch',
    summary: 'health returned 500',
    placedAt: '2026-12-14T10:02:00Z',
    ...overrides,
  };
}

describe('mergeStatuses', () => {
  it('keeps every status of both inputs, sorted by id, in either order', () => {
    const a = snapshot({ statuses: [status(5, 'in_progress'), status(2, 'queued')] });
    const b = snapshot({ statuses: [status(9, 'success'), status(5, 'in_progress')] });
    const ids = (s: DeploymentSnapshot) => s.statuses.map((x) => x.id);
    expect(ids(mergeStatuses(a, b))).toEqual([2, 5, 9]);
    expect(ids(mergeStatuses(b, a))).toEqual([2, 5, 9]);
    expect(ids(mergeStatuses(null, b))).toEqual([5, 9]);
  });

  it('keeps a stored correlation and effects when the next snapshot has none', () => {
    const previous = snapshot({ effects: { state: 'failed', appliedAt: 'x' } });
    const merged = mergeStatuses(previous, snapshot({ correlation: null }));
    expect(merged.correlation).toEqual(previous.correlation);
    expect(merged.effects).toEqual({ state: 'failed', appliedAt: 'x' });
  });
});

describe('deriveDeploymentState', () => {
  const success = [status(1, 'in_progress'), status(2, 'success')];
  it.each([
    ['revision-unresolved', snapshot({ statuses: success, correlation: { baseBranch: 'main', onBase: null, previousSha: null, changes: [], truncated: false } }), [], 1, 'unknown'],
    ['revision-unresolved (no correlation)', snapshot({ statuses: success, correlation: null }), [], 1, 'unknown'],
    ['not-on-base-branch', snapshot({ statuses: success, correlation: { baseBranch: 'main', onBase: false, previousSha: null, changes: [], truncated: false } }), [], 1, 'unknown'],
    ['deployment-failed', snapshot({ statuses: [status(2, 'success'), status(3, 'failure')] }), [checkRun({ outcome: 'verified' })], 1, 'failed'],
    ['not-deployed', snapshot({ statuses: [status(1, 'in_progress')] }), [], 1, 'pending'],
    ['status-mismatch', snapshot({ statuses: success }), [checkRun({ outcome: 'verified', reason: undefined, finishedAt: '1' }), checkRun({ finishedAt: '2' })], 1, 'failed'],
    ['checks-passed', snapshot({ statuses: success }), [checkRun({ outcome: 'verified', reason: undefined })], 1, 'verified'],
    ['no-checks', snapshot({ statuses: success }), [], 0, 'deployed'],
    ['checks-pending', snapshot({ statuses: success }), [], 2, 'deployed'],
  ] as const)('%s', (reason, snap, runs, count, state) => {
    expect(deriveDeploymentState(snap, runs, count)).toEqual({ state, reason: reason.replace(/ \(.*\)$/, '') });
  });
});

describe('currentDeployment and newestTerminalDeployment', () => {
  it('ignores a higher-id deployment whose newest status is failure', () => {
    const ok = snapshot({ deploymentId: 11, statuses: [status(1, 'success')] });
    const failed = snapshot({ deploymentId: 12, statuses: [status(2, 'success'), status(3, 'failure')] });
    const pending = snapshot({ deploymentId: 13, statuses: [status(4, 'in_progress')] });
    const staging = snapshot({ deploymentId: 14, environment: 'staging', statuses: [status(5, 'success')] });
    const all = [ok, failed, pending, staging];
    expect(currentDeployment(all, 'Production')?.deploymentId).toBe(11);
    expect(newestTerminalDeployment(all, 'production')?.deploymentId).toBe(12);
    expect(currentDeployment([], 'production')).toBeNull();
  });
});

describe('snapshots and check runs', () => {
  it('round-trips a snapshot and lists records newest first', async () => {
    await writeSnapshot(snapshot({ deploymentId: 11, statuses: [status(1, 'success')] }));
    await writeSnapshot(snapshot({ deploymentId: 12, statuses: [status(2, 'success'), status(3, 'failure')] }));
    expect((await readSnapshot('web', 11))?.deploymentId).toBe(11);
    expect(await readSnapshot('web', 99)).toBeNull();
    const records = await listReleaseRecords('web');
    expect(records.map((r) => [r.snapshot.deploymentId, r.state, r.reason])).toEqual([
      [12, 'failed', 'deployment-failed'],
      [11, 'deployed', 'no-checks'],
    ]);
    expect(await listReleaseRecords('web', { environment: 'staging' })).toEqual([]);
    expect(await listReleaseRecords('other')).toEqual([]);
  });

  it('never overwrites a check run', async () => {
    await writeSnapshot(snapshot({ statuses: [status(1, 'success')] }));
    await writeCheckRun(checkRun());
    const path = join(releaseStoreRoot(), 'deployments', 'web', '12', 'checks', '11111111-1111-4111-8111-111111111111.json');
    const before = await readFile(path);
    await expect(writeCheckRun(checkRun({ outcome: 'verified', reason: undefined }))).rejects.toThrow(/already exists/);
    expect((await readFile(path)).equals(before)).toBe(true);
    await writeCheckRun(checkRun({ checkRunId: '22222222-2222-4222-8222-222222222222', replayOf: '11111111-1111-4111-8111-111111111111', outcome: 'verified', reason: undefined, finishedAt: '2026-12-14T11:00:00Z' }));
    const runs = await listCheckRuns('web', 12);
    expect(runs.map((r) => r.checkRunId)).toEqual(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']);
    const record = await readReleaseRecord('web', 12, 1);
    expect(record).toMatchObject({ state: 'verified', reason: 'checks-passed', regressionDraft: false });
  });

  it('writes a regression draft once', async () => {
    expect(await writeRegressionDraft('web', 12, { status: 'draft', n: 1 })).toBe('written');
    expect(await writeRegressionDraft('web', 12, { status: 'draft', n: 2 })).toBe('exists');
    const draft = JSON.parse(await readFile(join(releaseStoreRoot(), 'deployments', 'web', '12', 'regression-draft.json'), 'utf8'));
    expect(draft.n).toBe(1);
  });
});

describe('holds', () => {
  it('places once, clears with a reason and keeps both log lines', async () => {
    expect(await placeReleaseHold(hold())).toBe('placed');
    expect(await placeReleaseHold(hold({ summary: 'second failure' }))).toBe('exists');
    expect((await readReleaseHold('web'))?.summary).toBe('health returned 500');
    expect(await listReleaseHolds()).toEqual([hold()]);
    expect(await releaseAutoMergeHold('WEB-7')).toBe(
      'Release hold on web: health returned 500 (clear with pan rollout clear-hold web --reason …)',
    );
    expect(await releaseAutoMergeHold('OTHER-1')).toBeNull();

    await expect(clearReleaseHold('web', '  ', 'ops')).rejects.toThrow(/reason/);
    expect(await clearReleaseHold('web', 'fixed', 'ops')).toEqual(hold());
    expect(await readReleaseHold('web')).toBeNull();
    expect(await clearReleaseHold('web', 'again', 'ops')).toBeNull();
    expect(await releaseAutoMergeHold('WEB-7')).toBeNull();

    const lines = (await readFile(join(releaseStoreRoot(), 'hold-log', 'web.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ event: 'placed', projectKey: 'web', deploymentId: 12 });
    expect(lines[1]).toMatchObject({ event: 'cleared', projectKey: 'web', reason: 'fixed', by: 'ops' });
  });

  it('holds automatic merges when the hold file is damaged', async () => {
    await mkdir(join(releaseStoreRoot(), 'holds'), { recursive: true });
    await writeFile(join(releaseStoreRoot(), 'holds', 'web.json'), '{not json');
    expect(await releaseAutoMergeHold('WEB-7')).toMatch(/^Release hold on web: the hold file could not be read/);
    expect(await listReleaseHolds()).toEqual([]);
  });
});

describe('path validation', () => {
  it('rejects an unsafe project key before touching the file system', async () => {
    await expect(writeSnapshot(snapshot({ projectKey: '../x' }))).rejects.toThrow(/project key/);
    await expect(writeCheckRun(checkRun({ projectKey: '../x' }))).rejects.toThrow(/project key/);
    await expect(writeRegressionDraft('../x', 12, {})).rejects.toThrow(/project key/);
    await expect(placeReleaseHold(hold({ projectKey: '../x' }))).rejects.toThrow(/project key/);
    await expect(clearReleaseHold('../x', 'fixed', 'ops')).rejects.toThrow(/project key/);
    await expect(acquireReleaseLock('../x', 12)).rejects.toThrow(/project key/);
    await expect(writeSnapshot(snapshot({ deploymentId: -1 }))).rejects.toThrow(/deployment id/);
    await expect(writeCheckRun(checkRun({ checkRunId: '../../x' }))).rejects.toThrow(/check run id/);
    expect(existsSync(releaseStoreRoot())).toBe(false);
    expect(await readdir(home)).toEqual([]);
  });
});

describe('acquireReleaseLock', () => {
  it('refuses a held lock and replaces a stale or dead one', async () => {
    const lock = await acquireReleaseLock('web', 12);
    expect(lock).not.toBeNull();
    expect(await acquireReleaseLock('web', 12)).toBeNull();
    await lock?.release();
    const again = await acquireReleaseLock('web', 12);
    expect(again).not.toBeNull();
    // Stale by age: a staleAfterMs of -1 treats any lock as stale.
    const takeover = await acquireReleaseLock('web', 12, -1);
    expect(takeover).not.toBeNull();
    // The first holder's release must not delete the successor's lock.
    await again?.release();
    expect(await acquireReleaseLock('web', 12)).toBeNull();
    await takeover?.release();

    const path = join(releaseStoreRoot(), 'locks', 'web-13.lock');
    await mkdir(join(releaseStoreRoot(), 'locks'), { recursive: true });
    await writeFile(path, JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
    expect(await acquireReleaseLock('web', 13)).not.toBeNull();
  });
});
