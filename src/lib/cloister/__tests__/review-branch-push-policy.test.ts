/**
 * PAN-7128: pushLocalReviewBranches pushes nothing for an operator-push issue;
 * the review reads the branch the operator pushed.
 */
import { describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ value: 'agent' as 'agent' | 'operator' }));
vi.mock('../../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/push-policy.js')>()),
  issuePushPolicy: () => policy.value,
}));

import { pushLocalReviewBranches } from '../review-branch-push.js';

describe('pushLocalReviewBranches push policy (PAN-7128)', () => {
  it('resolves no repository and runs no git for an operator-push issue (ac3)', async () => {
    policy.value = 'operator';
    const resolveRoots = vi.fn(() => []);
    const runGit = vi.fn(async () => {});
    await pushLocalReviewBranches('PAN-1', '/ws', { resolveRoots, runGit });
    expect(resolveRoots).not.toHaveBeenCalled();
    expect(runGit).not.toHaveBeenCalled();
  });

  it('still pushes an ordinary issue branch', async () => {
    policy.value = 'agent';
    const runGit = vi.fn(async () => {});
    await pushLocalReviewBranches('PAN-1', '/ws', {
      resolveRoots: () => [{ repoKey: 'pan-1', dir: '/ws', sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false, layout: 'single' }],
      runGit,
    });
    expect(runGit).toHaveBeenLastCalledWith(['push', 'origin', 'feature/pan-1'], expect.objectContaining({ cwd: '/ws' }));
  });
});
