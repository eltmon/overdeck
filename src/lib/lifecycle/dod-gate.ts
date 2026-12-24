/** Mechanical Definition-of-Done row checks. */

import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { getDashboardApiUrl } from '../config.js';
import {
  getIssueWorkspacePath,
  getProjectConfigFromWorkspacePath,
  resolveProjectForIssue,
} from '../overdeck/issue-projects.js';
import type { ProjectConfig } from '../projects.js';
import { DEPLOY_PROBE_TIMEOUT_MS, readHealthWithRetry } from './dod-deploy-probe.js';
import { checksOutcome } from './dod-checks-outcome.js';
import { PullRequestReadError, readPullRequestWithRetry } from './dod-pr-read.js';
import {
  evaluateAllChecksMainVerify,
  findLaterGreenDefaultBranchRun,
  hasRequiredChecksGreen,
  requiredChecksOutcome,
} from './dod-later-green.js';
import { MAIN_VERIFY_SETTING_HINT, resolveMainVerifyChecks } from './dod-main-verify-checks.js';
import { confirmMainPushProvenance } from './dod-main-provenance.js';
import { hasEpicLabel } from '../backlog/pickup.js';
import { isTrackerIssueClosed } from '../cloister/issue-closed.js';
import { readVerificationArtifact, type VerificationArtifact } from '../cloister/verification-artifact.js';
import {
  fetchCommitCheckRuns,
  fetchIssuePullRequest,
  fetchRequiredStatusChecks,
  type CommitCheckRuns,
  type IssuePullRequestData,
} from '../overdeck/pull-requests.js';
import {
  approvalProvenAtHead,
  getPrFacts,
  parseVerdictMarker,
  summarizeTestChecks,
  testJobSucceeded,
  type PrFacts,
} from '../cloister/pr-facts.js';
import { ciTestFailureHead, ciTestFailureSuperseded } from '../cloister/ci-test-reverify.js';
import { getForgeAdapter } from '../forge.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import {
  memoizeOnce,
  readForgeMergeVerdict,
  readRepoLandingEvidence,
  type RepoLandingEvidence,
} from './dod-forge-merge.js';
import {
  gatherIssueBranchContainment,
  type IssueBranchContainment,
} from '../pipeline-membership-gather.js';
import {
  acceptFlagFor,
  BRANCH_ABSENT_MERGE_ERROR,
  canAcceptDodMisses,
  DOD_ROWS,
  dodRowDefinition as rowDefinition,
  dodRowResult as result,
  type DodGateResult,
  type DodRowId,
  type DodRowResult,
} from './dod.js';
import { applyClosingPullRequest, readClosingPullRequest, type ClosingPullRequest } from './dod-closing-pr.js';
import { gatheredRow, readGatheredLanding, settleGatheredMainVerify, type GatheredLanding } from './dod-gathered.js';
import { checkPostMergeRow } from './dod-post-merge-row.js';

export { checkPostMergeRow, readPullRequestMergedAt } from './dod-post-merge-row.js';
import type { LifecycleContext, StepResult } from './types.js';
import { runGh } from '../github-quota/run-gh.js';

const execFileAsync = promisify(execFile);

type Awaitable<T> = T | Promise<T>;

/**
 * PAN-3917: the verdict rows read their owners, not a stored copy. Review is the
 * PR's review decision, tests are the PR's check-run rollup, and verification is
 * the workspace's `verification-latest.json` artifact (FR-8), with a CI-red
 * test failure read against the PR's newest test checks (PAN-6178).
 */
export interface DodStatusRowDeps {
  readPullRequest: (issueId: string) => Awaitable<IssuePullRequestData | null>;
  readVerification: (issueId: string) => Awaitable<VerificationArtifact | null>;
  /**
   * PAN-5401: the merge gate's PR-facts reader, run on the PR row 1 already read,
   * so a trusted verdict comment approving the head passes row 1 as it passes the merge gate.
   */
  readReviewFacts?: (issueId: string, pr: IssuePullRequestData) => Promise<PrFacts>;
}

/** Landing evidence the verdict rows need; `checkMergedRow` computes it from git and the forge. */
export interface LandingEvidence {
  /** The work reached main through `strike/<id>` rather than a PR. */
  strikeLanded: boolean;
  /** PAN-5209: memoized repo landing evidence for a non-GitHub issue; absent for GitHub-tracked issues. */
  forgeMerge?: () => Promise<RepoLandingEvidence>;
  /** PAN-5999: the merged PR that closed this issue by reference; read only when its own branch has no PR. */
  closing?: ClosingPullRequest;
}

export interface MergedDodRowResult extends DodRowResult {
  mergedAt?: string;
  mergeCommit?: string;
  evidence?: 'branch-containment';
  containedStrikeHead?: string;
  closing?: ClosingPullRequest;
}

interface MergedForgeArtifact {
  forge: string;
  url?: string;
  id?: string;
}

interface MergedRowDeps {
  verifyMerged: (ctx: LifecycleContext) => Promise<StepResult>;
  readPullRequest: (ctx: LifecycleContext, branchName: string) => Promise<{
    number?: number;
    state?: string;
    mergedAt?: string;
    mergeCommit?: { oid?: string } | string | null;
  }>;
  readClosingPullRequest?: (ctx: LifecycleContext) => Promise<ClosingPullRequest>;
  readMergedForgeArtifacts?: (ctx: LifecycleContext) => Promise<MergedForgeArtifact[]>;
  readBranchContainment?: (ctx: LifecycleContext) => Promise<IssueBranchContainment>;
}

