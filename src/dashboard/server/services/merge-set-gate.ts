/**
 * The merge-set gate and the automatic-merge dispatchers (PAN-6070).
 *
 * A polyrepo issue merges several member artifacts (GitHub PRs, GitLab MRs)
 * as one merge set. The one-PR merge gate (`evaluateIssueMergeGate`) cannot
 * judge it, so `evaluateMergeSetGate` judges every active member with the
 * door's own checks: the server-recorded reviewed heads (PAN-5786), the
 * member preflight the door runs (`resolveMergeSetMembers`), each member's
 * forge facts (open, not a draft, approved by its forge, checks passing,
 * mergeable), and `polyrepoMergeStart`, which pins each member to its
 * reviewed head. By default every member needs the approval of its forge, because
 * the server's record of the review only restricts a merge (D9). That also holds
 * for a head the door advanced with a target merge.
 * PAN-6514: once every member and the repo guards pass, the acceptance
 * evidence decision (`readAcceptanceMergeDecision`) judges the reviewed head
 * of each repo; under `enforce` a missing, stale or failed receipt refuses.
 *
 * The merge-set head is `sha1(reviewed anchor)`: it changes only when a new
 * review approval is recorded, so a failed automatic merge stays failed until
 * a new review, and a blocked one re-arms when the gate passes again (D2).
 *
 * `automaticMergeGate` and `automaticMergeEligibility` are the defaults of
 * the scheduler, the schedule door and the executor: a polyrepo issue (not a
 * `strike/` branch) goes to the merge-set gate; every other call goes to the
 * single-PR gate with exactly the arguments it got before (FR-11).
 *
 * Imports: only `src/lib/**`, `merge-target.ts`, `polyrepo-member-update.ts`
 * and `polyrepo-merge-members.ts`. Never `merge-ops.ts`, `merge-strike.ts`,
 * `routes/merge-train.ts`, the scheduler, the executor, `uat-train.ts` or
 * `merge-path-owner.ts`: madge counts dynamic imports, so any of those forms
 * a cycle.
 */
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { mergeTreeEnv, readHead, withPrivateWorktree } from '../../../lib/git/private-worktree.js';
import { hostGitEnv } from '../../../lib/git/folder-git.js';
import { isAutoMergeEligible, type AutoMergeEligibility } from '../../../lib/cloister/auto-merge-eligibility.js';
import { issuePolyrepoAutoMergeOptedIn } from '../../../lib/cloister/auto-merge-policy.js';
import { readGitHubMemberReadyFacts } from '../../../lib/cloister/github-member-pr-facts.js';
import type { AcceptanceMergeDecision, EvidenceHead } from '../../../lib/cloister/factory-proof.js';
import { readAcceptanceMergeDecision } from '../../../lib/cloister/factory-proof-load.js';
import { withMemberCi } from '../../../lib/cloister/member-ci.js';
import { defaultUatRequired, evaluateIssueMergeGate, type MergeGateResult } from '../../../lib/cloister/merge-gate.js';
import { evaluateMergeReadiness, readGitLabMrFacts, type MergeReadiness, type PrFacts } from '../../../lib/cloister/pr-facts.js';
import { evaluateRepoMergeGuards, type RepoGuardFacts, type RepoGuardVerdict } from '../../../lib/cloister/repo-merge-guards.js';
import { readMemberMrFacts } from '../../../lib/cloister/review-artifact-targets.js';
import { reviewedHeadsForMerge } from '../../../lib/cloister/reviewed-heads-record.js';
import { issueRunsTestsOnCi } from '../../../lib/cloister/verification-tests-mode.js';
import type { ForgeType } from '../../../lib/forge.js';
import { MERGE_REF_PIPELINE } from '../../../lib/forge-gitlab-merge.js';
import { getMergeSet, memberWorkspaceRoot, requiresMergeSet, type MergeSetRepoState } from '../../../lib/merge-set.js';
import { getIssueWorkspacePath } from '../../../lib/overdeck/issue-projects.js';
import { memberReposForProject } from '../../../lib/overdeck/ready-set.js';
import { resolveProjectReposForIssue } from '../../../lib/project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { hasRegisteredMembers, IncompleteMembershipError } from '../../../lib/workspace-manager/issue-members.js';
import { polyrepoMergeStart, sameKnownCommit, type GitRun } from '../routes/workspaces/merge-target.js';
import { DOOR_GIT_ENV, DOOR_GIT_MAX_BUFFER } from '../routes/workspaces/polyrepo-member-update.js';
import { mergeSetHead, mergeSetHeadChanged, mergeSetPrimaryArtifact, resolveMergeSetMembers, unknownReviewedRepos, type MergeSetMembers } from '../routes/workspaces/polyrepo-merge-members.js';

