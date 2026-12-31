import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cause, Effect } from 'effect';

import { eventually } from '../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }));

import {
  getCachedDockerContainerLifecycleSnapshot,
  recordDockerContainerLifecycleSnapshot,
  resetCachedDockerContainerLifecycleSnapshotForTests,
} from '../../docker-stats.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../../host-tools.js';
import { appendPipelineEntry } from '../../cloister/pipeline-journal.js';
import type { ProjectConfig } from '../../projects.js';
import {
  collectDockerContainerLifecycleSnapshot,
  evaluateWorkspaceStackHealth,
  getWorkspaceStackHealth as getWorkspaceStackHealthProgram,
  inferIssueIdFromStackContainerName,
  recordWorkspaceStackHealthTransition,
  resetWorkspaceStackHealthTransitionsForTests,
  type DockerContainerLifecycle,
} from '../stack-health.js';

// Wrap the Effect-returning getWorkspaceStackHealth for legacy await-style tests.
const getWorkspaceStackHealth: typeof getWorkspaceStackHealthProgram extends (...a: infer A) => infer R
  ? R extends Effect.Effect<infer V, infer E> ? (...a: A) => Promise<V> : never : never =
  ((...args: Parameters<typeof getWorkspaceStackHealthProgram>) =>
    Effect.runPromise(getWorkspaceStackHealthProgram(...args))) as any;

const dockerProject: ProjectConfig = {
  name: 'Overdeck',
  path: '/repo',
  workspace: {
    docker: { compose_template: 'infra/.devcontainer-template' },
  },
};

const now = new Date('2026-05-16T23:00:00.000Z');

afterEach(() => {
  resetCachedDockerContainerLifecycleSnapshotForTests();
  resetHostToolsForTests();
  mocks.execFile.mockReset();
});

function container(overrides: Partial<DockerContainerLifecycle>): DockerContainerLifecycle {
  return {
    id: 'abc123',
    name: 'overdeck-feature-pan-1140-server-1',
    status: 'Up 10 seconds',
    state: 'running',
    createdAt: '2026-05-16T22:59:00.000Z',
    ...overrides,
  };
}

