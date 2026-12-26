/**
 * PAN-5641: the merge gate's checks for a polyrepo UAT batch member whose
 * contributions are all in GitHub member repos.
 *
 * `evaluateIssueMergeGate` reads one PR per issue through `getPrFacts`, which
 * finds it through the project's `github_repo` or its GitLab members. A
 * Linear-tracked polyrepo project has no `github_repo`, so for such a member
 * the gate reads no PR at all and refuses. The promote then judges the member
 * here instead, contribution by contribution, with the same rules the merge
 * door's merge-set gate applies (`evaluateMergeSetGate`):
 *
 *   - each contribution's PR is open in the GitHub listing, at the head the
 *     batch bundled;
 *   - its facts (the ready set's read, made now) pass
 *     `evaluateMergeReadiness`: not a draft, no changes requested, approved
 *     by the forge (a standing review of the head counts), CI green with the
 *     test job when tests run on CI, no failed browser UAT at the head when
 *     UAT is required, and mergeable;
 *   - the repo guards (Deft, SageOx) pass, and the acceptance evidence
 *     decision (PAN-6514) passes at the bundled heads.
 *
 * The caller still requires the member in the ready set and at its reviewed
 * heads (PAN-5786).
 */
import type { AcceptanceMergeDecision, EvidenceHead } from '../../../lib/cloister/factory-proof.js';
import { readAcceptanceMergeDecision } from '../../../lib/cloister/factory-proof-load.js';
import { defaultUatRequired } from '../../../lib/cloister/merge-gate.js';
import { evaluateMergeReadiness, type PrFacts } from '../../../lib/cloister/pr-facts.js';
import { evaluateRepoMergeGuards, type RepoGuardFacts, type RepoGuardVerdict } from '../../../lib/cloister/repo-merge-guards.js';
import { issueRunsTestsOnCi } from '../../../lib/cloister/verification-tests-mode.js';
import type { UatGenerationMember } from '../../../lib/overdeck/merge-types.js';
import { readOpenRepoPullRequestsNow, type GhPrRow } from '../../../lib/overdeck/pr-listing.js';
import type { MemberPrRow, ReadySetRepo } from '../../../lib/overdeck/ready-set.js';
import { readGitHubMemberReadyFacts } from '../../../lib/cloister/github-member-pr-facts.js';
import { withMemberCi } from '../../../lib/cloister/member-ci.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { GITHUB_OPEN_LISTING_CAP, sameCommit } from './uat-departure-evidence.js';

export interface GitHubOnlyContribution {
  repo: Pick<ReadySetRepo, 'repoKey' | 'repoPath' | 'forge' | 'ciNone'>;
  branch: string;
  /** The head the batch bundled for this repo. */
  headSha: string;
}

export interface GitHubOnlyMemberDeps {
  readOpenPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  memberFacts?: (repo: GitHubOnlyContribution['repo'], issueId: string, row: MemberPrRow) => Promise<PrFacts>;
  ciTestsRequired?: (issueId: string) => boolean;
  uatRequired?: (issueId: string) => Promise<boolean>;
  guards?: (issueId: string, facts: RepoGuardFacts) => Promise<RepoGuardVerdict>;
  acceptanceEvidence?: (issueId: string, heads: readonly EvidenceHead[]) => Promise<AcceptanceMergeDecision>;
}

/**
 * The member's recorded contributions with their repos, when every one is in
 * a configured GitHub member repo; otherwise null. A member with no recorded
 * contribution is not one.
 */
export function gitHubOnlyContributions(
  member: UatGenerationMember,
  repos: readonly GitHubOnlyContribution['repo'][],
): GitHubOnlyContribution[] | null {
  const contributions = member.repos ?? [];
  if (contributions.length === 0) return null;
  const byKey = new Map(repos.map((repo) => [repo.repoKey, repo]));
  const out: GitHubOnlyContribution[] = [];
  for (const contribution of contributions) {
    const repo = byKey.get(contribution.repoKey);
    if (!repo || repo.forge !== 'github') return null;
    out.push({ repo, branch: contribution.branch, headSha: contribution.headSha });
  }
  return out;
}

/** PAN-7396: asked from GitHub now, past every cache and the local state, because the member lands on it. */
const readMemberPrFactsNow: NonNullable<GitHubOnlyMemberDeps['memberFacts']> = async (repo, issueId, row) =>
  withMemberCi(await withNetworkLane('foreground', () => readGitHubMemberReadyFacts(issueId, row.url ?? '')), repo);

/** Null when the member may land; otherwise why not. A failed read throws. */
export async function gitHubOnlyMemberRefusal(
  issueId: string,
  contributions: readonly GitHubOnlyContribution[],
  deps: GitHubOnlyMemberDeps = {},
): Promise<string | null> {
  const listOpen = deps.readOpenPullRequests ?? readOpenRepoPullRequestsNow;
  const readFacts = deps.memberFacts ?? readMemberPrFactsNow;
  const ciTestsRequired = (deps.ciTestsRequired ?? issueRunsTestsOnCi)(issueId);
  let uatRequired: boolean | undefined;
  for (const { repo, branch, headSha } of contributions) {
    const rows = await listOpen(repo.repoPath);
    if (rows === null) throw new Error(`the GitHub PR listing for ${repo.repoPath} could not be read`);
    const row = rows.find((candidate) => candidate.headRefName === branch);
    if (!row || typeof row.number !== 'number') {
      return rows.length >= GITHUB_OPEN_LISTING_CAP
        ? `its PR in ${repo.repoKey} is missing from a truncated listing, so it cannot be confirmed open`
        : `its PR in ${repo.repoKey} is no longer open`;
    }
    const facts = await readFacts(repo, issueId, { number: row.number, url: row.url ?? null, headSha: row.headRefOid ?? null, branch });
    if (facts.error) throw new Error(`${repo.repoKey}: ${facts.error}`);
    if (!facts.headSha || !sameCommit(facts.headSha, headSha)) {
      return `its branch in ${repo.repoKey} moved since the batch was assembled`;
    }
    // As the one-PR gate does: a failed UAT at the head blocks when UAT is required; a failed policy read holds.
    if (facts.uatVerdict?.status === 'failed' && uatRequired === undefined) {
      uatRequired = await (deps.uatRequired ?? defaultUatRequired)(issueId).catch(() => true);
    }
    const readiness = evaluateMergeReadiness(facts, {
      ciTestsRequired, uatRequired: uatRequired ?? false, requireApprovalAtHead: false, requireApproval: true,
    });
    if (!readiness.ready) return `${repo.repoKey}: ${readiness.reason ?? 'its PR is not ready to merge'}`;
  }
  const guard = await (deps.guards ?? evaluateRepoMergeGuards)(issueId, {
    headSha: contributions[0]?.headSha ?? null, headBranch: `feature/${issueId.toLowerCase()}`, otherwiseReady: true,
  });
  if (!guard.ok) return guard.reason;
  const acceptance = await (deps.acceptanceEvidence ?? readAcceptanceMergeDecision)(
    issueId,
    contributions.map(({ repo, headSha }) => ({ repoKey: repo.repoKey, sha: headSha })),
  );
  if (!acceptance.ok) return acceptance.reason ?? 'acceptance evidence is not satisfied';
  return null;
}
