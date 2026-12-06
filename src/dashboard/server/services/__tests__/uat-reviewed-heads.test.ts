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
import { keepPinnedFeatures, memberReviewedHeadsRefusal, pinReadySetToReviewedHeads, reportDroppedMember, type UatReviewedHeadsDeps } from '../uat-reviewed-heads.js';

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
    pushedHead: async (c) => {
      const head = heads[`${c.branch}:${c.repoKey}`];
      if (head === undefined) throw new Error(`fatal: ambiguous argument 'origin/${c.branch}'`);
      return head;
    },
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

  it('never falls back to the pushed branch: no record, or a repo with no reviewed head, drops the member', async () => {
    const dropped = vi.fn();
    const kept = await pinReadySetToReviewedHeads(
      [feature('MIN-1'), feature('MIN-3', ['fe'])],
      dropped,
      deps({}, { 'MIN-1': proven({ fe: FE_1 }) }),
    );

    expect(kept).toEqual([]);
    expect(dropped).toHaveBeenCalledWith('MIN-1', expect.stringContaining('needs re-review: the review recorded no reviewed head for api'));
    expect(dropped).toHaveBeenCalledWith('MIN-3', 'needs re-review: no review run of this issue is on the dashboard server\'s record');
  });

  it('rejects when a pushed head cannot be read, so an outage never looks like a member that moved', async () => {
    const dropped = vi.fn();
    await expect(pinReadySetToReviewedHeads([feature('MIN-1'), feature('MIN-2')], dropped, deps({ 'feature/min-2:api': '' })))
      .rejects.toThrow('MIN-2: the pushed head of api could not be read');
    await expect(pinReadySetToReviewedHeads([feature('MIN-4', ['fe'])], dropped, deps({}, { 'MIN-4': proven({ fe: FE_1 }) })))
      .rejects.toThrow("ambiguous argument 'origin/feature/min-4'");
    expect(dropped).not.toHaveBeenCalled();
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

describe('keepPinnedFeatures (assembly)', () => {
  it('hands assembly only features pinned in every repo', () => {
    const pinned: ReadyFeature = { ...feature('MIN-1'), repoContributions: feature('MIN-1').repoContributions!.map((c) => ({ ...c, reviewedSha: FE_1 })) };
    const half: ReadyFeature = { ...feature('MIN-2'), repoContributions: feature('MIN-2').repoContributions!.map((c, i) => (i === 0 ? { ...c, reviewedSha: FE_2 } : c)) };
    const dropped = vi.fn();

    expect(keepPinnedFeatures([pinned, half, feature('MIN-3', [])], dropped).map((f) => f.issueId)).toEqual(['MIN-1']);
    expect(dropped.mock.calls.map(([issueId]) => issueId)).toEqual(['MIN-2', 'MIN-3']);
  });
});

describe('reportDroppedMember', () => {
  it('logs a member once per reason, not on every reconcile tick', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    reportDroppedMember('MIN-7', 'needs re-review: api moved after approval (pushed a, reviewed b)');
    reportDroppedMember('MIN-7', 'needs re-review: api moved after approval (pushed a, reviewed b)');
    reportDroppedMember('MIN-7', 'needs re-review: api moved after approval (pushed c, reviewed b)');
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });
});
