/**
 * Keep the merge gate's approval answer fresh for every PR the board shows
 * as approved, green and mergeable (PAN-4597).
 *
 * The board derives `ready` only from the gate's cached answer for the PR's
 * head (`cachedApprovalAtHead`, #4066), and that answer lives
 * `GATE_ANSWER_TTL_MS`. Before this pass, only auto-merge opted-in issues,
 * merge doors and the post-merge sibling walk ran the gate, so a PR held for
 * UAT showed on Awaiting Merge (and offered the issue view's Merge to main) for
 * five minutes after some other merge, then decayed to `in-review`.
 *
 * Each pass runs on the UAT-train reconciler tick, off the request path. For
 * every open, non-draft PR whose forge state is approved, green and mergeable,
 * it asks the gate again once the answer is missing, for another head, or
 * older than `GATE_ANSWER_REFRESH_AFTER_MS`. The gate records its answer and
 * the read model's `onApprovalAtHeadChanged` listener re-derives the issue.
 * The forge's review decision only picks the candidates; the gate's head-bound
 * rule (#3983) still decides `ready`. Limits (PAN-5789 WI-6): at most one gate
 * call per issue per tick — a polyrepo issue can list more than one candidate
 * row, one per member repo — and at most one attempt per issue head per
 * refresh window, so a PR whose read fails is not re-asked every tick.
 *
 * PAN-5794: a polyrepo project's GitHub member row (its `repo.repoPath` is a
 * member repo, not the walked project path) cannot be judged by the one-PR
 * gate, which finds an issue's PR only through the project's single GitHub
 * repo. Such a row is instead judged by `evaluateMemberPrApprovalAtHead`, at
 * its own PR URL. Answers are kept per PR (`approval-at-head.ts`), so an
 * issue's member PRs do not evict each other's answer; the per-issue-per-tick
 * limit above still applies, whichever read a row uses.
 *
 * #5792: a GitLab MR's listing row carries no approval and no pipeline, so it
 * can never look approved and green. A GitLab candidate is instead an open,
 * non-draft, conflict-free MR whose own facts (`glab mr view` plus approvals,
 * from the per-head cache the ready set shares, `gitlab-mr-facts-cache.ts`)
 * show a named approver, passing checks and mergeability. The ready set reads
 * those same MRs every tick, so the pre-filter adds almost no GitLab
 * requests, and the gate is asked only for MRs it would approve.
 */
import { resolve } from 'node:path';
import type { PrFacts } from '../../../lib/cloister/pr-facts.js';
import type { GlabMrRow } from '../../../lib/overdeck/gitlab-mr-listing.js';
import type { LoadedPr } from './derived-issue-state.js';

/** One open PR/MR the refresher may ask the gate about. */
export interface RefreshRow {
  readonly issueId: string;
  readonly pr: LoadedPr;
  /** The member repo it came from; GitLab rows need its path and `ciNone`. */
  readonly repo?: { readonly repoPath: string; readonly ciNone?: boolean };
  /** Set for a GitLab MR (#5792): the listing row its facts read needs. */
  readonly glabRow?: GlabMrRow;
}

export interface ApprovalAtHeadRefreshDeps {
  listProjectPaths?: () => string[];
  listOpenPullRequests?: (projectPath: string) => Promise<ReadonlyArray<RefreshRow>>;
  /** One GitLab MR's facts at its head, cached; `readCachedGitLabMrFacts` by default. */
  gitlabMrFacts?: (repoPath: string, issueId: string, row: GlabMrRow) => Promise<PrFacts>;
  needsRefresh?: (issueId: string, headSha: string | null | undefined) => boolean;
  /** The one merge gate; it records the answer the board reads. */
  evaluateGate?: (issueId: string) => Promise<unknown>;
  /** PAN-5794: the gate's approval step for one polyrepo GitHub member PR, by URL. */
  evaluateMemberGate?: (issueId: string, url: string) => Promise<unknown>;
  now?: () => number;
  log?: (message: string) => void;
}

/** Keyed `${ISSUE}|${head lower-case}`: one attempt per issue head per refresh window. */
const lastAttempt = new Map<string, { readonly at: number }>();

/** Forget the per-head attempt record. Exported for tests. */
export function resetApprovalAtHeadRefresh(): void {
  lastAttempt.clear();
}

/** A GitHub PR the forge reports approved, green and mergeable. */
function isGitHubCandidate(pr: LoadedPr): boolean {
  return pr.reviewState === 'approved' && pr.checks === 'green' && pr.mergeable === true;
}

