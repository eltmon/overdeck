/**
 * The merge train's scheduling crank (#3983).
 *
 * `pending_auto_merges` rows are written only by the schedule door,
 * `postAutoMergeSchedulePayload` (`POST /api/merge-train/auto-merge/schedule`).
 * Before PAN-3917 the flywheel run loop called that route every tick; the cut
 * deleted the loop and nothing took its place, so approved green PRs sat
 * unmerged. This pass runs on the UAT-train reconciler tick and schedules every
 * PR the forge says is ready, through the same door an operator uses.
 *
 * Nothing merges here. A scheduled row waits out the cooldown, and the
 * auto-merge executor then merges it through `triggerMerge`, which consults the
 * merge gate again. An issue is scheduled only when all of these hold:
 *
 *   - the executor's kill switch (`OVERDECK_DISABLE_AUTO_MERGE=1`) is off.
 *     The merge-train flag no longer skips a project (PAN-4753 D4): with the
 *     train off every ready PR merges on its own, and with it on the door's
 *     policy check below refuses only the normal-priority PRs that batch;
 *   - it has an open PR on its `feature/<id>` or `strike/<id>` branch whose
 *     checks are green or, for a single PR, still run (PAN-7368: the window to
 *     cancel starts at the approval; the executor merges only once every check
 *     is green). PAN-4753 WI-6: a strike PR is a candidate once its
 *     expedited review approved its head (`strike-review.ts`); strikes are
 *     walked before features in each project, scheduled as `kind: 'strike'`,
 *     and the executor merges due strike rows first (R5). A strike keeps the
 *     5-minute cancel window, like every high-priority merge (D4);
 *   - the door's policy check passes, which reads no forge: the issue is not
 *     held for UAT, and its merge route is per-PR (train off, high priority,
 *     or dropped from a batch; `merge-route.ts`). A strike branch is high
 *     priority, so only a UAT hold keeps it from scheduling (R4): it then
 *     waits for the operator's strike Merge button;
 *   - the one merge gate, `evaluateIssueMergeGate`, says the PR is ready, or
 *     `waiting` only for what the forge has not finished: its
 *     approval is a GitHub review of the exact head commit or a trusted
 *     verdict marker whose `sha=` names it;
 *   - the PR's latest auto-merge row allows a new one
 *     ({@link latestAutoMergeAllowsSchedule}): nothing pending or merging on
 *     the issue, no cancel of this PR (PAN-7352: a cancel does not hold a later
 *     PR of the issue), and no failed merge at this same PR head;
 *   - the schedule door accepts it (the gate again, and no blocker label). The
 *     insert re-checks the latest row in its transaction, so a cancel that
 *     lands during the pass is never overwritten.
 *
 * GitLab projects are skipped with a log line: their MRs are not listed here.
 *
 * PAN-6944: an issue that spans registered projects is scheduled only by its
 * home project ({@link withSpanningCandidates}). A member project drops its
 * row; the home lists the issue once from every member repo, so the gate
 * judges all outstanding PRs, and only once the home sets
 * `auto_merge_polyrepo: true`, as for an umbrella project.
 *
 * PAN-5036: the pass never schedules nothing silently. The listing is read
 * with `readOpenRepoPullRequests` (PAN-5042: the open-only read, since a
 * schedule candidate is always an open PR), so a failed forge read (`null`)
 * is told apart from "no PRs": the project gets a "PR listing unavailable"
 * skip reason. An
 * open gate-linked PR the listing rules out (checks not green, or conflicting)
 * is still walked through the free checks above, then skipped with a reason
 * naming its head instead of vanishing from `notScheduled`.
 *
 * PAN-4772: when the gate refuses a feature PR whose approval is stale
 * (approved at an older head), the pass re-requests review once per head
 * (`stale-approval-rereview.ts`). A strike's new head gets its expedited
 * review from the strike review tick instead. Every completed pass's skip reasons are kept
 * (`auto-merge-skip-reasons.ts`) and served as `notScheduled` on
 * `GET /api/merge-train/auto-merge/pending`; a reason is logged only when it
 * changes.
 */
import { resolve } from 'node:path';
import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { CHECKS_WAIT_OVER, approvedAfterScheduling } from '../../../lib/cloister/auto-merge-config.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { withoutResting } from '../../../lib/projects/resting.js';
import type { PendingAutoMerge } from '../../../lib/overdeck/merge-sync.js';
import type { MergeReadiness, PrFacts } from '../../../lib/cloister/pr-facts.js';
import type { GhPrRow } from '../../../lib/overdeck/derived-issue-state.js';
import type { GlabMrRow } from '../../../lib/overdeck/gitlab-mr-listing.js';
import type { ReadySetRepo } from '../../../lib/overdeck/ready-set.js';
import { decisionAnswer, decisionRead } from '../../../lib/github-state/decision-read.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { createLookAgain } from '../../../lib/github-state/look-again.js';
import { RALLY_ID } from '../../../lib/issue-id-pattern.js';
import { isUnjudged } from '../../../lib/github-state/pr-events.js';
import { recordAbandonedPass, recordSchedulerOutcomes } from './auto-merge-skip-reasons.js';
import type { StaleApprovalFacts } from './stale-approval-rereview.js';

