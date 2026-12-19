/**
 * PAN-6669 WI-8: the timelapse build service (PRD D5, D6) with fake git and
 * fake layers — single-flight builds, cache hits with one rev-parse, head
 * changes, attribution refresh, the failure memo and non-git targets.
 */
import { unpack, type PackedTimelapseData, type TimelapseData } from '@overdeck/timelapse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProjectConfig } from '../../../../lib/projects.js';
import type { CommitMeta } from '../../../../lib/timelapse/commit-meta.js';
import type { SpendIndex } from '../../../../lib/timelapse/spend-index.js';
import type { WorkspaceRow } from '../../../../lib/workspaces/types.js';
import { createTimelapseBuildService, type BuildDeps, type GitLayer, type TimelapseBuildResult } from '../timelapse-builds.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const FORK = 'f'.repeat(40);
const T0 = Date.parse('2026-12-01T00:00:00Z') / 1000;

function gitLayer(sha: string): GitLayer {
  const data: TimelapseData = {
    schemaVersion: 1,
    meta: { title: 'alpha', ref: sha, refDate: T0 + 200 },
    events: [
      { t: T0 + 100, path: 'a.ts', action: 'A', commit: 'c1' },
      { t: T0 + 200, path: 'b.ts', action: 'A', commit: sha },
    ],
  };
  const commits = new Map<string, CommitMeta>([
    ['c1', { sha: 'c1', t: T0 + 100, subject: 'PAN-1: one (#5)', body: '', attribution: null, subjectIssue: 'PAN-1', prNumber: 5 }],
    [sha, { sha, t: T0 + 200, subject: 'chore: two', body: '', attribution: null, subjectIssue: null, prNumber: null }],
  ]);
  return { data, commits };
}

function project(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return { name: 'Alpha', path: '/repos/alpha', ...overrides } as ProjectConfig;
}

function workspace(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: 'ws-1', projectId: 'alpha', kind: 'issue', origin: 'pipeline', name: 'feature-pan-7', path: '/repos/alpha/workspaces/feature-pan-7',
    branchName: 'feature/pan-7', parentBranch: 'main', parentBranchGuessed: false, isGitRepository: true, issueId: 'PAN-7',
    layoutConfig: null, runCommand: null, isFavorite: false, isArchived: false, title: null, createdAt: 0, lastAccessedAt: 0,
    ...overrides,
  };
}

