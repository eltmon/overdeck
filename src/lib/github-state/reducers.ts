/**
 * PAN-6698 WI-13: webhook payloads to store writes, without a GitHub read.
 * Each event's payload already carries the new state. Pure apart from the
 * writes on `sink`.
 */
import { parseUatVerdict } from '../cloister/uat-verdict-marker.js';
import { parseVerdictMarker, parseVerdictMarkerWithSha } from '../cloister/verdict-marker.js';
import { noteIssueEvent, type EventIssue } from './issue-events.js';
import { notePrEvent } from './pr-events.js';
import { checkRunFromRest, factsFromRest, type RestCheckRun, type RestPullRequest } from './types.js';
import type { GitHubStateStore } from './store.js';

/** One GitHub Actions suite, as `recordCommitSuite` takes it. */
export interface SuiteFacts {
  id: string;
  name?: string;
  workflowPath?: string;
  status: string;
  conclusion: string | null;
  htmlUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface GitHubStateSink {
  store: GitHubStateStore;
  /** The branch whose CI is tracked, or null for a repository without one. */
  ciBranch: (repository: string) => string | null;
  recordSuite: (repository: string, branch: string, sha: string, suite: SuiteFacts) => void;
  /** A commit was pushed to the CI branch; its CI may not have started. */
  recordPush: (repository: string, branch: string, sha: string) => void;
  /** GitHub is computing `mergeable`, or it may have changed. */
  wantMergeable: (repository: string, number: number) => void;
  /** The review decision may have changed. Only the pulse can say what it is. `mergeWaits`: somebody who may approve approved the head commit. */
  wantReviews: (repository: string, mergeWaits?: boolean) => void;
  /** Whether the login is the bot of Overdeck's own GitHub App. */
  isOwnBot: (login: string) => boolean;
  /** An issue changed at this time (GitHub's `updatedAt`). */
  issuesChanged: (repository: string, updatedAt: string) => void;
}

interface SuitePayload {
  id?: number;
  head_branch?: string | null;
  head_sha?: string;
  created_at?: string;
  updated_at?: string;
  status?: string;
  conclusion?: string | null;
  app?: { slug?: string };
}

/** The payload fields the reducers read, over every event type. */
export interface GitHubStatePayload {
  action?: string;
  repository?: { full_name?: string };
  pull_request?: RestPullRequest;
  check_run?: RestCheckRun & { head_sha?: string; app?: { slug?: string }; check_suite?: SuitePayload };
  check_suite?: SuitePayload;
  workflow_run?: SuitePayload & { name?: string; path?: string; event?: string; check_suite_id?: number; html_url?: string };
  /** `issues` and `issue_comment` events. */
  issue?: { number?: number; updated_at?: string; pull_request?: unknown; [field: string]: unknown };
  /** `issue_comment` and `pull_request_review` events, and what an `edited` one changed. */
  comment?: { body?: string | null; author_association?: string; user?: { login?: string; type?: string } | null };
  review?: { state?: string; body?: string | null; commit_id?: string | null; author_association?: string; user?: { login?: string; type?: string } | null };
  changes?: { body?: { from?: string }; base?: unknown };
  /** `status` event. */
  sha?: string;
  state?: string;
  context?: string;
  target_url?: string | null;
  updated_at?: string;
  /** `push` event. */
  ref?: string;
  after?: string;
  deleted?: boolean;
}

/** Of an `issue_comment` event, `deleted` is about the comment. */
export const isIssueGone = (event: string, action: string | undefined): boolean => event === 'issues' && (action === 'deleted' || action === 'transferred');

/** After these a `mergeable: null` means GitHub is computing it; on any other action it says nothing. */
const MERGEABILITY_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'edited', 'ready_for_review']);
const PR_EVENTS = new Set(['pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread', 'issue_comment']);
const REVIEW_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

function times(suite: SuitePayload): Pick<SuiteFacts, 'createdAt' | 'updatedAt'> {
  return { ...(suite.created_at ? { createdAt: suite.created_at } : {}), ...(suite.updated_at ? { updatedAt: suite.updated_at } : {}) };
}

const carriesVerdict = (...bodies: Array<string | null | undefined>): boolean =>
  bodies.some((body) => parseVerdictMarker(body) !== null || parseUatVerdict(body) !== null);