type DoorResult = { status: number; body: unknown };
type GateAnswer = MergeReadiness & { facts: Pick<PrFacts, 'url' | 'headSha'> & Partial<Pick<PrFacts, 'checks' | 'approvedAt' | 'changesRequested'>> & StaleApprovalFacts };
/** The re-arm rule, asked again with the latest row inside the insert transaction. */
type CanSchedule = (latest: PendingAutoMerge) => boolean;

/** A PR the merge train can merge automatically (PAN-4753: a feature or a strike). */
export interface GateCandidate {
  issueId: string;
  kind: 'feature' | 'strike';
  branch: string;
  /** PAN-7352: the PR, to match a cancel before any forge read; absent for a merge set (see `mergeSetPr`). */
  url?: string;
  /** PAN-7368: its checks still run. `state` names the PR, its head and its last change, as listed. */
  running?: { reason: string; state: string; head?: string };
}

/** An open gate-linked PR the listing ruled out, and why (PAN-5036). */
export interface DroppedScheduleCandidate extends GateCandidate {
  /** The PR head the listing judged, when it carried one. */
  head?: string;
  reason: string;
}

/** One project's listing, read for scheduling. */
export interface ScheduleCandidates {
  /** PRs that are open, green and not conflicting, on a branch the merge gate can link. */
  candidates: readonly GateCandidate[];
  dropped: readonly DroppedScheduleCandidate[];
}

/** PAN-5036: the project-level skip reason when the forge read failed. */
export const PR_LISTING_UNAVAILABLE_REASON =
  'PR listing unavailable: the forge read failed, so no PR in this project can be scheduled until it answers';

export interface AutoMergeSchedulerDeps {
  listProjects?: () => Array<{ key: string; config: ProjectConfig }>;
  /** The project's forge; GitLab projects are skipped. */
  forgeOf?: (projectPath: string) => 'github' | 'gitlab';
  /**
   * The project's candidates and the PRs its listing ruled out, or null when
   * the listing could not be read; {@link listScheduleCandidates} by default.
   */
  listCandidates?: (projectPath: string) => Promise<ScheduleCandidates | null>;
  /** PAN-6070: a polyrepo project's listing, read from every member repo; {@link listMergeSetCandidates} by default. */
  listMergeSetCandidates?: (projectPath: string) => Promise<ScheduleCandidates | null>;
  /** PAN-6944: the home key of a spanning issue, null for an ordinary one; throws on a bad record. */
  spanningHome?: (issueId: string) => string | null;
  /** PAN-6944: every spanning issue with its home key, from the host membership records. */
  spanningIssues?: () => Promise<ReadonlyArray<{ issueId: string; home: string }>>;
  /** PAN-6944: one spanning issue's listing from every member repo, or null when a member read failed. */
  listSpanningCandidates?: (issueId: string) => Promise<ScheduleCandidates | null>;
  /** The door's forge-free policy check; `autoMergePolicyRefusal` by default. A strike passes its branch. */
  policyRefusal?: (issueId: string, options?: { branch?: string }) => DoorResult | null;
  /** PAN-4820: the Deft human-merge hold; `deftAutoMergeHold` by default. */
  deftHold?: (issueId: string) => Promise<string | null>;
  latestAutoMerge?: (issueId: string, prUrl?: string | null) => PendingAutoMerge | null;
  /** PAN-7352: a merge set's PR, from the database only, to match a cancel; `mergeSetPrOf` by default. */
  mergeSetPr?: (issueId: string) => Promise<Pick<PrFacts, 'url'> | null>;
  /** A strike is gated on its own branch (`preferBranch: strike/<id>`). */
  mergeGate?: (issueId: string, options?: { preferBranch?: string; whileChecksRun?: boolean }) => Promise<GateAnswer>;
  /** PAN-7575: events show that no verdict on this commit can exist yet. */
  isUnjudged?: (prUrl: string | undefined, headSha: string) => boolean;
  /** The schedule door; `postAutoMergeSchedulePayload` with a guarded insert by default. */
  schedule?: (issueId: string, canSchedule: CanSchedule, kind?: GateCandidate['kind']) => Promise<DoorResult>;
  /**
   * PAN-4772: asked when the gate refuses. Re-requests review once per head
   * for a stale approval and answers a clause for the skip reason, or null.
   * `rereviewStaleApproval` by default.
   */
  rereview?: (issueId: string, facts: GateAnswer['facts']) => Promise<string | null>;
  /** Clock for the recorded skip reasons; `Date.now` by default. */
  now?: () => number;
  log?: (message: string) => void;
  /** Read for the `OVERDECK_DISABLE_AUTO_MERGE=1` kill switch; `process.env` by default. */
  env?: NodeJS.ProcessEnv;
  /**
   * False once the tick has abandoned this pass. Checked before every forge
   * read and inside the insert, so an abandoned pass that wakes up later does
   * nothing more. Set by {@link runAutoMergeSchedulerTick}.
   */
  isCurrent?: () => boolean;
  /** PAN-7164: hears the project keys not finished yet, the current one first, as the pass reaches each project. */
  onProject?: (unfinished: readonly string[]) => void;
  /** PAN-7164: reports the first abandoned pass of a streak, and the first completed one after it; the activity feed by default. */
  notify?: (notice: SchedulerNotice) => void;
}

