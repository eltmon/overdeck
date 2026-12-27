/**
 * Adopt-then-review (PAN-4605): start the review pipeline for a PR that was
 * opened outside a pipeline workspace.
 *
 * Two callers reach a PR with no workspace: the GitHub webhook (the review
 * starter answered `no-workspace`) and `pan review request` (the operator ran
 * the fix after removing the other worktree). Both go through here:
 *
 *   - `adoptPrAndStartReview` adopts the branch (`pr-workspace-adoption.ts`)
 *     and starts the review. One adoption per issue at a time; a second caller
 *     awaits the first one's promise. A refusal is announced once on the
 *     activity stream with the exact fix. A review that does not start after a
 *     successful adoption is journaled as `workspace.adoption-failed`, so the
 *     derived `pr-outside-pipeline` attention stays on until a later
 *     `review.requested` supersedes it. Nothing here ever throws to the caller.
 *   - `findOpenPipelinePr` is a fresh, branch-targeted `gh pr list --head`,
 *     never the cached repo listing, and reports a forge failure as an error,
 *     never as "no PR".
 *   - `answerAdoptionInFlight` is the `/request` route's first answer
 *     (PAN-4995): while an adoption for the issue is in flight it answers 202
 *     and starts nothing, so no second verification runs on a half-adopted
 *     worktree. The adoption starts the review itself.
 *   - `answerMissingWorkspace` is the `/request` route's pre-guard: with no
 *     workspace and an open pipeline-branch PR it runs the network-free
 *     adoption preflight (PAN-4785) and answers 409 with the refusal and its
 *     fix when adoption would refuse; otherwise it starts adoption in the
 *     background and answers 202.
 *
 * PAN-4785: a refusal with no workspace has no journal to land in (the journal
 * dies with the workspace and is never recreated for a refusal), so it is also
 * commented on the PR once per (issue, reason, head) in this process. The PR
 * then says why it was never reviewed.
 */
import type { IssueState } from '@overdeck/contracts';

import { runGh } from '../github-quota/run-gh.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { pipelineBranchFor } from '../overdeck/pr-outside-pipeline.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { inferProjectForge } from '../project-repos.js';
import { findProjectByPath, resolveProjectFromIssueSync } from '../projects.js';
import { surfaceIssueFeedbackNeedsYou } from './feedback-target.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import {
  adoptPrWorkspace,
  preflightPrAdoption,
  type AdoptablePr,
  type AdoptionOutcome,
  type AdoptionPreflight,
  type AdoptionRefusalOutcome,
} from './pr-workspace-adoption.js';
import { getRequestReviewStarter, type RequestReviewSource, type RequestReviewStarter } from './request-review-pipeline.js';

export type AdoptAndReviewOutcome =
  | { kind: 'started'; workspacePath: string }
  | { kind: 'refused'; adoption: Extract<AdoptionOutcome, { adopted: false }> }
  | { kind: 'review-not-started'; workspacePath: string; reason: string }
  | { kind: 'no-starter'; workspacePath: string };

export interface AdoptAndReviewOptions {
  source: RequestReviewSource;
  /** Default `adoptPrWorkspace`. */
  adopt?: (pr: AdoptablePr) => Promise<AdoptionOutcome>;
  /** Default `getRequestReviewStarter()`; null means no starter is registered in this process. */
  startReview?: RequestReviewStarter | null;
  /** Default `surfaceIssueFeedbackNeedsYou`. */
  announce?: (issueId: string, reason: string, details: Record<string, unknown>) => Promise<void>;
  /** Default `appendPipelineEntry`. */
  journal?: typeof appendPipelineEntry;
  /** PAN-4785: posts a refusal on the PR; default `gh pr comment`. */
  comment?: (repo: string, prNumber: number, body: string) => Promise<void>;
}

const inFlight = new Map<string, { prNumber: number; outcome: Promise<AdoptAndReviewOutcome> }>();
/** PAN-4785: `<ISSUE>:<reason>:<head>` refusals already commented on the PR by this process. */
const refusalsCommented = new Set<string>();