export { mergeSetHead } from '../routes/workspaces/polyrepo-merge-members.js';

const execFileAsync = promisify(execFile);
const MEMBER_GIT_TIMEOUT_MS = 30_000;

type ReviewedHeads = Awaited<ReturnType<typeof reviewedHeadsForMerge>>;
type MergeStart = Awaited<ReturnType<typeof polyrepoMergeStart>>;

export interface MergeSetMemberVerdict {
  repoKey: string;
  forge: ForgeType;
  url: string;
  headSha: string | null;
  ready: boolean;
  reason?: string;
}

export interface MergeSetGateResult extends MergeReadiness {
  facts: { url: string | null; headSha: string | null; headBranch: string; forge: ForgeType | null };
  members: MergeSetMemberVerdict[];
  /** PAN-4820: Deft-hidden files edited outside any commit, as the one-PR gate reports them. */
  deftDrift?: string[];
}

export interface MergeSetGateDeps {
  /** PAN-6070 review: the issue's project sets `auto_merge_polyrepo: true`. */
  optedIn?: (issueId: string) => boolean;
  reviewed?: (issueId: string) => Promise<ReviewedHeads>;
  members?: (issueId: string) => Promise<MergeSetMembers | { missing: string }>;
  /** The issue's workspace directory when it exists, else null. */
  workspacePath?: (issueId: string) => Promise<string | null>;
  memberFacts?: (issueId: string, repo: MergeSetRepoState) => Promise<PrFacts>;
  /** The repo keys of the issue's members that declare `ci: none`. */
  memberCiNone?: (issueId: string) => ReadonlySet<string>;
  mergeStart?: (repoDir: string, repo: MergeSetRepoState, issueId: string, reviewed: Readonly<Record<string, string>>) => Promise<MergeStart>;
  guards?: (issueId: string, facts: RepoGuardFacts) => Promise<RepoGuardVerdict>;
  ciTestsRequired?: (issueId: string) => boolean;
  /** Whether a failed browser UAT blocks the issue; `defaultUatRequired`, as the one-PR gate reads it. */
  uatRequired?: (issueId: string) => Promise<boolean>;
  /**
   * Whether a skipped member's reviewed head is already in its target branch
   * (`repoPath` is the member's clone). By default `git merge-base --is-ancestor`
   * after fetching the target.
   */
  reviewedHeadLanded?: (repo: MergeSetRepoState, reviewedHead: string) => Promise<boolean>;
  /** PAN-6514: the acceptance evidence decision at the reviewed heads; by default `readAcceptanceMergeDecision`. */
  acceptanceEvidence?: (issueId: string, heads: readonly EvidenceHead[]) => Promise<AcceptanceMergeDecision>;
}

/** `whileChecksRun` (PAN-7368) reaches the one-PR gate only: a merge set is judged once its members are green. */
export interface AutomaticMergeOptions { preferBranch?: string; whileChecksRun?: boolean; /** Past the 60 s cache of the PR facts. */ fresh?: boolean }
type SinglePrGate = (issueId: string, deps?: object, options?: AutomaticMergeOptions) => Promise<MergeGateResult>;
type SinglePrEligibility = (issueId: string, deps?: { readiness?: (issueId: string) => Promise<MergeReadiness> }, options?: AutomaticMergeOptions) => Promise<AutoMergeEligibility>;

export interface AutomaticMergeDeps {
  isPolyrepo?: (issueId: string) => boolean;
  /** `evaluateIssueMergeGate` by default. */
  singlePrGate?: SinglePrGate;
  /** `isAutoMergeEligible` by default. */
  eligibility?: SinglePrEligibility;
  mergeSetGate?: (issueId: string) => Promise<MergeSetGateResult>;
}

/**
 * True when the issue merges as a merge set: an umbrella polyrepo project, or
 * (PAN-6944) an issue that spans registered projects. A failed membership read throws.
 */