export interface AutoMergeScheduleOutcome {
  projectKey: string;
  issueId: string;
  scheduled: boolean;
  /** Why the issue was not scheduled. */
  reason?: string;
  /** PAN-4772: the PR head the merge gate read, when the pass got that far. */
  head?: string;
  /** Skipped only because a pending or merging row already exists. */
  alreadyScheduled?: boolean;
  /** PAN-5036: the whole project was skipped; `issueId` carries the project key. */
  scope?: 'project';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The PR a branch belongs to, for automatic merging: `feature/<id>` or, since
 * PAN-4753, `strike/<id>` — the branches `triggerMerge` lands and the merge
 * gate is bound to. A PR on any other branch is never a candidate.
 */
export function gateCandidateFromBranch(branch: string | undefined): GateCandidate | null {
  const match = new RegExp(`^(feature|strike)/(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)$`, 'i').exec(branch ?? '');
  if (!match?.[1] || !match[2]) return null;
  return { issueId: match[2].toUpperCase(), kind: match[1].toLowerCase() as GateCandidate['kind'], branch: branch! };
}

function candidateKey(candidate: GateCandidate): string {
  return `${candidate.issueId.toUpperCase()}:${candidate.kind}`;
}

/**
 * The project's schedule candidates from the cached open-PR listing (PAN-5042)
 * the UAT reconciler reads on the same tick: open, non-draft PRs on a
 * gate-linked branch whose checks are green and that do not conflict.
 * Approval is NOT read here: the listing carries only the forge's
 * `reviewDecision`, which is empty without branch protection. The merge gate
 * reads the verdict marker comments.
 *
 * PAN-5036: null when the listing could not be read, never an empty list; an
 * open gate-linked PR ruled out by the listing is returned in `dropped` with
 * the head it judged.
 */
export async function listScheduleCandidates(
  projectPath: string,
  deps: { listPullRequests?: (projectPath: string) => Promise<readonly GhPrRow[] | null> } = {},
): Promise<ScheduleCandidates | null> {
  const { readOpenRepoPullRequests, toChecksState } = await import('./derived-issue-state.js');
  const rows = await (deps.listPullRequests ?? readOpenRepoPullRequests)(projectPath);
  if (!rows) return null;
  const candidates = new Map<string, GateCandidate>();
  const dropped = new Map<string, DroppedScheduleCandidate>();
  for (const row of rows) {
    if ((row.state ?? '').toUpperCase() !== 'OPEN' || row.mergedAt) continue;
    const linked = gateCandidateFromBranch(row.headRefName);
    if (!linked) continue;
    const candidate: GateCandidate = { ...linked, ...(row.url ? { url: row.url } : {}) };
    const key = candidateKey(candidate);
    const head = row.headRefOid ?? undefined;
    const at = head ? ` at ${head.slice(0, 8)}` : '';
    const checks = toChecksState(row.statusCheckRollup);
    const reason = row.isDraft ? 'PR is a draft'
      : row.mergeable === 'CONFLICTING' ? `PR conflicts with its base in the PR listing${at}`
      : checks !== 'green' ? `checks ${checks} in the PR listing${at}`
      : null;
    // PAN-7368: running checks do not rule an approved PR out. An empty rollup reads as pending too, and may stay empty.
    if (reason && !row.isDraft && row.mergeable !== 'CONFLICTING' && checks === 'pending' && (row.statusCheckRollup ?? []).length > 0) {
      candidates.set(key, { ...candidate, running: { reason, state: `${row.url ?? ''} ${head ?? ''} ${row.updatedAt ?? ''}`, ...(head ? { head } : {}) } });
      continue;
    }
    if (reason) {
      dropped.set(key, { ...candidate, ...(head ? { head } : {}), reason });
      continue;
    }
    candidates.set(key, candidate);
  }
  for (const key of candidates.keys()) dropped.delete(key);
  return { candidates: [...candidates.values()], dropped: [...dropped.values()] };
}

export interface MergeSetListingDeps {
  repos?: (projectPath: string) => readonly ReadySetRepo[];
  readMergeRequests?: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  readOpenPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
}

/**
 * PAN-6070: a polyrepo project's schedule candidates. Its root is not a repo,
 * so each member repo is listed on its own forge (FR-7: one unreadable member
 * makes the whole listing null). One feature candidate per issue with an open
 * member PR/MR; a member row the listing rules out (draft, GitHub checks that
 * do not pass, a conflict) drops the whole issue, naming that member.
 * GitLab pipelines are judged by the merge-set gate: the MR listing has none.
 * Strikes stay single-repo GitHub (D7), so none are listed here.
 */
export async function listMergeSetCandidates(
  projectPath: string,
  deps: MergeSetListingDeps = {},
): Promise<ScheduleCandidates | null> {
  const [{ projectListingRepos }, { readRepoMergeRequests }, { readOpenRepoPullRequests }, { toChecksState }, { checksPass }, { issueIdForRepoBranch }] = await Promise.all([
    import('../../../lib/overdeck/project-pr-listing.js'),
    import('../../../lib/overdeck/gitlab-mr-listing.js'),
    import('../../../lib/overdeck/pr-listing.js'),
    import('../../../lib/overdeck/derived-issue-state.js'),
    import('../../../lib/cloister/member-ci.js'),
    import('../../../lib/overdeck/ready-set.js'),
  ]);
  const issues = new Set<string>();
  const dropped = new Map<string, DroppedScheduleCandidate>();
  const candidateOf = (issueId: string): GateCandidate => ({ issueId, kind: 'feature', branch: `feature/${issueId.toLowerCase()}` });
  const drop = (issueId: string, repoKey: string, why: string, head: string | undefined) => {
    if (dropped.has(issueId)) return;
    dropped.set(issueId, { ...candidateOf(issueId), ...(head ? { head } : {}), reason: `${repoKey}: ${why}${head ? ` at ${head.slice(0, 8)}` : ''}` });
  };
  for (const repo of (deps.repos ?? projectListingRepos)(projectPath)) {
    if (repo.forge === 'gitlab') {
      const rows = await (deps.readMergeRequests ?? readRepoMergeRequests)(repo.repoPath);
      if (!rows) return null;
      for (const row of rows) {
        const issueId = issueIdForRepoBranch(row.source_branch, repo);
        if (!issueId || row.state !== 'opened') continue;
        issues.add(issueId);
        const head = row.sha ?? undefined;
        if (row.draft === true) drop(issueId, repo.repoKey, 'PR is a draft', head);
        else if (row.has_conflicts === true) drop(issueId, repo.repoKey, 'MR conflicts with its target in the MR listing', head);
      }
    } else {
      const rows = await (deps.readOpenPullRequests ?? readOpenRepoPullRequests)(repo.repoPath);
      if (!rows) return null;
      for (const row of rows) {
        const issueId = issueIdForRepoBranch(row.headRefName, repo);
        if (!issueId || (row.state ?? '').toUpperCase() !== 'OPEN' || row.mergedAt) continue;
        issues.add(issueId);
        const head = row.headRefOid ?? undefined;
        // The listing reads an empty rollup as pending; for a `ci: none` member, no checks is `none`, as the gate reads it.
        const checks = repo.ciNone && (row.statusCheckRollup ?? []).length === 0 ? 'none' : toChecksState(row.statusCheckRollup);
        if (row.isDraft) drop(issueId, repo.repoKey, 'PR is a draft', head);
        else if (!checksPass({ checks, ...(repo.ciNone ? { ciNone: true } : {}) })) drop(issueId, repo.repoKey, `checks ${checks} in the PR listing`, head);
        else if (row.mergeable === 'CONFLICTING') drop(issueId, repo.repoKey, 'PR conflicts with its base in the PR listing', head);
      }
    }
  }
  return {
    candidates: [...issues].filter(issueId => !dropped.has(issueId)).map(candidateOf),
    dropped: [...dropped.values()],
  };
}

export interface SpanningCandidateDeps {
  spanningHome: (issueId: string) => string | null;
  spanningIssues: () => Promise<ReadonlyArray<{ issueId: string; home: string }>>;
  listSpanningCandidates: (issueId: string) => Promise<ScheduleCandidates | null>;
}

/**
 * PAN-6944: one single-repo project's listing with spanning issues routed to
 * their home. A member project drops every row of an issue homed elsewhere:
 * it cannot merge one member alone. The home drops its own rows of the issue
 * and lists the issue once from every member repo, so one candidate is judged
 * over all outstanding PRs, also after the home PR merged. A membership that
 * cannot be read becomes that issue's skip reason. An ordinary listing comes
 * back unchanged. `spanning` names the home's spanning issues.
 */
export async function withSpanningCandidates(
  projectKey: string,
  listing: ScheduleCandidates,
  deps: SpanningCandidateDeps,
): Promise<{ listing: ScheduleCandidates; spanning: ReadonlySet<string> }> {
  const candidates: GateCandidate[] = [];
  const dropped: DroppedScheduleCandidate[] = [];
  const refused = new Map<string, DroppedScheduleCandidate>();
  const homed = new Set<string>();
  let routed = false;
  const route = <T extends GateCandidate>(row: T, into: T[]) => {
    const issueId = row.issueId.toUpperCase();
    let home: string | null;
    try {
      home = deps.spanningHome(issueId);
    } catch (error) {
      routed = true;
      if (!refused.has(issueId)) refused.set(issueId, { issueId, kind: 'feature', branch: `feature/${issueId.toLowerCase()}`, reason: errorMessage(error) });
      return;
    }
    if (home === null) into.push(row);
    else {
      routed = true;
      if (home === projectKey) homed.add(issueId);
    }
  };
  for (const row of listing.candidates) route(row, candidates);
  for (const row of listing.dropped) route(row, dropped);
  for (const record of await deps.spanningIssues()) if (record.home === projectKey) homed.add(record.issueId.toUpperCase());
  if (!routed && homed.size === 0) return { listing, spanning: new Set() };
  for (const issueId of [...homed].sort()) {
    const branch = `feature/${issueId.toLowerCase()}`;
    let members: ScheduleCandidates | null;
    try {
      members = await deps.listSpanningCandidates(issueId);
    } catch (error) {
      dropped.push({ issueId, kind: 'feature', branch, reason: `member PR listing failed: ${errorMessage(error)}` });
      continue;
    }
    if (!members) {
      dropped.push({ issueId, kind: 'feature', branch, reason: 'member PR listing unavailable: a member forge read failed, so the issue cannot be scheduled until it answers' });
      continue;
    }
    candidates.push(...members.candidates.filter((row) => row.issueId.toUpperCase() === issueId));
    dropped.push(...members.dropped.filter((row) => row.issueId.toUpperCase() === issueId));
  }
  return { listing: { candidates, dropped: [...dropped, ...refused.values()] }, spanning: homed };
}

async function defaultSpanningDeps(deps: AutoMergeSchedulerDeps): Promise<SpanningCandidateDeps> {
  const spanning = await import('../../../lib/overdeck/spanning-issues.js');
  return {
    spanningHome: deps.spanningHome ?? spanning.spanningHomeOf,
    spanningIssues: deps.spanningIssues ?? spanning.spanningIssueHomes,
    listSpanningCandidates: deps.listSpanningCandidates
      ?? ((issueId) => listMergeSetCandidates(issueId, { repos: () => spanning.spanningMemberRepos(issueId) })),
  };
}

async function defaultForgeOf(): Promise<(projectPath: string) => 'github' | 'gitlab'> {
  const { forgeForProject } = await import('./derived-issue-state.js');
  return forgeForProject;
}

// PAN-4970: moved to lib/cloister/auto-merge-rearm.js to break an import
// cycle through routes/merge-train.js, services/uat-train.js and
// services/merge-path-owner.js. Re-exported so existing importers keep
// resolving it from here.
import { autoMergeCancelledReason, latestAutoMergeAllowsSchedule } from '../../../lib/cloister/auto-merge-rearm.js';
export { latestAutoMergeAllowsSchedule };

/** PAN-7575: false also when the local state does not know the PR at this head. */
function defaultIsUnjudged(prUrl: string | undefined, headSha: string): boolean {
  const [, repository, number] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(prUrl ?? '') ?? [];
  const pr = repository ? gitHubLocalState()?.pullRequest(repository, Number(number))?.value : undefined;
  return repository !== undefined && pr?.headSha === headSha && isUnjudged(repository, Number(number), pr);
}

/** PAN-6070: a polyrepo issue is judged by its merge-set gate; every other issue by the one-PR gate, unchanged. */
async function defaultMergeGate(issueId: string, options?: { preferBranch?: string; whileChecksRun?: boolean }): Promise<GateAnswer> {
  const [{ automaticMergeGate, evaluateMergeSetGate }, { previewIssueMergeGate }] = await Promise.all([import('./merge-set-gate.js'), import('../../../lib/cloister/preview-gate.js')]);
  // PAN-7396: picks the candidate; the schedule door asks the forge itself.
  return automaticMergeGate(issueId, options, { singlePrGate: previewIssueMergeGate, mergeSetGate: (id) => decisionRead({ kind: 'merge', subject: id.toUpperCase() }, () => evaluateMergeSetGate(id)) });
}

async function defaultMergeSetPr(issueId: string): Promise<Pick<PrFacts, 'url'> | null> {
  const { mergeSetPrOf } = await import('./merge-set-gate.js');
  return mergeSetPrOf(issueId);
}

async function defaultRereview(issueId: string, facts: GateAnswer['facts']): Promise<string | null> {
  const { rereviewStaleApproval } = await import('./stale-approval-rereview.js');
  return rereviewStaleApproval(issueId, facts);
}

async function defaultPolicyRefusal(): Promise<(issueId: string, options?: { branch?: string }) => DoorResult | null> {
  const { autoMergePolicyRefusal } = await import('../routes/merge-train.js');
  return (issueId, options) => autoMergePolicyRefusal(issueId, {}, options);
}

async function defaultSchedule(issueId: string, canSchedule: CanSchedule, kind: GateCandidate['kind'] = 'feature'): Promise<DoorResult> {
  const [{ postAutoMergeSchedulePayload }, { scheduleAutoMergeWithResult }] = await Promise.all([
    import('../routes/merge-train.js'),
    import('../../../lib/overdeck/merge-sync.js'),
  ]);
  return postAutoMergeSchedulePayload({ issueId, kind }, {
    schedule: (input) => scheduleAutoMergeWithResult({ ...input, canSchedule }),
  });
}

/** The reason in a schedule door refusal body, when it carries one. */
function refusalReason(result: DoorResult): string {
  const body = result.body;
  if (typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error;
  }
  return `schedule returned ${result.status}`;
}

function cancelledSkip(row: PendingAutoMerge): string {
  return `${autoMergeCancelledReason(row)}; re-schedule it to resume`;
}

/**
 * PAN-7368: PRs with running checks whose reviews approve nothing, with what
 * the listing said and since when it says so. A review or a push changes the
 * PR's `updatedAt`; a check does not, so such a PR need not be read again. An
 * answer counts only once it is older than the reads it may come from: the PR
 * facts live 60 s, and would hide an approval that the listing already shows.
 */
const notApproved = new Map<string, { state: string; since: number; settled: boolean; reason: string }>();
const FACTS_SETTLED_MS = 90_000;

/**
 * PAN-7396: what a live read refused, asked again after this: a merge set's
 * gate reads every member, and the schedule door reads the PR.
 */
const REFUSED_RETRY_MS = 5 * 60_000;
const refusedLive = createLookAgain(REFUSED_RETRY_MS);
const refusedReason = new Map<string, string>();

/** GitLab and not-opted-in polyrepo projects already reported this process, so the skip logs once. */
const gitlabSkipsLogged = new Set<string>();

/**
 * One scheduling pass over every tracked project that does not rest (PAN-7684). One project's or one issue's
 * failure is logged and skipped; it never stops the rest of the pass.
 */
export async function scheduleReadyAutoMerges(deps: AutoMergeSchedulerDeps = {}): Promise<AutoMergeScheduleOutcome[]> {
  // The executor's kill switch stops scheduling too: rows written while the
  // executor is off would all fire together the moment it came back.
  if ((deps.env ?? process.env).OVERDECK_DISABLE_AUTO_MERGE === '1') return [];
  const log = deps.log ?? console.log;
  const listProjects = deps.listProjects ?? (await import('../../../lib/projects.js')).listProjectsSync;
  const latestAutoMerge = deps.latestAutoMerge
    ?? (await import('../../../lib/overdeck/merge-sync.js')).getLatestAutoMerge;
  const forgeOf = deps.forgeOf ?? await defaultForgeOf();
  const listCandidates = deps.listCandidates ?? ((projectPath: string) => listScheduleCandidates(projectPath));
  const listMergeSets = deps.listMergeSetCandidates ?? ((projectPath: string) => listMergeSetCandidates(projectPath));
  const policyRefusal = deps.policyRefusal ?? await defaultPolicyRefusal();
  const deftHold = deps.deftHold ?? (await import('../../../lib/deft/policy.js')).deftAutoMergeHold;
  const mergeGate = deps.mergeGate ?? defaultMergeGate;
  const schedule = deps.schedule ?? defaultSchedule;
  const rereview = deps.rereview ?? defaultRereview;
  const isCurrent = deps.isCurrent ?? (() => true);
  const now = deps.now ?? Date.now;
  const spanningDeps = await defaultSpanningDeps(deps);

  const outcomes: AutoMergeScheduleOutcome[] = [];
  const projects = withoutResting(listProjects());
  for (const [index, { key, config }] of projects.entries()) {
    if (!isCurrent()) return outcomes;
    deps.onProject?.(projects.slice(index).map((project) => project.key));
    const projectPath = resolve(config.path);

    // PAN-6070: a polyrepo project lists every member repo; single-repo GitLab waits for PAN-6075 (D1).
    const polyrepo = config.workspace?.type === 'polyrepo';
    let listing: ScheduleCandidates | null;
    let spanning: ReadonlySet<string> = new Set();
    try {
      // PAN-6070 review: a polyrepo project's merge sets are scheduled only once the operator opts in.
      if (polyrepo && config.auto_merge_polyrepo !== true) {
        if (!gitlabSkipsLogged.has(key)) {
          gitlabSkipsLogged.add(key);
          log(`[auto-merge-scheduler] ${key} is a polyrepo project without auto_merge_polyrepo: true; its merge sets are not auto-scheduled`);
        }
        continue;
      }
      if (!polyrepo && forgeOf(projectPath) === 'gitlab') {
        if (!gitlabSkipsLogged.has(key)) {
          gitlabSkipsLogged.add(key);
          log(`[auto-merge-scheduler] ${key} is a GitLab project; its merge requests are not auto-scheduled`);
        }
        continue;
      }
      listing = polyrepo ? await listMergeSets(projectPath) : await listCandidates(projectPath);
      // PAN-6944: an umbrella project's members are not registered projects, so only a single-repo listing routes.
      if (listing && !polyrepo) ({ listing, spanning } = await withSpanningCandidates(key, listing, spanningDeps));
    } catch (error) {
      log(`[auto-merge-scheduler] candidates for ${key} failed: ${errorMessage(error)}`);
      continue;
    }
    if (!listing) {
      outcomes.push({ projectKey: key, issueId: key, scope: 'project', scheduled: false, reason: PR_LISTING_UNAVAILABLE_REASON });
      continue;
    }
    // PAN-4753 R5: strikes first; within a kind, listed candidates before ruled-out PRs.
    const walk: Array<GateCandidate & { reason?: string; head?: string }> = [...listing.candidates, ...listing.dropped]
      .sort((a, b) => (a.kind === 'strike' ? 0 : 1) - (b.kind === 'strike' ? 0 : 1));

    for (const candidate of walk) {
      if (!isCurrent()) return outcomes;
      const issueId = candidate.issueId.toUpperCase();
      const strike = candidate.kind === 'strike';
      const mergeSet = polyrepo || spanning.has(issueId);
      let head: string | undefined;
      const skip = (reason: string, extra: { alreadyScheduled?: true } = {}) =>
        outcomes.push({ projectKey: key, issueId, scheduled: false, reason, ...(head ? { head } : {}), ...extra });
      try {
        // PAN-6944: a spanning issue merges as a merge set, so it needs the umbrella opt-in.
        if (spanning.has(issueId) && config.auto_merge_polyrepo !== true) {
          skip(`spans registered projects; ${key} has no auto_merge_polyrepo: true, so its merge set is not auto-scheduled`);
          continue;
        }
        // Free checks first: a held or already-scheduled issue costs no forge read.
        const refusal = strike ? policyRefusal(issueId, { branch: candidate.branch }) : policyRefusal(issueId);
        if (refusal) {
          skip(refusalReason(refusal));
          continue;
        }
        const hold = await deftHold(issueId);
        if (hold) {
          skip(hold);
          continue;
        }
        const latest = latestAutoMerge(issueId, candidate.url);
        if (latest?.status === 'pending' || latest?.status === 'merging') {
          skip(`auto-merge already ${latest.status}`, { alreadyScheduled: true });
          continue;
        }
        if (latest?.status === 'cancelled') {
          const url = candidate.url ?? (mergeSet ? (await (deps.mergeSetPr ?? defaultMergeSetPr)(issueId))?.url : null);
          // With no URL the cancel may be for an earlier PR: the gate names the PR below.
          if (url && !latestAutoMergeAllowsSchedule(latest, { url, headSha: null })) {
            skip(cancelledSkip(latest));
            continue;
          }
        }
        // PAN-5036: ruled out by the listing; say so with the head it judged.
        if (candidate.reason) {
          head = candidate.head;
          skip(candidate.reason);
          continue;
        }

        const mergeSetKey = `${issueId}|merge-set`;
        if (mergeSet && !refusedLive.due(mergeSetKey)) {
          skip(refusedReason.get(mergeSetKey) ?? 'the merge set was not ready');
          continue;
        }
        const running = candidate.running;
        // PAN-7575: nothing can merge while checks run, and without a verdict there is nothing to queue. When they end it is asked.
        if (running?.head && !mergeSet && (deps.isUnjudged ?? defaultIsUnjudged)(candidate.url, running.head)) {
          head = running.head;
          skip(`nobody has judged this commit yet; ${running.reason}`);
          continue;
        }
        // PAN-7368: while checks run, the forge is asked again only once something happened on the PR (a review, a push).
        const seen = running && notApproved.get(candidateKey(candidate));
        if (running && seen?.settled && seen.state === running.state) {
          head = running.head;
          skip(seen.reason);
          continue;
        }
        // A feature read keeps the 60 s PR-facts cache; a strike is read on its own branch.
        const gateOptions = { ...(strike ? { preferBranch: candidate.branch } : {}), ...(mergeSet ? {} : { whileChecksRun: true }) };
        // PAN-7396: it reads once per change of the PR, so low-data mode lets it through.
        const gate = await withNetworkLane('pulse', () => mergeGate(issueId, gateOptions));
        head = gate.facts.headSha ?? undefined;
        const waiting = gate.waiting === true && gate.facts.checks !== 'none';
        if (running && !waiting && !gate.ready) {
          const pending = gate.reason ?? running.reason;
          const reason = gate.facts.approvedAtHead === false ? `no approval stands at the PR head; ${pending}` : pending;
          if (gate.facts.approvedAtHead === false || gate.facts.changesRequested) {
            const since = seen?.state === running.state ? seen.since : now();
            notApproved.set(candidateKey(candidate), { state: running.state, since, settled: now() - since >= FACTS_SETTLED_MS, reason });
          }
          skip(reason);
          continue;
        }
        notApproved.delete(candidateKey(candidate));
        if (!gate.ready && !waiting) {
          const reason = gate.reason ?? 'merge gate says not ready';
          if (mergeSet) {
            refusedLive.looked(mergeSetKey);
            refusedReason.set(mergeSetKey, reason);
          }
          let stale: string | null = null;
          // D8: the stale-approval re-review reads one GitHub PR; a merge set has several.
          if (isCurrent() && !strike && !mergeSet) {
            try {
              stale = await rereview(issueId, gate.facts);
            } catch (error) {
              stale = `stale-approval re-review failed: ${errorMessage(error)}`;
            }
          }
          skip(stale ? `${reason}; ${stale}` : reason);
          continue;
        }
        const latestOfPr = latestAutoMerge(issueId, gate.facts.url);
        if (latestOfPr && !latestAutoMergeAllowsSchedule(latestOfPr, gate.facts)) {
          skip(latestOfPr.status === 'cancelled' ? cancelledSkip(latestOfPr) : `auto-merge ${latestOfPr.status} for this PR head`);
          continue;
        }
        // PAN-7368: a merge that waited its 60 minutes at this head waits for green, or it would start over again and again.
        if (waiting && latestOfPr?.status === 'blocked' && latestOfPr.headSha === gate.facts.headSha
          && latestOfPr.failureReason?.includes(CHECKS_WAIT_OVER)
          && !approvedAfterScheduling(gate.facts.approvedAt, latestOfPr, now())) {
          skip(gate.reason ?? 'checks still run');
          continue;
        }
        if (!isCurrent()) return outcomes;
        const doorKey = `${candidateKey(candidate)}|door`;
        if (!refusedLive.due(doorKey, head)) {
          skip(refusedReason.get(doorKey) ?? 'the schedule door refused it');
          continue;
        }

        let refusedInInsert: PendingAutoMerge | null = null;
        const canSchedule: CanSchedule = (fresh) => {
          // An abandoned pass writes nothing, even mid-door.
          const allowed = isCurrent() && latestAutoMergeAllowsSchedule(fresh, gate.facts);
          if (!allowed) refusedInInsert = fresh;
          return allowed;
        };
        const result = await decisionAnswer({ kind: 'merge', subject: issueId.toUpperCase() }, () => (strike ? schedule(issueId, canSchedule, 'strike') : schedule(issueId, canSchedule)), (answer) => answer.status !== 200);
        if (!result) {
          skip('GitHub does not answer now'); // No refusal, so the next pass asks again.
          continue;
        }
        if (result.status !== 200) {
          refusedLive.looked(doorKey, head);
          refusedReason.set(doorKey, refusalReason(result));
          skip(refusalReason(result));
          continue;
        }
        if (refusedInInsert) {
          skip(`auto-merge became ${(refusedInInsert as PendingAutoMerge).status} during the pass`);
          continue;
        }
        outcomes.push({ projectKey: key, issueId, scheduled: true });
        log(`[auto-merge-scheduler] scheduled ${strike ? 'strike ' : ''}auto-merge for ${issueId}`);
      } catch (error) {
        log(`[auto-merge-scheduler] ${issueId} failed: ${errorMessage(error)}`);
        skip(errorMessage(error));
      }
    }
  }
  return outcomes;
}

/**
 * A pass that runs longer than this is abandoned: the tick logs it and releases
 * the single-flight slot, so a hung forge read cannot stop scheduling silently.
 * An abandoned pass that later resumes starts no forge read and writes no row:
 * its generation is no longer current.
 */
export const AUTO_MERGE_SCHEDULER_PASS_TIMEOUT_MS = 5 * 60_000;

let activePass: Promise<AutoMergeScheduleOutcome[]> | null = null;
/** The generation of the pass allowed to act; bumped when a pass is abandoned. */
let passGeneration = 0;
/** An abandoned pass was reported and no pass has completed since. */
let abandonedReported = false;

type SchedulerNotice = { readonly level: 'warn' | 'success'; readonly message: string };

/** One activity-feed row, so a stopped auto-merge is seen without opening the board. */
function defaultNotify({ level, message }: SchedulerNotice): void {
  emitActivityEntry({ id: 'auto-merge-pass-abandoned', source: 'dashboard', level, audience: 'feed', message, link: '/flywheel' });
}

/**
 * Single-flight: a tick that lands while the previous pass is still reading the
 * forge joins that pass instead of starting a second one.
 */
export function runAutoMergeSchedulerTick(
  deps: AutoMergeSchedulerDeps = {},
  timeoutMs = AUTO_MERGE_SCHEDULER_PASS_TIMEOUT_MS,
): Promise<AutoMergeScheduleOutcome[]> {
  if (activePass) return activePass;
  const log = deps.log ?? console.log;
  const generation = ++passGeneration;
  const isCurrent = () => generation === passGeneration;
  const notify = (notice: SchedulerNotice): void => {
    try {
      (deps.notify ?? defaultNotify)(notice);
    } catch (error) {
      log(`[auto-merge-scheduler] could not report "${notice.message}": ${errorMessage(error)}`);
    }
  };
  let unfinished: readonly string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<AutoMergeScheduleOutcome[]>((resolveTimeout) => {
    timer = setTimeout(() => {
      passGeneration += 1;
      log(`[auto-merge-scheduler] pass still running after ${timeoutMs}ms${unfinished[0] ? ` on ${unfinished[0]}` : ''}; abandoning it so the next tick can run`);
      resolveTimeout([]);
      // PAN-7164: the board shows the reason, and the activity feed says it once per streak.
      const reason = recordAbandonedPass(unfinished, timeoutMs, deps.now ? { now: deps.now } : {});
      if (!abandonedReported) notify({ level: 'warn', message: `Auto-merge is not running: ${reason}` });
      abandonedReported = true;
    }, timeoutMs);
    timer.unref?.();
  });
  const onProject = (keys: readonly string[]) => { if (isCurrent()) unfinished = keys; };
  const pass: Promise<AutoMergeScheduleOutcome[]> = Promise.race([scheduleReadyAutoMerges({ ...deps, isCurrent, onProject }), timedOut])
    .then((outcomes) => {
      // PAN-4772: only a pass that ran to completion replaces the visible skips.
      if (isCurrent()) {
        recordSchedulerOutcomes(outcomes, { log, ...(deps.now ? { now: deps.now } : {}) });
        if (abandonedReported) notify({ level: 'success', message: 'Auto-merge passes complete again' });
        abandonedReported = false;
      }
      return outcomes;
    })
    .finally(() => {
      clearTimeout(timer);
      if (activePass === pass) activePass = null;
    });
  activePass = pass;
  return pass;
}
