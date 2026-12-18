/**
 * The one merge gate (#4016, #4021, #4036): forge facts judged against the
 * project's test mode and the issue's UAT requirement, read at call time.
 */
import { describe, expect, it, vi } from 'vitest';

import { MERGEABILITY_REREAD_MS, defaultUatRequired, evaluateIssueMergeGate } from '../merge-gate.js';
import { getMergeReadyIssues } from '../merge-ready-set.js';
import {
  cachedApprovalAtHead,
  emptyPrFacts,
  getPrFacts,
  resetApprovalAtHeadCache,
  resetPrFactsCache,
  type GitHubReviewsAtHead,
  type PrFacts,
} from '../pr-facts.js';
import type { IssuePullRequestData } from '../../overdeck/pull-requests.js';

// PAN-4852: the SageOx merge guard reads git and projects.yaml; these tests judge
// forge facts and the Deft guard only (repo-merge-guards.test.ts covers SageOx).
vi.mock('../../sageox/merge-guard.js', () => ({ sageoxMergeGuardForIssue: vi.fn(async () => ({ ok: true })) }));
// PAN-6514: the default acceptance decision reads projects.yaml, git and the receipt
// store; here it answers as a project without the opt-in does (factory-proof.test.ts covers it).
vi.mock('../factory-proof-load.js', () => ({ readAcceptanceMergeDecision: vi.fn(async () => ({ mode: 'disabled', ok: true })) }));

const HEAD = 'dddd444400000000000000000000000000000000';

function readyFacts(issueId: string, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts(issueId),
    forge: 'github',
    exists: true,
    open: true,
    headSha: HEAD,
    headBranch: `feature/${issueId.toLowerCase()}`,
    reviewDecision: 'APPROVED',
    approved: true,
    approvedAtHead: true,
    mergeable: true,
    checks: 'green',
    testChecks: 'green',
    testJobSucceeded: true,
    ...overrides,
  };
}

describe('evaluateIssueMergeGate', () => {
  it('requires the CI test job only for a verification.tests: ci project (#4021)', async () => {
    const facts = readyFacts('PAN-1', { testChecks: 'none', testJobSucceeded: false });

    const ciMode = await evaluateIssueMergeGate('PAN-1', {
      getFacts: async () => facts,
      ciTestsRequired: () => true,
    });
    expect(ciMode.ready).toBe(false);
    expect(ciMode.reason).toContain('no CI test job reported');

    const localMode = await evaluateIssueMergeGate('PAN-1', {
      getFacts: async () => facts,
      ciTestsRequired: () => false,
    });
    expect(localMode.ready).toBe(true);
  });

  it('blocks a failed UAT at the head only when UAT is required (#4036)', async () => {
    const facts = readyFacts('PAN-2', { uatVerdict: { status: 'failed', sha: HEAD, postedAt: null } });

    const held = await evaluateIssueMergeGate('PAN-2', {
      getFacts: async () => facts,
      ciTestsRequired: () => false,
      uatRequired: async () => true,
    });
    expect(held).toEqual(expect.objectContaining({ ready: false, reason: `browser UAT failed on PR HEAD ${HEAD}` }));

    const released = await evaluateIssueMergeGate('PAN-2', {
      getFacts: async () => facts,
      ciTestsRequired: () => false,
      uatRequired: async () => false,
    });
    expect(released.ready).toBe(true);
  });

  it('reads the UAT requirement only when a failed verdict applies to the head', async () => {
    const uatRequired = vi.fn(async () => true);
    const result = await evaluateIssueMergeGate('PAN-3', {
      getFacts: async () => readyFacts('PAN-3', { uatVerdict: { status: 'passed', sha: HEAD, postedAt: null } }),
      ciTestsRequired: () => false,
      uatRequired,
    });
    expect(result.ready).toBe(true);
    expect(uatRequired).not.toHaveBeenCalled();
  });

  it('holds a failed UAT when the requirement cannot be read', async () => {
    const result = await evaluateIssueMergeGate('PAN-4', {
      getFacts: async () => readyFacts('PAN-4', { uatVerdict: { status: 'failed', sha: HEAD, postedAt: null } }),
      ciTestsRequired: () => false,
      uatRequired: async () => { throw new Error('tracker unreachable'); },
    });
    expect(result.ready).toBe(false);
  });

  it('holds a failed UAT when the issue labels cannot be read, through the default requirement (#4040 review)', async () => {
    const failedAtHead = readyFacts('PAN-6', { uatVerdict: { status: 'failed', sha: HEAD, postedAt: null } });
    const unreadable = async (): Promise<string[]> => { throw new Error('gh: rate limited'); };

    // The requirement itself refuses to guess: no silent project/global fallback.
    await expect(defaultUatRequired('PAN-6', {
      getIssueLabels: unreadable, project: { auto_merge_default: 'auto' }, globalRequireUat: false,
    })).rejects.toThrow('rate limited');

    const result = await evaluateIssueMergeGate('PAN-6', {
      getFacts: async () => failedAtHead,
      ciTestsRequired: () => false,
      uatRequired: (issueId) => defaultUatRequired(issueId, {
        getIssueLabels: unreadable, project: { auto_merge_default: 'auto' }, globalRequireUat: false,
      }),
    });
    expect(result.ready).toBe(false);
    expect(result.reason).toBe(`browser UAT failed on PR HEAD ${HEAD}`);
  });

  it('resolves the requirement from the labels when they can be read', async () => {
    await expect(defaultUatRequired('PAN-7', {
      getIssueLabels: async () => ['auto-merge'], project: null, globalRequireUat: true,
    })).resolves.toBe(false);
    await expect(defaultUatRequired('PAN-7', {
      getIssueLabels: async () => ['hold-for-uat'], project: { auto_merge_default: 'auto' }, globalRequireUat: false,
    })).resolves.toBe(true);
  });

  it('passes the strike branch through to the forge read (#4016)', async () => {
    const getFacts = vi.fn(async () => readyFacts('PAN-8', { headBranch: 'strike/pan-8' }));
    await evaluateIssueMergeGate('PAN-8', { getFacts, ciTestsRequired: () => false }, { preferBranch: 'strike/pan-8' });
    expect(getFacts).toHaveBeenCalledWith('PAN-8', { preferBranch: 'strike/pan-8' });
  });

  it('returns the facts it judged, so a strike landing can pin its own PR (#4016)', async () => {
    const result = await evaluateIssueMergeGate('PAN-5', {
      getFacts: async () => readyFacts('PAN-5', { headBranch: 'strike/pan-5', checks: 'red' }),
      ciTestsRequired: () => false,
    });
    expect(result.ready).toBe(false);
    expect(result.facts.headBranch).toBe('strike/pan-5');
  });
});