/** #5792: a GitLab MR whose own facts show the gate would approve it. */
async function isGitLabCandidate(
  row: RefreshRow & { glabRow: GlabMrRow; repo: NonNullable<RefreshRow['repo']> },
  readFacts: NonNullable<ApprovalAtHeadRefreshDeps['gitlabMrFacts']>,
  checksPass: (facts: { checks: string; ciNone?: boolean }) => boolean,
): Promise<boolean> {
  if (row.glabRow.draft === true || row.glabRow.has_conflicts === true) return false;
  const facts = await readFacts(row.repo.repoPath, row.issueId, row.glabRow);
  return !facts.error && facts.open && !facts.draft && facts.approved && !facts.changesRequested
    && checksPass({ checks: facts.checks, ciNone: row.repo.ciNone }) && facts.mergeable === true;
}

/** One pass over every project. Returns the issues whose gate it re-ran. */
export async function runApprovalAtHeadRefreshTick(deps: ApprovalAtHeadRefreshDeps = {}): Promise<string[]> {
  const { GATE_ANSWER_REFRESH_AFTER_MS, approvalAtHeadNeedsRefresh } = await import('../../../lib/cloister/approval-at-head.js');
  const projectPaths = deps.listProjectPaths
    ? deps.listProjectPaths()
    : (await import('../../../lib/projects.js')).listProjectsSync().map(({ config }) => resolve(config.path));
  const listOpen = deps.listOpenPullRequests
    ?? ((projectPath: string) => import('./derived-issue-state.js')
      .then((m) => m.listOpenPullRequestsForProject(projectPath)));
  const gitlabMrFacts = deps.gitlabMrFacts
    ?? (async (repoPath: string, issueId: string, row: GlabMrRow) =>
      (await import('../../../lib/overdeck/gitlab-mr-facts-cache.js')).readCachedGitLabMrFacts(repoPath, issueId, row));
  const { checksPass } = await import('../../../lib/cloister/member-ci.js');
  const needsRefresh = deps.needsRefresh ?? approvalAtHeadNeedsRefresh;
  const evaluateGate = deps.evaluateGate
    ?? (async (issueId: string) => (await import('../../../lib/cloister/merge-gate.js')).evaluateIssueMergeGate(issueId));
  const evaluateMemberGate = deps.evaluateMemberGate
    ?? (async (issueId: string, url: string) => (await import('../../../lib/cloister/merge-gate.js')).evaluateMemberPrApprovalAtHead(issueId, url));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.warn(message));

  for (const [key, entry] of lastAttempt) {
    if (now() - entry.at >= GATE_ANSWER_REFRESH_AFTER_MS) lastAttempt.delete(key);
  }
  const askedThisTick = new Set<string>();

  const refreshed: string[] = [];
  for (const projectPath of projectPaths) {
    let open: ReadonlyArray<RefreshRow>;
    try {
      open = await listOpen(projectPath);
    } catch (err) {
      log(`[approval-refresh] PR listing for ${projectPath} failed: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const row of open) {
      const { issueId, pr } = row;
      if (!pr.headSha || !needsRefresh(issueId, pr.headSha)) continue;
      const key = issueId.toUpperCase();
      if (askedThisTick.has(key)) continue;
      const attemptKey = `${key}|${pr.headSha.toLowerCase()}`;
      if (lastAttempt.has(attemptKey)) continue;
      let candidate: boolean;
      try {
        candidate = row.glabRow && row.repo
          ? await isGitLabCandidate({ ...row, glabRow: row.glabRow, repo: row.repo }, gitlabMrFacts, checksPass)
          : isGitHubCandidate(pr);
      } catch (err) {
        log(`[approval-refresh] MR facts for ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!candidate) continue;
      askedThisTick.add(key);
      lastAttempt.set(attemptKey, { at: now() });
      try {
        // PAN-5794: the one-PR gate finds an issue's PR through the project's single
        // GitHub repo, never a member repo, so a polyrepo GitHub row is judged by its own URL.
        const memberUrl = !row.glabRow && row.repo && row.repo.repoPath !== projectPath && pr.url ? pr.url : null;
        if (memberUrl) await evaluateMemberGate(key, memberUrl);
        else await evaluateGate(key);
        refreshed.push(key);
      } catch (err) {
        log(`[approval-refresh] merge gate for ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return refreshed;
}
