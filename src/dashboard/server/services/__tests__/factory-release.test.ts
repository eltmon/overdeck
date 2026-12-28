import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/release/release-engine.js', () => ({ runRelease: vi.fn() }));

import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { runRelease } from '../../../../lib/release/release-engine.js';
import type { GitRunner } from '../../../../lib/cloister/factory-release-git.js';
import {
  acquireReleaseLock,
  listCheckRuns,
  readReleaseHold,
  readRegressionDraft,
  readSnapshot,
  releaseStoreRoot,
  writeSnapshot,
  type ForgeDeploymentStatus,
} from '../../../../lib/cloister/factory-release-store.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import {
  buildRegressionDraft,
  handleDeploymentStatus,
  parseForgeDeployment,
  recheckRelease,
  releaseStatusForCommit,
  releaseStatusForIssue,
  syncReleases,
  verifyRelease,
  type ForgeDeployment,
  type VerifyReleaseDeps,
} from '../factory-release.js';

const SHA_11 = '1'.repeat(40);
const SHA_12 = '2'.repeat(40);
const SHA_OFF = 'e'.repeat(40);

let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  savedHome = process.env.OVERDECK_HOME;
  home = await mkdtemp(join(tmpdir(), 'factory-release-'));
  process.env.OVERDECK_HOME = home;
  vi.mocked(runRelease).mockClear();
});

afterEach(async () => {
  vi.useRealTimers();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

type CheckYaml = { id: string; url: string; expect_body?: string; revision_header?: string; timeout_seconds?: number };

function webProject(checks: CheckYaml[] = [{ id: 'health', url: 'https://app.example.com/healthz', expect_body: 'ok' }]): ProjectConfig {
  return {
    name: 'web',
    path: '/repo/web',
    github_repo: 'acme/web',
    verification: {
      release: {
        enabled: true,
        environments: { production: { recovery_url: 'https://wiki.example.com/runbooks/rollback', checks } },
      },
    },
  } as ProjectConfig;
}

function status(id: number, state: ForgeDeploymentStatus['state']): ForgeDeploymentStatus {
  return { id, state, createdAt: `2026-12-14T10:00:00Z`, description: state === 'failure' ? 'deploy job failed' : null, logUrl: null };
}

function deployment(id: number, sha: string, statuses: ForgeDeploymentStatus[]): ForgeDeployment {
  return { id, sha, ref: 'main', environment: 'production', createdAt: '2026-12-14T10:00:00Z', repo: 'acme/web', statuses };
}

/** A git double: fetch succeeds; a sha in `offBase` is not on origin/main; log lists the deployed commit. */
function fakeGit(offBase: ReadonlySet<string> = new Set(), contains: ReadonlySet<string> = new Set()): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const runner = (async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'fetch') return { stdout: '', code: 0 };
    if (args[0] === 'merge-base' && args[3].startsWith('origin/')) return { stdout: '', code: offBase.has(args[2]) ? 1 : 0 };
    if (args[0] === 'merge-base') return { stdout: '', code: contains.has(`${args[2]}>${args[3]}`) ? 0 : 1 };
    if (args[0] === 'log') {
      const target = args.find((a) => /^[0-9a-f]{40}$/.test(a) || a.includes('..')) ?? '';
      const sha = target.includes('..') ? target.split('..')[1] : target;
      return { stdout: `${sha}\x1fWEB-7: ship it (#70)\n`, code: 0 };
    }
    return { stdout: '', code: 128 };
  }) as GitRunner & { calls: string[][] };
  runner.calls = calls;
  return runner;
}

interface Harness {
  deps: VerifyReleaseDeps;
  forge: Map<number, ForgeDeployment>;
  emitOnce: ReturnType<typeof vi.fn>;
  fetch: ReturnType<typeof vi.fn>;
  git: ReturnType<typeof fakeGit>;
}