describe('evaluateIssueMergeGate — mergeability not yet computed (PAN-4540)', () => {
  it('re-reads an unknown mergeability once after a delay, and passes when the re-read says mergeable', async () => {
    vi.useFakeTimers();
    try {
      const getFacts = vi.fn()
        .mockResolvedValueOnce(readyFacts('PAN-4540', { mergeable: null, mergeableState: 'unknown' }))
        .mockResolvedValueOnce(readyFacts('PAN-4540'));

      // PAN-5238: isDeftPipeline is stubbed because the real resolver now runs
      // an Effect fiber (resolveProjectFromIssue); under vi.useFakeTimers() its
      // scheduling never settles within vi.advanceTimersByTimeAsync's bounded
      // sweep, hanging a case that isn't exercising Deft pipeline behavior at all.
      const verdict = evaluateIssueMergeGate('PAN-4540', { getFacts, ciTestsRequired: () => false, isDeftPipeline: async () => false });
      await vi.advanceTimersByTimeAsync(MERGEABILITY_REREAD_MS);

      expect(await verdict).toMatchObject({ ready: true });
      expect(getFacts).toHaveBeenCalledTimes(2);
      expect(getFacts.mock.calls[1]![1]).toMatchObject({ fresh: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports mergeability, not a missing approval, when the re-read is still unknown', async () => {
    vi.useFakeTimers();
    try {
      // The approving review is not read for an unmergeable PR, so the head is unproven.
      const unknown = readyFacts('PAN-4540', { mergeable: null, approvedAtHead: false });
      // PAN-5238: see isDeftPipeline note above.
      const verdict = evaluateIssueMergeGate('PAN-4540', {
        getFacts: async () => unknown,
        ciTestsRequired: () => false,
        isDeftPipeline: async () => false,
      });
      await vi.advanceTimersByTimeAsync(MERGEABILITY_REREAD_MS);

      const result = await verdict;
      expect(result.ready).toBe(false);
      expect(result.reason).toContain('has not computed mergeability yet');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads once when mergeability is already known', async () => {
    const getFacts = vi.fn(async () => readyFacts('PAN-4540'));
    expect((await evaluateIssueMergeGate('PAN-4540', { getFacts, ciTestsRequired: () => false })).ready).toBe(true);
    expect(getFacts).toHaveBeenCalledTimes(1);
  });
});

describe('getMergeReadyIssues through the merge gate', () => {
  it('leaves out an issue the CI test job or a failed required UAT blocks', async () => {
    const facts: Record<string, PrFacts> = {
      'PAN-10': readyFacts('PAN-10'),
      'PAN-11': readyFacts('PAN-11', { testChecks: 'green', testJobSucceeded: false }),
      'PAN-12': readyFacts('PAN-12', { uatVerdict: { status: 'failed', sha: HEAD, postedAt: null } }),
    };
    const ready = await getMergeReadyIssues({
      listProjects: async () => [{ key: 'overdeck', config: { name: 'Overdeck', path: '/p' } as never }],
      gather: async () => [{
        signals: Object.keys(facts).map((issueId) => ({ issueId, hasOpenPr: true, issueOpen: true, phaseLabel: null })),
      }] as never,
      getFacts: async (issueId) => facts[issueId]!,
      ciTestsRequired: () => true,
      uatRequired: async () => true,
    });
    expect(ready).toEqual(['PAN-10']);
  });
});

// #3983: approval for a merge is proven on the exact head, through the real
// `getPrFacts` reading marker comments and GitHub's reviews. `reviewDecision`
// is empty throughout: the repo has no branch protection requiring reviews.
describe('evaluateIssueMergeGate — approval bound to the PR head (#3983)', () => {
  const OLD = 'eeee555500000000000000000000000000000000';
  const HEAD_AT = '2026-09-24T10:00:00Z';

  function pr(overrides: Partial<IssuePullRequestData> = {}): IssuePullRequestData {
    return {
      number: 4066,
      title: 'PAN-3983',
      url: 'https://github.com/eltmon/overdeck/pull/4066',
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefName: 'feature/pan-3983',
      headRefOid: HEAD,
      author: { login: 'eltmon' },
      createdAt: '2026-09-24T09:00:00Z',
      updatedAt: HEAD_AT,
      reviewDecision: '',
      reviewRequests: [],
      statusCheckRollup: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      files: [],
      labels: [],
      mergeable: 'MERGEABLE',
      body: '',
      commits: [{ oid: HEAD, committedDate: HEAD_AT }],
      ...overrides,
    };
  }

  const marker = (sha?: string) => ({
    authorAssociation: 'OWNER',
    body: `<!-- overdeck-verdict: APPROVED${sha ? ` sha=${sha}` : ''} -->\n\nlgtm`,
    createdAt: '2026-09-24T10:05:00Z',
  });

  function gate(data: IssuePullRequestData, reviews: GitHubReviewsAtHead = { headRefOid: HEAD, reviews: [] }) {
    const readReviews = vi.fn(async () => reviews);
    const result = evaluateIssueMergeGate('PAN-3983', {
      getFacts: (issueId, options) => {
        resetPrFactsCache();
        return getPrFacts(issueId, { fetchGitHubPr: async () => ({ issueId, pr: data }) }, options);
      },
      ciTestsRequired: () => false,
      readReviews,
    });
    return { result, readReviews };
  }

  it('merges on an approval marker whose sha= is the head, with no reviews read', async () => {
    const { result, readReviews } = gate(pr({ comments: [marker(HEAD)] }));
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: true }));
    expect(readReviews).not.toHaveBeenCalled();
  });

  // #4066 review: the board's derived `ready` reads the gate's answer per head.
  it("records its approval answer for the head it judged, for the board's Merge button", async () => {
    resetApprovalAtHeadCache();
    await gate(pr({ comments: [marker(HEAD)] })).result;
    expect(cachedApprovalAtHead('PAN-3983', HEAD)).toBe(true);
    await gate(pr({ comments: [marker(OLD)] })).result;
    expect(cachedApprovalAtHead('PAN-3983', HEAD)).toBe(false);
    expect(cachedApprovalAtHead('PAN-3983', OLD)).toBeUndefined();
  });

  it('refuses a marker naming an older head, however recent the comment', async () => {
    const { result } = gate(pr({ comments: [marker(OLD)] }));
    const verdict = await result;
    expect(verdict.ready).toBe(false);
    expect(verdict.reason).toContain(`PR is not approved at PR HEAD ${HEAD}`);
  });

  it('refuses a marker without sha=, even one newer than the head commit', async () => {
    const { result } = gate(pr({ comments: [marker()] }));
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: false }));
  });

  it('merges on a GitHub review approving the exact head', async () => {
    const { result, readReviews } = gate(pr(), {
      headRefOid: HEAD,
      reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: HEAD } }],
    });
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: true }));
    expect(readReviews).toHaveBeenCalledWith('eltmon/overdeck', 4066);
  });

  // #4066 review: the repo is public and has no branch protection, so anyone
  // can submit an APPROVED review. Only a trusted reviewer's review counts.
  it("refuses an untrusted account's APPROVED review of the exact head", async () => {
    const readReviews = vi.fn(async () => ({
      headRefOid: HEAD,
      reviews: [{ state: 'APPROVED', author: { login: 'drive-by' }, authorAssociation: 'NONE', commit: { oid: HEAD } }],
    }));
    const result = await evaluateIssueMergeGate('PAN-3983', {
      getFacts: (issueId, options) => {
        resetPrFactsCache();
        return getPrFacts(issueId, { fetchGitHubPr: async () => ({ issueId, pr: pr() }) }, options);
      },
      ciTestsRequired: () => false,
      readReviews,
      overdeckLogins: async () => ['eltmon'],
    });
    expect(result.ready).toBe(false);
    expect(readReviews).toHaveBeenCalled();
  });

  it("refuses when the approving reviewer's latest review of the head requests changes", async () => {
    const { result } = gate(pr(), {
      headRefOid: HEAD,
      reviews: [
        { state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: HEAD }, submittedAt: '2026-09-24T10:00:00Z' },
        { state: 'CHANGES_REQUESTED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: HEAD }, submittedAt: '2026-09-24T10:05:00Z' },
      ],
    });
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: false }));
  });

  it('refuses a GitHub review that approved an older commit, even with reviewDecision APPROVED', async () => {
    const { result } = gate(pr({ reviewDecision: 'APPROVED' }), {
      headRefOid: HEAD,
      reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: OLD } }],
    });
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: false }));
  });

  it('refuses a GitHub head approval when the head moved between the two reads', async () => {
    const { result } = gate(pr(), { headRefOid: OLD, reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: OLD } }] });
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: false }));
  });

  it('reads no reviews for a PR the gate refuses anyway (red checks)', async () => {
    const { result, readReviews } = gate(pr({
      statusCheckRollup: [{ name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }],
    }));
    await expect(result).resolves.toEqual(expect.objectContaining({ ready: false }));
    expect(readReviews).not.toHaveBeenCalled();
  });

  it('takes a GitLab approval (a named approver, read into `approved`) as proof', async () => {
    const facts = readyFacts('MIN-1', { forge: 'gitlab', approvedAtHead: undefined });
    const result = await evaluateIssueMergeGate('MIN-1', { getFacts: async () => facts, ciTestsRequired: () => false });
    expect(result.ready).toBe(true);
  });
});

