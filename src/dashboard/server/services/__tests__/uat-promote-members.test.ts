/**
 * PAN-5995: resuming a partially promoted polyrepo batch. The member gate a
 * normal promote uses refuses such a batch (its landed repo merged the
 * members' PRs), so it is replaced by `resumeMemberStates`; these tests run
 * that gate against the real `promoteUatGeneration` with fake git and forge
 * listings, as a retry after a dashboard restart would (no in-process mark).
 */
import { describe, expect, it, vi } from 'vitest';
import type { UatGeneration, UatGenerationRepo } from '../../../../lib/overdeck/merge-types.js';
import type { GhPrRow } from '../../../../lib/overdeck/pr-listing.js';
import {
  promoteUatGeneration,
  type PolyrepoRepoPromoteGit,
  type UatPromoteDeps,
} from '../../../../lib/cloister/uat-promote.js';
import { isUatGenerationPromoting } from '../../../../lib/cloister/uat-promote-inflight.js';
import { resumeMemberStates, type ResumeGateDeps } from '../uat-promote-members.js';
import type { DepartureEvidenceDeps, DepartureRepo } from '../uat-departure-evidence.js';

const NAME = 'uat/min-otter-1203';
const REPOS: DepartureRepo[] = [
  { repoKey: 'fe', repoPath: '/myn/fe', forge: 'github' },
  { repoKey: 'api', repoPath: '/myn/api', forge: 'github' },
];

function repoRow(repoKey: string, mergeOrder: number, overrides: Partial<UatGenerationRepo> = {}): UatGenerationRepo {
  return {
    repoKey, repoPath: `/myn/${repoKey}`, branch: NAME, baseSha: `${repoKey}-base`, targetBranch: 'main',
    worktreePath: `/myn/workspaces/uat-min-otter-1203/${repoKey}`, mergeOrder,
    headSha: `${repoKey}-uat-head`, promotedAt: null, mergeSha: null, ...overrides,
  };
}

/** fe landed and was stamped before the restart; api is still pending. */
function partialGeneration(): UatGeneration {
  return {
    name: NAME, worktreePath: '/myn/workspaces/uat-min-otter-1203', projectRoot: '/myn',
    baseSha: 'fe@fe-base api@api-base', status: 'ready',
    repos: [repoRow('fe', 0, { promotedAt: '2026-12-03T10:00:00.000Z', mergeSha: 'fe-merge' }), repoRow('api', 1)],
    members: [
      {
        issueId: 'MIN-1', title: 'One', branch: 'feature/min-1', headSha: 'fe@f1 api@a1', mergeOrder: 1,
        repos: [
          { repoKey: 'fe', branch: 'feature/min-1', headSha: 'f1', mergeOrderInRepo: 0 },
          { repoKey: 'api', branch: 'feature/min-1', headSha: 'a1', mergeOrderInRepo: 0 },
        ],
      },
      {
        issueId: 'MIN-2', title: 'Two', branch: 'feature/min-2', headSha: 'fe@f2', mergeOrder: 2,
        repos: [{ repoKey: 'fe', branch: 'feature/min-2', headSha: 'f2', mergeOrderInRepo: 1 }],
      },
    ],
    heldOut: [], resolutions: [], stackStartedAt: null, cleanedAt: null,
    createdAt: '2026-12-03T09:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
  };
}

/** Open PR listings: fe's PRs merged with the landed batch; api's MIN-1 PR is open at the bundled head. */
function listings(api: GhPrRow[] = [{ headRefName: 'feature/min-1', headRefOid: 'a1', reviewDecision: 'APPROVED' }]): DepartureEvidenceDeps {
  return {
    readOpenPullRequests: async (repoPath) => (repoPath === '/myn/api' ? api : []),
    readMergeRequests: async () => [],
  };
}

interface FakeGit extends PolyrepoRepoPromoteGit { trials: string[]; trialShas: Array<string | undefined>; published: string[] }

function fakeGit(repoKey: string, options: { landed?: string | null; uatHead?: string | null } = {}): FakeGit {
  const trials: string[] = [];
  const trialShas: Array<string | undefined> = [];
  const published: string[] = [];
  return {
    trials, trialShas, published,
    targetHeadSha: async () => `${repoKey}-base`,
    changedFilesSince: async () => [],
    batchChangedFiles: async () => [],
    trialMerge: async (branch, _message, sha) => {
      trials.push(branch);
      trialShas.push(sha);
      return { repoKey, handle: `/wt/${repoKey}`, mergeSha: `${repoKey}-merge` };
    },
    publishPrepared: async (prepared) => { published.push(prepared.mergeSha); },
    discardPrepared: async () => {},
    findLandedMerge: async () => (options.landed === undefined ? null : options.landed),
    uatBranchHead: async () => (options.uatHead === undefined ? `${repoKey}-uat-head` : options.uatHead),
  };
}

const reviewedAsBundled = async () => null;