describe('evaluateWorkspaceStackHealth', () => {
  it('keeps a recently Created container healthy before the threshold', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({
        status: 'Created',
        state: 'created',
        createdAt: '2026-05-16T22:58:30.001Z',
      }),
    ], { now, stuckCreatedThresholdMs: 120_000 });

    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
  });

  it('marks a Created container unhealthy at the threshold', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({
        status: 'Created',
        state: 'created',
        createdAt: '2026-05-16T22:58:00.000Z',
      }),
    ], { now, stuckCreatedThresholdMs: 120_000 });

    expect(health.healthy).toBe(false);
    expect(health.reasons[0]).toContain('stuck Created');
  });

  it('marks an exited non-zero container unhealthy', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({
        name: 'overdeck-feature-pan-1140-init-1',
        status: 'Exited (127) 2 minutes ago',
        state: 'exited',
      }),
    ], { now });

    expect(health.healthy).toBe(false);
    expect(health.reasons[0]).toContain('init exited non-zero (127)');
  });

  it('keeps init containers healthy when they exit zero', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({
        name: 'overdeck-feature-pan-1140-init-1',
        status: 'Exited (0) 2 minutes ago',
        state: 'exited',
      }),
      container({ status: 'Up 2 minutes', state: 'running' }),
    ], { now });

    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
  });

  it('keeps successful one-shot test containers from breaking the UAT stack', () => {
    const health = evaluateWorkspaceStackHealth('MIN-831', dockerProject, [
      container({
        name: 'myn-feature-min-831-test-unit-1',
        status: 'Exited (0) 2 minutes ago',
        state: 'exited',
      }),
      container({
        name: 'myn-feature-min-831-api-1',
        status: 'Up 2 minutes',
        state: 'running',
      }),
    ], { now });

    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
  });

  it('marks service containers unhealthy when they exit zero', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({
        name: 'overdeck-feature-pan-1140-server-1',
        status: 'Exited (0) 2 minutes ago',
        state: 'exited',
      }),
    ], { now });

    expect(health.healthy).toBe(false);
    expect(health.reasons).toEqual(['overdeck-feature-pan-1140-server-1 service exited (0)']);
  });

  it('ignores same-issue corpses from a previous compose project when the canonical project is known', () => {
    // MIN-865 2026-07-21: a live myn-feature-min-865 stack sat next to 3-day-old
    // overdeck-feature-min-865-* corpses (exit 255); token-only matching called
    // the stack unhealthy and blocked every agent start.
    const health = evaluateWorkspaceStackHealth('MIN-865', dockerProject, [
      container({ name: 'myn-feature-min-865-api-1', status: 'Up 2 minutes', state: 'running', composeProject: 'myn-feature-min-865' }),
      container({ name: 'myn-feature-min-865-postgres-1', status: 'Up 2 minutes (healthy)', state: 'running', composeProject: 'myn-feature-min-865' }),
      container({ name: 'overdeck-feature-min-865-api-1', status: 'Exited (255) 3 days ago', state: 'exited', composeProject: 'overdeck-feature-min-865' }),
      container({ name: 'overdeck-feature-min-865-postgres-1', status: 'Exited (255) 3 days ago', state: 'exited', composeProject: 'overdeck-feature-min-865' }),
    ], { now, composeProjectName: 'myn-feature-min-865' });

    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
  });

  it('still counts foreign-project containers when the canonical project is unknown (legacy fallback)', () => {
    const health = evaluateWorkspaceStackHealth('MIN-865', dockerProject, [
      container({ name: 'overdeck-feature-min-865-api-1', status: 'Exited (255) 3 days ago', state: 'exited', composeProject: 'overdeck-feature-min-865' }),
    ], { now });

    expect(health.healthy).toBe(false);
    expect(health.reasons[0]).toContain('overdeck-feature-min-865-api-1 service exited (255)');
  });

  it('counts same-issue containers without a compose-project label by name token', () => {
    const health = evaluateWorkspaceStackHealth('MIN-865', dockerProject, [
      container({ name: 'myn-feature-min-865-api-1', status: 'Exited (1) 2 minutes ago', state: 'exited' }),
    ], { now, composeProjectName: 'myn-feature-min-865' });

    expect(health.healthy).toBe(false);
    expect(health.reasons[0]).toContain('myn-feature-min-865-api-1 service exited (1)');
  });

  it('keeps Up containers healthy', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({ status: 'Up 2 minutes', state: 'running' }),
    ], { now });

    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
  });

  it('marks a Docker workspace unhealthy when no expected stack containers are observed', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [], { now, stackExpected: true });

    expect(health.healthy).toBe(false);
    expect(health.reasons).toEqual(['No Docker containers found for workspace stack pan-1140']);
  });

  it('allows a Docker workspace before its stack has been created', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [], { now, stackExpected: false });

    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
    // Surfaced so UIs can render "not built" instead of a vacuous "healthy".
    expect(health.stackExpected).toBe(false);
  });

  it('reports stackExpected=true for a provisioned Docker workspace', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [], { now, stackExpected: true });

    expect(health.stackExpected).toBe(true);
  });

  it('does not match overlapping issue IDs by substring', () => {
    const health = evaluateWorkspaceStackHealth('PAN-1140', dockerProject, [
      container({
        name: 'overdeck-feature-pan-11400-init-1',
        status: 'Exited (1) 3 minutes ago',
        state: 'exited',
      }),
    ], { now });

    expect(health.healthy).toBe(false);
    expect(health.reasons).toEqual(['No Docker containers found for workspace stack pan-1140']);
  });

  it('infers issue IDs from workspace stack container names', () => {
    expect(inferIssueIdFromStackContainerName('overdeck-feature-pan-1140-init-1')).toBe('PAN-1140');
    expect(inferIssueIdFromStackContainerName('overdeck-feature-pan-11400-init-1')).toBe('PAN-11400');
  });

  it('uses the cached Docker lifecycle snapshot when containers are omitted', async () => {
    recordDockerContainerLifecycleSnapshot([
      container({
        name: 'overdeck-feature-pan-1140-init-1',
        status: 'Exited (1) 3 minutes ago',
        state: 'exited',
      }),
    ], '2026-05-16T23:01:00.000Z');

    const health = await getWorkspaceStackHealth('PAN-1140', { projectConfig: dockerProject });

    expect(health).toEqual({
      healthy: false,
      reasons: ['overdeck-feature-pan-1140-init-1 init exited non-zero (1)'],
      lastObserved: '2026-05-16T23:01:00.000Z',
      // No workspace dir on disk in this test → stack not expected; the failed
      // init container is still reported.
      stackExpected: false,
    });
  });

  it('allows a missing stack when the workspace has not rendered devcontainer state', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'pan-stack-health-'));
    try {
      const workspacePath = join(projectRoot, 'workspaces', 'feature-pan-1140');
      mkdirSync(workspacePath, { recursive: true });

      const health = await getWorkspaceStackHealth('PAN-1140', {
        projectConfig: { ...dockerProject, path: projectRoot },
        containers: [],
        now,
      });

      expect(health).toEqual({
        healthy: true,
        reasons: [],
        lastObserved: now.toISOString(),
        stackExpected: false,
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('marks a missing stack unhealthy after devcontainer state exists', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'pan-stack-health-'));
    try {
      mkdirSync(join(projectRoot, 'workspaces', 'feature-pan-1140', '.devcontainer'), { recursive: true });

      const health = await getWorkspaceStackHealth('PAN-1140', {
        projectConfig: { ...dockerProject, path: projectRoot },
        containers: [],
        now,
      });

      expect(health).toEqual({
        healthy: false,
        reasons: ['No Docker containers found for workspace stack pan-1140'],
        lastObserved: now.toISOString(),
        stackExpected: true,
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('emits only on healthy to unhealthy transitions', () => {
    resetWorkspaceStackHealthTransitionsForTests();

    expect(recordWorkspaceStackHealthTransition('PAN-1140', { healthy: true, reasons: [], lastObserved: now.toISOString() })).toBe(false);
    expect(recordWorkspaceStackHealthTransition('PAN-1140', { healthy: false, reasons: ['broken'], lastObserved: now.toISOString() })).toBe(true);
    expect(recordWorkspaceStackHealthTransition('PAN-1140', { healthy: false, reasons: ['still broken'], lastObserved: now.toISOString() })).toBe(false);
    expect(recordWorkspaceStackHealthTransition('PAN-1140', { healthy: true, reasons: [], lastObserved: now.toISOString() })).toBe(false);
    expect(recordWorkspaceStackHealthTransition('PAN-1140', { healthy: false, reasons: ['broken again'], lastObserved: now.toISOString() })).toBe(true);
  });
});

describe('reclaim-aware health (PAN-5623)', () => {
  const API = 'myn-feature-min-1144-api-1';
  const exitedApi = () => container({ name: API, status: 'Exited (0) 2 minutes ago', state: 'exited' });

  it('reads an exited container named in expectedStopped as healthy and lists it as reclaimed', () => {
    const health = evaluateWorkspaceStackHealth('MIN-1144', dockerProject, [exitedApi()], {
      now,
      expectedStopped: new Set([API]),
    });
    expect(health.healthy).toBe(true);
    expect(health.reasons).toEqual([]);
    expect(health.reclaimed).toEqual([API]);
  });

  it('keeps an exited container outside expectedStopped unhealthy', () => {
    const health = evaluateWorkspaceStackHealth('MIN-1144', dockerProject, [
      exitedApi(),
      container({ name: 'myn-feature-min-1144-fe-1', status: 'Exited (137) 1 minute ago', state: 'exited' }),
    ], { now, expectedStopped: new Set([API]) });
    expect(health.healthy).toBe(false);
    expect(health.reasons).toEqual(['myn-feature-min-1144-fe-1 service exited (137)']);
    expect(health.reclaimed).toEqual([API]);
  });

  it.each(['stack.reclaimed', 'stack.evicted'] as const)('finds no fault in a stack that %s left without containers, but only for reclaimAware reads (PAN-8174)', async (type) => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'pan-stack-health-'));
    try {
      const workspacePath = join(projectRoot, 'workspaces', 'feature-min-1144');
      mkdirSync(join(workspacePath, '.devcontainer'), { recursive: true });
      const options = { projectConfig: { ...dockerProject, path: projectRoot }, containers: [], workspacePath, now, stackExpected: true };
      expect((await getWorkspaceStackHealth('MIN-1144', { ...options, reclaimAware: true })).healthy).toBe(false);

      appendPipelineEntry(workspacePath, { type, issueId: 'MIN-1144', data: { containers: [API] } });

      expect(await getWorkspaceStackHealth('MIN-1144', options)).toMatchObject({ healthy: false, stackExpected: true });
      expect(await getWorkspaceStackHealth('MIN-1144', { ...options, reclaimAware: true })).toMatchObject({ healthy: true, stackExpected: false });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('stays strict by default and turns lenient only for reclaimAware reads of an open reclaim', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'pan-stack-health-'));
    try {
      const workspacePath = join(projectRoot, 'workspaces', 'feature-min-1144');
      mkdirSync(workspacePath, { recursive: true });
      appendPipelineEntry(workspacePath, {
        type: 'stack.reclaimed', issueId: 'MIN-1144', source: 'stack-reclaim', data: { containers: [API] },
      });
      const options = { projectConfig: { ...dockerProject, path: projectRoot }, containers: [exitedApi()], workspacePath, now };

      const strict = await getWorkspaceStackHealth('MIN-1144', options);
      expect(strict.healthy).toBe(false);
      expect(strict.reclaimed).toBeUndefined();

      const aware = await getWorkspaceStackHealth('MIN-1144', { ...options, reclaimAware: true });
      expect(aware.healthy).toBe(true);
      expect(aware.reclaimed).toEqual([API]);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
  it('a reclaim-aware read with the default workspace path records no unhealthy transition (workspace-data line 604)', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'pan-stack-health-'));
    try {
      const workspacePath = join(projectRoot, 'workspaces', 'feature-min-1144');
      mkdirSync(workspacePath, { recursive: true });
      appendPipelineEntry(workspacePath, {
        type: 'stack.reclaimed', issueId: 'MIN-1144', source: 'stack-reclaim', data: { containers: [API] },
      });
      resetWorkspaceStackHealthTransitionsForTests();
      recordWorkspaceStackHealthTransition('MIN-1144', { healthy: true, reasons: [], lastObserved: now.toISOString() });

      const health = await getWorkspaceStackHealth('MIN-1144', {
        projectConfig: { ...dockerProject, path: projectRoot },
        containers: [exitedApi()],
        now,
        emitTransitionActivity: true,
        reclaimAware: true,
      });

      expect(health.healthy).toBe(true);
      expect(health.reclaimed).toEqual([API]);
      // The last recorded state is still healthy, so the next unhealthy read is a fresh transition.
      expect(recordWorkspaceStackHealthTransition('MIN-1144', { healthy: false, reasons: ['broken'], lastObserved: now.toISOString() })).toBe(true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('collectDockerContainerLifecycleSnapshot host-tools gate (PAN-5168)', () => {
  it('fails fast with ENOENT and calls execFile 0 times when docker is missing', async () => {
    setHostToolFinderForTests(() => null);

    const exit = await Effect.runPromiseExit(collectDockerContainerLifecycleSnapshot());

    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      const error = Cause.squash(exit.cause) as NodeJS.ErrnoException;
      expect(error.code).toBe('ENOENT');
    }
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('spawns the resolved path and returns the parsed containers when docker is present', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    mocks.execFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, out: unknown) => void) => {
        cb(null, { stdout: '{"ID":"abc123","Names":"web","Status":"Up 2 hours"}\n', stderr: '' });
      },
    );

    const containers = await Effect.runPromise(collectDockerContainerLifecycleSnapshot());

    expect(containers).toEqual([{ id: 'abc123', name: 'web', status: 'Up 2 hours', state: undefined, createdAt: undefined, composeProject: undefined }]);
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    expect(mocks.execFile.mock.calls[0]?.[0]).toBe('/fake/bin/docker');
  });
});

describe('health after a stack change requires a listing that began after it (PAN-7059)', () => {
  const T0 = Date.parse('2026-12-23T02:28:00.000Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const ISSUES = ['PAN-6948', 'PAN-7012', 'PAN-7048'];
  type Reply = (err: Error | null, out?: { stdout: string; stderr: string }) => void;

  let projectRoot: string;
  /** Each `docker ps` waits here until the test answers it. */
  let listings: Reply[];

  const listingsStarted = (count: number) =>
    eventually(() => expect(listings).toHaveLength(count), { advanceFakeTimers: false });
  const psOutput = (issues: readonly string[], status = 'Up 1 second') => ({
    stdout: issues.map((issue) => `${JSON.stringify({ ID: issue, Names: `overdeck-feature-${issue.toLowerCase()}-dev-1`, Status: status })}\n`).join(''),
    stderr: '',
  });
  const health = (issue: string, listedSince?: number) => getWorkspaceStackHealth(issue, {
    projectConfig: { ...dockerProject, path: projectRoot },
    listedSince,
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    projectRoot = mkdtempSync(join(tmpdir(), 'pan-7059-'));
    for (const issue of ISSUES) {
      mkdirSync(join(projectRoot, 'workspaces', `feature-${issue.toLowerCase()}`, '.devcontainer'), { recursive: true });
    }
    listings = [];
    setHostToolFinderForTests(() => '/fake/bin/docker');
    mocks.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: Reply) => { listings.push(cb); });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('does not use a cached snapshot from before the rebuild', async () => {
    recordDockerContainerLifecycleSnapshot([], iso(T0 - 5_000));

    const read = health('PAN-6948', T0);
    await listingsStarted(1);
    listings[0]!(null, psOutput(ISSUES));

    await expect(read).resolves.toMatchObject({ healthy: true, lastObserved: iso(T0) });
  });

  it('a display read keeps the cached snapshot and runs no docker ps', async () => {
    recordDockerContainerLifecycleSnapshot([], iso(T0 - 5_000));
    await expect(health('PAN-6948')).resolves.toMatchObject({ healthy: false, lastObserved: iso(T0 - 5_000) });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('three concurrent starts share one docker ps', async () => {
    recordDockerContainerLifecycleSnapshot([], iso(T0 - 5_000));

    const reads = ISSUES.map((issue) => health(issue, T0));
    await listingsStarted(1);
    listings[0]!(null, psOutput(ISSUES));

    expect((await Promise.all(reads)).map((read) => read.healthy)).toEqual([true, true, true]);
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
  });

  it('starts that find an older docker ps running wait for it, then share one new listing', async () => {
    const early = health('PAN-6948');
    await listingsStarted(1);

    vi.setSystemTime(T0 + 1_000);
    const reads = ISSUES.map((issue) => health(issue, T0 + 1_000));
    listings[0]!(null, psOutput([]));
    await expect(early).resolves.toMatchObject({ healthy: false });
    await listingsStarted(2);
    listings[1]!(null, psOutput(ISSUES));

    expect((await Promise.all(reads)).map((read) => read.healthy)).toEqual([true, true, true]);
    expect(mocks.execFile).toHaveBeenCalledTimes(2);
  });

  it('still reports a stack that is really unhealthy after the rebuild', async () => {
    const read = health('PAN-6948', T0);
    await listingsStarted(1);
    listings[0]!(null, psOutput(['PAN-6948'], 'Exited (1) 1 second ago'));
    await expect(read).resolves.toMatchObject({
      healthy: false,
      reasons: ['overdeck-feature-pan-6948-dev-1 service exited (1)'],
    });

    vi.setSystemTime(T0 + 1_000);
    const gone = health('PAN-6948', T0 + 1_000);
    await listingsStarted(2);
    listings[1]!(null, psOutput([]));
    await expect(gone).resolves.toMatchObject({
      healthy: false,
      reasons: ['No Docker containers found for workspace stack pan-6948'],
    });
  });

  it('reports a failed docker ps as a failed listing, never as no containers, and caches nothing', async () => {
    recordDockerContainerLifecycleSnapshot([container({ name: 'kept' })], iso(T0 - 5_000));

    const read = health('PAN-6948', T0);
    await listingsStarted(1);
    listings[0]!(new Error('Command failed: docker ps -a\nCannot connect to the Docker daemon\n'));

    await expect(read).resolves.toMatchObject({
      healthy: false,
      reasons: ['Could not list Docker containers for workspace stack pan-6948: Cannot connect to the Docker daemon'],
    });
    expect(getCachedDockerContainerLifecycleSnapshot().map(({ name }) => name)).toEqual(['kept']);

    const slow = health('PAN-6948', T0);
    await listingsStarted(2);
    listings[1]!(Object.assign(new Error('Command failed: docker ps -a\n'), { killed: true, signal: 'SIGTERM' }));
    await expect(slow).resolves.toMatchObject({
      reasons: ['Could not list Docker containers for workspace stack pan-6948: docker ps did not answer in time'],
    });

    const retry = health('PAN-6948', T0);
    await listingsStarted(3);
    listings[2]!(null, psOutput(ISSUES));
    await expect(retry).resolves.toMatchObject({ healthy: true });
  });
});
