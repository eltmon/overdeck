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
 * rule (#3983) still decides `ready`. Limits (PAN-5789 WI-6): at most one
 * one-PR gate call per issue per tick, because that gate answers for the whole
 * issue, and at most one attempt per issue head per refresh window, so a PR
 * whose read fails is not re-asked every tick. A polyrepo member row judged on
 * its own has only the second limit (#6823): one member per tick re-asked the
 * first three before it reached the fourth, which never got an answer. Such a
 * row's answer and attempt are its PR's own, by URL: two member PRs can share a
 * head (#6832).
 *
 * PAN-5794: a polyrepo project's GitHub member row (its `repo.repoPath` is a
 * member repo, not the walked project path) cannot be judged by the one-PR
 * gate, which finds an issue's PR only through the project's single GitHub
 * repo. Such a row is instead judged by `evaluateMemberPrApprovalAtHead`, at
 * its own PR URL. Answers are kept per PR (`approval-at-head.ts`), so an
 * issue's member PRs do not evict each other's answer.
 *
 * #5792: a GitLab MR's listing row carries no approval and no pipeline, so it
 * can never look approved and green. A GitLab candidate is instead an open,
 * non-draft, conflict-free MR whose own facts (`glab mr view` plus approvals,
 * from the per-head cache the ready set shares, `gitlab-mr-facts-cache.ts`)
 * show a named approver, passing checks and mergeability. The ready set reads
 * those same MRs every tick, so the pre-filter adds almost no GitLab
 * requests, and the gate is asked only for MRs it would approve.
 *
 * #6817: a GitHub member repo usually has no branch protection, so its PR
 * row reports no review decision and a self-authored PR's verdict is a marker
 * comment. An undecided member row that is green and mergeable is judged by
 * the PR's own facts, through the ready set's per-head cache
 * (`readMemberPrFacts`), before the gate is asked. The derived state needs an
 * answer for every open member PR's head, so a row never asked about held the
 * whole issue at `in-review`. A member that declares `ci: none` passes with no
 * checks, in its listing row, its facts and the gate's read (#6830).
 *
 * #6818: the one-PR gate reads only the first GitLab member that has an open
 * MR, so it never answers for a later member's head. A polyrepo GitLab row's
 * answer is recorded from the MR's own facts instead, the same read and the
 * same approval rule (a named approver) the gate applies.
 */
import { resolve } from 'node:path';
import type { PrFacts } from '../../../lib/cloister/pr-facts.js';
import type { GlabMrRow } from '../../../lib/overdeck/gitlab-mr-listing.js';
import type { MemberPrRow } from '../../../lib/overdeck/ready-set.js';
import { withoutResting } from '../../../lib/projects/resting.js';
import type { LoadedPr } from './derived-issue-state.js';

/** One open PR/MR the refresher may ask the gate about. */
export interface RefreshRow {
  readonly issueId: string;
  readonly pr: LoadedPr;
  /** The member repo it came from: its facts reads need the path and `ciNone`. */
  readonly repo?: { readonly repoPath: string; readonly ciNone?: boolean };
  /** Set for a GitLab MR (#5792): the listing row its facts read needs. */
  readonly glabRow?: GlabMrRow;
}

export interface ApprovalAtHeadRefreshDeps {
  listProjectPaths?: () => string[];
  listOpenPullRequests?: (projectPath: string) => Promise<ReadonlyArray<RefreshRow>>;
  /** One GitLab MR's facts at its head, cached; `readCachedGitLabMrFacts` by default. */
  gitlabMrFacts?: (repoPath: string, issueId: string, row: GlabMrRow) => Promise<PrFacts>;
  /** #6817: one GitHub member PR's facts at its head, cached; `readMemberPrFacts` by default. */
  githubMemberFacts?: (repoPath: string, issueId: string, row: MemberPrRow) => Promise<PrFacts>;
  needsRefresh?: (issueId: string, headSha: string | null | undefined, url?: string) => boolean;
  /** The one merge gate; it records the answer the board reads. */
  evaluateGate?: (issueId: string) => Promise<unknown>;
  /** PAN-5794: the gate's approval step for one polyrepo GitHub member PR, by URL. */
  evaluateMemberGate?: (issueId: string, url: string, repo: { readonly ciNone?: boolean }) => Promise<unknown>;
  now?: () => number;
  log?: (message: string) => void;
}

/** Keyed `${ISSUE}|${head lower-case}|${member PR URL}`: one attempt per issue head, or member PR head, per refresh window. */
const lastAttempt = new Map<string, { readonly at: number }>();

/** Forget the per-head attempt record. Exported for tests. */
export function resetApprovalAtHeadRefresh(): void {
  lastAttempt.clear();
}

/** A GitHub PR the forge reports approved, green and mergeable. */
function isGitHubCandidate(pr: LoadedPr): boolean {
  return pr.reviewState === 'approved' && pr.checks === 'green' && pr.mergeable === true;
}

/**
 * #6817: a GitHub member PR the gate would approve. The listing rules a row
 * out, and rules it in on a forge decision. With no decision the PR's own
 * facts decide, by the ready set's rule (`githubRowReady`), so a trusted
 * marker or a standing review at the head counts.
 */
async function isGitHubMemberCandidate(
  issueId: string,
  pr: LoadedPr,
  repo: NonNullable<RefreshRow['repo']>,
  readFacts: NonNullable<ApprovalAtHeadRefreshDeps['githubMemberFacts']>,
  checksPass: (facts: { checks: string; ciNone?: boolean }) => boolean,
): Promise<boolean> {
  if (isGitHubCandidate(pr)) return true;
  if (pr.reviewState === 'changes-requested' || pr.checks !== 'green' || pr.mergeable !== true) return false;
  const facts = await readFacts(repo.repoPath, issueId, {
    number: pr.number, url: pr.url, headSha: pr.headSha ?? null, branch: pr.headRef ?? '',
  });
  if (facts.error) throw new Error(facts.error);
  return facts.headSha?.toLowerCase() === pr.headSha?.toLowerCase()
    && facts.open && !facts.draft && facts.approved && !facts.changesRequested
    && checksPass({ checks: facts.checks, ciNone: repo.ciNone }) && facts.mergeable === true;
}

/** #5792: a GitLab MR's own facts when they show the gate would approve it, else null. */
async function gitLabCandidateFacts(
  row: RefreshRow & { glabRow: GlabMrRow; repo: NonNullable<RefreshRow['repo']> },
  readFacts: NonNullable<ApprovalAtHeadRefreshDeps['gitlabMrFacts']>,
  checksPass: (facts: { checks: string; ciNone?: boolean }) => boolean,
): Promise<PrFacts | null> {
  if (row.glabRow.draft === true || row.glabRow.has_conflicts === true) return null;
  const facts = await readFacts(row.repo.repoPath, row.issueId, row.glabRow);
  const approves = !facts.error && facts.open && !facts.draft && facts.approved && !facts.changesRequested
    && checksPass({ checks: facts.checks, ciNone: row.repo.ciNone }) && facts.mergeable === true;
  return approves ? facts : null;
}

/** One pass over every project that does not rest (PAN-7684). Returns the issues whose gate it re-ran. */
export async function runApprovalAtHeadRefreshTick(deps: ApprovalAtHeadRefreshDeps = {}): Promise<string[]> {
  const { GATE_ANSWER_REFRESH_AFTER_MS, approvalAtHeadNeedsRefresh, recordApprovalAtHead } = await import('../../../lib/cloister/approval-at-head.js');
  const projectPaths = deps.listProjectPaths
    ? deps.listProjectPaths()
    : withoutResting((await import('../../../lib/projects.js')).listProjectsSync()).map(({ config }) => resolve(config.path));
  const listOpen = deps.listOpenPullRequests
    ?? ((projectPath: string) => import('./derived-issue-state.js')
      .then((m) => m.listOpenPullRequestsForProject(projectPath)));
  const gitlabMrFacts = deps.gitlabMrFacts
    ?? (async (repoPath: string, issueId: string, row: GlabMrRow) =>
      (await import('../../../lib/overdeck/gitlab-mr-facts-cache.js')).readCachedGitLabMrFacts(repoPath, issueId, row));
  const githubMemberFacts = deps.githubMemberFacts
    ?? (async (repoPath: string, issueId: string, row: MemberPrRow) =>
      (await import('../../../lib/overdeck/ready-set.js')).readMemberPrFacts({ repoPath, forge: 'github' }, issueId, row));
  const { checksPass } = await import('../../../lib/cloister/member-ci.js');
  const needsRefresh = deps.needsRefresh ?? approvalAtHeadNeedsRefresh;
  const evaluateGate = deps.evaluateGate
    ?? (async (issueId: string) => (await import('../../../lib/cloister/preview-gate.js')).previewIssueMergeGate(issueId));
  const evaluateMemberGate = deps.evaluateMemberGate
    ?? (async (issueId: string, url: string, repo: { readonly ciNone?: boolean }) =>
      (await import('../../../lib/cloister/merge-gate.js')).evaluateMemberPrApprovalAtHead(issueId, url, {}, repo));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.warn(message));

  for (const [key, entry] of lastAttempt) {
    if (now() - entry.at >= GATE_ANSWER_REFRESH_AFTER_MS) lastAttempt.delete(key);
  }
  const askedThisTick = new Set<string>();

  const refreshed = new Set<string>();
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
      if (!pr.headSha) continue;
      const key = issueId.toUpperCase();
      // PAN-5794: the one-PR gate finds an issue's PR through the project's single
      // GitHub repo, never a member repo, so a polyrepo GitHub row is judged by its own URL.
      const isMemberRow = row.repo !== undefined && row.repo.repoPath !== projectPath;
      // #6832: a member row is judged on its own, so another member's answer at the same head is not its answer.
      const memberUrl = isMemberRow ? pr.url : undefined;
      if (!needsRefresh(issueId, pr.headSha, memberUrl)) continue;
      const member = !row.glabRow && row.repo && isMemberRow && pr.url
        ? { repo: row.repo, url: pr.url }
        : null;
      const usesIssueGate = !member && !(row.glabRow && isMemberRow);
      if (usesIssueGate && askedThisTick.has(key)) continue;
      const attemptKey = `${key}|${pr.headSha.toLowerCase()}|${memberUrl ?? ''}`;
      if (lastAttempt.has(attemptKey)) continue;
      let candidate: boolean;
      let mrFacts: PrFacts | null = null;
      try {
        if (row.glabRow && row.repo) {
          mrFacts = await gitLabCandidateFacts({ ...row, glabRow: row.glabRow, repo: row.repo }, gitlabMrFacts, checksPass);
        }
        candidate = row.glabRow
          ? mrFacts !== null
          : member ? await isGitHubMemberCandidate(key, pr, member.repo, githubMemberFacts, checksPass) : isGitHubCandidate(pr);
      } catch (err) {
        log(`[approval-refresh] PR facts for ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!candidate) continue;
      if (usesIssueGate) askedThisTick.add(key);
      lastAttempt.set(attemptKey, { at: now() });
      try {
        if (member) await evaluateMemberGate(key, member.url, member.repo);
        else if (mrFacts && isMemberRow) recordApprovalAtHead({ ...mrFacts, issueId: key });
        else await evaluateGate(key);
        refreshed.add(key);
      } catch (err) {
        log(`[approval-refresh] merge gate for ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return [...refreshed];
}