/** Row 4's PR read (PAN-4821): retried once; a final failure throws `PullRequestReadError`. */
export async function readMergedRowPullRequest(ctx: LifecycleContext, branchName: string) {
  if (!ctx.github) return {};
  void branchName;
  return (await readPullRequestWithRetry(fetchIssuePullRequest, ctx.issueId)) ?? {};
}

const defaultMergedRowDeps: MergedRowDeps = {
  verifyMerged: async () => ({
    step: 'close-out:verify-merged',
    success: false,
    skipped: false,
    error: 'merge verifier was not supplied',
  }),
  readPullRequest: readMergedRowPullRequest,
  readClosingPullRequest,
  readMergedForgeArtifacts: async ctx => {
    const repos = resolveProjectReposForIssue(ctx.issueId)?.filter(repo => repo.required) ?? [];
    const artifacts = await Promise.all(repos.map(repo => getForgeAdapter(repo.forge).findMergedArtifact({
      sourceBranch: repo.sourceBranch,
      targetBranch: repo.targetBranch,
      cwd: repo.repoPath,
    })));
    return artifacts.filter((artifact): artifact is NonNullable<typeof artifact> => artifact !== null);
  },
  readBranchContainment: async ctx => {
    const project = resolveProjectForIssue(ctx.issueId) ?? getProjectConfigFromWorkspacePath(ctx.projectPath);
    if (!project) return { unmergedRefs: [], mergedWorkRefs: [], pointerRefs: [] };
    return gatherIssueBranchContainment(project, ctx.issueId);
  },
};

interface MainVerifyRowDeps {
  readCheckRuns: (ctx: LifecycleContext, commit: string) => Promise<CommitCheckRuns>;
  readRequiredChecks?: (ctx: LifecycleContext) => Promise<string[]>;
  /**
   * PAN-3202 / PAN-6591: commits on origin/main's history that descend from `mergeCommit`
   * (`--ancestry-path`, newest first): later-green candidates, second parents included.
   */
  readContainingDefaultBranchCommits?: (ctx: LifecycleContext, mergeCommit: string) => Promise<string[]>;
  /** PAN-6591: provenance for off-first-parent later-green candidates. */
  confirmMainProvenance?: (ctx: LifecycleContext, mergeCommit: string, sha: string) => Promise<boolean>;
}

function configuredMainVerifyChecks(ctx: LifecycleContext): string[] {
  const project = resolveProjectForIssue(ctx.issueId) ?? getProjectConfigFromWorkspacePath(ctx.projectPath);
  return resolveMainVerifyChecks(project, ctx.github ? `${ctx.github.owner}/${ctx.github.repo}` : undefined);
}

export async function readContainingDefaultBranchCommits(
  ctx: LifecycleContext,
  mergeCommit: string,
): Promise<string[]> {
  const options = { cwd: ctx.projectPath, encoding: 'utf-8' as const, timeout: 10000, maxBuffer: 8 * 1024 * 1024 };
  try {
    await execFileAsync('git', ['merge-base', '--is-ancestor', mergeCommit, 'origin/main'], options);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 1) return [];
    throw error;
  }

  const { stdout } = await execFileAsync(
    'git',
    ['rev-list', '--ancestry-path', `${mergeCommit}..origin/main`],
    options,
  );
  return stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

const defaultMainVerifyRowDeps: MainVerifyRowDeps = {
  readCheckRuns: async (ctx, commit) => {
    if (!ctx.github) return { total: 0, names: [], successful: [], failed: [], pending: [] };
    return fetchCommitCheckRuns(ctx.github.owner, ctx.github.repo, commit);
  },
  readRequiredChecks: async ctx => {
    if (!ctx.github) return configuredMainVerifyChecks(ctx);
    return fetchRequiredStatusChecks(ctx.github.owner, ctx.github.repo, 'main', configuredMainVerifyChecks(ctx));
  },
  readContainingDefaultBranchCommits,
  confirmMainProvenance: confirmMainPushProvenance,
};

/**
 * PAN-3917 (D6): a ship is a git tag plus the version strings it propagated.
 * `readShippedVersion` is the newest release tag reachable from `origin/main`;
 * `readExpectPath` is a declared `version_sync.expect` file read at that same
 * commit. Nothing is stored: the row re-derives from the repo every time.
 */
interface ShipRowDeps {
  readProject: (ctx: LifecycleContext) => ProjectConfig | null;
  readShippedVersion: (ctx: LifecycleContext) => Promise<string | null>;
  readExpectPath: (ctx: LifecycleContext, path: string) => Promise<string | null>;
}

const gitOptions = (cwd: string) => ({ cwd, encoding: 'utf-8' as const, timeout: 10000, maxBuffer: 8 * 1024 * 1024 });

const defaultShipRowDeps: ShipRowDeps = {
  readProject: ctx => resolveProjectForIssue(ctx.issueId) ?? getProjectConfigFromWorkspacePath(ctx.projectPath),
  readShippedVersion: async ctx => {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['describe', '--tags', '--abbrev=0', '--match', 'v*', 'origin/main'],
        gitOptions(ctx.projectPath),
      );
      return stdout.trim().replace(/^v/, '') || null;
    } catch {
      return null;
    }
  },
  readExpectPath: async (ctx, path) => {
    try {
      const { stdout } = await execFileAsync('git', ['show', `origin/main:${path}`], gitOptions(ctx.projectPath));
      return stdout;
    } catch {
      return null;
    }
  },
};

interface DeployRowDeps {
  dashboardUrl: () => string;
  readJson: (url: string) => Promise<Record<string, unknown>>;
  commitContains: (repoRoot: string, mergeCommit: string, buildCommit: string) => Promise<boolean>;
}

export interface TerminalVerdictSettlement {
  trackerClosed: boolean;
  landedWork: boolean;
  mainVerifyStatus: DodRowResult['status'];
}