interface Harness {
  deps: BuildDeps;
  head: { sha: string };
  gitCalls: string[][];
  buildGit: ReturnType<typeof vi.fn>;
  attribute: ReturnType<typeof vi.fn>;
  catchUp: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<BuildDeps> = {}): Harness {
  const head = { sha: SHA_A };
  const gitCalls: string[][] = [];
  const catchUp = vi.fn(async () => {});
  const spend: SpendIndex = {
    catchUp,
    days: () => new Map([[T0, new Map([['PAN-1', 2], ['PAN-7', 3], ['OTHER-1', 50]])]]),
  };
  const buildGit = vi.fn(async ({ ref }: { ref: string }) => gitLayer(ref));
  const attribute = vi.fn(async (commits: Iterable<CommitMeta>) =>
    Object.fromEntries([...commits].map((c) => [c.sha, { agent: 'Unattributed', model: 'Unknown', harness: 'Unknown', issue: 'No issue' }])),
  );
  const deps: BuildDeps = {
    git: async (_repo, args) => {
      gitCalls.push([...args]);
      if (args[0] === 'rev-parse' && args.includes('--quiet')) return '';
      if (args[0] === 'rev-parse') return `${head.sha}\n`;
      if (args[0] === 'merge-base') return `${FORK}\n`;
      if (args[0] === 'show') return `${T0 + 150}\n`;
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    buildGit,
    attribute,
    spendIndex: () => spend,
    projectResolver: async () => ({ prefixToProject: new Map([['PAN', 'alpha']]), sessionToProject: new Map() }),
    getProject: (key) => (key === 'alpha' ? project() : null),
    getWorkspace: (id) => (id === 'ws-1' ? workspace() : null),
    pathExists: async () => true,
    defaultBranch: () => 'main',
    ...overrides,
  };
  return { deps, head, gitCalls, buildGit, attribute, catchUp };
}

function ready(result: TimelapseBuildResult): Extract<TimelapseBuildResult, { status: 'ready' }> {
  if (result.status !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(result)}`);
  return result;
}

const PROJECT = { kind: 'project', projectKey: 'alpha' } as const;
const WORKSPACE = { kind: 'workspace', workspaceId: 'ws-1' } as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-18T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createTimelapseBuildService', () => {
  it('joins one build from concurrent gets and reports phase git', async () => {
    const h = harness();
    const service = createTimelapseBuildService(h.deps);
    const [first, second] = await Promise.all([service.get(PROJECT), service.get(PROJECT)]);
    expect(first).toMatchObject({ status: 'building', phase: 'git' });
    expect(second).toMatchObject({ status: 'building' });
    await service.idle();
    expect(h.buildGit).toHaveBeenCalledTimes(1);
    expect(h.buildGit).toHaveBeenCalledWith({ repo: '/repos/alpha', ref: SHA_A, title: 'Alpha' });
  });

  it('answers a built head with one rev-parse, no build and one spend catch-up', async () => {
    const h = harness();
    const service = createTimelapseBuildService(h.deps);
    await service.get(PROJECT);
    await service.idle();
    h.gitCalls.length = 0;
    h.buildGit.mockClear();
    h.catchUp.mockClear();

    const result = ready(await service.get(PROJECT));
    expect(h.gitCalls).toEqual([['rev-parse', '--verify', '--end-of-options', 'main^{commit}']]);
    expect(h.buildGit).not.toHaveBeenCalled();
    expect(h.catchUp).toHaveBeenCalledTimes(1);
    expect(result.headSha).toBe(SHA_A);
    expect(result.forkT).toBeNull();

    const data = unpack(result.data as PackedTimelapseData);
    expect(Object.keys(data.attributes ?? {}).sort()).toEqual([SHA_A, 'c1'].sort());
    expect(data.tracks?.map((t) => t.id)).toEqual(['prs', 'spend']);
    // The project's buckets only: PAN-1 belongs to alpha, OTHER-1 does not, PAN-7 does.
    expect(data.tracks?.find((t) => t.id === 'spend')?.points.map((p) => p.value)).toEqual([5]);
  });

  it('rebuilds when the head moves', async () => {
    const h = harness();
    const service = createTimelapseBuildService(h.deps);
    await service.get(PROJECT);
    await service.idle();
    h.head.sha = SHA_B;
    expect(await service.get(PROJECT)).toMatchObject({ status: 'building', phase: 'git' });
    await service.idle();
    expect(h.buildGit).toHaveBeenCalledTimes(2);
    expect(ready(await service.get(PROJECT)).headSha).toBe(SHA_B);
  });

  it('rebuilds attribution older than 10 minutes while serving the old one', async () => {
    const h = harness();
    const service = createTimelapseBuildService(h.deps);
    await service.get(PROJECT);
    await service.idle();
    expect(h.attribute).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
    ready(await service.get(PROJECT));
    expect(h.attribute).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    ready(await service.get(PROJECT));
    await service.idle();
    expect(h.attribute).toHaveBeenCalledTimes(2);
    expect(h.buildGit).toHaveBeenCalledTimes(1);
  });

  it('remembers a failed build for 30 s, then retries', async () => {
    const h = harness();
    h.buildGit.mockRejectedValueOnce(new Error('git log exploded'));
    const service = createTimelapseBuildService(h.deps);
    expect(await service.get(PROJECT)).toMatchObject({ status: 'building' });
    await service.idle();
    expect(await service.get(PROJECT)).toEqual({ status: 'failed', error: 'git log exploded' });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(await service.get(PROJECT)).toMatchObject({ status: 'failed' });
    expect(h.buildGit).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await service.get(PROJECT)).toMatchObject({ status: 'building', phase: 'git' });
    await service.idle();
    expect(h.buildGit).toHaveBeenCalledTimes(2);
    ready(await service.get(PROJECT));
  });

  it('answers not-git for a non-git workspace and a polyrepo project', async () => {
    const h = harness({
      getWorkspace: () => workspace({ isGitRepository: false }),
      getProject: () => project({ workspace: { type: 'polyrepo' } }),
    });
    const service = createTimelapseBuildService(h.deps);
    expect(await service.get(WORKSPACE)).toEqual({ status: 'not-git' });
    expect(await service.get(PROJECT)).toEqual({ status: 'not-git' });
    expect(h.gitCalls).toEqual([]);
  });

  it('answers not-found for unknown targets and a missing workspace path', async () => {
    const service = createTimelapseBuildService(harness().deps);
    expect(await service.get({ kind: 'project', projectKey: 'nope' })).toEqual({ status: 'not-found', error: 'unknown-project' });
    expect(await service.get({ kind: 'workspace', workspaceId: 'nope' })).toEqual({ status: 'not-found', error: 'unknown-workspace' });
    const missing = createTimelapseBuildService(harness({ pathExists: async () => false }).deps);
    expect(await missing.get(WORKSPACE)).toEqual({ status: 'not-found', error: 'workspace-path-missing' });
  });

  it('gives a workspace its fork point milestone and its issue spend', async () => {
    const h = harness();
    const service = createTimelapseBuildService(h.deps);
    await service.get(WORKSPACE);
    await service.idle();
    const result = ready(await service.get(WORKSPACE));
    expect(result.forkT).toBe(T0 + 150);
    const data = unpack(result.data as PackedTimelapseData);
    expect(data.milestones).toEqual([{ t: T0 + 150, label: 'Left main' }]);
    expect(data.tracks?.find((t) => t.id === 'spend')?.points.map((p) => p.value)).toEqual([3]);
    expect(h.gitCalls).toContainEqual(['merge-base', SHA_A, 'main']);
  });
});
