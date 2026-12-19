/**
 * PAN-5641: a polyrepo UAT batch member whose contributions are all in GitHub
 * member repos, which the one-PR merge gate cannot see. Each contribution is
 * judged with the gate's rules, then the repo guards and acceptance evidence.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { UatGenerationMember } from '../../../../lib/overdeck/merge-types.js';
import type { GhPrRow } from '../../../../lib/overdeck/pr-listing.js';
import {
  gitHubOnlyContributions,
  gitHubOnlyMemberRefusal,
  type GitHubOnlyContribution,
  type GitHubOnlyMemberDeps,
} from '../uat-promote-github-members.js';

const REPOS: GitHubOnlyContribution['repo'][] = [
  { repoKey: 'fe', repoPath: '/myn/fe', forge: 'gitlab' },
  { repoKey: 'skills', repoPath: '/myn/skills', forge: 'github' },
  { repoKey: 'docs', repoPath: '/myn/docs', forge: 'github' },
];

function member(repos: Array<[string, string]>): UatGenerationMember {
  return {
    issueId: 'MIN-1', title: 'One', branch: 'feature/min-1', headSha: 'h', mergeOrder: 1,
    repos: repos.map(([repoKey, headSha], i) => ({ repoKey, branch: 'feature/min-1', headSha, mergeOrderInRepo: i })),
  };
}

/** An open, approved, green, mergeable GitHub member PR at `headSha`. */
function ready(headSha: string, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    issueId: 'MIN-1', forge: 'github', url: null, number: 30, exists: true, open: true, merged: false, closed: false,
    draft: false, headSha, headBranch: 'feature/min-1', reviewDecision: null, approved: true, changesRequested: false,
    mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'green', testJobSucceeded: true, ...overrides,
  };
}

function deps(
  facts: Record<string, PrFacts>,
  overrides: Partial<GitHubOnlyMemberDeps> = {},
  listings: Record<string, GhPrRow[] | null> = {},
): GitHubOnlyMemberDeps {
  return {
    readOpenPullRequests: async (repoPath) => (repoPath in listings
      ? listings[repoPath]!
      : [{ number: 30, url: `https://github.com/x${repoPath}/pull/30`, headRefName: 'feature/min-1', headRefOid: facts[repoPath]?.headSha ?? null }]),
    memberFacts: async (repo) => facts[repo.repoPath]!,
    ciTestsRequired: () => true,
    uatRequired: async () => true,
    guards: async () => ({ ok: true }),
    acceptanceEvidence: async () => ({ mode: 'disabled', ok: true }),
    ...overrides,
  };
}

describe('gitHubOnlyContributions', () => {
  it('returns every contribution with its repo when all are in GitHub member repos', () => {
    expect(gitHubOnlyContributions(member([['skills', 's1'], ['docs', 'd1']]), REPOS)?.map((c) => [c.repo.repoKey, c.headSha]))
      .toEqual([['skills', 's1'], ['docs', 'd1']]);
  });

  it('is null for a GitLab contribution, an unknown repo, or no recorded contribution', () => {
    expect(gitHubOnlyContributions(member([['skills', 's1'], ['fe', 'f1']]), REPOS)).toBeNull();
    expect(gitHubOnlyContributions(member([['gone', 'g1']]), REPOS)).toBeNull();
    expect(gitHubOnlyContributions({ ...member([]), repos: undefined }, REPOS)).toBeNull();
  });
});

describe('gitHubOnlyMemberRefusal', () => {
  const contributions = gitHubOnlyContributions(member([['skills', 's1'], ['docs', 'd1']]), REPOS)!;

  it('clears a member whose every PR is open at the bundled head and ready, then asks the guards and acceptance at those heads', async () => {
    const guards = vi.fn(async () => ({ ok: true as const }));
    const acceptanceEvidence = vi.fn(async () => ({ mode: 'enforce' as const, ok: true }));
    const refusal = await gitHubOnlyMemberRefusal('MIN-1', contributions, deps(
      { '/myn/skills': ready('s1'), '/myn/docs': ready('d1') }, { guards, acceptanceEvidence },
    ));
    expect(refusal).toBeNull();
    expect(guards).toHaveBeenCalledWith('MIN-1', { headSha: 's1', headBranch: 'feature/min-1', otherwiseReady: true });
    expect(acceptanceEvidence).toHaveBeenCalledWith('MIN-1', [{ repoKey: 'skills', sha: 's1' }, { repoKey: 'docs', sha: 'd1' }]);
  });

  it('refuses a contribution whose PR is no longer open', async () => {
    const refusal = await gitHubOnlyMemberRefusal('MIN-1', contributions, deps(
      { '/myn/skills': ready('s1'), '/myn/docs': ready('d1') }, {}, { '/myn/docs': [] },
    ));
    expect(refusal).toBe('its PR in docs is no longer open');
  });

  it('refuses a branch that moved since assembly', async () => {
    const refusal = await gitHubOnlyMemberRefusal('MIN-1', contributions, deps({ '/myn/skills': ready('s2'), '/myn/docs': ready('d1') }));
    expect(refusal).toBe('its branch in skills moved since the batch was assembled');
  });

  it("applies the gate's readiness rules: approval, the CI test job, a failed UAT", async () => {
    expect(await gitHubOnlyMemberRefusal('MIN-1', contributions, deps({ '/myn/skills': ready('s1', { approved: false }), '/myn/docs': ready('d1') })))
      .toBe('skills: PR is not approved');
    expect(await gitHubOnlyMemberRefusal('MIN-1', contributions, deps({ '/myn/skills': ready('s1'), '/myn/docs': ready('d1', { testJobSucceeded: false }) })))
      .toMatch(/^docs: the CI test job was skipped/);
    expect(await gitHubOnlyMemberRefusal('MIN-1', contributions, deps({
      '/myn/skills': ready('s1', { uatVerdict: { status: 'failed', sha: 's1' } as PrFacts['uatVerdict'] }), '/myn/docs': ready('d1'),
    }))).toBe('skills: browser UAT failed on PR HEAD s1');
  });

  it('refuses on a failed guard or unsatisfied acceptance evidence', async () => {
    const facts = { '/myn/skills': ready('s1'), '/myn/docs': ready('d1') };
    expect(await gitHubOnlyMemberRefusal('MIN-1', contributions, deps(facts, { guards: async () => ({ ok: false, reason: 'Deft drift' }) })))
      .toBe('Deft drift');
    expect(await gitHubOnlyMemberRefusal('MIN-1', contributions, deps(facts, {
      acceptanceEvidence: async () => ({ mode: 'enforce', ok: false, reason: 'acceptance evidence is unsatisfied at s1' }),
    }))).toBe('acceptance evidence is unsatisfied at s1');
  });

  it('throws when a listing or a facts read fails', async () => {
    await expect(gitHubOnlyMemberRefusal('MIN-1', contributions, deps({ '/myn/skills': ready('s1') }, {}, { '/myn/skills': null })))
      .rejects.toThrow('the GitHub PR listing for /myn/skills could not be read');
    await expect(gitHubOnlyMemberRefusal('MIN-1', contributions, deps({ '/myn/skills': ready('s1', { error: 'gh: HTTP 502' }) })))
      .rejects.toThrow('skills: gh: HTTP 502');
  });
});
