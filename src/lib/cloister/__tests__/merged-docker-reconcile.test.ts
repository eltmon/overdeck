import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

/**
 * PAN-3917 FR-11: reclaiming a merged issue's leftover `_devnet` bridge network
 * is host hygiene on a Docker resource — it is not triggered by the tracker, so
 * it runs on its own hygiene interval rather than inside the closed-issue
 * reaper (whose trigger IS the tracker).
 */

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  getPrFacts: vi.fn(),
  reconcileMergedDockerCleanupQueue: vi.fn(),
  resolveProjectRepos: vi.fn(),
  workspaces: '',
}));

vi.mock('../../overdeck/issue-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../overdeck/issue-projects.js')>()),
  getIssueWorkspacePath: (issueId: string) => (mocks.workspaces ? join(mocks.workspaces, issueId) : null),
}));

vi.mock('../../project-repos.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../project-repos.js')>()), resolveProjectReposForIssue: mocks.resolveProjectRepos }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  exec: mocks.exec,
}));

vi.mock('../pr-facts.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../pr-facts.js')>()), getPrFacts: mocks.getPrFacts }));
vi.mock('../stored-merge.js', () => ({ issuesStoredAsMerged: async (ids: string[]) => new Set(ids.filter((id) => id === 'PAN-1')) }));
vi.mock('../../tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'R' }),
}));

vi.mock('../merged-docker-cleanup-worker.js', () => ({
  reconcileMergedDockerCleanupQueue: mocks.reconcileMergedDockerCleanupQueue,
}));

import { currentGitHubCaller } from '../../github-quota/caller-context.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import { appendPipelineEntry } from '../pipeline-journal.js';
import { reconcileMergedIssueDocker } from '../merged-docker-reconcile.js';

function dockerNetworks(stdout: string | Error) {
  mocks.exec.mockImplementation((
    _command: string,
    opts: unknown,
    callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void,
  ) => {
    const cb = typeof opts === 'function' ? opts : callback;
    if (stdout instanceof Error) cb?.(stdout, { stdout: '', stderr: '' });
    else cb?.(null, { stdout, stderr: '' });
    return { on: vi.fn() };
  });
}