describe('evaluateIssueMergeGate — operator-started strike merge (PAN-4750)', () => {
  const noReviews = async (): Promise<GitHubReviewsAtHead> => ({ headRefOid: HEAD, reviews: [] });
  const unreviewed = (overrides: Partial<PrFacts> = {}) => readyFacts('PAN-9', {
    headBranch: 'strike/pan-9', reviewDecision: '', approved: false, approvedAtHead: false, ...overrides,
  });
  const judge = (facts: PrFacts, options: { requireApprovalAtHead?: boolean } = {}) => evaluateIssueMergeGate('PAN-9', {
    getFacts: async () => facts, ciTestsRequired: () => false, readReviews: noReviews,
  }, { preferBranch: 'strike/pan-9', ...options });

  it('requireApprovalAtHead: false lets a green mergeable unreviewed PR through', async () => {
    await expect(judge(unreviewed(), { requireApprovalAtHead: false })).resolves.toEqual(expect.objectContaining({ ready: true }));
  });

  it('requireApprovalAtHead: false still refuses changes requested, a draft, red checks and an unmergeable PR', async () => {
    const cases: Array<[Partial<PrFacts>, string]> = [
      [{ changesRequested: true }, 'latest review requested changes'],
      [{ draft: true }, 'PR is a draft'],
      [{ checks: 'red' }, `CI checks failing on PR HEAD ${HEAD}`],
      [{ mergeable: false }, 'PR is not mergeable'],
    ];
    for (const [overrides, reason] of cases) {
      const result = await judge(unreviewed(overrides), { requireApprovalAtHead: false });
      expect(result.ready).toBe(false);
      expect(result.reason).toBe(reason);
    }
  });

  it('defaults to requiring approval at head', async () => {
    const result = await judge(unreviewed());
    expect(result.ready).toBe(false);
    expect(result.reason).toContain('PR is not approved at PR HEAD');
  });

  it('never passes the approval option to the forge read', async () => {
    const getFacts = vi.fn(async () => unreviewed());
    await evaluateIssueMergeGate('PAN-9', { getFacts, ciTestsRequired: () => false, readReviews: noReviews },
      { preferBranch: 'strike/pan-9', requireApprovalAtHead: false });
    expect(getFacts).toHaveBeenCalledWith('PAN-9', { preferBranch: 'strike/pan-9' });
  });
});

