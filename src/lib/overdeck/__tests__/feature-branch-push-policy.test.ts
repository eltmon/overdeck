/**
 * PAN-7128: pushFeatureBranch refuses an operator-push issue's branch before
 * any git runs, and reports the refusal as skipped.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const refusal = vi.hoisted(() => ({ fn: vi.fn((_issueId: string): string | null => null) }));

vi.mock('../../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/push-policy.js')>()),
  operatorPushRefusal: refusal.fn,
}));

import { pushFeatureBranch } from '../feature-branch-push.js';

afterEach(() => {
  refusal.fn.mockReset();
  refusal.fn.mockReturnValue(null);
});

describe('pushFeatureBranch push policy (PAN-7128)', () => {
  it('returns the refusal as skipped and runs no git for an operator-push issue', async () => {
    refusal.fn.mockReturnValue('push_policy is operator for PAN-7');
    const execImpl = vi.fn();
    const result = await pushFeatureBranch({ cwd: '/nowhere', branch: 'feature/pan-7', env: {}, execImpl: execImpl as never });
    expect(result).toEqual({ pushed: false, reason: 'push_policy is operator for PAN-7', skipped: true });
    expect(refusal.fn).toHaveBeenCalledWith('PAN-7');
    expect(execImpl).not.toHaveBeenCalled();
  });

  it('asks no policy for a branch that is not feature/<issue>, and runs git as before', async () => {
    const execImpl = vi.fn(async () => ({ stdout: 'other\n', stderr: '' }));
    const result = await pushFeatureBranch({ cwd: '/nowhere', branch: 'release/x', env: {}, execImpl: execImpl as never });
    expect(refusal.fn).not.toHaveBeenCalled();
    expect(result).toEqual({ pushed: false, reason: 'HEAD is on other, expected release/x' });
  });

  it('pushes an ordinary issue branch', async () => {
    const execImpl = vi.fn(async (_cmd: string, args: string[]) => ({ stdout: args[0] === 'symbolic-ref' ? 'feature/pan-8\n' : 'origin\n', stderr: '' }));
    const result = await pushFeatureBranch({ cwd: '/nowhere', branch: 'feature/pan-8', env: {}, execImpl: execImpl as never });
    expect(result).toEqual({ pushed: true });
    expect(execImpl).toHaveBeenLastCalledWith('git', ['push', 'origin', 'HEAD:refs/heads/feature/pan-8'], expect.objectContaining({ cwd: '/nowhere' }));
  });
});