export interface EvaluateDodGateDeps {
  review: (issueId: string, settlement?: TerminalVerdictSettlement, landing?: LandingEvidence) => DodRowResult | Promise<DodRowResult>;
  tests: (issueId: string, settlement?: TerminalVerdictSettlement, landing?: LandingEvidence) => DodRowResult | Promise<DodRowResult>;
  verification: (issueId: string, settlement?: TerminalVerdictSettlement, landing?: LandingEvidence) => DodRowResult | Promise<DodRowResult>;
  merged: (ctx: LifecycleContext) => MergedDodRowResult | Promise<MergedDodRowResult>;
  postMerge: (ctx: LifecycleContext, merged?: MergedDodRowResult, landing?: LandingEvidence) => DodRowResult | Promise<DodRowResult>;
  mainVerify: (ctx: LifecycleContext, mergeCommit?: string, gathered?: GatheredLanding | null) => DodRowResult | Promise<DodRowResult>;
  ship: (ctx: LifecycleContext) => DodRowResult | Promise<DodRowResult>;
  deploy: (ctx: LifecycleContext, merge: {
    mergedAt?: string;
    mergeCommit?: string;
    mergedRowStatus?: DodRowResult['status'];
    mainVerifyRowStatus?: DodRowResult['status'];
  }) => DodRowResult | Promise<DodRowResult>;
  trackerClosed?: (issueId: string) => Awaitable<boolean>;
  /** PAN-5209: repo landing evidence for rows 1/2 on a non-GitHub-tracked issue. */
  forgeMerge?: (issueId: string) => Promise<RepoLandingEvidence>;
  /** PAN-5279: the issue is open and labeled `epic`; `readIsOpenEpic` by default. */
  openEpic?: (issueId: string) => Awaitable<boolean>;
  now: () => string;
}

/**
 * PAN-5279: the tracker says the issue is open and labeled `epic`. A tracker
 * that does not answer reads as "not an epic", so the gate behaves as it did
 * before this check existed; the other rows still guard the close-out.
 */
export async function readIsOpenEpic(issueId: string): Promise<boolean> {
  try {
    const { readIssueFromTracker } = await import('../overdeck/derived-issue-state.js');
    const issue = await readIssueFromTracker(issueId);
    return issue !== null && issue.open && hasEpicLabel(issue.labels);
  } catch {
    return false;
  }
}

/** PAN-5279: row 4's observed text when the issue is an open epic. */
export function openEpicMergedObserved(issueId: string, observed: string): string {
  return `${issueId} is an open epic: a merged PR is one slice, not the epic landing. `
    + 'Close an epic out only after its last slice lands, with --accept-merged as an explicit operator override; '
    + `merge evidence: ${observed}`;
}

const defaultEvaluateDodGateDeps: EvaluateDodGateDeps = {
  review: (issueId, settlement, landing) => checkReviewRow(issueId, defaultDeps, settlement, landing),
  tests: (issueId, settlement, landing) => checkTestsRow(issueId, defaultDeps, settlement, landing),
  verification: (issueId, settlement, landing) => checkVerificationRow(issueId, defaultDeps, settlement, landing),
  merged: checkMergedRow,
  postMerge: (ctx, merged, landing) => checkPostMergeRow(ctx, merged, undefined, landing),
  mainVerify: async (ctx, commit, gathered) => settleGatheredMainVerify(ctx, commit, gathered, await checkMainVerifyRow(ctx, commit), defaultMainVerifyRowDeps),
  ship: checkShipRow,
  deploy: checkDeployRow,
  trackerClosed: isTrackerIssueClosed,
  forgeMerge: readRepoLandingEvidence,
  openEpic: readIsOpenEpic,
  now: () => new Date().toISOString(),
};

const defaultDeployRowDeps: DeployRowDeps = {
  dashboardUrl: getDashboardApiUrl,
  readJson: async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(DEPLOY_PROBE_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return response.json() as Promise<Record<string, unknown>>;
  },
  commitContains: async (repoRoot, mergeCommit, buildCommit) => {
    try {
      await execFileAsync('git', ['merge-base', '--is-ancestor', mergeCommit, buildCommit], {
        cwd: repoRoot,
        encoding: 'utf-8',
        timeout: 10000,
      });
      return true;
    } catch {
      return false;
    }
  },
};

/** PAN-5401: injected `fetchGitHubPr` reuses the PR already read and bypasses the PR-facts cache. */
function readReviewFactsFromPr(issueId: string, pr: IssuePullRequestData): Promise<PrFacts> {
  return getPrFacts(issueId, { fetchGitHubPr: async () => ({ issueId, pr }) });
}

const defaultDeps: DodStatusRowDeps = {
  readPullRequest: issueId => readPullRequestWithRetry(fetchIssuePullRequest, issueId),
  readVerification: issueId => {
    const workspacePath = getIssueWorkspacePath(issueId);
    return workspacePath ? readVerificationArtifact(workspacePath) : null;
  },
  readReviewFacts: readReviewFactsFromPr,
};

/**
 * PAN-3180: a strike dispatches neither a review nor a test specialist — that
 * bypass is the whole point of the path. So for a strike-landed issue these rows
 * are `skip` (deliberately not run), never `pass` (ran and succeeded) and never
 * `miss` (outstanding). A reader of the close-out record still sees the real
 * verdict and the reason it was never produced.
 */
const STRIKE_BYPASS_NOTE: Record<'review' | 'tests', string> = {
  review: 'no review specialist is dispatched for a strike',
  tests: 'no test specialist is dispatched for a strike',
};

/**
 * PAN-5209: a non-GitHub-tracked issue with no GitHub PR can still land through
 * merged forge artifacts (`landing.forgeMerge`) — but that is never a review
 * decision or a check result, so the skip says plainly what was not read.
 */
