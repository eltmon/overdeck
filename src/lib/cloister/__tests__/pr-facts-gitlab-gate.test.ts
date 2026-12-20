/**
 * #4040 review: the merge gate reads a GitLab MR the way the board does, and
 * says so when it cannot read the MR at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { _resetGitLabGateForTests, gitLabCall, waitForGitLab } from '../../gitlab-quota/gate.js';

import {
  evaluateMergeReadiness,
  getPrFacts,
  resetPrFactsCache,
  type GitLabMrApprovals,
  type GitLabMrView,
  type PrFactsDeps,
} from '../pr-facts.js';

const WEB_URL = 'https://gitlab.com/mind-your-now/frontend/-/merge_requests/77';

const APPROVED: GitLabMrApprovals = {
  approved: true, approvals_required: 0, approvals_left: 0, approved_by: [{ user: { username: 'eltmon' } }],
};

function deps(
  view: () => Promise<GitLabMrView>,
  approvals: () => Promise<GitLabMrApprovals> = async () => APPROVED,
  repo: { ciNone?: boolean } = {},
): PrFactsDeps {
  return {
    fetchGitHubPr: async (issueId) => ({ issueId, pr: null }),
    resolveRepos: () => [{
      forge: 'gitlab',
      required: true,
      repoPath: '/repos/frontend',
      sourceBranch: 'feature/min-77',
      ...repo,
    }] as never,
    listGitLabMrs: async () => [{ iid: 77, source_branch: 'feature/min-77', web_url: WEB_URL, state: 'opened' }] as never,
    viewGitLabMr: view,
    readGitLabApprovals: approvals,
  };
}

const MERGEABLE_VIEW: GitLabMrView = {
  iid: 77,
  state: 'opened',
  web_url: WEB_URL,
  sha: 'f00d',
  source_branch: 'feature/min-77',
  detailed_merge_status: 'mergeable',
  head_pipeline: { status: 'success' },
};

const NO_PIPELINE_VIEW: GitLabMrView = {
  iid: 77,
  state: 'opened',
  web_url: WEB_URL,
  sha: 'f00d',
  source_branch: 'feature/min-77',
  detailed_merge_status: 'mergeable',
};

describe('GitLab MR through the merge gate', () => {
  it('reads a skipped pipeline as green, as the board does', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, head_pipeline: { status: 'skipped' } })));
    expect(facts.checks).toBe('green');
    // The CI test-job rule does not apply to GitLab: its pipeline is the verdict.
    expect(evaluateMergeReadiness(facts, { ciTestsRequired: true })).toEqual({ ready: true });
  });

  it('still refuses a failed pipeline', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, head_pipeline: { status: 'failed' } })));
    expect(evaluateMergeReadiness(facts).ready).toBe(false);
  });

  // #4066 review: the MYN backend requires 0 approvals, so GitLab's own
  // `approved` is true and the merge status `mergeable` for every green MR.
  it('refuses a green, mergeable MR nobody approved (approvals_required: 0, approved_by: [])', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(
      async () => MERGEABLE_VIEW,
      async () => ({ approved: true, approvals_required: 0, approvals_left: 0, approved_by: [] }),
    ));
    expect(facts.approved).toBe(false);
    expect(evaluateMergeReadiness(facts, { requireApprovalAtHead: true })).toEqual({ ready: false, reason: 'PR is not approved' });
  });

  it('merges a green MR someone approved with `glab mr approve`', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => MERGEABLE_VIEW));
    expect(facts.approved).toBe(true);
    expect(evaluateMergeReadiness(facts, { requireApprovalAtHead: true })).toEqual({ ready: true });
  });

  it('names a failed approvals read as the refusal', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => MERGEABLE_VIEW, async () => { throw new Error('glab: 403'); }));
    expect(facts.approved).toBe(false);
    expect(evaluateMergeReadiness(facts).reason).toBe('GitLab MR approvals read failed for !77: glab: 403');
  });

  it('names a failed MR view as the refusal instead of a missing approval', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => { throw new Error('glab: 502 Bad Gateway'); }));
    expect(facts.exists).toBe(true);
    expect(facts.number).toBe(77);
    const readiness = evaluateMergeReadiness(facts);
    expect(readiness.ready).toBe(false);
    expect(readiness.reason).toBe('GitLab MR view failed for !77: glab: 502 Bad Gateway');
  });
});

describe('ci: none member CI waiver (PAN-5637)', () => {
  it('an infra-only MR in a ci: none member reads ciNone and the gate answers ready', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => NO_PIPELINE_VIEW, undefined, { ciNone: true }));
    expect(facts.checks).toBe('none');
    expect(facts.ciNone).toBe(true);
    expect(evaluateMergeReadiness(facts)).toEqual({ ready: true });
  });

  it('the same MR without ci: none is refused for no CI checks', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => NO_PIPELINE_VIEW));
    expect(facts.ciNone).toBeUndefined();
    expect(evaluateMergeReadiness(facts).reason).toMatch(/no CI checks reported/);
  });

  it('a ci: none member MR with a failed pipeline is still refused as failing', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, head_pipeline: { status: 'failed' } }), undefined, { ciNone: true }));
    expect(evaluateMergeReadiness(facts).reason).toMatch(/CI checks failing/);
  });
});

describe('GitLab polyrepo MR lookup (PAN-5614)', () => {
  const INFRA_URL = 'https://gitlab.com/eltmon/myn-infra/-/merge_requests/19';
  const member = (repoPath: string) => ({ forge: 'gitlab', required: true, repoPath, sourceBranch: 'feature/min-1144' });

  it('reads the member repo that has the MR when the first member has none', async () => {
    resetPrFactsCache();
    const listed: string[] = [];
    const facts = await getPrFacts('MIN-1144', {
      fetchGitHubPr: async (issueId) => ({ issueId, pr: null }),
      resolveRepos: () => [member('/repos/frontend'), member('/repos/infra')] as never,
      listGitLabMrs: async (repoPath) => {
        listed.push(repoPath);
        return (repoPath === '/repos/infra'
          ? [{ iid: 19, source_branch: 'feature/min-1144', web_url: INFRA_URL, state: 'opened' }]
          : []) as never;
      },
      viewGitLabMr: async () => ({ ...MERGEABLE_VIEW, iid: 19, web_url: INFRA_URL, source_branch: 'feature/min-1144' }),
      readGitLabApprovals: async () => APPROVED,
    });

    expect(listed).toEqual(['/repos/frontend', '/repos/infra']);
    expect(facts.url).toBe(INFRA_URL);
    expect(facts.approved).toBe(true);
  });

  it('reports a failed member listing instead of reading on', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-1144', {
      fetchGitHubPr: async (issueId) => ({ issueId, pr: null }),
      resolveRepos: () => [member('/repos/frontend'), member('/repos/infra')] as never,
      listGitLabMrs: async () => { throw new Error('glab: 401'); },
    });

    expect(facts.exists).toBe(false);
    expect(facts.error).toBe('GitLab MR lookup failed: glab: 401');
  });
});

describe('PAN-5825: GitLab merge status mapping', () => {
  it.each(['unchecked', 'checking', 'preparing', 'approvals_syncing', 'ci_still_running', 'discussions_not_resolved', 'not_approved'])(
    '%s maps to mergeable: null with mergeableState equal to the status',
    async (status) => {
      resetPrFactsCache();
      const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: status })));
      expect(facts.mergeable).toBeNull();
      expect(facts.mergeableState).toBe(status);
    },
  );

  it('conflict maps to mergeable: false', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: 'conflict' })));
    expect(facts.mergeable).toBe(false);
  });

  it('need_rebase maps to mergeable: false', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: 'need_rebase' })));
    expect(facts.mergeable).toBe(false);
  });

  it('has_conflicts: true overrides a clean detailed status to mergeable: false', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, has_conflicts: true })));
    expect(facts.mergeable).toBe(false);
  });

  it('mergeable maps to mergeable: true', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => MERGEABLE_VIEW));
    expect(facts.mergeable).toBe(true);
  });

  it('names the GitLab blocker for a green, approved MR held by discussions_not_resolved', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: 'discussions_not_resolved' })));
    expect(evaluateMergeReadiness(facts)).toEqual({
      ready: false,
      reason: 'GitLab blocks the merge (state=discussions_not_resolved)',
    });
  });

  it('keeps the generic not-computed wording for unchecked', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: 'unchecked' })));
    expect(evaluateMergeReadiness(facts)).toEqual({
      ready: false,
      reason: 'the forge has not computed mergeability yet (state=unchecked)',
    });
  });

  it('keeps the real-conflict wording for conflict', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: 'conflict' })));
    expect(evaluateMergeReadiness(facts)).toEqual({
      ready: false,
      reason: 'PR is not mergeable (state=conflict)',
    });
  });

  it('names the GitLab blocker for not_approved even when a named approver approved', async () => {
    resetPrFactsCache();
    const facts = await getPrFacts('MIN-77', deps(async () => ({ ...MERGEABLE_VIEW, detailed_merge_status: 'not_approved' })));
    expect(facts.approved).toBe(true);
    expect(facts.mergeable).toBeNull();
    expect(evaluateMergeReadiness(facts)).toEqual({
      ready: false,
      reason: 'GitLab blocks the merge (state=not_approved)',
    });
  });
});

describe('GitLab PR facts under the rate limit (PAN-5824)', () => {
  afterEach(async () => {
    vi.useRealTimers();
    await _resetGitLabGateForTests();
  });

  it('reads an error outside a wait scope, and the MR after the pause inside one', async () => {
    await _resetGitLabGateForTests();
    vi.useFakeTimers();
    const send = vi.fn(async () => [{ iid: 77, source_branch: 'feature/min-77', web_url: WEB_URL, state: 'opened' }]);
    send.mockRejectedValueOnce(Object.assign(new Error('Command failed: glab mr list'), { stderr: 'glab: HTTP 429' }));
    const read = () => getPrFacts('MIN-77', {
      fetchGitHubPr: async () => ({ issueId: 'MIN-77', pr: null }) as never,
      resolveRepos: () => [{ repoKey: 'api', repoPath: '/repos/api', forge: 'gitlab', sourceBranch: 'feature/min-77', required: true, mergeOrder: 0 }] as never,
      listGitLabMrs: () => gitLabCall({ op: 'GET merge_requests' }, send) as never,
      viewGitLabMr: async () => ({ iid: 77, state: 'opened', sha: 'abc', web_url: WEB_URL }) as never,
      readGitLabApprovals: async () => ({ approved: true, approved_by: [] }) as never,
    });

    expect(await read()).toMatchObject({ exists: false, error: expect.stringContaining('GitLab MR lookup failed: GitLab rate limit (HTTP 429)') });

    const waiting = waitForGitLab(read);
    await vi.advanceTimersByTimeAsync(60_000);
    const facts = await waiting;
    expect(facts).toMatchObject({ exists: true, number: 77, headSha: 'abc' });
    expect(facts.error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });
});