function harness(
  options: {
    project?: ProjectConfig | null;
    fetch?: (url: string) => Promise<Response>;
    offBase?: Set<string>;
    contains?: Set<string>;
    /** Advance the clock one second per call, so check runs sort by time. */
    tickingClock?: boolean;
  } = {},
): Harness {
  let ticks = 0;
  const forge = new Map<number, ForgeDeployment>();
  const emitOnce = vi.fn(async () => 'appended' as const);
  const fetchMock = vi.fn(options.fetch ?? (async () => new Response('ok', { status: 200 })));
  const git = fakeGit(options.offBase, options.contains);
  let uuidCounter = 0;
  const project = options.project === undefined ? webProject() : options.project;
  const deps: VerifyReleaseDeps = {
    project: (key) => (key === 'web' ? project : null),
    readDeployment: vi.fn(async (_repo: string, id: number) => {
      const found = forge.get(id);
      if (!found) throw new Error(`deployment ${id} not found`);
      return structuredClone(found);
    }),
    listDeploymentIds: vi.fn(async () => [...forge.keys()].sort((a, b) => b - a)),
    git,
    checks: { fetch: fetchMock as unknown as typeof fetch },
    emitOnce: emitOnce as unknown as VerifyReleaseDeps['emitOnce'],
    now: () => new Date(Date.parse('2026-12-14T10:05:00Z') + (options.tickingClock ? 1000 * ticks++ : 0)),
    uuid: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
    resolveRepo: (fullName) => (fullName === 'acme/web' ? 'web' : null),
    issueProject: (issueId) => (issueId.startsWith('WEB-') ? 'web' : null),
  };
  return { deps, forge, emitOnce, fetch: fetchMock, git };
}

async function holdFiles(): Promise<string[]> {
  const dir = join(releaseStoreRoot(), 'holds');
  return existsSync(dir) ? readdir(dir) : [];
}