const FORGE_LANDING_NOT_READ: Record<'review' | 'tests', string> = {
  review: 'the forge review decision is not read',
  tests: 'forge check results are not read',
};

/**
 * A specialist that ran and returned a negative verdict is a different fact from
 * one that was never dispatched, so the strike waiver never covers it — those
 * still block until an operator records an explicit `--accept-<row>` override.
 */
const NEGATIVE_VERDICTS = new Set(['failed', 'blocked', 'dispatch_failed']);

/**
 * PAN-3187: a tracker-closed issue with landed work cannot produce a verdict it
 * never produced while active. Negative test/verification verdicts settle only
 * when main verification proves the landed state green; review negatives remain.
 */
function terminalVerdictSettlement(
  id: 'review' | 'tests' | 'verification',
  value: string | undefined,
  observed: string,
  settlement?: TerminalVerdictSettlement,
): DodRowResult | null {
  if (!settlement?.trackerClosed || !settlement.landedWork) return null;
  if (!NEGATIVE_VERDICTS.has(value ?? '')) {
    return result(
      id,
      'skip',
      `${observed}; settled because the tracker issue is closed and merged work is landed`,
    );
  }
  if (id !== 'review' && settlement.mainVerifyStatus === 'pass') {
    return result(
      id,
      'skip',
      `${observed}; superseded because the tracker issue is closed, merged work is landed, and main verification passed`,
    );
  }
  return null;
}

/**
 * PAN-5401: the merge gate's evidence for a PR with no forge decision — a trusted
 * `overdeck-verdict` comment naming the head. An APPROVED comment naming the head passes; a
 * newest trusted CHANGES_REQUESTED comment is a negative verdict, as it is for the merge gate.
 * Read only when some comment carries a verdict marker; a failed read is reported, never a pass.
 */
type CommentReviewVerdict =
  | { kind: 'approved'; head: string }
  | { kind: 'changes-requested' }
  | { kind: 'none'; note?: string };

