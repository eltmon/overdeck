import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  ensureMergeSetForIssueMock,
  execMock,
  getMergeSetMock,
  isGitHubAppConfiguredMock,
  patchMergeSetRepoMock,
  patchMergeSetReposMock,
  upsertMergeSetMock,
  withRepoStateMock,
} = vi.hoisted(() => ({
  ensureMergeSetForIssueMock: vi.fn(),
  execMock: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  getMergeSetMock: vi.fn(),
  isGitHubAppConfiguredMock: vi.fn(),
  patchMergeSetRepoMock: vi.fn(),
  patchMergeSetReposMock: vi.fn(),
  upsertMergeSetMock: vi.fn(),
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

vi.mock('../../../../src/lib/github-app-installations.js', () => ({
  // PAN-5153: coverage follows isGitHubAppConfigured().
  appCoversRepo: async () => isGitHubAppConfiguredMock(),
}));

vi.mock('../../../../src/lib/github-app.js', () => ({
  getPullRequestState: vi.fn(),
  isGitHubAppConfigured: isGitHubAppConfiguredMock,
  listPullRequestsForHead: vi.fn(async () => []),
  mergePullRequestWithApp: vi.fn(),
  parsePullRequestRef: vi.fn(),
}));

vi.mock('../../../../src/lib/merge-set.js', () => ({
  ensureMergeSetForIssue: ensureMergeSetForIssueMock,
  getMergeSet: getMergeSetMock,
  upsertMergeSet: upsertMergeSetMock,
  withRepoArtifactUrl: vi.fn(),
  withRepoState: withRepoStateMock,
}));

vi.mock('../../../../src/lib/project-repos.js', () => ({
  resolveProjectReposForIssue: vi.fn().mockReturnValue(null),
}));

vi.mock('../../../../src/lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: vi.fn(async () => ({ refusal: 'no review run on record' })),
}));

import {
  assessMergeCompleteness,
} from '../../../../src/lib/cloister/merge-completeness.js';

describe('merge completeness forge error propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isGitHubAppConfiguredMock.mockReturnValue(false);
    ensureMergeSetForIssueMock.mockReturnValue({
      repos: [{
        repoKey: 'api',
        repoPath: '/projects/myn/api',
        forge: 'github',
        sourceBranch: 'feature/min-857',
        targetBranch: 'main',
        required: true,
      }],
    });
    getMergeSetMock.mockReturnValue(null);
    patchMergeSetRepoMock.mockReturnValue(true);
    execMock.mockImplementation(async (command) => {
      if (command.includes('git rev-list --count')) return { stdout: '2\n', stderr: '' };
      if (command.includes('git rev-parse')) return { stdout: 'current-head-sha\n', stderr: '' };
      if (command.includes('gh pr list') || command.includes('gh pr view')) {
        throw new Error('gh authentication failed');
      }
      return { stdout: '', stderr: '' };
    });
  });

  it('classifies a GitHub CLI rejection as unverifiable', async () => {
    const result = await assessMergeCompleteness('MIN-857');

    expect(result.complete).toBe(false);
    expect(result.repos).toEqual([
      expect.objectContaining({
        repoKey: 'api',
        state: 'unverifiable',
        reason: expect.stringContaining('gh authentication failed'),
      }),
    ]);
    expect(execMock).toHaveBeenCalledWith(
      'gh pr list --state merged --head feature/min-857 --json url,number,mergedAt,headRefOid,baseRefName,headRefName,mergeCommit,isCrossRepository',
      expect.objectContaining({ cwd: '/projects/myn/api' }),
    );
  });

});