describe('evaluateIssueMergeGate — ci: none member CI waiver (PAN-5637)', () => {
  it('evaluateIssueMergeGate answers ready for ciNone facts with no checks', async () => {
    const facts = readyFacts('MIN-9', { forge: 'gitlab', checks: 'none', ciNone: true });
    const result = await evaluateIssueMergeGate('MIN-9', { getFacts: async () => facts, ciTestsRequired: () => false });
    expect(result.ready).toBe(true);

    const withoutCiNone = readyFacts('MIN-9', { forge: 'gitlab', checks: 'none' });
    const refused = await evaluateIssueMergeGate('MIN-9', { getFacts: async () => withoutCiNone, ciTestsRequired: () => false });
    expect(refused.ready).toBe(false);
    expect(refused.reason).toContain('no CI checks reported');
  });
});

describe('evaluateIssueMergeGate — acceptance evidence decision (PAN-6514)', () => {
  const base = (issueId: string, overrides: Partial<PrFacts> = {}) => ({
    getFacts: async () => readyFacts(issueId, overrides),
    ciTestsRequired: () => false,
    isDeftPipeline: async () => false,
    repoGuards: async () => ({ ok: true as const }),
  });
  const refusal = `acceptance evidence is unsatisfied at ${HEAD.slice(0, 12)}: item-1/item-1.ac1 missing (no-receipt)`;

  it('an enforce refusal turns an otherwise-ready PR not ready, with the decision attached', async () => {
    const decision = { mode: 'enforce' as const, ok: false, reason: refusal };
    const acceptanceEvidence = vi.fn(async () => decision);
    const result = await evaluateIssueMergeGate('PAN-61', { ...base('PAN-61'), acceptanceEvidence });
    expect(result).toMatchObject({ ready: false, reason: refusal, acceptance: decision });
    expect(acceptanceEvidence).toHaveBeenCalledWith('PAN-61', [{ repoKey: null, sha: HEAD }], { strike: false });
  });

  it('observe attaches the decision and leaves the PR ready', async () => {
    const decision = { mode: 'observe' as const, ok: true, reason: refusal };
    const result = await evaluateIssueMergeGate('PAN-62', { ...base('PAN-62'), acceptanceEvidence: async () => decision });
    expect(result.ready).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.acceptance).toEqual(decision);
  });

  it('disabled returns exactly the result without the dep', async () => {
    const withDep = await evaluateIssueMergeGate('PAN-63', {
      ...base('PAN-63'),
      acceptanceEvidence: async () => ({ mode: 'disabled' as const, ok: true }),
    });
    // Without the dep the default decision runs (mocked above as a project with no verification.acceptance).
    const without = await evaluateIssueMergeGate('PAN-63', base('PAN-63'));
    expect(withDep).toEqual(without);
    expect(withDep).not.toHaveProperty('acceptance');
    expect(withDep.ready).toBe(true);
  });

  it('a strike merge asks for the strike worktree', async () => {
    const acceptanceEvidence = vi.fn(async () => ({ mode: 'disabled' as const, ok: true }));
    await evaluateIssueMergeGate(
      'PAN-64',
      { ...base('PAN-64', { headBranch: 'strike/pan-64' }), acceptanceEvidence },
      { preferBranch: 'strike/pan-64', requireApprovalAtHead: false },
    );
    expect(acceptanceEvidence).toHaveBeenCalledWith('PAN-64', [{ repoKey: null, sha: HEAD }], { strike: true });
  });

  it('a not-ready PR or a repo-guard refusal keeps its reason and never asks for evidence', async () => {
    const acceptanceEvidence = vi.fn(async () => ({ mode: 'enforce' as const, ok: false, reason: refusal }));
    const red = await evaluateIssueMergeGate('PAN-65', { ...base('PAN-65', { checks: 'red' }), acceptanceEvidence });
    expect(red.ready).toBe(false);
    expect(red.reason).not.toBe(refusal);
    expect(red).not.toHaveProperty('acceptance');
    const guarded = await evaluateIssueMergeGate('PAN-66', {
      ...base('PAN-66'),
      repoGuards: async () => ({ ok: false as const, reason: 'SageOx guard refused' }),
      acceptanceEvidence,
    });
    expect(guarded).toMatchObject({ ready: false, reason: 'SageOx guard refused' });
    expect(acceptanceEvidence).not.toHaveBeenCalled();
  });
});