async function resume(
  gen: UatGeneration,
  fe: FakeGit,
  api: FakeGit,
  deps: DepartureEvidenceDeps = listings(),
  reviewedHeads: ResumeGateDeps['reviewedHeadsRefusal'] = reviewedAsBundled,
) {
  // The gate probes the same fake git the promote uses.
  const gitFor = new Map([['fe', fe], ['api', api]]);
  const states = await resumeMemberStates(gen, REPOS, {
    listings: deps,
    reviewedHeadsRefusal: reviewedHeads,
    landedMerge: (repo) => gitFor.get(repo.repoKey)!.findLandedMerge(repo.branch),
  });
  const statuses: string[] = [];
  const stamped: Array<[string, string | undefined]> = [];
  const firePostMerge = vi.fn(() => true);
  const promoteDeps: UatPromoteDeps = {
    git: {
      fetchMain: async () => { throw new Error('monorepo git must not run'); },
      mergeIntoMain: async () => { throw new Error('monorepo git must not run'); },
      changedFilesSince: async () => { throw new Error('monorepo git must not run'); },
      batchChangedFiles: async () => { throw new Error('monorepo git must not run'); },
    },
    polyrepoGit: new Map([['fe', fe], ['api', api]]),
    markRepoPromoted: (_name, repoKey, _at, mergeSha) => { stamped.push([repoKey, mergeSha]); },
    now: () => new Date('2026-12-03T12:00:00.000Z'),
    store: {
      get: () => gen,
      insert: () => {},
      update: (_name, patch) => { if (patch.status) statuses.push(patch.status); },
      listNames: () => [NAME],
      listChain: () => [],
    },
    teardownStack: async () => {},
    firePostMerge,
    memberEligibility: (issueId) => states.get(issueId.toUpperCase()) ?? { eligible: false, reason: 'state could not be read' },
  };
  const result = await promoteUatGeneration(NAME, '/myn', promoteDeps);
  return { states, result, statuses, stamped, firePostMerge };
}