async function commentReviewVerdict(
  issueId: string,
  pr: IssuePullRequestData,
  deps: DodStatusRowDeps,
): Promise<CommentReviewVerdict> {
  if (!(pr.comments ?? []).some(comment => parseVerdictMarker(comment.body) !== null)) {
    return { kind: 'none' };
  }
  try {
    const facts = await (deps.readReviewFacts ?? readReviewFactsFromPr)(issueId, pr);
    if (facts.error) return { kind: 'none', note: `review verdict comment unreadable: ${facts.error}` };
    if (facts.changesRequested) return { kind: 'changes-requested' };
    if (approvalProvenAtHead(facts) && facts.headSha) return { kind: 'approved', head: facts.headSha };
    return { kind: 'none' };
  } catch (error) {
    return {
      kind: 'none',
      note: `review verdict comment unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkVerdict(
  issueId: string,
  id: 'review' | 'tests',
  deps: DodStatusRowDeps,
  settlement?: TerminalVerdictSettlement,
  landing?: LandingEvidence,
): Promise<DodRowResult> {
  // A door that throws (synchronously or not) is a gate miss, not a crash:
  // `Promise.resolve(fn())` never sees a throw from `fn` itself. PAN-4821: a
  // failed read is not "no PR" — it fails closed with the real error, and the
  // strike and terminal-settlement waivers below never apply to it.
  let pr: IssuePullRequestData | null;
  try {
    pr = await (async () => deps.readPullRequest(issueId))();
  } catch (error) {
    const observed = error instanceof PullRequestReadError
      ? error.message
      : `pull request read failed on the forge: ${error instanceof Error ? error.message : String(error)}`;
    return result(id, 'miss', observed);
  }

  const closing = pr ? undefined : landing?.closing;
  if (closing?.readError) return result(id, 'miss', closing.readError);
  pr ??= closing?.pr ?? null;

  if (!pr) {
    let observed = 'no pull request found on the forge for this issue';
    if (landing?.forgeMerge) {
      const verdict = await readForgeMergeVerdict(landing.forgeMerge);
      if (verdict.kind === 'complete') {
        return result(id, 'skip', `${observed}; ${verdict.text}; skipped — merged forge artifacts are landing evidence; ${FORGE_LANDING_NOT_READ[id]}`);
      }
      if (verdict.kind === 'unverifiable') {
        return result(id, 'miss', `${observed}; ${verdict.text}`);
      }
      observed = `${observed}; ${verdict.text}`;
    }
    if (landing?.strikeLanded) {
      return result(id, 'skip', `${observed}; skipped by the strike path — ${STRIKE_BYPASS_NOTE[id]}`);
    }
    return terminalVerdictSettlement(id, undefined, observed, settlement) ?? result(id, 'miss', observed);
  }

  const label = closing?.note ? `${closing.note};` : `PR #${pr.number}`;
  if (id === 'review') {
    const decision = pr.reviewDecision || 'none';
    let observed = `${label} reviewDecision: ${decision}`;
    if (decision === 'APPROVED') return result('review', 'pass', observed);
    let rejected = decision === 'CHANGES_REQUESTED';
    if (!rejected) {
      const comment = await commentReviewVerdict(issueId, pr, deps);
      if (comment.kind === 'approved') {
        return result('review', 'pass', `${observed}; Overdeck verdict comment approved head ${comment.head.slice(0, 12)}`);
      }
      if (comment.kind === 'changes-requested') {
        rejected = true;
        observed = `${observed}; Overdeck verdict comment requested changes`;
      } else if (comment.note) {
        observed = `${observed}; ${comment.note}`;
      }
    }
    if (landing?.strikeLanded && !rejected) {
      return result('review', 'skip', `${observed}; skipped by the strike path — ${STRIKE_BYPASS_NOTE.review}`);
    }
    const negative = rejected ? 'failed' : undefined;
    return terminalVerdictSettlement('review', negative, observed, settlement) ?? result('review', 'miss', observed);
  }

  const checks = checksOutcome(pr);
  const observed = `${label} checks: ${checks.detail}`;
  if (checks.state === 'green') return result('tests', 'pass', observed);
  if (landing?.strikeLanded && checks.state !== 'red') {
    return result('tests', 'skip', `${observed}; skipped by the strike path — ${STRIKE_BYPASS_NOTE.tests}`);
  }
  const negative = checks.state === 'red' ? 'failed' : undefined;
  return terminalVerdictSettlement('tests', negative, observed, settlement) ?? result('tests', 'miss', observed);
}

export function checkReviewRow(
  issueId: string,
  deps: DodStatusRowDeps = defaultDeps,
  settlement?: TerminalVerdictSettlement,
  landing?: LandingEvidence,
): Promise<DodRowResult> {
  return checkVerdict(issueId, 'review', deps, settlement, landing);
}

export function checkTestsRow(
  issueId: string,
  deps: DodStatusRowDeps = defaultDeps,
  settlement?: TerminalVerdictSettlement,
  landing?: LandingEvidence,
): Promise<DodRowResult> {
  return checkVerdict(issueId, 'tests', deps, settlement, landing);
}

/**
 * Row 3 reads the verification artifact the runner writes into the workspace
 * (FR-8). A missing or non-terminal ('running', 'skipped') artifact is no verdict:
 * nothing ran, a run was cut short by the merge (PAN-4543), or the workspace is
 * gone — so only a landed, green main settles the row below.
 * PAN-6178: a verdict failed only by a red CI test job is read against the PR's
 * newest test checks on that head: a job re-run green supersedes it.
 */
export async function checkVerificationRow(
  issueId: string,
  deps: DodStatusRowDeps = defaultDeps,
  settlement?: TerminalVerdictSettlement,
  landing?: LandingEvidence,
): Promise<DodRowResult> {
  const artifact = await (async () => deps.readVerification(issueId))().catch(() => null);
  let outcome = artifact?.outcome;
  let observed = artifact
    ? `verification artifact: ${outcome}${artifact.ranAt ? ` at ${artifact.ranAt}` : ''}${
        artifact.failedCheck ? ` (${artifact.failedCheck})` : ''
      }`
    : 'no verification artifact in the workspace';

  const ciHead = ciTestFailureHead(artifact);
  if (ciHead) {
    const pr = await (async () => deps.readPullRequest(issueId))().catch(() => null);
    const rollup = pr?.statusCheckRollup;
    const superseded = ciTestFailureSuperseded(artifact, {
      headSha: pr?.headRefOid,
      testChecksGreen: summarizeTestChecks(rollup) === 'green' && testJobSucceeded(rollup),
    });
    if (superseded === 'pass') {
      return result('verification', 'pass', `${observed}; the CI test job on ${ciHead} re-ran green, which supersedes that failure`);
    }
    if (superseded === 'no-verdict') {
      outcome = 'skipped';
      observed = `${observed}; the CI test job on ${ciHead} re-ran green, but local gates were skipped (${artifact!.notRun!.join(', ')})`;
    }
  }

  if (outcome === 'passed') return result('verification', 'pass', observed);
  if (landing?.strikeLanded && outcome !== 'failed') {
    return result('verification', 'skip', `${observed}; no verification gate runs on the strike path`);
  }
  // An out-of-band merge never enters merge-ops, so the CI-green skip cannot
  // record its normal verification verdict. Once rows 4 and 6 prove the landed
  // work and main CI green, that evidence satisfies row 3 without an override.
  // 'passed' returned above, so any present artifact that is not 'failed' is non-terminal.
  const nonTerminal = Boolean(artifact) && outcome !== 'failed';
  if ((!artifact || nonTerminal) && settlement?.landedWork && settlement.mainVerifyStatus === 'pass') {
    const stale = nonTerminal ? '; stale non-terminal artifact —' : ';';
    return result('verification', 'pass', `${observed}${stale} verification satisfied by green main CI after landing`);
  }
  const negative = outcome === 'failed' ? 'failed' : undefined;
  return terminalVerdictSettlement('verification', negative, observed, settlement) ??
    result('verification', 'miss', observed);
}

export async function checkMergedRow(
  ctx: LifecycleContext,
  deps: MergedRowDeps = defaultMergedRowDeps,
): Promise<MergedDodRowResult> {
  const verified: StepResult = await deps.verifyMerged(ctx).catch(error => ({
    step: 'close-out:verify-merged',
    success: false,
    skipped: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  const detail = verified.details?.join('; ');
  const observed = detail || verified.error || (verified.skipped ? 'issue already closed on forge' : 'merge not verified');
  const merged = result('merged', verified.success || verified.skipped ? 'pass' : 'miss', observed) as MergedDodRowResult;
  const branchAbsent = verified.error === BRANCH_ABSENT_MERGE_ERROR;
  let forgeArtifacts: MergedForgeArtifact[] = [];

  if (branchAbsent) {
    if (!ctx.github && deps.readMergedForgeArtifacts) {
      try {
        forgeArtifacts = await deps.readMergedForgeArtifacts(ctx);
        const labels = forgeArtifacts.map(artifact => {
          const label = artifact.forge === 'gitlab'
            ? (artifact.id ? `MR !${artifact.id}` : 'GitLab MR')
            : (artifact.id ? `PR #${artifact.id}` : 'GitHub PR');
          return `${label} merged${artifact.url ? ` (${artifact.url})` : ''}`;
        });
        if (labels.length > 0) merged.observed = `${merged.observed}; ${labels.join('; ')}`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        merged.observed = `${merged.observed}; forge artifact evidence unavailable: ${message}`;
      }
    }
  }

  let pullRequestState: string | undefined;
  let ownPullRequestAbsent = false;
  if (ctx.github) {
    try {
      const branchName = `feature/${ctx.issueId.toLowerCase()}`;
      const pullRequest = await deps.readPullRequest(ctx, branchName);
      ownPullRequestAbsent = !pullRequest.number && !pullRequest.state;
      pullRequestState = pullRequest.state;
      merged.mergedAt = pullRequest.mergedAt;
      merged.mergeCommit = typeof pullRequest.mergeCommit === 'string'
        ? pullRequest.mergeCommit
        : pullRequest.mergeCommit?.oid;
      const number = pullRequest.number ? `PR #${pullRequest.number}` : 'PR';
      const state = pullRequest.state ?? 'state unknown';
      const at = pullRequest.mergedAt ? ` at ${pullRequest.mergedAt}` : '';
      merged.observed = `${merged.observed}; ${number} ${state}${at}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      merged.observed = `${merged.observed}; forge metadata unavailable: ${message}`;
    }
  }

  if (branchAbsent) {
    const forgeMerged = pullRequestState?.toUpperCase() === 'MERGED';
    if (forgeMerged || forgeArtifacts.length > 0) {
      merged.status = 'pass';
    } else {
      merged.observed = `${merged.observed}; no merged forge artifact found`;
    }
  }

  // A successful ancestry check proves that the branch head reached main, but
  // only containment can identify that result as a non-PR landing for row 5.
  const needsContainmentEvidence = merged.status === 'miss' || (
    verified.success &&
    ctx.github !== undefined &&
    pullRequestState?.toUpperCase() !== 'MERGED'
  );
  if (needsContainmentEvidence) {
    try {
      const containment = await (deps.readBranchContainment ?? defaultMergedRowDeps.readBranchContainment!)(ctx);
      if (containment.mergedWorkRefs.length > 0 && containment.unmergedRefs.length === 0) {
        merged.status = 'pass';
        merged.evidence = 'branch-containment';
        merged.observed = `${merged.observed}; branch work contained in default branch with no merged PR — non-PR landing (membership L2-work lens): ${containment.mergedWorkRefs.join(', ')}`;
        const strikeSuffix = `:strike/${ctx.issueId.toLowerCase()}`;
        merged.containedStrikeHead = containment.mergedWorkHeads
          ?.find(candidate => candidate.ref.endsWith(strikeSuffix))?.head;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      merged.observed = `${merged.observed}; branch containment evidence unavailable: ${message}`;
      // Ancestry also passes an idle branch that points at main, so without a PR or containment nothing proves a landing (PAN-6841).
      if (ownPullRequestAbsent) merged.status = 'miss';
      return merged; // A landing without a PR was not ruled out, so no closing PR may stand in (PAN-6837).
    }
  }

  if (ownPullRequestAbsent && !merged.evidence && deps.readClosingPullRequest) {
    await applyClosingPullRequest(ctx, merged, branchAbsent, deps.readClosingPullRequest);
  }

  return merged;
}

export async function checkMainVerifyRow(
  ctx: LifecycleContext,
  mergeCommit?: string,
  deps: MainVerifyRowDeps = defaultMainVerifyRowDeps,
): Promise<DodRowResult> {
  if (!ctx.github || !mergeCommit) {
    return result(
      'main-verify',
      'skip',
      'no merge commit resolvable — verified-on-main has no durable marker (see DoD row 6)',
    );
  }

  try {
    const requiredChecks = await (deps.readRequiredChecks ?? defaultMainVerifyRowDeps.readRequiredChecks!)(ctx);
    const checks = await deps.readCheckRuns(ctx, mergeCommit);
    const laterDeps = {
      readCheckRuns: deps.readCheckRuns,
      readContainingDefaultBranchCommits:
        deps.readContainingDefaultBranchCommits ?? defaultMainVerifyRowDeps.readContainingDefaultBranchCommits!,
      confirmMainProvenance: deps.confirmMainProvenance,
    };
    if (requiredChecks.length === 0) {
      const all = await evaluateAllChecksMainVerify(ctx, mergeCommit, checks, laterDeps);
      return result('main-verify', all.status, all.observed);
    }

    const outcome = requiredChecksOutcome(checks, requiredChecks);
    if (hasRequiredChecksGreen(checks, requiredChecks)) {
      return result('main-verify', 'pass', `required checks concluded successfully on ${mergeCommit}: ${requiredChecks.join(', ')}`);
    }

    // The merge commit's own run stays the primary evidence, so its outcome is
    // always recorded first; the later-green-run form only appends to it.
    const parts = [
      ...(outcome.missing.length > 0 ? [`missing required checks on ${mergeCommit}: ${outcome.missing.join(', ')}`] : []),
      ...(outcome.unsuccessful.length > 0 ? [`required checks not successful: ${outcome.unsuccessful.join(', ')}`] : []),
    ];
    const primary = parts.join('; ');

    const later = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, { mode: 'named', required: requiredChecks }, laterDeps);
    if (later.run) {
      return result(
        'main-verify',
        'pass',
        `${primary}; verified on main by later green CI run ${later.run.sha} containing the merge (required checks concluded successfully: ${requiredChecks.join(', ')})`,
      );
    }
    return result('main-verify', 'miss', `${primary}; ${later.note}; ${MAIN_VERIFY_SETTING_HINT}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return result('main-verify', 'miss', `could not read merge-commit check-runs: ${message}`);
  }
}

export async function checkShipRow(
  ctx: LifecycleContext,
  deps: ShipRowDeps = defaultShipRowDeps,
): Promise<DodRowResult> {
  const project = deps.readProject(ctx);
  const expect = project?.version_sync?.expect ?? [];
  if (!project?.version_sync) {
    return result('ship', 'skip', 'project declares no version_sync; ship step not applicable');
  }
  if (expect.length === 0) {
    return result('ship', 'skip', 'version_sync declares no expect paths; nothing to verify');
  }

  const version = await deps.readShippedVersion(ctx);
  if (!version) {
    return result('ship', 'miss', 'no release tag reachable from origin/main \u2014 run `pan release stable --version <x.y.z>`');
  }

  const majorMinor = version.split('.').slice(0, 2).join('.');
  const failing: string[] = [];
  for (const entry of expect) {
    const content = await deps.readExpectPath(ctx, entry.path);
    if (content === null) {
      failing.push(`${entry.path} (unreadable at origin/main)`);
      continue;
    }
    const pattern = entry.pattern
      .replace(/\{version\}/g, version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .replace(/\{majorMinor\}/g, majorMinor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    try {
      if (!new RegExp(pattern, 'm').test(content)) failing.push(entry.path);
    } catch {
      failing.push(`${entry.path} (invalid expect pattern)`);
    }
  }

  if (failing.length === 0) {
    return result('ship', 'pass', `version ${version} present in all ${expect.length} declared version_sync path(s) on origin/main`);
  }
  return result(
    'ship',
    'miss',
    `version ${version} not propagated to ${failing.length} of ${expect.length} declared path(s): ${failing.join(', ')}`,
  );
}

export async function checkDeployRow(
  ctx: LifecycleContext,
  merge: {
    mergedAt?: string;
    mergeCommit?: string;
    mergedRowStatus?: DodRowResult['status'];
    mainVerifyRowStatus?: DodRowResult['status'];
  },
  deps: DeployRowDeps = defaultDeployRowDeps,
): Promise<DodRowResult> {
  if (!merge.mergeCommit) {
    if (merge.mergedRowStatus === 'miss') {
      return result(
        'deploy',
        'skip',
        'no merge commit resolved because the merged row missed — deploy ancestry depends on row 4; build ancestry unchecked',
      );
    }
    // PAN-3188: row 6 (main-verify) skips whenever no merge commit is
    // resolvable — the no-durable-anchor landing class (e.g. GitLab-backed
    // landings whose row 4 evidence is the merge specialist's confirmation).
    // Row 8 must agree: same missing anchor, same skip. Only when main-verify
    // did NOT skip is the absent commit an integrity problem worth a miss.
    if (merge.mainVerifyRowStatus === 'skip') {
      return result(
        'deploy',
        'skip',
        'verified-on-main skipped — no merge commit resolvable, so deploy build-ancestry has no durable anchor either (same landing class as DoD row 6 skip)',
      );
    }
    return result('deploy', 'miss', 'merged row passed without a resolvable merge commit; build ancestry cannot be checked');
  }

  const baseUrl = deps.dashboardUrl().replace(/\/$/, '');
  let health: Record<string, unknown>;
  try {
    health = await readHealthWithRetry(deps.readJson, `${baseUrl}/api/health`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return result('deploy', 'miss', `dashboard not reachable at ${baseUrl} — a merged fix is not live if no server is serving it: ${message}`);
  }

  const repoRoot = typeof health.repoRoot === 'string' ? health.repoRoot : '';
  if (!repoRoot) return result('deploy', 'miss', `dashboard at ${baseUrl} did not report repoRoot`);
  if (resolve(repoRoot) !== resolve(ctx.projectPath)) {
    return result('deploy', 'skip', `live dashboard serves ${repoRoot}, not this project — deploy semantics undefined for ${ctx.projectPath}`);
  }

  const buildCommit = typeof health.buildCommit === 'string' && health.buildCommit.trim()
    ? health.buildCommit
    : undefined;
  if (!buildCommit) {
    return result('deploy', 'miss', `dashboard at ${baseUrl} did not report buildCommit; live deployment cannot be proven`);
  }
  try {
    if (health.buildDirty === true) {
      return result(
        'deploy',
        'miss',
        `live build ${buildCommit.slice(0, 8)} was built from a dirty working tree — uncommitted changes may be serving; redeploy canonically with \`pan reload\``,
      );
    }

    const canonical = await deps.commitContains(repoRoot, buildCommit, 'origin/main');
    if (!canonical) {
      return result(
        'deploy',
        'miss',
        `live build commit ${buildCommit.slice(0, 8)} is not an ancestor of origin/main — the server is running a build of local-only commits; redeploy with \`pan reload\``,
      );
    }

    const contains = await deps.commitContains(repoRoot, merge.mergeCommit, buildCommit);
    const observed = `build commit ${buildCommit.slice(0, 8)} ${contains ? 'contains' : 'does not contain'} merge ${merge.mergeCommit.slice(0, 8)}`;
    return result('deploy', contains ? 'pass' : 'miss', observed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return result('deploy', 'miss', `deploy evidence unavailable: ${message}`);
  }
}

export async function evaluateDodGate(
  ctx: LifecycleContext,
  opts: {
    acceptedRows?: DodRowId[];
    acceptedBy?: string;
    verifyMerged?: MergedRowDeps['verifyMerged'];
  } = {},
  deps: EvaluateDodGateDeps = defaultEvaluateDodGateDeps,
): Promise<DodGateResult> {
  const acceptedRows = new Set(opts.acceptedRows ?? []);
  const overridable = new Set(DOD_ROWS.filter(row => row.overridable).map(row => row.id));
  for (const id of acceptedRows) {
    if (!overridable.has(id)) throw new TypeError(`DoD row "${id}" cannot be accepted; valid rows: ${[...overridable].join(', ')}`);
  }
  const by = opts.acceptedBy ?? process.env.OVERDECK_AGENT_ID ?? userInfo().username;
  if (acceptedRows.size > 0 && !canAcceptDodMisses(by)) {
    throw new TypeError('The flywheel orchestrator cannot accept missed Definition-of-Done rows; an operator must apply --accept-<row> overrides.');
  }

  const merged = opts.verifyMerged
    ? await checkMergedRow(ctx, { ...defaultMergedRowDeps, verifyMerged: opts.verifyMerged })
    : await deps.merged(ctx);
  // PAN-7265: a pull request of another branch may have finished the issue after its own one merged.
  const finishing = ctx.finishingMerge;
  if (merged.status === 'pass' && finishing?.mergeCommit && Date.parse(finishing.mergedAt) > Date.parse(merged.mergedAt ?? '')) {
    merged.mergedAt = finishing.mergedAt;
    merged.mergeCommit = finishing.mergeCommit;
    merged.observed += `; finished by a later merge at ${finishing.mergedAt}`;
  }
  // Main-verify computes before deploy because deploy's no-merge-commit
  // branch keys on main-verify's outcome (PAN-3188: row 7 skips when row 6
  // skips — both mean "no durable anchor" for this landing class). The verdict
  // rows also need this landed-state evidence before they can settle terminal issues.
  // PAN-7123: rows 1-3 of a ticket gathered from existing PRs settle on every member's merged PR.
  const gathered = await readGatheredLanding(ctx.issueId);
  const mainVerify = await deps.mainVerify(ctx, merged.mergeCommit, gathered);
  const trackerClosed = await (deps.trackerClosed ?? defaultEvaluateDodGateDeps.trackerClosed!)(ctx.issueId);
  const settlement: TerminalVerdictSettlement = {
    trackerClosed,
    landedWork: merged.status === 'pass',
    mainVerifyStatus: mainVerify.status,
  };
  // PAN-3917: "this landed as a strike" is derived from branch containment on
  // row 4, not from a stored strikeLandingState.
  const readForgeMerge = deps.forgeMerge ?? readRepoLandingEvidence;
  const landing: LandingEvidence = {
    strikeLanded: Boolean(merged.containedStrikeHead),
    closing: merged.closing,
    // PAN-5209: a non-GitHub-tracked issue falls back to merged forge artifacts for rows 1/2.
    ...(ctx.github ? {} : { forgeMerge: memoizeOnce(() => readForgeMerge(ctx.issueId)) }),
  };
  delete merged.closing; // The row is serialized; a whole PR is not part of it.
  const [review, tests, verification, postMerge, ship, deploy] = await Promise.all([
    gathered ? gatheredRow('review', gathered) : deps.review(ctx.issueId, settlement, landing),
    gathered ? gatheredRow('tests', gathered) : deps.tests(ctx.issueId, settlement, landing),
    gathered ? gatheredRow('verification', gathered) : deps.verification(ctx.issueId, settlement, landing),
    deps.postMerge(ctx, merged, landing),
    deps.ship(ctx),
    deps.deploy(ctx, {
      mergedAt: merged.mergedAt,
      mergeCommit: merged.mergeCommit,
      mergedRowStatus: merged.status,
      mainVerifyRowStatus: mainVerify.status,
    }),
  ]);
  // PAN-5279: an open epic's merged PR is a slice. Row 4 is flipped only now,
  // after the rows that read landed-work evidence, so they stay honest; the
  // miss needs the operator's --accept-merged (the Flywheel cannot accept).
  if (await (deps.openEpic ?? defaultEvaluateDodGateDeps.openEpic!)(ctx.issueId)) {
    merged.status = 'miss';
    merged.observed = openEpicMergedObserved(ctx.issueId, merged.observed);
  }
  const rows = [review, tests, verification, merged, postMerge, mainVerify, ship, deploy];
  for (const row of rows) {
    if (row.status === 'miss' && acceptedRows.has(row.id)) {
      row.acceptedBy = { flag: acceptFlagFor(rowDefinition(row.id)), by, at: deps.now() };
    }
  }
  const misses = rows.filter(row => row.status === 'miss').map(row => row.id);
  const accepted = rows.filter(row => row.acceptedBy).map(row => row.id);
  return {
    rows,
    misses,
    accepted,
    passed: rows.every(row => row.status !== 'miss' || Boolean(row.acceptedBy)),
  };
}

/**
 * Completion witness for the close-out ceremony (PAN-3917). The ceremony's
 * terminal act is closing the tracker issue and stamping the `closed-out`
 * label; that label on a closed issue IS the witness. Nothing is stored.
 */
export async function readCompletedCloseOut(issueId: string, projectPath: string): Promise<string | null> {
  void projectPath;
  try {
    const { resolveGitHubIssue } = await import('../tracker-utils.js');
    const gh = resolveGitHubIssue(issueId);
    if (!gh.isGitHub || !gh.number) return null;
    const { stdout } = await runGh(
      [
        'issue', 'view', String(gh.number),
        '--repo', `${gh.owner}/${gh.repo}`,
        '--json', 'state,closedAt,labels',
      ],
      { caller: 'lifecycle', timeout: 15000 },
    );
    const issue = JSON.parse(stdout) as {
      state?: string;
      closedAt?: string;
      labels?: Array<{ name?: string }>;
    };
    if ((issue.state ?? '').toUpperCase() !== 'CLOSED') return null;
    const closedOut = (issue.labels ?? []).some(label => label.name?.toLowerCase() === 'closed-out');
    return closedOut ? (issue.closedAt ?? 'unknown') : null;
  } catch {
    // Fail closed: a read error means we cannot confirm close-out.
    return null;
  }
}
