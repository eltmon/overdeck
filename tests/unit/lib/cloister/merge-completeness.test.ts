import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  discoverArtifactMock,
  ensureMergeSetForIssueMock,
  execMock,
  findMergedArtifactMock,
  getForgeAdapterMock,
  getMergeSetMock,
  resolveProjectReposForIssueMock,
  reviewedHeadsForMergeMock,
  upsertMergeSetMock,
  withRepoArtifactUrlMock,
  withRepoStateMock,
} = vi.hoisted(() => ({
  discoverArtifactMock: vi.fn(),
  ensureMergeSetForIssueMock: vi.fn(),
  execMock: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  findMergedArtifactMock: vi.fn(),
  getForgeAdapterMock: vi.fn(),
  getMergeSetMock: vi.fn(),
  resolveProjectReposForIssueMock: vi.fn(),
  reviewedHeadsForMergeMock: vi.fn(),
  upsertMergeSetMock: vi.fn(),
  withRepoArtifactUrlMock: vi.fn(),
  withRepoStateMock: vi.fn(),
}));

vi.mock('child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');

  function exec(cmd: string, optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    execMock(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((err: any) => callback(err, err.stdout || '', err.stderr || ''));
  }

  (exec as any)[kCustom] = execMock;
  return { exec };
});

vi.mock('../../../../src/lib/merge-set.js', () => ({
  ensureMergeSetForIssue: ensureMergeSetForIssueMock,
  getMergeSet: getMergeSetMock,
  upsertMergeSet: upsertMergeSetMock,
  withRepoArtifactUrl: withRepoArtifactUrlMock,
  withRepoState: withRepoStateMock,
}));

vi.mock('../../../../src/lib/project-repos.js', () => ({
  resolveProjectReposForIssue: resolveProjectReposForIssueMock,
}));

vi.mock('../../../../src/lib/forge.js', () => ({
  getForgeAdapter: getForgeAdapterMock,
}));

vi.mock('../../../../src/lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: reviewedHeadsForMergeMock,
}));

import {
  assessMergeCompleteness,
  hasPositiveMergedEvidence,
} from '../../../../src/lib/cloister/merge-completeness.js';

function repo(
  repoKey: string,
  forge: 'github' | 'gitlab' = 'github',
  required = true,
) {
  return {
    repoKey,
    repoPath: `/projects/myn/${repoKey}`,
    forge,
    sourceBranch: 'feature/min-857',
    targetBranch: 'main',
    required,
  };
}

function mergeSet(repos: ReturnType<typeof repo>[]) {
  return { issueId: 'MIN-857', repos };
}

const currentHead = 'current-head-sha\n';

function gitResult(stdout = '') {
  return { stdout, stderr: '' };
}

function repoGitResult(command: string, aheadCount: string): { stdout: string; stderr: string } {
  if (command.includes('rev-list --count')) return gitResult(aheadCount);
  if (command.includes('rev-parse')) return gitResult(currentHead);
  return gitResult();
}

const reviewedHead = 'a'.repeat(40);
const doorMergeHead = 'b'.repeat(40);
const earlierMergeHead = 'c'.repeat(40);

/** `git merge-base --is-ancestor` failing as git does: exit 1 is "not an ancestor", 128 a commit it does not have. */
function gitExit(code: number, stderr = '') {
  const error = new Error(`Command failed: git merge-base --is-ancestor\n${stderr}`) as Error & { code: number; stderr: string };
  error.code = code;
  error.stderr = stderr;
  return error;
}

function mergedMr(headSha: string | undefined) {
  return { forge: 'gitlab', created: false, url: 'https://gitlab.com/org/api/-/merge_requests/41', id: '41', headSha };
}

function missingBranchError(branch: string) {
  const error = new Error(`Command failed: fatal: couldn't find remote ref ${branch}`) as Error & { stderr: string };
  error.stderr = `fatal: couldn't find remote ref ${branch}`;
  return error;
}