describe('verifyRelease', () => {
  it('release applies the configured behavior', async () => {
    const h = harness();
    const { deps, forge, emitOnce } = h;

    // 1. Deployment 12 fails.
    forge.set(12, deployment(12, SHA_12, [status(204, 'in_progress'), status(205, 'failure')]));
    const first = await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 12 } }, deps);
    expect(first).toMatchObject({ status: 'failed', reason: 'deployment-failed', superseded: false });

    // 2. An older deployment's success arrives late.
    forge.set(11, deployment(11, SHA_11, [status(201, 'success')]));
    const late = await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 11 } }, deps);
    expect(late).toMatchObject({ superseded: true });

    // 3. The same failure for 12 is delivered again.
    const duplicate = await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 12 } }, deps);
    expect(duplicate).toMatchObject({ status: 'failed', superseded: false });

    expect(emitOnce).toHaveBeenCalledTimes(1);
    expect(emitOnce.mock.calls[0][0]).toMatchObject({
      id: 'release-failed:web:12',
      level: 'error',
      desktop: true,
      issueId: 'WEB-7',
      message: 'Release failed in production for web at 2222222: deployment-failed. Automatic merges for web are held.',
    });
    expect(emitOnce.mock.calls[0][0].details).toContain('https://wiki.example.com/runbooks/rollback');
    expect(emitOnce.mock.calls[0][0].details).toContain('Overdeck does not roll back.');
    expect(await holdFiles()).toEqual(['web.json']);
    expect(await readReleaseHold('web')).toMatchObject({ deploymentId: 12, sha: SHA_12 });
    expect(await readRegressionDraft('web', 12)).toMatchObject({
      status: 'draft',
      checkRunId: null,
      scenario: { id: 'release-production-deploy', criticality: 'critical', owner: null },
    });
    expect(await readRegressionDraft('web', 11)).toBeNull();
    expect((await readSnapshot('web', 11))?.effects).toBeNull();
    expect((await readSnapshot('web', 12))?.statuses.map((s) => s.id)).toEqual([204, 205]);
    expect(runRelease).not.toHaveBeenCalled();
    const allGit = h.git.calls.flat().join(' ');
    expect(allGit).not.toMatch(/rollback|revert|reset|push/);
  });

  it('records a check whose fetch never answers as unknown/timeout and places no hold', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let fetchCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      fetchCalled = resolve;
    });
    const h = harness({
      project: webProject([{ id: 'health', url: 'https://app.example.com/healthz', timeout_seconds: 5 }]),
      fetch: () => {
        fetchCalled();
        return new Promise<Response>(() => undefined);
      },
    });
    h.forge.set(12, deployment(12, SHA_12, [status(301, 'success')]));
    const pending = verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    await called;
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result).toMatchObject({ status: 'unknown', reason: 'timeout' });
    expect('checkRun' in result ? result.checkRun?.results.map((r) => r.reason) : null).toEqual(['timeout']);
    expect(await holdFiles()).toEqual([]);
    expect(h.emitOnce).toHaveBeenCalledTimes(1);
    expect(h.emitOnce.mock.calls[0][0]).toMatchObject({ id: 'release-unknown:web:12', level: 'warn' });
  });

  it('never reports verified when the revision header names another commit', async () => {
    const h = harness({
      project: webProject([{ id: 'health', url: 'https://app.example.com/healthz', revision_header: 'x-app-revision' }]),
      fetch: async () => new Response('ok', { status: 200, headers: { 'x-app-revision': SHA_11 } }),
    });
    h.forge.set(12, deployment(12, SHA_12, [status(301, 'success')]));
    const result = await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(result).toMatchObject({ status: 'unknown', reason: 'revision-mismatch' });
    expect(await holdFiles()).toEqual([]);
  });

  it('marks a deployment that is not on the base branch unknown and runs no check', async () => {
    const h = harness({ offBase: new Set([SHA_OFF]) });
    h.forge.set(12, deployment(12, SHA_OFF, [status(301, 'success')]));
    const result = await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(result).toMatchObject({ status: 'unknown', reason: 'not-on-base-branch' });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await holdFiles()).toEqual([]);
  });

  it('verifies a passing deployment, writes one check run and stores the changes', async () => {
    const h = harness();
    h.forge.set(12, deployment(12, SHA_12, [status(300, 'in_progress'), status(301, 'success')]));
    const result = await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(result).toMatchObject({ status: 'verified', superseded: false, checkRun: { outcome: 'verified', trigger: 'deployment' } });
    const snapshot = await readSnapshot('web', 12);
    expect(snapshot?.correlation).toMatchObject({ baseBranch: 'main', onBase: true, previousSha: null });
    expect(snapshot?.correlation?.changes).toEqual([{ sha: SHA_12, subject: 'WEB-7: ship it (#70)', issueId: 'WEB-7', pr: 70 }]);
    expect(snapshot?.effects).toEqual({ state: 'verified', appliedAt: '2026-12-14T10:05:00.000Z' });
    expect(h.emitOnce.mock.calls.map((c) => c[0].id)).toEqual(['release-verified:web:12']);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns ignored, unavailable and unsupported-layout without writing anything', async () => {
    const h = harness();
    h.forge.set(12, { ...deployment(12, SHA_12, [status(301, 'success')]), environment: 'staging' });
    expect(await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps)).toEqual({ status: 'ignored' });
    expect(await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 99 }, h.deps)).toEqual({
      status: 'unavailable',
      reason: 'deployment 99 not found',
    });
    h.forge.set(13, { ...deployment(13, SHA_12, [status(301, 'success')]), repo: 'evil/web' });
    expect(await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 13 }, h.deps)).toEqual({
      status: 'unavailable',
      reason: 'repository-mismatch',
    });
    const poly = harness({ project: { ...webProject(), workspace: { type: 'polyrepo' } } as ProjectConfig });
    expect(await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, poly.deps)).toEqual({
      status: 'unsupported-layout',
    });
    expect(existsSync(releaseStoreRoot())).toBe(false);
  });

  it('reads the deployment of a message as work of the kind verification (PAN-7796)', async () => {
    const h = harness();
    h.forge.set(12, deployment(12, SHA_12, [status(205, 'failure')]));
    const read = h.deps.readDeployment!;
    const seen: unknown[] = [];
    h.deps.readDeployment = async (repo, id) => {
      seen.push(currentGitHubEvent()?.kind, currentGitHubEvent()?.subject);
      return read(repo, id);
    };
    await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 12 } }, h.deps);
    expect(seen.slice(0, 2)).toEqual(['verification', 'deployment 12 of acme/web']);
    expect(new Set(seen)).toHaveLength(2);
  });

  it('emits one unavailable warning on the webhook path and ignores unusable payloads', async () => {
    const h = harness();
    expect(await handleDeploymentStatus({ repository: { full_name: 'other/repo' }, deployment: { id: 1 } }, h.deps)).toBeNull();
    expect(await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 'x' } }, h.deps)).toBeNull();
    expect(await handleDeploymentStatus(null, h.deps)).toBeNull();
    const result = await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 77 } }, h.deps);
    expect(result).toEqual({ status: 'unavailable', reason: 'deployment 77 not found' });
    expect(h.emitOnce).toHaveBeenCalledTimes(1);
    expect(h.emitOnce.mock.calls[0][0]).toMatchObject({
      id: 'release-unavailable:web:77',
      level: 'warn',
      message: 'Could not read deployment 77 of acme/web from GitHub (deployment 77 not found). Run pan rollout sync web to retry.',
    });
  });
});

