/**
 * PAN-5786: a UAT batch lands each polyrepo member only at the heads its
 * review approved. At build, a member whose pushed branch moved after the
 * approval is left out and the rest are pinned to their reviewed heads; at
 * promote, a member whose merged head is not its reviewed head is refused.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntryOnce: vi.fn(async () => 'appended') }));

import type { ProvenReviewedHeads } from '../../../../lib/cloister/reviewed-heads.js';
import type { ReadyFeature } from '../../../../lib/cloister/uat-generation-engine.js';
import type { PolyrepoRepoContribution } from '../../../../lib/flywheel-merge-order.js';
import { memberReviewedHeadsRefusal, pinReadySetToReviewedHeads, type UatReviewedHeadsDeps } from '../uat-reviewed-heads.js';

const FE_1 = '1'.repeat(40);
const API_1 = '2'.repeat(40);
const FE_2 = '3'.repeat(40);
const API_2 = '4'.repeat(40);
const MOVED = '9'.repeat(40);

const contribution = (repoKey: string, issue: string): PolyrepoRepoContribution => ({
  repoKey, repoPath: `/myn/${repoKey}`, branch: `feature/${issue.toLowerCase()}`, targetBranch: 'main', mergeOrder: repoKey === 'fe' ? 0 : 1,
});
const feature = (issueId: string, repoKeys = ['fe', 'api']): ReadyFeature => ({
  issueId, title: issueId, branch: `feature/${issueId.toLowerCase()}`, repoContributions: repoKeys.map((repoKey) => contribution(repoKey, issueId)),
});
const proven = (heads: Record<string, string>): ProvenReviewedHeads => ({ heads, runId: 'agent-min-1-review-00000000', anchor: 'unused' });

/** MIN-1 reviewed at FE_1/API_1, MIN-2 at FE_2/API_2; `pushed` overrides a branch head. */
function deps(pushed: Record<string, string> = {}, reviewed: Record<string, ProvenReviewedHeads | { refusal: string }> = {}): UatReviewedHeadsDeps {
  const records: Record<string, ProvenReviewedHeads | { refusal: string }> = {
    'MIN-1': proven({ fe: FE_1, api: API_1 }),
    'MIN-2': proven({ fe: FE_2, api: API_2 }),
    ...reviewed,
  };
  const heads: Record<string, string> = {
    'feature/min-1:fe': FE_1, 'feature/min-1:api': API_1,
    'feature/min-2:fe': FE_2, 'feature/min-2:api': API_2,
    ...pushed,
  };
  return {
    reviewedHeads: async (issueId) => records[issueId] ?? { refusal: 'Cannot merge: no review run of this issue is on the dashboard server\'s record' },
    pushedHead: async (c) => heads[`${c.branch}:${c.repoKey}`] ?? null,
  };
}

describe('pinReadySetToReviewedHeads (build)', () => {
  it('pins every repo of a clean batch to its reviewed head', async () => {
    const dropped = vi.fn();
    const kept = await pinReadySetToReviewedHeads([feature('MIN-1'), feature('MIN-2')], dropped, deps());

    expect(dropped).not.toHaveBeenCalled();
    expect(kept.map((f) => f.repoContributions!.map((c) => [c.repoKey, c.reviewedSha]))).toEqual([
      [['fe', FE_1], ['api', API_1]],
      [['fe', FE_2], ['api', API_2]],
    ]);
  });

  it('drops a member whose repo moved after approval, and keeps the others', async () => {
    const dropped = vi.fn();
    const kept = await pinReadySetToReviewedHeads([feature('MIN-1'), feature('MIN-2')], dropped, deps({ 'feature/min-1:api': MOVED }));

    expect(kept.map((f) => f.issueId)).toEqual(['MIN-2']);
    expect(dropped).toHaveBeenCalledWith('MIN-1', `needs re-review: api moved after approval (pushed ${MOVED.slice(0, 12)}, reviewed ${API_1.slice(0, 12)})`);
  });

  it('never falls back to the pushed branch: no record, an unreadable branch, or a repo with no reviewed head drops the member', async () => {
    const dropped = vi.fn();
    const kept = await pinReadySetToReviewedHeads(
      [feature('MIN-1'), feature('MIN-2'), feature('MIN-3', ['fe'])],
      dropped,
      deps({ 'feature/min-2:api': '' }, { 'MIN-1': proven({ fe: FE_1 }) }),
    );

    expect(kept).toEqual([]);
    expect(dropped).toHaveBeenCalledWith('MIN-1', expect.stringContaining('needs re-review: the review recorded no reviewed head for api'));
    expect(dropped).toHaveBeenCalledWith('MIN-2', expect.stringContaining('api moved after approval (pushed an unreadable head'));
    expect(dropped).toHaveBeenCalledWith('MIN-3', 'needs re-review: no review run of this issue is on the dashboard server\'s record');
  });
});

describe('memberReviewedHeadsRefusal (promote)', () => {
  const member = (issueId: string, repos: Array<[string, string]>) => ({
    issueId, repos: repos.map(([repoKey, headSha], index) => ({ repoKey, headSha, branch: `feature/${issueId.toLowerCase()}`, mergeOrderInRepo: index + 1 })),
  });

  it('passes a member the batch merged at its reviewed heads', async () => {
    await expect(memberReviewedHeadsRefusal(member('MIN-1', [['fe', FE_1], ['api', API_1]]), deps())).resolves.toBeNull();
  });

  it('refuses a member whose merged head is not its reviewed head', async () => {
    await expect(memberReviewedHeadsRefusal(member('MIN-1', [['fe', FE_1], ['api', MOVED]]), deps())).resolves.toBe(
      `needs re-review: api moved after approval (the batch merged ${MOVED.slice(0, 12)}, the review approved ${API_1.slice(0, 12)})`,
    );
  });

  it('refuses a member with no record, or no per-repo heads in the batch', async () => {
    await expect(memberReviewedHeadsRefusal(member('MIN-9', [['fe', FE_1]]), deps())).resolves.toContain('needs re-review: no review run');
    await expect(memberReviewedHeadsRefusal(member('MIN-1', []), deps())).resolves.toBe('needs re-review: the batch recorded no repo head for it');
  });
});