export function isPolyrepoIssue(issueId: string): boolean {
  const resolved = resolveProjectFromIssueSync(issueId);
  const config = resolved ? getProjectSync(resolved.projectKey) : null;
  // A polyrepo config without a repo list also routes here, as it did before PAN-6944.
  return requiresMergeSet(issueId, config) || config?.workspace?.type === 'polyrepo';
}

function featureBranch(issueId: string): string {
  return `feature/${issueId.toLowerCase()}`;
}

function short(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : 'none';
}

/**
 * PAN-6070 review: the gate's git reads run without a shell. The door's
 * `GitRun` strings carry only subcommands, flags, refs and SHAs, so they split
 * on whitespace into an argv; one with a quote or a backslash cannot be split
 * faithfully and is refused rather than guessed at.
 */
export function memberGit(repoDir: string): GitRun {
  const run = async (args: string, cwd: string, env: NodeJS.ProcessEnv) => {
    const { stdout } = await execFileAsync('git', args.trim().split(/\s+/), {
      cwd,
      encoding: 'utf-8',
      timeout: MEMBER_GIT_TIMEOUT_MS,
      env: { ...env, ...DOOR_GIT_ENV },
      maxBuffer: DOOR_GIT_MAX_BUFFER,
    });
    return { stdout };
  };
  return async (args: string) => {
    if (/['"`\\]/.test(args)) throw new Error(`the merge-set gate runs git without a shell and cannot pass a quoted argument: git ${args}`);
    const env = await hostGitEnv(repoDir);
    if (!args.startsWith('merge-tree ')) return run(args, repoDir, env ?? process.env);
    // PAN-6855: as the door does, so no submodule repository in the workspace is opened.
    const workspace = { dir: repoDir, env };
    return withPrivateWorktree(workspace, await readHead(workspace), (tree) => run(args, tree.dir, mergeTreeEnv(tree)));
  };
}

async function defaultWorkspacePath(issueId: string): Promise<string | null> {
  const path = getIssueWorkspacePath(issueId);
  if (!path) return null;
  return access(path).then(() => path, () => null);
}

function defaultMemberFacts(issueId: string, repo: MergeSetRepoState): Promise<PrFacts> {
  return readMemberMrFacts(issueId, repo.sourceBranch, repo.artifactUrl ?? '', readGitLabMrFacts, readGitHubMemberReadyFacts);
}

function defaultMemberCiNone(issueId: string): ReadonlySet<string> {
  // PAN-6944: a spanning issue's members each declare `ci: none` in their own project config.
  if (hasRegisteredMembers(issueId)) {
    return new Set((resolveProjectReposForIssue(issueId) ?? []).filter(repo => repo.ciNone).map(repo => repo.repoKey));
  }
  const resolved = resolveProjectFromIssueSync(issueId);
  const config = resolved ? getProjectSync(resolved.projectKey) : null;
  if (!resolved || !config) return new Set();
  return new Set(memberReposForProject(resolved.projectPath, config).filter(repo => repo.ciNone).map(repo => repo.repoKey));
}

/**
 * PAN-6070 review: the GitLab head pipeline an automatic merge cannot rely
 * on, or null. The board and a manual merge read `manual` and `skipped` as
 * green; an automatic merge needs jobs that ran, on the MR's head (a
 * merged-results or merge-train pipeline runs on a merge ref, so its SHA is
 * not the head). A `ci: none` member has no tests to run, so its `manual` or
 * `skipped` pipeline is allowed. `canceled` and `failed` are already red.
 */
function automaticPipelineRefusal(facts: PrFacts, ciNone: boolean): string | null {
  const pipeline = facts.forge === 'gitlab' ? facts.headPipeline : null;
  if (!pipeline) return null;
  if (pipeline.sha && facts.headSha && !MERGE_REF_PIPELINE.test(pipeline.ref ?? '') && !sameKnownCommit(pipeline.sha, facts.headSha)) {
    return `the MR's latest pipeline ran on ${short(pipeline.sha)}, not its head ${short(facts.headSha)}; an automatic merge needs a pipeline for the head`;
  }
  const status = (pipeline.status ?? '').toLowerCase();
  if ((status === 'manual' || status === 'skipped') && !ciNone) {
    return `the head pipeline is ${status}, so its jobs did not run; an automatic merge needs a pipeline that ran and passed`;
  }
  return null;
}

/** One member's verdict: forge readiness (approval always required), then the reviewed-head pin. */
async function judgeMember(
  issueId: string,
  repo: MergeSetRepoState,
  context: { repoDir: (repoKey: string) => string; reviewed: Readonly<Record<string, string>>; ciNone: ReadonlySet<string> },
  deps: MergeSetGateDeps,
): Promise<MergeSetMemberVerdict> {
  const url = repo.artifactUrl ?? '';
  const read = await (deps.memberFacts ?? defaultMemberFacts)(issueId, repo);
  const facts = withMemberCi(read, { ciNone: context.ciNone.has(repo.repoKey) });
  const verdict = (ready: boolean, reason?: string): MergeSetMemberVerdict => ({
    repoKey: repo.repoKey, forge: repo.forge, url, headSha: facts.headSha, ready,
    ...(reason ? { reason: `${repo.repoKey}: ${reason}` } : {}),
  });
  // As the one-PR gate does: a failed UAT at the head blocks when UAT is required; a failed policy read holds.
  const uatRequired = facts.uatVerdict?.status === 'failed'
    ? await (deps.uatRequired ?? defaultUatRequired)(issueId).catch(() => true)
    : false;
  // D9: by default every member needs the approval of its forge; the server's record only restricts a merge.
  const readiness = evaluateMergeReadiness(facts, {
    ciTestsRequired: facts.forge === 'github' && (deps.ciTestsRequired ?? issueRunsTestsOnCi)(issueId),
    uatRequired,
    requireApprovalAtHead: false,
    requireApproval: true,
  });
  if (!readiness.ready) return verdict(false, readiness.reason ?? 'PR is not ready to merge');
  const pipelineRefusal = automaticPipelineRefusal(facts, context.ciNone.has(repo.repoKey));
  if (pipelineRefusal) return verdict(false, pipelineRefusal);
  const mergeStart = deps.mergeStart
    ?? ((repoDir, member, id, heads) => polyrepoMergeStart(memberGit(repoDir), member, id, heads));
  const start = await mergeStart(context.repoDir(repo.repoKey), repo, issueId, context.reviewed);
  if ('refusal' in start) return verdict(false, start.refusal);
  if (start.unpushed) {
    // The forge's checks and approval cover only the pushed branch, not the workspace commits above it.
    return verdict(false, `the workspace HEAD ${short(start.head)} holds commits the pushed branch (PR/MR head ${short(facts.headSha)}) lacks; push them so the forge checks and approves that head`);
  }
  if (!sameKnownCommit(facts.headSha, start.head)) {
    return verdict(false, `the PR/MR head ${short(facts.headSha)} is not the pushed branch ${short(start.head)}; a push landed between reads`);
  }
  return verdict(true);
}

async function defaultReviewedHeadLanded(repo: MergeSetRepoState, reviewedHead: string): Promise<boolean> {
  const git = memberGit(repo.repoPath);
  await git(`fetch origin ${repo.targetBranch}`);
  return git(`merge-base --is-ancestor ${reviewedHead} origin/${repo.targetBranch}`).then(() => true, () => false);
}

/**
 * The preflight treats a member whose source branch is gone, with no merged
 * PR/MR found, as having no changes, and skips it. The gate and the door's own
 * final preflight both ask this (PAN-6070 review). That is right for a member
 * the issue never changed, whose reviewed head is already in its target, and
 * wrong for one whose reviewed change was never merged: the rest of the set
 * would land without it. The refusal for the first such member, or null.
 */
export async function vanishedReviewedChange(
  preflight: MergeSetMembers,
  reviewed: Readonly<Record<string, string>>,
  deps: Pick<MergeSetGateDeps, 'reviewedHeadLanded'> = {},
): Promise<string | null> {
  for (const repo of preflight.mergeSet.repos) {
    const reviewedHead = reviewed[repo.repoKey];
    if (!repo.required || repo.repoMerge !== 'skipped' || !preflight.alreadyLanded.has(repo.repoKey) || !reviewedHead) continue;
    const landed = await (deps.reviewedHeadLanded ?? defaultReviewedHeadLanded)(repo, reviewedHead).catch(() => false);
    if (!landed) {
      return `${repo.repoKey}: the review approved ${short(reviewedHead)}, which ${repo.targetBranch} does not contain, but ${repo.sourceBranch} is gone from origin and no merged PR/MR was found, so the merge would leave that change out`;
    }
  }
  return null;
}

/**
 * Whether every active member of a polyrepo issue's merge set may merge now.
 * First failure wins. Never throws: an exception is a not-ready answer.
 */
export async function evaluateMergeSetGate(issueId: string, deps: MergeSetGateDeps = {}): Promise<MergeSetGateResult> {
  // The issue's default branch; for a members set, the first member row's own source branch
  // (PAN-6983: an adopted member keeps its PR's branch).
  let headBranch = featureBranch(issueId);
  const notReady = (reason: string, rest: Partial<Omit<MergeSetGateResult, 'ready' | 'reason'>> = {}): MergeSetGateResult => ({
    ready: false,
    reason,
    facts: { url: null, headSha: null, headBranch, forge: null },
    members: [],
    ...rest,
  });
  try {
    // PAN-6070 review: automatic merges of a merge set are off by default, so no existing project starts to merge by itself.
    if (!(deps.optedIn ?? issuePolyrepoAutoMergeOptedIn)(issueId)) {
      return notReady(`${issueId}'s project has not opted in to automatic merges of changes that span several repos: set auto_merge_polyrepo: true in its projects.yaml entry`);
    }
    // A local database read first: an issue still awaiting review costs no forge or git call.
    const reviewed = await (deps.reviewed ?? reviewedHeadsForMerge)(issueId);
    if ('refusal' in reviewed) return notReady(reviewed.refusal);
    const headSha = mergeSetHead(reviewed.anchor);

    const preflight = await (deps.members ?? resolveMergeSetMembers)(issueId);
    if ('missing' in preflight) return notReady(preflight.missing, { facts: { url: null, headSha, headBranch, forge: null } });
    const first = preflight.activeRepos[0];
    if (first && preflight.mergeSet.layout === 'members') headBranch = first.sourceBranch;
    // The row's identity is the set's stable artifact, so a half-landed set cannot re-arm itself under a new URL.
    const facts = { ...mergeSetPrimaryArtifact(preflight.mergeSet), headSha, headBranch };
    if (preflight.blockers.length > 0) return notReady(preflight.blockers.join('; '), { facts });
    if (!first) return notReady(`no member repo is left to merge for ${issueId}`, { facts });
    const unknown = unknownReviewedRepos(reviewed, preflight.mergeSet);
    if (unknown.length > 0) {
      return notReady(`the review approved ${unknown.join(', ')}, which the merge set for ${issueId} does not include`, { facts });
    }

    const vanished = await vanishedReviewedChange(preflight, reviewed.heads, deps);
    if (vanished) return notReady(vanished, { facts });

    const workspace = await (deps.workspacePath ?? defaultWorkspacePath)(issueId);
    if (!workspace) return notReady(`the workspace for ${issueId} does not exist`, { facts });
    // PAN-6944: a member's checkout is found by its exact key; an unknown member throws (not ready).
    const repoDir = preflight.mergeSet.layout === 'members'
      ? (repoKey: string) => memberWorkspaceRoot(issueId, workspace, repoKey).dir
      : (repoKey: string) => join(workspace, repoKey);
    const context = { repoDir, reviewed: reviewed.heads, ciNone: (deps.memberCiNone ?? defaultMemberCiNone)(issueId) };

    const members: MergeSetMemberVerdict[] = [];
    for (const repo of preflight.activeRepos) members.push(await judgeMember(issueId, repo, context, deps));
    const failing = members.find(member => !member.ready);
    if (failing) return notReady(failing.reason ?? `${failing.repoKey}: not ready to merge`, { facts, members });

    const guard = await (deps.guards ?? evaluateRepoMergeGuards)(issueId, { headSha: members[0]?.headSha ?? null, headBranch, otherwiseReady: true });
    if (!guard.ok) return notReady(guard.reason, { facts, members, ...(guard.deftDrift ? { deftDrift: guard.deftDrift } : {}) });

    const acceptance = await (deps.acceptanceEvidence ?? readAcceptanceMergeDecision)(
      issueId,
      Object.entries(reviewed.heads).map(([repoKey, sha]) => ({ repoKey, sha })),
    );
    if (!acceptance.ok) return notReady(acceptance.reason ?? 'acceptance evidence is not satisfied', { facts, members });

    return { ready: true, facts, members };
  } catch (cause) {
    return notReady(cause instanceof Error ? cause.message : String(cause));
  }
}

function isStrike(options?: { preferBranch?: string }): boolean {
  return (options?.preferBranch ?? '').toLowerCase().startsWith('strike/');
}

export function routesToMergeSet(issueId: string, options: { preferBranch?: string } | undefined, deps: AutomaticMergeDeps = {}): boolean {
  if (isStrike(options)) return false;
  try {
    return (deps.isPolyrepo ?? isPolyrepoIssue)(issueId);
  } catch (error) {
    // PAN-6944: a broken membership record goes to the merge-set gate, which refuses; the one-PR gate would merge one PR alone.
    return error instanceof IncompleteMembershipError;
  }
}

/** The scheduler / schedule door / executor merge gate: the merge-set gate for a polyrepo issue, else the one-PR gate unchanged. */
export async function automaticMergeGate(
  issueId: string,
  options?: AutomaticMergeOptions,
  deps: AutomaticMergeDeps = {},
): Promise<MergeGateResult | MergeSetGateResult> {
  if (routesToMergeSet(issueId, options, deps)) return (deps.mergeSetGate ?? evaluateMergeSetGate)(issueId);
  const gate: SinglePrGate = deps.singlePrGate ?? evaluateIssueMergeGate;
  return options?.preferBranch || options?.whileChecksRun ? gate(issueId, {}, options) : gate(issueId);
}

/** Auto-merge eligibility with the same split: a polyrepo issue's readiness is its merge-set gate. */
export async function automaticMergeEligibility(
  issueId: string,
  options?: AutomaticMergeOptions,
  deps: AutomaticMergeDeps = {},
): Promise<AutoMergeEligibility> {
  const eligibility: SinglePrEligibility = deps.eligibility ?? isAutoMergeEligible;
  if (routesToMergeSet(issueId, options, deps)) {
    return eligibility(issueId, { readiness: deps.mergeSetGate ?? ((id: string) => evaluateMergeSetGate(id)) });
  }
  return options?.preferBranch || options?.whileChecksRun ? eligibility(issueId, {}, options) : eligibility(issueId);
}

/**
 * The door's gate for an automatic polyrepo merge: the merge-set gate, and
 * the merge-set head the row was scheduled at. The refusal has the shape the
 * door's `forgeMergeGate` refusal has.
 */
export async function mergeSetDoorGate(
  issueId: string,
  expectedHead: string,
  deps: { mergeSetGate?: (issueId: string) => Promise<MergeSetGateResult> } = {},
): Promise<{ refusal: { success: false; statusCode: 409; error: string } | null; facts?: MergeSetGateResult['facts'] }> {
  const gate = await (deps.mergeSetGate ?? ((id: string) => evaluateMergeSetGate(id)))(issueId);
  if (!gate.ready) {
    const reason = (gate.reason ?? 'the merge-set gate refused it').replace(/^Cannot merge:\s*/, '');
    return { refusal: { success: false, statusCode: 409, error: `Cannot merge: ${reason}` } };
  }
  if (!gate.facts.headSha || gate.facts.headSha !== expectedHead) {
    return {
      refusal: {
        success: false,
        statusCode: 409,
        error: mergeSetHeadChanged(gate.facts.headSha, expectedHead),
      },
    };
  }
  return { refusal: null, facts: gate.facts };
}

/**
 * merge-path-owner rule 8 for a polyrepo issue: the set's stable artifact
 * (`mergeSetPrimaryArtifact`) and the merge-set head, read from the database
 * only (the stored merge set and the review records). Null when there is no
 * merge set.
 */
export async function mergeSetPrOf(
  issueId: string,
  deps: { mergeSet?: typeof getMergeSet; reviewed?: (issueId: string) => Promise<ReviewedHeads> } = {},
): Promise<{ url: string | null; headSha: string | null } | null> {
  const mergeSet = (deps.mergeSet ?? getMergeSet)(issueId);
  if (!mergeSet) return null;
  const reviewed = await (deps.reviewed ?? reviewedHeadsForMerge)(issueId);
  return { url: mergeSetPrimaryArtifact(mergeSet).url, headSha: 'refusal' in reviewed ? null : mergeSetHead(reviewed.anchor) };
}