/** Test hook: forget every in-flight adoption and every posted refusal comment. */
export function __resetPrAdoptionForTests(): void {
  inFlight.clear();
  refusalsCommented.clear();
}

async function defaultComment(repo: string, prNumber: number, body: string): Promise<void> {
  await runGh(['pr', 'comment', String(prNumber), '--repo', repo, '--body', body], { caller: 'pr-adoption', timeout: 20_000 });
}

/** The PR comment for an adoption refusal. The marker line names the reason and head it answers. */
export function adoptionRefusalComment(pr: AdoptablePr, refusal: AdoptionRefusalOutcome): string {
  return [
    `<!-- overdeck-adoption-refused reason=${refusal.reason} sha=${pr.headSha ?? 'unknown'} -->`,
    `**Overdeck has not verified or reviewed this PR.** It could not adopt \`${pr.headRef}\` into a pipeline workspace (\`${refusal.reason}\`).`,
    '',
    refusal.fix,
  ].join('\n');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Adopt an outside PR into a pipeline workspace and start its review. Coalesced per issue; never throws. */
export function adoptPrAndStartReview(pr: AdoptablePr, options: AdoptAndReviewOptions): Promise<AdoptAndReviewOutcome> {
  const key = pr.issueId.toUpperCase();
  const existing = inFlight.get(key);
  if (existing) return existing.outcome;
  const run = runAdoptAndReview({ ...pr, issueId: key }, options).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, { prNumber: pr.number, outcome: run });
  return run;
}

/**
 * PAN-4995: the `/request` route's answer while an adoption for the issue is
 * in flight, or null. The worktree appears on disk before adoption checks its
 * head, so "the workspace exists" does not mean "ready to verify". This starts
 * nothing: the adoption starts the review when it finishes.
 */
export function answerAdoptionInFlight(issueId: string): { status: number; body: Record<string, unknown> } | null {
  const running = inFlight.get(issueId.toUpperCase());
  if (!running) return null;
  return {
    status: 202,
    body: {
      success: true,
      queued: true,
      adopting: true,
      message: `Adoption of PR #${running.prNumber} is in progress; verification starts when it is ready.`,
    },
  };
}

async function runAdoptAndReview(pr: AdoptablePr, options: AdoptAndReviewOptions): Promise<AdoptAndReviewOutcome> {
  const adopt = options.adopt ?? ((target: AdoptablePr) => adoptPrWorkspace(target));
  const announce = options.announce ?? surfaceIssueFeedbackNeedsYou;
  const journal = options.journal ?? appendPipelineEntry;
  const issueId = pr.issueId;

  const announceSafely = async (reason: string, details: Record<string, unknown>): Promise<void> => {
    try {
      await announce(issueId, reason, details);
    } catch (err) {
      console.warn(`[pr-adoption] Could not announce ${issueId}: ${errorMessage(err)}`);
    }
  };

  let adoption: AdoptionOutcome;
  try {
    adoption = await adopt(pr);
  } catch (err) {
    const message = errorMessage(err);
    await announceSafely(`PR #${pr.number} adoption failed: ${message}`, { prNumber: pr.number, reason: 'create-failed' });
    return {
      kind: 'refused',
      adoption: {
        adopted: false,
        reason: 'create-failed',
        detail: message,
        fix: `PR #${pr.number} adoption failed: ${message}. Run \`pan review request ${issueId}\` to retry.`,
      },
    };
  }

  if (!adoption.adopted) {
    await announceSafely(`PR #${pr.number} was not reviewed: ${adoption.fix}`, {
      prNumber: pr.number,
      reason: adoption.reason,
      ...(adoption.worktreePath ? { worktreePath: adoption.worktreePath } : {}),
    });
    await commentRefusal(pr, adoption, options.comment ?? defaultComment);
    return { kind: 'refused', adoption };
  }

  const { workspacePath } = adoption;
  const recordNotStarted = async (reason: 'no-starter' | 'review-not-started', detail: string, fix: string): Promise<void> => {
    journal(workspacePath, {
      type: 'workspace.adoption-failed',
      issueId,
      source: 'pr-adoption',
      data: { prNumber: pr.number, reason, detail, fix },
    });
    await announceSafely(fix, { prNumber: pr.number, reason });
  };

  const startReview = options.startReview === undefined ? getRequestReviewStarter() : options.startReview;
  if (!startReview) {
    await recordNotStarted('no-starter', 'no review starter is registered in this process', `Run pan review request ${issueId}.`);
    return { kind: 'no-starter', workspacePath };
  }

  try {
    const answer = await startReview(issueId, {
      note: `Adopted PR #${pr.number} (${pr.headRef}) into a pipeline workspace — starting verification`,
      source: options.source,
    });
    if (answer.started || answer.reason === 'already-covered') return { kind: 'started', workspacePath };
    const detail = 'error' in answer && answer.error ? `${answer.reason}: ${answer.error}` : answer.reason;
    await recordNotStarted(
      'review-not-started',
      detail,
      `PR #${pr.number} was adopted into ${workspacePath} but review did not start (${detail}). Resolve that, then run \`pan review request ${issueId}\`.`,
    );
    return { kind: 'review-not-started', workspacePath, reason: detail };
  } catch (err) {
    const detail = errorMessage(err);
    await recordNotStarted(
      'review-not-started',
      detail,
      `PR #${pr.number} was adopted into ${workspacePath} but review did not start (${detail}). Resolve that, then run \`pan review request ${issueId}\`.`,
    );
    return { kind: 'review-not-started', workspacePath, reason: detail };
  }
}