describe('assessMergeCompleteness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([]));
    resolveProjectReposForIssueMock.mockReturnValue(null);
    getForgeAdapterMock.mockReturnValue({
      discoverArtifact: discoverArtifactMock,
      findMergedArtifact: findMergedArtifactMock,
    });
    execMock.mockResolvedValue(gitResult());
    discoverArtifactMock.mockResolvedValue(null);
    findMergedArtifactMock.mockResolvedValue(null);
    reviewedHeadsForMergeMock.mockResolvedValue({ refusal: 'no review run of this issue is on the dashboard server\'s record' });
    withRepoArtifactUrlMock.mockImplementation((current, repoKey, artifactUrl, artifactId) => ({
      ...current,
      repos: current.repos.map((entry) => (
        entry.repoKey === repoKey ? { ...entry, artifactUrl, artifactId } : entry
      )),
    }));
    withRepoStateMock.mockImplementation((current, repoKey, patch) => ({
      ...current,
      repos: current.repos.map((entry) => (
        entry.repoKey === repoKey ? { ...entry, ...patch } : entry
      )),
    }));
  });

  it('returns complete when every changed required repo has a merged artifact', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([
      repo('fe', 'github'),
      repo('api', 'gitlab'),
    ]));
    execMock.mockImplementation(async (command, options) => {
      if (command.includes('rev-list --count')) {
        return gitResult(options.cwd.endsWith('/fe') ? '1\n' : '2\n');
      }
      if (command.includes('rev-parse')) return gitResult(currentHead);
      return gitResult();
    });
    findMergedArtifactMock
      .mockResolvedValueOnce({ forge: 'github', created: false, url: 'https://github/pr/1', id: '1' })
      .mockResolvedValueOnce({ forge: 'gitlab', created: false, url: 'https://gitlab/mr/2', id: '2' });

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(true);
    expect(result.repos).toEqual([
      expect.objectContaining({ repoKey: 'fe', state: 'merged', aheadCount: 1 }),
      expect.objectContaining({ repoKey: 'api', state: 'merged', aheadCount: 2 }),
    ]);
    expect(getForgeAdapterMock).toHaveBeenNthCalledWith(1, 'github');
    expect(getForgeAdapterMock).toHaveBeenNthCalledWith(2, 'gitlab');
    expect(findMergedArtifactMock).toHaveBeenNthCalledWith(1, {
      sourceBranch: 'feature/min-857',
      cwd: '/projects/myn/fe',
    });
    expect(findMergedArtifactMock).toHaveBeenNthCalledWith(2, {
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      headSha: currentHead.trim(),
      artifactUrl: undefined,
      artifactId: undefined,
      cwd: '/projects/myn/api',
    });
  });

  it('returns unmerged when a required sibling has commits but no merged artifact', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([
      repo('fe'),
      repo('api', 'gitlab'),
      repo('docs', 'github', false),
    ]));
    execMock.mockImplementation(async (command, options) => {
      if (command.includes('rev-list --count')) {
        return gitResult(options.cwd.endsWith('/fe') ? '0\n' : '2\n');
      }
      if (command.includes('rev-parse')) return gitResult(currentHead);
      return gitResult();
    });

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(false);
    expect(result.repos).toEqual([
      expect.objectContaining({ repoKey: 'fe', state: 'no-changes', aheadCount: 0 }),
      expect.objectContaining({
        repoKey: 'api',
        state: 'unmerged',
        aheadCount: 2,
        reason: expect.stringContaining('api has 2 commits'),
      }),
      expect.objectContaining({ repoKey: 'docs', state: 'no-changes', aheadCount: 0 }),
    ]);
    expect(result.summary).toContain('api has 2 commits');
  });

  it('recognizes a squash-merged branch through its merged artifact', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([repo('api', 'gitlab')]));
    execMock.mockImplementation(async (command) => repoGitResult(command, '2\n'));
    findMergedArtifactMock.mockResolvedValue({
      forge: 'gitlab',
      created: false,
      url: 'https://gitlab.com/org/api/-/merge_requests/56',
      id: '56',
    });

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(true);
    expect(result.repos[0]).toEqual(expect.objectContaining({
      repoKey: 'api',
      state: 'merged',
      aheadCount: 2,
      artifactUrl: 'https://gitlab.com/org/api/-/merge_requests/56',
    }));
  });

  it('is merged, not unverifiable, when another fetch held the lock of a ref for a moment (PAN-7775)', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([repo('api', 'gitlab')]));
    let refused = false;
    execMock.mockImplementation(async (command) => {
      if (!refused && command.startsWith('git fetch')) {
        refused = true;
        throw Object.assign(new Error(`Command failed: ${command}`), { stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at 0e4bfdc1c61f but expected eceb30e08df3" });
      }
      return repoGitResult(command, '2\n');
    });
    findMergedArtifactMock.mockResolvedValue({ url: 'https://gitlab.com/org/api/-/merge_requests/56' });

    const result = await assessMergeCompleteness('MIN-857');

    expect(refused).toBe(true);
    expect(result.repos[0]).toMatchObject({ repoKey: 'api', state: 'merged' });
  });

  it('fails closed when git fetch cannot verify a required repo', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([repo('api', 'gitlab')]));
    execMock.mockRejectedValue(new Error('network unavailable'));

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(false);
    expect(result.repos[0]).toEqual(expect.objectContaining({
      repoKey: 'api',
      state: 'unverifiable',
      reason: expect.stringContaining('network unavailable'),
    }));
    expect(findMergedArtifactMock).not.toHaveBeenCalled();
  });

  it('fails closed when the forge cannot verify a changed required repo', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([repo('api', 'gitlab')]));
    execMock.mockImplementation(async (command) => repoGitResult(command, '2\n'));
    findMergedArtifactMock.mockRejectedValue(new Error('glab authentication failed'));

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(false);
    expect(result.repos[0]).toEqual(expect.objectContaining({
      repoKey: 'api',
      state: 'unverifiable',
      reason: expect.stringContaining('glab authentication failed'),
    }));
  });

  it('falls back to the monorepo resolver and treats an absent source branch with no merged artifact as no changes', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(null);
    resolveProjectReposForIssueMock.mockReturnValue([repo('overdeck')]);
    execMock
      .mockRejectedValueOnce(missingBranchError('feature/min-857'))
      .mockResolvedValueOnce(gitResult());

    const result = await assessMergeCompleteness('MIN-857', ['project:overdeck']);

    expect(resolveProjectReposForIssueMock).toHaveBeenCalledWith('MIN-857', ['project:overdeck']);
    expect(result.complete).toBe(true);
    expect(result.repos).toEqual([
      expect.objectContaining({ repoKey: 'overdeck', state: 'no-changes', aheadCount: 0 }),
    ]);
    expect(execMock).toHaveBeenCalledTimes(2);
    expect(findMergedArtifactMock).toHaveBeenCalledWith({
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      artifactUrl: undefined,
      artifactId: undefined,
      cwd: '/projects/myn/overdeck',
    });
  });

  // PAN-5964: every MYN GitLab project deletes the source branch on merge
  // (MIN-1175, MIN-1176), so the branch is gone and only the forge knows.
  it('counts a GitLab member whose source branch was deleted after merge as merged', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([
      { ...repo('api', 'gitlab'), artifactId: '56' },
      repo('docs', 'gitlab'),
    ]));
    execMock.mockImplementation(async (command) => {
      if (command.includes("'feature/min-857'")) throw missingBranchError('feature/min-857');
      return gitResult();
    });
    findMergedArtifactMock.mockImplementation(async ({ cwd }: { cwd: string }) => (cwd.endsWith('/api')
      ? { forge: 'gitlab', created: false, url: 'https://gitlab.com/org/api/-/merge_requests/56', id: '56' }
      : null));

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(true);
    expect(hasPositiveMergedEvidence(result.repos)).toBe(true);
    expect(result.repos).toEqual([
      expect.objectContaining({
        repoKey: 'api',
        state: 'merged',
        artifactUrl: 'https://gitlab.com/org/api/-/merge_requests/56',
        artifactId: '56',
      }),
      expect.objectContaining({ repoKey: 'docs', state: 'no-changes' }),
    ]);
    expect(findMergedArtifactMock).toHaveBeenCalledWith({
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      artifactUrl: undefined,
      artifactId: '56',
      cwd: '/projects/myn/api',
    });
  });

  it('fails closed when the forge cannot answer for a member whose source branch is gone', async () => {
    ensureMergeSetForIssueMock.mockReturnValue(mergeSet([repo('api', 'gitlab')]));
    execMock.mockImplementation(async (command) => {
      if (command.includes("'feature/min-857'")) throw missingBranchError('feature/min-857');
      return gitResult();
    });
    findMergedArtifactMock.mockRejectedValue(new Error('glab mr list timed out after 30000ms'));

    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(false);
    expect(hasPositiveMergedEvidence(result.repos)).toBe(false);
    expect(result.repos[0]).toEqual(expect.objectContaining({
      repoKey: 'api',
      state: 'unverifiable',
      reason: expect.stringContaining('glab mr list timed out'),
    }));
  });

  // PAN-5994: with no stored MR link the forge is asked by branch name, and a
  // reopened issue uses the same branch name again.
  describe('a merged artifact found by branch name for a branch that is gone', () => {
    /** The branch is gone from origin; `ancestry` answers each `merge-base --is-ancestor`. */
    function branchGone(ancestry: (command: string) => Promise<{ stdout: string; stderr: string }>) {
      execMock.mockImplementation(async (command) => {
        if (command.includes('merge-base --is-ancestor')) return ancestry(command);
        if (command.includes("'feature/min-857'")) throw missingBranchError('feature/min-857');
        return gitResult();
      });
    }

    beforeEach(() => {
      ensureMergeSetForIssueMock.mockReturnValue(mergeSet([repo('api', 'gitlab')]));
      reviewedHeadsForMergeMock.mockResolvedValue({ heads: { api: reviewedHead }, runId: 'agent-min-857-review-12345678', anchor: `api@${reviewedHead}` });
    });

    it('does not count an earlier merged MR that does not hold the reviewed head', async () => {
      findMergedArtifactMock.mockResolvedValue(mergedMr(earlierMergeHead));
      branchGone(async () => { throw gitExit(1); });

      const result = await assessMergeCompleteness('MIN-857');

      expect(reviewedHeadsForMergeMock).toHaveBeenCalledWith('MIN-857');
      expect(execMock).toHaveBeenCalledWith(
        `git merge-base --is-ancestor ${reviewedHead} ${earlierMergeHead}`,
        expect.objectContaining({ cwd: '/projects/myn/api' }),
      );
      expect(hasPositiveMergedEvidence(result.repos)).toBe(false);
      expect(result.repos).toEqual([expect.objectContaining({
        repoKey: 'api',
        state: 'no-changes',
        reason: expect.stringContaining(`does not hold the reviewed head ${reviewedHead.slice(0, 12)}`),
      })]);
      expect(result.repos[0]).not.toHaveProperty('artifactUrl');
    });

    it('counts a merged MR whose head is the door\'s merge commit on top of the reviewed head', async () => {
      findMergedArtifactMock.mockResolvedValue(mergedMr(doorMergeHead));
      branchGone(async () => gitResult());

      const result = await assessMergeCompleteness('MIN-857');

      expect(execMock).toHaveBeenCalledWith(
        `git merge-base --is-ancestor ${reviewedHead} ${doorMergeHead}`,
        expect.objectContaining({ cwd: '/projects/myn/api' }),
      );
      expect(result.complete).toBe(true);
      expect(result.repos).toEqual([expect.objectContaining({
        repoKey: 'api',
        state: 'merged',
        artifactUrl: 'https://gitlab.com/org/api/-/merge_requests/41',
        artifactId: '41',
      })]);
    });

    it('fetches the merged head when the commit is not in the local repo, then counts the merge', async () => {
      findMergedArtifactMock.mockResolvedValue(mergedMr(doorMergeHead));
      let fetched = false;
      execMock.mockImplementation(async (command) => {
        if (command === `git fetch origin ${doorMergeHead}`) { fetched = true; return gitResult(); }
        if (command.includes('merge-base --is-ancestor')) {
          if (!fetched) throw gitExit(128, `fatal: Not a valid commit name ${doorMergeHead}`);
          return gitResult();
        }
        if (command.includes("'feature/min-857'")) throw missingBranchError('feature/min-857');
        return gitResult();
      });

      const result = await assessMergeCompleteness('MIN-857');

      expect(fetched).toBe(true);
      expect(result.repos[0]).toEqual(expect.objectContaining({ repoKey: 'api', state: 'merged' }));
    });

    it('is unverifiable, never merged, when the commits are still missing after the fetch', async () => {
      findMergedArtifactMock.mockResolvedValue(mergedMr(doorMergeHead));
      branchGone(async () => { throw gitExit(128, `fatal: Not a valid commit name ${doorMergeHead}`); });

      const result = await assessMergeCompleteness('MIN-857');

      expect(execMock).toHaveBeenCalledWith(`git fetch origin ${doorMergeHead}`, expect.objectContaining({ cwd: '/projects/myn/api' }));
      expect(result.complete).toBe(false);
      expect(hasPositiveMergedEvidence(result.repos)).toBe(false);
      expect(result.repos[0]).toEqual(expect.objectContaining({
        repoKey: 'api',
        state: 'unverifiable',
        reason: expect.stringContaining('Not a valid commit name'),
      }));
    });

    it('is unverifiable when the forge reports no head commit for the merged MR', async () => {
      findMergedArtifactMock.mockResolvedValue(mergedMr(undefined));
      branchGone(async () => gitResult());

      const result = await assessMergeCompleteness('MIN-857');

      expect(result.repos[0]).toEqual(expect.objectContaining({
        repoKey: 'api',
        state: 'unverifiable',
        reason: expect.stringContaining('no head commit'),
      }));
      expect(execMock).not.toHaveBeenCalledWith(expect.stringContaining('merge-base'), expect.anything());
    });

    it('counts the merge as before when the server recorded no reviewed head for the repo', async () => {
      reviewedHeadsForMergeMock.mockResolvedValue({ heads: { fe: reviewedHead }, runId: 'agent-min-857-review-12345678', anchor: `fe@${reviewedHead}` });
      findMergedArtifactMock.mockResolvedValue(mergedMr(earlierMergeHead));
      branchGone(async () => { throw gitExit(1); });

      const result = await assessMergeCompleteness('MIN-857');

      expect(result.repos[0]).toEqual(expect.objectContaining({ repoKey: 'api', state: 'merged' }));
      expect(execMock).not.toHaveBeenCalledWith(expect.stringContaining('merge-base'), expect.anything());
    });

    it('trusts a stored MR link without reading the reviewed heads', async () => {
      ensureMergeSetForIssueMock.mockReturnValue(mergeSet([{ ...repo('api', 'gitlab'), artifactId: '41' }]));
      findMergedArtifactMock.mockResolvedValue(mergedMr(earlierMergeHead));
      branchGone(async () => { throw gitExit(1); });

      const result = await assessMergeCompleteness('MIN-857');

      expect(result.repos[0]).toEqual(expect.objectContaining({ repoKey: 'api', state: 'merged' }));
      expect(reviewedHeadsForMergeMock).not.toHaveBeenCalled();
    });
  });
});
