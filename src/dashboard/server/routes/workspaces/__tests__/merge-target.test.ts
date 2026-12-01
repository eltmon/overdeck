import { describe, expect, it } from 'vitest';
import { guardedHeadPin, polyrepoMergeHeads, resolveMergeTarget, sameKnownCommit, verifiedHeadMoved, verifiedTreeRefusal } from '../merge-target.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

// PAN-5773: the one SHA a merge verifies, stamps and lands.
describe('merge-target (PAN-5773)', () => {
  it('never treats an empty or missing SHA as a match', () => {
    expect(sameKnownCommit('', A)).toBe(false);
    expect(sameKnownCommit(A, '  ')).toBe(false);
    expect(sameKnownCommit(null, null)).toBe(false);
    expect(sameKnownCommit(A.slice(0, 8), A.toUpperCase())).toBe(true);
  });

  it('targets the workspace HEAD for a manual merge, and the verified head for an automatic one', () => {
    expect(resolveMergeTarget(false, A, `${A}\n`)).toEqual({ sha: A });
    expect(resolveMergeTarget(false, undefined, A)).toEqual({ sha: A });
    expect(resolveMergeTarget(true, B, null)).toEqual({ sha: B });
  });

  it('refuses a manual merge whose workspace HEAD is not the PR head, or cannot be read', () => {
    expect(resolveMergeTarget(false, A, B)).toEqual({ refusal: expect.stringContaining(`workspace HEAD ${B.slice(0, 12)} is not the PR head ${A.slice(0, 12)}`) });
    expect(resolveMergeTarget(false, A, '')).toEqual({ refusal: 'Cannot merge: the server could not read the workspace HEAD it would verify' });
    expect(resolveMergeTarget(true, '', A)).toEqual({ refusal: 'Cannot merge automatically: the server could not name the commit it verified' });
  });

  it('refuses a verification tree that is not the target', () => {
    expect(verifiedTreeRefusal(A, A, 'start')).toBeNull();
    expect(verifiedTreeRefusal(A, null, 'start')).toContain('workspace HEAD unknown');
    expect(verifiedTreeRefusal(A, B, 'start')).toContain('push the workspace (it needs a new review) or reset it to the PR head, then retry');
    expect(resolveMergeTarget(false, A, B)).toEqual({ refusal: expect.stringContaining('push the workspace (it needs a new review) or reset it to the PR head, then retry') });
    expect(verifiedTreeRefusal(A, B, 'end')).toContain(`moved to ${B.slice(0, 12)}`);
  });

  it('names a moved PR head, and stays silent on an equal or unknown one', () => {
    expect(verifiedHeadMoved(A, A)).toBeNull();
    expect(verifiedHeadMoved(A, '')).toBeNull();
    expect(verifiedHeadMoved(A, B)).toBe(`PR head moved since verification; retry the merge (verified ${A.slice(0, 12)}, the PR head is now ${B.slice(0, 12)})`);
  });

  it('checks every polyrepo repo before returning any head', async () => {
    const read = async ({ repoKey }: { repoKey: string }) => (repoKey === 'fe' ? { workspace: A, remote: A } : { workspace: A, remote: B });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], read)).toEqual({ heads: new Map([['fe', A]]) });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }, { repoKey: 'api' }], read)).toEqual({ refusal: expect.stringContaining("api's workspace HEAD") });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], async () => ({ workspace: null, remote: null }))).toEqual({ refusal: expect.stringContaining('HEAD unknown') });
  });

  it('pins /forge-merge only to the guarded head of the same PR', () => {
    expect(guardedHeadPin({ url: 'https://github.com/o/r/pull/1', headSha: A }, 'https://github.com/O/r/pull/1/')).toEqual({ matchHeadCommit: A });
    expect(guardedHeadPin({ url: 'https://github.com/o/r/pull/1', headSha: A }, 'https://github.com/o/r/pull/2')).toEqual({});
    expect(guardedHeadPin({ url: null, headSha: A }, 'https://github.com/o/r/pull/1')).toEqual({});
    expect(guardedHeadPin({ url: 'https://github.com/o/r/pull/1', headSha: null }, 'https://github.com/o/r/pull/1')).toEqual({});
  });
});