/** PAN-7575: which change of a pull request this event explains, and whether another verdict may stand on it now. */
function noteWhatChanged(event: string, repository: string, payload: GitHubStatePayload, sink: GitHubStateSink, now: number): void {
  const { action, pull_request: pr, issue, comment, review, changes } = payload;
  const [number, updatedAt] = event === 'issue_comment' ? [issue?.pull_request === undefined ? undefined : issue.number, issue?.updated_at] : [pr?.number, pr?.updated_at];
  if (number === undefined || !updatedAt) return;
  const isNew = event === 'pull_request' && (action === 'opened' || action === 'synchronize');
  const touchesVerdict = event === 'pull_request' ? action === 'reopened' || changes?.base !== undefined
    : event === 'pull_request_review' ? action !== 'submitted' || review?.state?.toLowerCase() !== 'commented' || carriesVerdict(review.body)
      : event === 'issue_comment' && carriesVerdict(comment?.body, changes?.body?.from);
  const approves = approvedCommit(event, payload, sink);
  notePrEvent(repository, number, { updatedAt, touchesVerdict, ...(isNew ? { newHead: pr?.head?.sha } : {}), ...(approves ? { approves } : {}), ...(takesApprovalBack(event, payload, sink) ? { takesBack: true } : {}) }, now);
}

const MAY_APPROVE = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * PAN-7668: an approval that a merge may wait for. It proves nothing and only makes Overdeck ask GitHub at once: anybody
 * can approve in a public repository, so one by a stranger does not even do that. GitHub calls an App a contributor, as
 * everybody who had a pull request merged, so Overdeck's own is known by its name, which nobody else can have.
 */
function approvesHead({ action, review, pull_request: pr }: GitHubStatePayload, sink: GitHubStateSink): boolean {
  if (action !== 'submitted' || review?.state?.toLowerCase() !== 'approved' || pr?.state !== 'open') return false;
  if (!review.commit_id || review.commit_id !== pr.head?.sha) return false;
  return mayApprove(review, sink);
}

function mayApprove({ user, author_association: association }: { user?: { login?: string; type?: string } | null; author_association?: string }, sink: GitHubStateSink): boolean {
  return user?.type === 'Bot' ? user.login !== undefined && sink.isOwnBot(user.login) : MAY_APPROVE.has(association ?? '');
}

/**
 * The commit that this event approves, by somebody who may (PAN-7499). GitHub lets nobody approve a pull request of their
 * own account, so with one account Overdeck's verdict is a comment that names the commit.
 */
function approvedCommit(event: string, payload: GitHubStatePayload, sink: GitHubStateSink): string | null {
  if (event === 'pull_request_review' && approvesHead(payload, sink)) return payload.review!.commit_id!;
  const said = event === 'issue_comment' ? payload.comment : event === 'pull_request_review' ? payload.review : undefined;
  if (!said || (payload.action !== 'created' && payload.action !== 'submitted') || !mayApprove(said, sink)) return null;
  const marker = parseVerdictMarkerWithSha(said.body);
  return marker?.verdict === 'APPROVED' ? marker.sha : null;
}

/** Only who may write can dismiss a review. A stranger's "changes requested" takes nothing back, as his approval gives nothing. */
function takesApprovalBack(event: string, payload: GitHubStatePayload, sink: GitHubStateSink): boolean {
  if (event === 'pull_request_review' && payload.action === 'dismissed') return true;
  const said = event === 'issue_comment' ? payload.comment : event === 'pull_request_review' ? payload.review : undefined;
  if (!said || (payload.action !== 'created' && payload.action !== 'submitted') || !mayApprove(said, sink)) return false;
  const marker = parseVerdictMarkerWithSha(said.body);
  return (event === 'pull_request_review' && payload.review?.state?.toLowerCase() === 'changes_requested') || (marker !== null && marker.verdict !== 'APPROVED');
}