/**
 * PAN-4785: say on the PR why it was not adopted, once per reason and head in
 * this process. A restart may post one more. Never throws.
 */
async function commentRefusal(
  pr: AdoptablePr,
  refusal: AdoptionRefusalOutcome,
  comment: NonNullable<AdoptAndReviewOptions['comment']>,
): Promise<void> {
  if (!pr.repo) return;
  const key = `${pr.issueId.toUpperCase()}:${refusal.reason}:${pr.headSha ?? ''}`;
  if (refusalsCommented.has(key)) return;
  refusalsCommented.add(key);
  try {
    await comment(pr.repo, pr.number, adoptionRefusalComment(pr, refusal));
  } catch (err) {
    console.warn(`[pr-adoption] Could not comment the refusal on PR #${pr.number}: ${errorMessage(err)}`);
  }
}

export type OpenPipelinePrLookup =
  | { kind: 'found'; pr: AdoptablePr }
  | { kind: 'none' }
  | { kind: 'error'; message: string };

interface GhPrRow {
  number?: unknown;
  url?: unknown;
  headRefName?: unknown;
  headRefOid?: unknown;
  isDraft?: unknown;
  isCrossRepository?: boolean;
}

async function defaultGh(args: string[], cwd: string): Promise<string> {
  const { stdout } = await runGh(args, { caller: 'pr-adoption', cwd, timeout: 20_000 });
  return stdout;
}