describe('parseForgeDeployment', () => {
  const deploymentJson = {
    id: 12,
    sha: SHA_12,
    ref: 'main',
    environment: 'production',
    created_at: '2026-12-14T10:00:00Z',
    repository_url: 'https://api.github.com/repos/acme/web',
    environment_url: 'https://evil.example.com/',
  };
  it('validates every field and keeps no URL to probe', () => {
    const parsed = parseForgeDeployment(deploymentJson, [
      { id: 2, state: 'success', created_at: 't', description: 'ok', log_url: 'https://ci.example.com/2', target_url: 'https://x' },
      { id: 1, state: 'in_progress', created_at: 't' },
    ]);
    expect(parsed).toEqual({
      id: 12,
      sha: SHA_12,
      ref: 'main',
      environment: 'production',
      createdAt: '2026-12-14T10:00:00Z',
      repo: 'acme/web',
      statuses: [
        { id: 1, state: 'in_progress', createdAt: 't', description: null, logUrl: null },
        { id: 2, state: 'success', createdAt: 't', description: 'ok', logUrl: 'https://ci.example.com/2' },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain('evil.example.com');
  });

  it('rejects a short sha or an unknown status state', () => {
    expect(() => parseForgeDeployment({ ...deploymentJson, sha: 'abc' }, [])).toThrow(/sha/);
    expect(() => parseForgeDeployment(deploymentJson, [{ id: 1, state: 'exploded', created_at: 't' }])).toThrow(/state/);
  });
});

describe('buildRegressionDraft', () => {
  it('names the first failing check and keeps the redacted trace', () => {
    const draft = buildRegressionDraft({
      snapshot: {
        version: 1,
        projectKey: 'web',
        repo: 'acme/web',
        deploymentId: 4211,
        environment: 'production',
        sha: '1a2b3c4' + '0'.repeat(33),
        ref: 'main',
        createdAt: 't',
        statuses: [status(1, 'success')],
        correlation: null,
        effects: null,
        observedAt: 't',
      },
      checkRun: {
        version: 1,
        checkRunId: '00000000-0000-4000-8000-000000000001',
        projectKey: 'web',
        deploymentId: 4211,
        environment: 'production',
        sha: '1a2b3c4' + '0'.repeat(33),
        trigger: 'deployment',
        outcome: 'failed',
        reason: 'body-mismatch',
        results: [
          { id: 'health', url: 'https://app.example.com/healthz', method: 'GET', outcome: 'fail', reason: 'body-mismatch', status: 200, revision: null, durationMs: 3, bodyExcerpt: 'down' },
        ],
        startedAt: 't',
        finishedAt: 't',
      },
      environment: {
        name: 'production',
        recoveryUrl: 'https://wiki.example.com/runbooks/rollback',
        settleMs: 0,
        invalid: null,
        checks: [{ id: 'health', url: 'https://app.example.com/healthz', method: 'GET', expectStatus: 200, expectBody: '"ok"', revisionHeader: null, timeoutMs: 10_000 }],
      },
      now: new Date('2026-12-14T10:00:00Z'),
    });
    expect(draft.scenario).toEqual({
      id: 'release-production-health',
      title: 'production: health after release 1a2b3c4',
      version: '1',
      expected: 'GET https://app.example.com/healthz returns 200 and contains "ok"',
      owner: null,
      criticality: 'critical',
      environment: 'production',
      runner: { path: 'tests/acceptance/release-production-health.mjs' },
    });
    expect(draft.checkRunId).toBe('00000000-0000-4000-8000-000000000001');
    expect(draft.trace.failing).toHaveLength(1);
    expect(draft.recoveryUrl).toBe('https://wiki.example.com/runbooks/rollback');
  });
});

describe('retry, refusal, sync and issue status', () => {
  it('release preserves state on refusal or retry', async () => {
    let answer = () => new Response('down', { status: 500 });
    const h = harness({ fetch: async () => answer(), tickingClock: true });
    h.forge.set(12, deployment(12, SHA_12, [status(301, 'success')]));

    // Refusal: the lock is held, so nothing is written and nobody is notified.
    const lock = await acquireReleaseLock('web', 12);
    expect(await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps)).toEqual({
      status: 'refused',
      reason: 'in-flight',
    });
    expect(await readSnapshot('web', 12)).toBeNull();
    expect(await listCheckRuns('web', 12)).toEqual([]);
    expect(h.emitOnce).not.toHaveBeenCalled();
    await lock?.release();

    // First check run fails.
    const first = await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(first).toMatchObject({ status: 'failed', reason: 'status-mismatch' });
    const firstId = 'checkRun' in first ? first.checkRun?.checkRunId : undefined;
    const firstPath = join(releaseStoreRoot(), 'deployments', 'web', '12', 'checks', `${firstId}.json`);
    const firstBytes = await readFile(firstPath);

    // A recheck fails again: a second check run, no second notification.
    const second = await recheckRelease('web', 12, h.deps);
    expect(second).toMatchObject({ status: 'failed', checkRun: { trigger: 'recheck', replayOf: firstId } });
    expect((await readFile(firstPath)).equals(firstBytes)).toBe(true);
    expect(h.emitOnce.mock.calls.map((c) => c[0].id)).toEqual(['release-failed:web:12']);

    // A third, passing recheck: verified, notified once, and the hold stays.
    answer = () => new Response('ok', { status: 200 });
    const third = await recheckRelease('web', 12, h.deps);
    expect(third).toMatchObject({ status: 'verified', checkRun: { replayOf: 'checkRun' in second ? second.checkRun?.checkRunId : '' } });
    expect(await listCheckRuns('web', 12)).toHaveLength(3);
    expect((await readFile(firstPath)).equals(firstBytes)).toBe(true);
    expect(h.emitOnce.mock.calls.map((c) => c[0].id)).toEqual(['release-failed:web:12', 'release-verified:web:12']);
    expect(h.emitOnce.mock.calls[1][0].message).toContain('The release hold on web is still active.');
    expect(await holdFiles()).toEqual(['web.json']);

    // Control: the same deployment for a project without verification.release.
    await rm(releaseStoreRoot(), { recursive: true, force: true });
    const off = harness({ project: { name: 'web', path: '/repo/web', github_repo: 'acme/web' } as ProjectConfig });
    off.forge.set(12, deployment(12, SHA_12, [status(301, 'success')]));
    expect(await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, off.deps)).toEqual({ status: 'disabled' });
    expect(await handleDeploymentStatus({ repository: { full_name: 'acme/web' }, deployment: { id: 12 } }, off.deps)).toEqual({
      status: 'disabled',
    });
    expect(off.deps.readDeployment).not.toHaveBeenCalled();
    expect(off.git.calls).toEqual([]);
    expect(off.fetch).not.toHaveBeenCalled();
    expect(off.emitOnce).not.toHaveBeenCalled();
    expect(existsSync(releaseStoreRoot())).toBe(false);
    expect(await syncReleases('web', off.deps)).toEqual([]);
  });

  it('sync records an old failure without side effects and checks only the newest terminal deployment', async () => {
    const h = harness();
    h.forge.set(10, deployment(10, SHA_OFF.replace(/e/g, 'a'), [status(100, 'failure')]));
    h.forge.set(11, deployment(11, SHA_11, [status(110, 'success')]));
    const entries = await syncReleases('web', h.deps);
    expect(h.deps.listDeploymentIds).toHaveBeenCalledTimes(1);
    expect(entries.map((e) => [e.deploymentId, e.result.status])).toEqual([
      [10, 'failed'],
      [11, 'verified'],
    ]);
    expect(await readSnapshot('web', 10)).not.toBeNull();
    expect(await readSnapshot('web', 11)).not.toBeNull();
    expect(await listCheckRuns('web', 10)).toEqual([]);
    expect(await listCheckRuns('web', 11)).toHaveLength(1);
    expect(await holdFiles()).toEqual([]);
    expect(await readRegressionDraft('web', 10)).toBeNull();
    expect(h.emitOnce.mock.calls.map((c) => c[0].id)).toEqual(['release-verified:web:11']);
  });

  it('applies the effects of a stored failed snapshot whose effects were never recorded (restart)', async () => {
    const h = harness();
    const failed = deployment(12, SHA_12, [status(301, 'success'), status(302, 'failure')]);
    h.forge.set(12, failed);
    await writeSnapshot({
      version: 1,
      projectKey: 'web',
      repo: 'acme/web',
      deploymentId: 12,
      environment: 'production',
      sha: SHA_12,
      ref: 'main',
      createdAt: failed.createdAt,
      statuses: failed.statuses,
      correlation: { baseBranch: 'main', onBase: true, previousSha: null, changes: [], truncated: false },
      effects: null,
      observedAt: failed.createdAt,
    });
    const result = await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(result).toMatchObject({ status: 'failed', reason: 'deployment-failed' });
    expect(await holdFiles()).toEqual(['web.json']);
    expect(await readRegressionDraft('web', 12)).not.toBeNull();
    expect(h.emitOnce).toHaveBeenCalledTimes(1);
    expect((await readSnapshot('web', 12))?.effects?.state).toBe('failed');
  });

  it('starts the check run in the same call when the success status appears only on the re-read', async () => {
    const h = harness();
    let reads = 0;
    h.deps.readDeployment = vi.fn(async () => {
      reads += 1;
      return reads === 1
        ? deployment(12, SHA_12, [status(300, 'in_progress')])
        : deployment(12, SHA_12, [status(300, 'in_progress'), status(301, 'success')]);
    });
    const result = await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(reads).toBe(2);
    expect(result).toMatchObject({ status: 'verified', checkRun: { outcome: 'verified' } });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('reports an issue as verified, merged, failed, deployed or unknown', async () => {
    const M1 = 'c'.repeat(40);
    const M2 = 'd'.repeat(40);
    const M3 = 'f'.repeat(40);
    const contains = new Set([`${M1}>${SHA_11}`, `${M3}>${SHA_12}`]);
    const h = harness({ contains });
    h.forge.set(11, deployment(11, SHA_11, [status(110, 'success')]));
    await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 11 }, h.deps);

    const prs: Record<string, string | null> = { 'WEB-1': M1, 'WEB-2': M2, 'WEB-3': M3, 'WEB-4': null };
    h.deps.readPullRequest = async (issueId) => ({ mergeCommit: prs[issueId] });
    expect(await releaseStatusForIssue('WEB-1', h.deps)).toEqual([
      { environment: 'production', status: 'verified', reason: 'checks-passed', deploymentId: 11 },
    ]);
    expect(await releaseStatusForIssue('WEB-2', h.deps)).toEqual([{ environment: 'production', status: 'merged' }]);
    expect(await releaseStatusForIssue('WEB-4', h.deps)).toEqual([
      { environment: 'production', status: 'unknown', reason: 'no-merge-commit' },
    ]);

    h.forge.set(12, deployment(12, SHA_12, [status(120, 'failure')]));
    await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 12 }, h.deps);
    expect(await releaseStatusForIssue('WEB-3', h.deps)).toEqual([
      { environment: 'production', status: 'failed', reason: 'deployment-failed', deploymentId: 12 },
    ]);
    h.deps.readPullRequest = async () => {
      throw new Error('forge down');
    };
    expect(await releaseStatusForIssue('WEB-3', h.deps)).toEqual([
      { environment: 'production', status: 'unknown', reason: 'no-merge-commit' },
    ]);
    expect(await releaseStatusForIssue('OTHER-1', h.deps)).toEqual([{ environment: '*', status: 'unknown', reason: 'disabled' }]);

    // No checks configured: the current deployment that contains the change is deployed.
    await rm(releaseStoreRoot(), { recursive: true, force: true });
    const bare = harness({ project: webProject([]), contains });
    bare.forge.set(11, deployment(11, SHA_11, [status(110, 'success')]));
    await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 11 }, bare.deps);
    bare.deps.readPullRequest = async () => ({ mergeCommit: M1 });
    expect(await releaseStatusForIssue('WEB-1', bare.deps)).toEqual([
      { environment: 'production', status: 'deployed', reason: 'no-checks', deploymentId: 11 },
    ]);
  });

  describe('releaseStatusForCommit', () => {
    const COMMIT = 'c'.repeat(40);

    it('answers each environment in config order, one of them behind', async () => {
      const project = webProject([]);
      const environments = project.verification!.release!.environments!;
      environments.staging = { ...environments.production! };
      const h = harness({ project, contains: new Set([`${COMMIT}>${SHA_11}`]) });
      h.forge.set(11, deployment(11, SHA_11, [status(110, 'success')]));
      h.forge.set(12, { ...deployment(12, SHA_12, [status(120, 'success')]), environment: 'staging' });
      for (const deploymentId of [11, 12]) await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId }, h.deps);

      expect(await releaseStatusForCommit('web', COMMIT.toUpperCase(), h.deps)).toEqual([
        { environment: 'production', status: 'deployed', reason: 'no-checks', deploymentId: 11, contained: true },
        { environment: 'staging', status: 'merged', contained: false },
      ]);
    });

    it('says that the current deployment contains the commit while a newer one failed', async () => {
      const h = harness({ contains: new Set([`${COMMIT}>${SHA_11}`, `${COMMIT}>${SHA_12}`]) });
      h.forge.set(11, deployment(11, SHA_11, [status(110, 'success')]));
      h.forge.set(12, deployment(12, SHA_12, [status(120, 'failure')]));
      for (const deploymentId of [11, 12]) await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId }, h.deps);

      expect(await releaseStatusForCommit('web', COMMIT, h.deps)).toEqual([
        { environment: 'production', status: 'failed', reason: 'deployment-failed', deploymentId: 12, contained: true },
      ]);
      h.deps.readPullRequest = async () => ({ mergeCommit: COMMIT });
      expect((await releaseStatusForIssue('WEB-1', h.deps))[0]).not.toHaveProperty('contained');
    });

    it('cannot tell without release checks, without a merge commit, or when git does not answer', async () => {
      const h = harness();
      expect(await releaseStatusForCommit('other', COMMIT, h.deps)).toEqual([
        { environment: '*', status: 'unknown', reason: 'disabled', contained: null },
      ]);
      for (const commit of [null, 'main']) {
        expect(await releaseStatusForCommit('web', commit, h.deps)).toEqual([
          { environment: 'production', status: 'unknown', reason: 'no-merge-commit', contained: null },
        ]);
      }
      h.forge.set(11, deployment(11, SHA_11, [status(110, 'success')]));
      await verifyRelease({ projectKey: 'web', repo: 'acme/web', deploymentId: 11 }, h.deps);
      h.deps.git = async () => ({ stdout: '', code: 128 });
      expect(await releaseStatusForCommit('web', COMMIT, h.deps)).toMatchObject([
        { environment: 'production', status: 'unknown', reason: 'revision-unresolved', contained: null },
      ]);
    });
  });
});