function reducePullRequest(repository: string, payload: GitHubStatePayload, sink: GitHubStateSink, now: number): void {
  const pr = payload.pull_request;
  if (!pr) return;
  const action = payload.action ?? '';
  const computing = pr.mergeable == null && MERGEABILITY_ACTIONS.has(action);
  const record = sink.store.applyPr(repository, {
    ...factsFromRest(pr),
    ...(pr.mergeable != null || computing ? { mergeable: pr.mergeable ?? null } : {}),
  }, now);
  if (!record) return;
  // Every check of a commit pushed while this process listens reaches it as a webhook.
  if (action === 'synchronize' && record.headSha) sink.store.markChecksComplete(repository, record.headSha);
  if (record.state === 'open') {
    if (computing) sink.wantMergeable(repository, pr.number);
    if (REVIEW_ACTIONS.has(action)) sink.wantReviews(repository);
  } else if (record.state === 'merged' && action === 'closed') {
    for (const number of sink.store.clearMergeableOn(repository, record.baseBranch, now)) sink.wantMergeable(repository, number);
  }
}

export function reduceGitHubWebhook(event: string, payload: GitHubStatePayload, sink: GitHubStateSink, now: number = Date.now()): void {
  const repository = payload.repository?.full_name;
  if (!repository) return;
  const ciBranch = sink.ciBranch(repository);
  // Before the change is announced: whoever hears of it asks what the event said.
  if (PR_EVENTS.has(event)) noteWhatChanged(event, repository, payload, sink, now);
  switch (event) {
    case 'pull_request':
      reducePullRequest(repository, payload, sink, now);
      return;

    case 'pull_request_review':
      // One approval may not satisfy the required count, so the payload never sets the review state (D-3).
      sink.wantReviews(repository, approvesHead(payload, sink));
      return;

    case 'check_run': {
      const run = payload.check_run;
      if (!run?.head_sha) return;
      const suite = run.check_suite;
      if (ciBranch !== null && suite?.head_branch === ciBranch) {
        // GitHub sends no check_suite event when a suite starts; an unfinished run says it is running.
        if (run.app?.slug === 'github-actions' && run.status !== 'completed' && suite.id != null) {
          sink.recordSuite(repository, ciBranch, run.head_sha, {
            id: String(suite.id), status: 'in_progress', conclusion: null,
            ...times({ created_at: suite.created_at, updated_at: run.started_at ?? undefined }),
          });
        }
        return;
      }
      const record = checkRunFromRest(run);
      if (record) sink.store.applyCheckRun(repository, run.head_sha, record, now);
      return;
    }

    case 'check_suite': {
      const suite = payload.check_suite;
      if (suite?.app?.slug !== 'github-actions' || suite.id == null || !suite.head_sha) return;
      if (ciBranch === null || suite.head_branch !== ciBranch) return;
      sink.recordSuite(repository, ciBranch, suite.head_sha, {
        id: String(suite.id), status: suite.status ?? 'queued', conclusion: suite.conclusion ?? null, ...times(suite),
      });
      return;
    }

    case 'workflow_run': {
      const run = payload.workflow_run;
      // A fork's PR from its own `main` also names this branch; only a push run is the branch's CI.
      if (!run || run.event !== 'push' || run.check_suite_id == null || !run.head_sha) return;
      if (ciBranch === null || run.head_branch !== ciBranch) return;
      sink.recordSuite(repository, ciBranch, run.head_sha, {
        id: String(run.check_suite_id), status: run.status ?? 'queued', conclusion: run.conclusion ?? null, ...times(run),
        ...(run.name ? { name: run.name } : {}),
        ...(run.path ? { workflowPath: run.path.replace(/@.*$/, '') } : {}),
        ...(run.html_url ? { htmlUrl: run.html_url } : {}),
      });
      return;
    }

    case 'issues':
    case 'issue_comment':
      // A comment on a pull request comes as an issue comment too.
      if (payload.issue?.updated_at && payload.issue.pull_request === undefined) {
        // Before the change is announced: whoever hears of it asks what the event said (PAN-7574).
        if (payload.issue.number !== undefined) noteIssueEvent(repository, payload.issue as unknown as EventIssue, isIssueGone(event, payload.action), now);
        sink.issuesChanged(repository, payload.issue.updated_at);
      }
      return;

    case 'push':
      if (ciBranch !== null && payload.ref === `refs/heads/${ciBranch}` && payload.after && payload.deleted !== true) {
        sink.recordPush(repository, ciBranch, payload.after);
      }
      return;

    case 'status':
      if (!payload.sha || !payload.context || !payload.state) return;
      sink.store.applyStatus(repository, payload.sha, {
        context: payload.context, state: payload.state, targetUrl: payload.target_url ?? null, at: Date.parse(payload.updated_at ?? '') || now,
      }, now);
  }
}