/** A fresh, branch-targeted read of the project's own open PR on the pipeline branch. Never cached. */
export async function findOpenPipelinePr(
  issueId: string,
  deps: {
    projectPath?: string;
    gh?: (args: string[], cwd: string) => Promise<string>;
    /** Default `gitHubRepoForListing`. */
    repositoryOf?: (projectPath: string) => Promise<string | null>;
  } = {},
): Promise<OpenPipelinePrLookup> {
  const upper = issueId.toUpperCase();
  const branch = pipelineBranchFor(upper);
  const projectPath = deps.projectPath ?? resolveProjectFromIssueSync(upper)?.projectPath;
  if (!projectPath) return { kind: 'none' };
  const project = findProjectByPath(projectPath);
  if (project && inferProjectForge(project) === 'gitlab') return { kind: 'none' };

  let rows: GhPrRow[];
  try {
    const listed = await (deps.repositoryOf ?? gitHubRepoForListing)(projectPath);
    const stdout = await (deps.gh ?? defaultGh)(
      ['pr', 'list', ...(listed ? ['--repo', listed] : []), '--head', branch, '--state', 'open', '--limit', '100', '--json', 'number,url,headRefName,headRefOid,isDraft,isCrossRepository'],
      projectPath,
    );
    const parsed: unknown = JSON.parse(stdout || '[]');
    rows = Array.isArray(parsed) ? ownRepositoryRows(parsed as GhPrRow[]) : [];
  } catch (err) {
    return { kind: 'error', message: errorMessage(err) };
  }

  const row = rows.find((candidate) =>
    candidate.headRefName === branch && candidate.isDraft !== true && typeof candidate.number === 'number');
  if (!row) return { kind: 'none' };
  const url = typeof row.url === 'string' ? row.url : '';
  const repo = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(url)?.[1] ?? '';
  return {
    kind: 'found',
    pr: {
      issueId: upper,
      number: row.number as number,
      headRef: branch,
      headSha: typeof row.headRefOid === 'string' && row.headRefOid ? row.headRefOid : undefined,
      repo,
    },
  };
}

/**
 * The `/request` route's pre-guard answer (D7): null means "continue with the normal
 * route". Non-null means the issue has no workspace and this is the whole answer.
 */
export async function answerMissingWorkspace(
  issueId: string,
  source: RequestReviewSource,
  context: { derivedState: IssueState; workspaceExists: boolean },
  deps: {
    findPr?: typeof findOpenPipelinePr;
    adoptAndReview?: typeof adoptPrAndStartReview;
    /** PAN-4785: default `preflightPrAdoption`. */
    preflight?: (pr: AdoptablePr) => Promise<AdoptionPreflight>;
  } = {},
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (context.workspaceExists || context.derivedState === 'merged') return null;
  const id = issueId.toUpperCase();
  const branch = pipelineBranchFor(id);

  const lookup = await (deps.findPr ?? findOpenPipelinePr)(id);
  if (lookup.kind === 'error') {
    return {
      status: 503,
      body: {
        success: false,
        error: `Could not read open pull requests for ${branch} from GitHub: ${lookup.message}`,
        hint: `Retry pan review request ${id} once GitHub answers.`,
      },
    };
  }
  if (lookup.kind === 'none') {
    return {
      status: 400,
      body: {
        success: false,
        error: 'Workspace does not exist',
        hint: `No pipeline workspace and no open ${branch} pull request for ${id}. Run pan start ${id} or pan workspace create ${id}.`,
      },
    };
  }

  // PAN-4785: answer a refusal the requester can see, never "queued".
  let preflight: AdoptionPreflight;
  try {
    preflight = await (deps.preflight ?? ((pr: AdoptablePr) => preflightPrAdoption(pr)))(lookup.pr);
  } catch (err) {
    return {
      status: 503,
      body: {
        success: false,
        error: `Could not check whether PR #${lookup.pr.number} (${branch}) can be adopted: ${errorMessage(err)}`,
        hint: `Retry pan review request ${id}.`,
      },
    };
  }
  if (!preflight.ok) {
    const { refusal } = preflight;
    return {
      status: 409,
      body: {
        success: false,
        error: `PR #${lookup.pr.number} cannot be adopted into a pipeline workspace: ${refusal.detail}`,
        hint: refusal.fix,
        reason: refusal.reason,
        ...(refusal.worktreePath ? { worktreePath: refusal.worktreePath } : {}),
      },
    };
  }

  void (deps.adoptAndReview ?? adoptPrAndStartReview)(lookup.pr, { source }).catch(() => {});
  return {
    status: 202,
    body: {
      success: true,
      queued: true,
      adopting: true,
      message: `No pipeline workspace for ${id}: adopting PR #${lookup.pr.number} (${branch}) into one — verification starts when it is ready. If adoption is refused later, the reason appears under Needs you, in pan show ${id}, and as a comment on the PR.`,
    },
  };
}