describe('reconcileMergedIssueDocker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reconcileMergedDockerCleanupQueue.mockImplementation(
      (issueIds: string[]) => issueIds.map((issueId) => `Queued merged-issue Docker cleanup for ${issueId}`),
    );
  });

  it('queues cleanup for a leaked devnet whose PR the forge says merged', async () => {
    dockerNetworks('overdeck-feature-pan-5559_devnet\nbridge\n');
    mocks.getPrFacts.mockResolvedValue({ merged: true });

    await expect(reconcileMergedIssueDocker()).resolves.toEqual([
      'Queued merged-issue Docker cleanup for PAN-5559',
    ]);
    expect(mocks.getPrFacts).toHaveBeenCalledWith('PAN-5559');
    expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith(['PAN-5559'], []);
  });

  it('queues one that merged too long ago to be listed, and keeps the queue entry of one that is not known (PAN-7420)', async () => {
    const none = () => ({ value: [], confirmedAt: 0, restored: false });
    const withdraw = setGitHubLocalState({ openPullRequests: none, finishedPullRequests: none } as unknown as GitHubLocalState);
    try {
      dockerNetworks('overdeck-feature-pan-1_devnet\noverdeck-feature-pan-2_devnet\n');
      await reconcileMergedIssueDocker();
      expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith(['PAN-1'], ['PAN-1', 'PAN-2']);
      expect(mocks.getPrFacts).not.toHaveBeenCalled();
    } finally {
      withdraw();
    }
  });

  it('keeps the queued cleanup of an issue with GitLab code that shows no merge request (PAN-7434)', async () => {
    const none = () => ({ value: [], confirmedAt: 0, restored: false });
    const withdraw = setGitHubLocalState({ openPullRequests: none, finishedPullRequests: none } as unknown as GitHubLocalState);
    mocks.resolveProjectRepos.mockReturnValue([{ forge: 'gitlab', required: true, repoPath: '/repos/x', sourceBranch: 'feature/pan-2' }]);
    mocks.getPrFacts.mockResolvedValue({ exists: false, merged: false });
    try {
      dockerNetworks('overdeck-feature-pan-2_devnet\n');
      await reconcileMergedIssueDocker();
      expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith([], ['PAN-2']);
    } finally {
      withdraw();
    }
  });

  it('leaves the stack of a next part alone until that part is merged too (PAN-8466)', async () => {
    mocks.workspaces = mkdtempSync(join(tmpdir(), 'pan-8466-docker-'));
    try {
      for (const issueId of ['PAN-11', 'PAN-12', 'PAN-13']) mkdirSync(join(mocks.workspaces, issueId, '.overdeck'), { recursive: true });
      for (const issueId of ['PAN-11', 'PAN-12']) {
        appendPipelineEntry(join(mocks.workspaces, issueId), { type: 'part.next-requested', issueId, data: { part: 2, mergedPart: 1, mergedPr: 8420 } });
      }
      dockerNetworks('overdeck-feature-pan-11_devnet\noverdeck-feature-pan-12_devnet\noverdeck-feature-pan-13_devnet\n');
      // PAN-12: part 2 merged as another pull request, and nobody stored that.
      mocks.getPrFacts.mockImplementation(async (issueId: string) => ({ merged: true, number: issueId === 'PAN-12' ? 8431 : 8420 }));

      await reconcileMergedIssueDocker();

      expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith(['PAN-12', 'PAN-13'], []);
    } finally {
      rmSync(mocks.workspaces, { recursive: true, force: true });
      mocks.workspaces = '';
    }
  });

  it('ignores a leaked devnet whose PR the forge does not call merged', async () => {
    dockerNetworks('overdeck-feature-pan-5559_devnet\nbridge\n');
    mocks.getPrFacts.mockResolvedValue({ merged: false });

    await expect(reconcileMergedIssueDocker()).resolves.toEqual([]);
    expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith([], []);
  });

  it('preserves the queue when Docker network discovery is unavailable', async () => {
    dockerNetworks(new Error('docker unavailable'));

    await expect(reconcileMergedIssueDocker()).resolves.toEqual([]);
    expect(mocks.reconcileMergedDockerCleanupQueue).not.toHaveBeenCalled();
  });

  it('leaves the queue alone when the forge lookup itself fails', async () => {
    dockerNetworks('overdeck-feature-pan-5559_devnet\n');
    mocks.getPrFacts.mockRejectedValue(new Error('gh unreachable'));

    const actions = await reconcileMergedIssueDocker();

    expect(actions[0]).toContain('Failed to resolve merged-issue Docker cleanup status');
    expect(mocks.reconcileMergedDockerCleanupQueue).not.toHaveBeenCalled();
  });

  it('at most 4 getPrFacts reads run at once', async () => {
    dockerNetworks(Array.from({ length: 10 }, (_, i) => `overdeck-feature-pan-${i + 1}_devnet`).join('\n'));
    let inFlight = 0;
    let maxInFlight = 0;
    mocks.getPrFacts.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return { merged: false };
    });

    await reconcileMergedIssueDocker();

    expect(mocks.getPrFacts).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBe(4);
  });

  it('reads run under the close-out caller', async () => {
    dockerNetworks('overdeck-feature-pan-5559_devnet\n');
    const callers: unknown[] = [];
    mocks.getPrFacts.mockImplementation(async () => {
      callers.push(currentGitHubCaller());
      return { merged: false };
    });

    await reconcileMergedIssueDocker();

    expect(callers).toEqual(['close-out']);
  });

  it('an issue whose read errored keeps its queued cleanup', async () => {
    dockerNetworks('overdeck-feature-pan-1_devnet\noverdeck-feature-pan-2_devnet\n');
    mocks.getPrFacts.mockImplementation(async (issueId: string) => (
      issueId === 'PAN-1' ? { merged: false, error: 'gh pr list failed' } : { merged: true }
    ));

    await reconcileMergedIssueDocker();

    expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith(['PAN-2'], ['PAN-1']);
  });
});

it('leaves the network of an issue of another dashboard alone, and asks nothing about it (PAN-7850)', async () => {
  vi.clearAllMocks();
  dockerNetworks('overdeck-feature-pan-5559_devnet\n');
  const restore = usersHomeInUse();
  try {
    await reconcileMergedIssueDocker();
    expect(mocks.getPrFacts).not.toHaveBeenCalled();
    expect(mocks.reconcileMergedDockerCleanupQueue).toHaveBeenCalledWith([], []);
  } finally {
    restore();
  }
});
