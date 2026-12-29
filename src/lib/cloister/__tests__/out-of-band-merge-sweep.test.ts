/**
 * PAN-5967: a non-GitHub-tracked issue merged by hand reaches the post-merge
 * lifecycle through the out-of-band merge sweep, once, and only when the merge
 * oracle confirms it and the journal shows the work reached review.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import type { PipelineJournalEntry } from '../pipeline-journal.js';
import {
  __resetOutOfBandMergeStateForTests,
  tickOutOfBandMerges,
  type OutOfBandMergeDeps,
} from '../out-of-band-merge-sweep.js';

const resolveProjectReposForIssue = vi.hoisted(() => vi.fn());
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  resolveProjectReposForIssue,
}));
const readRepoMergeRequests = vi.hoisted(() => vi.fn());
vi.mock('../../overdeck/gitlab-mr-listing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../overdeck/gitlab-mr-listing.js')>()),
  readRepoMergeRequests,
}));

const resting = vi.hoisted(() => ({ issues: [] as string[] }));
vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  return { ...actual, resolveProjectFromIssueSync: (issueId: string) => (resting.issues.includes(issueId) ? { projectKey: 'resting', projectName: 'Resting', projectPath: '/resting' } : actual.resolveProjectFromIssueSync(issueId)) };
});

let workspaceDir: string;

function entry(type: PipelineJournalEntry['type']): PipelineJournalEntry {
  return { type, issueId: 'MIN-1142', at: '2026-12-01T10:00:00.000Z', source: 'test' } as PipelineJournalEntry;
}

function deps(overrides: Partial<OutOfBandMergeDeps> = {}): OutOfBandMergeDeps & {
  verifyMerged: ReturnType<typeof vi.fn>;
  runLifecycle: ReturnType<typeof vi.fn>;
} {
  return {
    listWorkspaces: () => [{ issueId: 'MIN-1142', kind: 'issue' }],
    isGitHubTracked: () => false,
    resolveProjectPath: () => '/projects/myn',
    workspacePath: () => workspaceDir,
    readJournal: () => [entry('review.requested'), entry('review.verdict')],
    hasOpenMember: async () => false,
    verifyMerged: vi.fn(async () => ({ merged: true, reason: 'Forge confirms merge complete for api, infra' })),
    runLifecycle: vi.fn(async () => undefined),
    log: vi.fn(),
    ...overrides,
  } as OutOfBandMergeDeps & { verifyMerged: ReturnType<typeof vi.fn>; runLifecycle: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  __resetOutOfBandMergeStateForTests();
  workspaceDir = mkdtempSync(join(tmpdir(), 'oob-merge-'));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe('tickOutOfBandMerges', () => {
  it('runs the post-merge lifecycle for a confirmed merge, then never again in this process', async () => {
    const d = deps();

    const actions = await tickOutOfBandMerges(d);

    expect(d.verifyMerged).toHaveBeenCalledWith('MIN-1142', '/projects/myn');
    expect(d.runLifecycle).toHaveBeenCalledExactlyOnceWith('MIN-1142', '/projects/myn');
    expect(actions).toEqual([
      'MIN-1142: merged outside Overdeck (Forge confirms merge complete for api, infra) — running the post-merge lifecycle',
    ]);

    await tickOutOfBandMerges(d);
    expect(d.verifyMerged).toHaveBeenCalledOnce();
    expect(d.runLifecycle).toHaveBeenCalledOnce();
  });

  it('does not run the lifecycle when the oracle says unmerged, and asks again next tick', async () => {
    const d = deps({ verifyMerged: vi.fn(async () => ({ merged: false, reason: 'api has 2 commits ahead' })) });

    expect(await tickOutOfBandMerges(d)).toEqual([]);
    await tickOutOfBandMerges(d);

    expect(d.verifyMerged).toHaveBeenCalledTimes(2);
    expect(d.runLifecycle).not.toHaveBeenCalled();
  });

  it('asks nothing about an issue of a project that rests, and finds its merge after the project woke up (PAN-7684)', async () => {
    const hasOpenMember = vi.fn(async () => false);
    const d = deps({ hasOpenMember });
    resting.issues = ['MIN-1142'];
    setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
    try {
      expect(await tickOutOfBandMerges(d)).toEqual([]);
      expect(hasOpenMember).not.toHaveBeenCalled();
      expect(d.verifyMerged).not.toHaveBeenCalled();
    } finally {
      setResting(NOTHING_RESTS, 0);
      resting.issues = [];
    }
    await tickOutOfBandMerges(d);
    expect(d.runLifecycle).toHaveBeenCalledTimes(1);
  });

  it('skips GitHub-tracked issues, which the pull_request webhook covers', async () => {
    const d = deps({ isGitHubTracked: () => true });
    await tickOutOfBandMerges(d);
    expect(d.verifyMerged).not.toHaveBeenCalled();
  });

  it('skips an issue whose journal never reached review (a recreated workspace of a reopened issue)', async () => {
    const d = deps({ readJournal: () => [entry('planning.finalized')] });
    await tickOutOfBandMerges(d);
    expect(d.verifyMerged).not.toHaveBeenCalled();
  });

  it('skips an issue whose journal already records merge.completed', async () => {
    const d = deps({ readJournal: () => [entry('review.requested'), entry('merge.completed')] });
    await tickOutOfBandMerges(d);
    expect(d.verifyMerged).not.toHaveBeenCalled();
  });

  it('skips non-issue workspaces, unresolved projects and missing workspace directories', async () => {
    const mainRow = deps({ listWorkspaces: () => [{ issueId: null, kind: 'main' }] });
    await tickOutOfBandMerges(mainRow);
    expect(mainRow.verifyMerged).not.toHaveBeenCalled();

    const noProject = deps({ resolveProjectPath: () => null });
    await tickOutOfBandMerges(noProject);
    expect(noProject.verifyMerged).not.toHaveBeenCalled();

    const noDir = deps({ workspacePath: () => join(workspaceDir, 'gone') });
    await tickOutOfBandMerges(noDir);
    expect(noDir.verifyMerged).not.toHaveBeenCalled();
  });

  it('checks each issue once per tick even with several workspace rows', async () => {
    const d = deps({
      listWorkspaces: () => [{ issueId: 'MIN-1142', kind: 'issue' }, { issueId: 'min-1142', kind: 'issue' }],
      verifyMerged: vi.fn(async () => ({ merged: false, reason: 'open' })),
    });
    await tickOutOfBandMerges(d);
    expect(d.verifyMerged).toHaveBeenCalledOnce();
  });

  it('reports a failed check and goes on to the next issue', async () => {
    const d = deps({
      listWorkspaces: () => [{ issueId: 'MIN-1', kind: 'issue' }, { issueId: 'MIN-2', kind: 'issue' }],
      verifyMerged: vi.fn(async (issueId: string) => {
        if (issueId === 'MIN-1') throw new Error('glab timed out');
        return { merged: true, reason: 'merged' };
      }),
    });

    const actions = await tickOutOfBandMerges(d);

    expect(actions[0]).toBe('MIN-1: out-of-band merge check failed: glab timed out');
    expect(d.runLifecycle).toHaveBeenCalledExactlyOnceWith('MIN-2', '/projects/myn');
  });

  describe('an issue with an open member MR (PAN-6908)', () => {
    const member = (repoPath: string, required = true) =>
      ({ repoPath, forge: 'gitlab', required, sourceBranch: 'feature/min-1142' });
    const row = (state: string, source_branch = 'feature/min-1142') => ({ iid: 128, state, source_branch });
    let listings: Record<string, object[] | null>;
    beforeEach(() => {
      resolveProjectReposForIssue.mockReturnValue([member('/myn/api'), member('/myn/frontend'), member('/myn/docs', false)]);
      readRepoMergeRequests.mockImplementation(async (repoPath: string) => listings[repoPath]);
    });

    it('is not asked about until the MR is no longer open', async () => {
      const d = deps({ hasOpenMember: undefined });
      listings = { '/myn/api': [row('merged')], '/myn/frontend': [row('opened')], '/myn/docs': [] };
      expect(await tickOutOfBandMerges(d)).toEqual([]);
      expect(d.verifyMerged).not.toHaveBeenCalled();

      listings['/myn/frontend'] = [row('merged')];
      await tickOutOfBandMerges(d);
      expect(d.verifyMerged).toHaveBeenCalledOnce();
    });

    it('is asked about when a listing cannot be read and no other member is open', async () => {
      const d = deps({ hasOpenMember: undefined });
      // Another issue's open MR and a read-only member's do not hold it.
      listings = { '/myn/api': null, '/myn/frontend': [row('opened', 'feature/min-7')], '/myn/docs': [row('opened')] };
      await tickOutOfBandMerges(d);
      expect(d.verifyMerged).toHaveBeenCalledOnce();
    });
  });

  it('returns no actions when the workspace list cannot be read', async () => {
    const d = deps({ listWorkspaces: () => { throw new Error('db locked'); } });
    expect(await tickOutOfBandMerges(d)).toEqual([]);
    expect(d.log).toHaveBeenCalledWith('[out-of-band-merge] could not list workspaces: db locked');
  });
});

it('asks nothing about an issue of another dashboard (PAN-7850)', async () => {
  const hasOpenMember = vi.fn(async () => false);
  const d = deps({ hasOpenMember });
  const restore = usersHomeInUse();
  try {
    expect(await tickOutOfBandMerges(d)).toEqual([]);
    expect(hasOpenMember).not.toHaveBeenCalled();
    expect(d.verifyMerged).not.toHaveBeenCalled();
    expect(d.runLifecycle).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});