describe('PAN-5995: resuming a partially promoted batch after a restart', () => {
  it('lands the remaining repo, skips the landed one, and runs post-merge for every member', async () => {
    const gen = partialGeneration();
    expect(isUatGenerationPromoting(NAME)).toBe(false); // a restart emptied the in-process set
    const fe = fakeGit('fe', { landed: 'fe-merge' });
    const api = fakeGit('api');

    const { states, result, statuses, stamped, firePostMerge } = await resume(gen, fe, api);

    expect(states.get('MIN-1')).toEqual({ eligible: true });
    // MIN-2 only touched fe, which already landed.
    expect(states.get('MIN-2')).toEqual({ eligible: true });
    expect(result).toMatchObject({ success: true, members: ['MIN-1', 'MIN-2'] });
    expect(fe.trials).toEqual([]);
    expect(fe.published).toEqual([]);
    expect(api.published).toEqual(['api-merge']);
    // The trial merge merges the head it verified, not whatever the ref names now.
    expect(api.trialShas).toEqual(['api-uat-head']);
    expect(stamped).toEqual([['api', 'api-merge']]);
    expect(statuses).toContain('promoted');
    expect(firePostMerge.mock.calls.map((call) => call[0])).toEqual(['MIN-1', 'MIN-2']);
  });

  it('B1: a remaining repo that landed but was never stamped (crash between push and stamp) is recovered, and post-merge runs', async () => {
    // api's push reached origin, then the dashboard died before the stamp. The
    // forge closed MIN-1's api PR as merged, so the listing no longer shows it.
    const fe = fakeGit('fe', { landed: 'fe-merge' });
    const api = fakeGit('api', { landed: 'api-landed' });

    const { states, result, statuses, stamped, firePostMerge } = await resume(partialGeneration(), fe, api, listings([]));

    expect(states.get('MIN-1')).toEqual({ eligible: true });
    expect(result).toMatchObject({ success: true });
    expect(api.trials).toEqual([]);
    expect(api.published).toEqual([]);
    expect(stamped).toEqual([['api', 'api-landed']]);
    expect(statuses).toContain('promoted');
    expect(firePostMerge.mock.calls.map((call) => call[0])).toEqual(['MIN-1', 'MIN-2']);
  });

  it('refuses when a remaining repo\'s uat branch moved since assembly, and leaves the batch untouched', async () => {
    const fe = fakeGit('fe', { landed: 'fe-merge' });
    const api = fakeGit('api', { uatHead: 'api-pushed-later' });

    const { result, statuses, stamped, firePostMerge } = await resume(partialGeneration(), fe, api);

    expect(result).toMatchObject({ success: false, reason: 'merge-failed' });
    expect((result as { message: string }).message).toContain('cannot be resumed: api (uat/min-otter-1203 moved from api-uat-h to api-pushe since assembly)');
    expect(api.trials).toEqual([]);
    expect(api.published).toEqual([]);
    expect(stamped).toEqual([]);
    expect(statuses).toEqual([]);
    expect(firePostMerge).not.toHaveBeenCalled();
  });

  it('refuses when a remaining repo\'s uat branch is gone, or assembly recorded no head for it', async () => {
    const gone = await resume(partialGeneration(), fakeGit('fe', { landed: 'fe-merge' }), fakeGit('api', { uatHead: null }));
    expect((gone.result as { message: string }).message).toContain('uat/min-otter-1203 no longer exists on origin');

    const legacy = partialGeneration();
    legacy.repos = [legacy.repos![0]!, repoRow('api', 1, { headSha: null })];
    const unrecorded = await resume(legacy, fakeGit('fe', { landed: 'fe-merge' }), fakeGit('api'));
    expect((unrecorded.result as { message: string }).message).toContain('assembly recorded no uat head for it');
    expect(unrecorded.statuses).toEqual([]);
  });

  it('refuses when a repo stamped promoted is not actually merged on its target', async () => {
    const api = fakeGit('api');
    const { result, statuses, firePostMerge } = await resume(partialGeneration(), fakeGit('fe', { landed: null }), api);

    expect(result).toMatchObject({ success: false, reason: 'merge-failed' });
    expect((result as { message: string }).message).toContain('its recorded uat head is not contained in main');
    expect(api.published).toEqual([]);
    expect(statuses).toEqual([]);
    expect(firePostMerge).not.toHaveBeenCalled();
  });

  it('refuses a member whose PR in a pending repo closed, had changes requested, or moved; landed-only members stay cleared', async () => {
    const cases: Array<[GhPrRow[], string]> = [
      [[], 'its PR or MR in api is no longer open, and api has not landed'],
      [[{ headRefName: 'feature/min-1', headRefOid: 'a1', reviewDecision: 'CHANGES_REQUESTED' }], 'its PR or MR in api had changes requested'],
      [[{ headRefName: 'feature/min-1', headRefOid: 'a9', reviewDecision: 'APPROVED' }], 'its branch in api moved since the batch was assembled'],
    ];
    for (const [rows, why] of cases) {
      const api = fakeGit('api');
      const { states, result, statuses } = await resume(partialGeneration(), fakeGit('fe', { landed: 'fe-merge' }), api, listings(rows));

      expect(states.get('MIN-1')).toEqual({ eligible: false, reason: `cannot resume the promote: ${why}` });
      expect(states.get('MIN-2')).toEqual({ eligible: true });
      expect(result).toMatchObject({ success: false, reason: 'member-not-ready' });
      expect(api.published).toEqual([]);
      expect(statuses).toEqual([]);
    }
  });

  it('still lands pending work only at its reviewed heads; a landed-only member is not asked', async () => {
    const asked: string[] = [];
    const reviewedHeads = async (member: { issueId: string }) => {
      asked.push(member.issueId);
      return 'needs re-review: api moved after approval (the batch merged a1, the review approved a0)';
    };
    const api = fakeGit('api');
    const { states, result } = await resume(partialGeneration(), fakeGit('fe', { landed: 'fe-merge' }), api, listings(), reviewedHeads);

    expect(asked).toEqual(['MIN-1']);
    expect(states.get('MIN-1')).toEqual({
      eligible: false,
      reason: 'cannot resume the promote: needs re-review: api moved after approval (the batch merged a1, the review approved a0)',
    });
    expect(states.get('MIN-2')).toEqual({ eligible: true });
    expect(result).toMatchObject({ success: false, reason: 'member-not-ready' });
    expect(api.published).toEqual([]);
  });

  it('cannot prove a closed-PR repo landed without the head assembly recorded, and points to --abandon-partial', async () => {
    const legacy = partialGeneration();
    legacy.repos = [legacy.repos![0]!, repoRow('api', 1, { headSha: null })];
    const probed: string[] = [];
    const states = await resumeMemberStates(legacy, REPOS, {
      listings: listings([]),
      reviewedHeadsRefusal: reviewedAsBundled,
      landedMerge: async (repo) => { probed.push(repo.repoKey); return 'api-landed'; },
    });

    expect(probed).toEqual([]);
    expect(states.get('MIN-1')!.eligible).toBe(false);
    expect(states.get('MIN-1')!.reason).toContain('whether it landed cannot be proven');
    expect(states.get('MIN-1')!.reason).toContain('--abandon-partial');
  });

  it('refuses every member with the read error when a listing cannot be read', async () => {
    const unreadable: DepartureEvidenceDeps = { readOpenPullRequests: async () => null, readMergeRequests: async () => null };
    const states = await resumeMemberStates(partialGeneration(), REPOS, { listings: unreadable, reviewedHeadsRefusal: reviewedAsBundled });

    expect(states.get('MIN-1')).toEqual({
      eligible: false,
      reason: 'state could not be read (the GitHub PR listing for /myn/api could not be read)',
    });
  });
});
