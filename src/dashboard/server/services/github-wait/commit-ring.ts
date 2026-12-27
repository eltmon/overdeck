/**
 * PAN-6698 WI-6, D-16: CI state per commit, for the newest commits of a branch.
 *
 * The read model's `ciByProjectKey` keeps the CI head only, and drops a suite
 * of any other commit, so waiting on one commit of a busy `main` needs its own
 * record. Webhooks write here from the raw payload, before those filters, and
 * the CI reader (`ci-reader.ts`) writes what it reads from GitHub. In memory
 * only: after a restart the ring is empty, and an empty ring is "not known
 * yet", never success.
 *
 * A push to `main` starts several Actions suites (the CI workflow, a guard that
 * finishes in seconds, releases, pages), and a bookkeeping push starts no CI
 * run at all (PAN-4618). A `check_suite` payload names no workflow, so a suite
 * counts as CI only once a runs read has tied its id to the CI workflow file.
 */
import { isCiWorkflow, workflowRunsState } from '../../../../lib/ci/checks-rule.js';
import { emitRepoChange } from './changes.js';

/** Commits kept per branch, counted apart for commits with and without a CI suite: most `main` commits are bookkeeping. */
export const COMMIT_RING_SIZE = 20;

export interface CommitSuiteInput {
  /** The check suite id: a webhook suite and a run of the runs API meet on it. */
  id: string;
  name?: string;
  /** `.github/workflows/<file>`; only the runs API knows it. */
  workflowPath?: string;
  status: string;
  conclusion: string | null;
  htmlUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CommitSuite {
  id: string;
  name: string;
  workflowPath: string | null;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  updatedAt: string;
  /** When this process recorded the current status (ms). */
  recordedAt: number;
}

export interface CommitRecord {
  sha: string;
  /** When the commit's first suite was created (ms): the order commits are kept in. */
  firstSeenAt: number;
  suites: Map<string, CommitSuite>;
  /** When a runs read last listed this commit's suites (ms); null when none did. */
  checkedAt: number | null;
  /** PAN-7576: its push came in as an event, so every suite of it does too. */
  pushed?: true;
}

export interface BranchRecord {
  commits: Map<string, CommitRecord>;
  /** Whether the repository has the CI workflow; null until a read answered. */
  hasCiWorkflow: boolean | null;
  /** When a runs read last listed the branch's newest commits (ms). */
  checkedAt: number | null;
  version: number;
}

export type CommitRing = Map<string, BranchRecord>;

/** What waits and the Flywheel read, and what webhooks and the readers write. */
export const liveRing: CommitRing = new Map();

function branchKey(repository: string, branch: string): string {
  return `${repository.toLowerCase()}@${branch}`;
}

export function readBranchRecord(repository: string, branch: string): BranchRecord | undefined {
  return liveRing.get(branchKey(repository, branch));
}

function branchRecord(repository: string, branch: string): BranchRecord {
  const key = branchKey(repository, branch);
  let record = liveRing.get(key);
  if (!record) {
    record = { commits: new Map(), hasCiWorkflow: null, checkedAt: null, version: 0 };
    liveRing.set(key, record);
  }
  return record;
}

export function isCiSuite(suite: Pick<CommitSuite, 'workflowPath'>): boolean {
  return suite.workflowPath !== null && isCiWorkflow(suite.workflowPath);
}

/** The commit's suites that decide CI: the CI workflow's, or every suite in a repository without that workflow. */
export function ciSuitesOf(branch: Pick<BranchRecord, 'hasCiWorkflow'>, commit: CommitRecord): CommitSuite[] {
  const suites = [...commit.suites.values()];
  return branch.hasCiWorkflow === false ? suites : suites.filter(isCiSuite);
}

function parseMs(iso: string | undefined): number | null {
  const ms = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function trim(record: BranchRecord): void {
  const newestFirst = [...record.commits.values()].sort((a, b) => b.firstSeenAt - a.firstSeenAt);
  const kept = { ci: 0, other: 0 };
  for (const commit of newestFirst) {
    const kind = ciSuitesOf(record, commit).length > 0 ? 'ci' : 'other';
    kept[kind] += 1;
    if (kept[kind] > COMMIT_RING_SIZE) record.commits.delete(commit.sha);
  }
}

/**
 * Record one suite's state on its own commit and wake the repository's waits.
 * An older observation never replaces a newer one, and at the same timestamp a
 * completed suite is not reopened, because GitHub does not order deliveries.
 */
export function recordCommitSuite(repository: string, branch: string, sha: string, input: CommitSuiteInput, now: number = Date.now()): void {
  const record = branchRecord(repository, branch);
  const createdAt = parseMs(input.createdAt) ?? parseMs(input.updatedAt) ?? now;
  let commit = record.commits.get(sha);
  if (!commit) {
    commit = { sha, firstSeenAt: createdAt, suites: new Map(), checkedAt: null };
    record.commits.set(sha, commit);
  } else if (createdAt < commit.firstSeenAt) {
    commit.firstSeenAt = createdAt;
  }

  const existing = commit.suites.get(input.id);
  const updatedAt = parseMs(input.updatedAt) ?? now;
  const existingAt = existing ? Date.parse(existing.updatedAt) : Number.NEGATIVE_INFINITY;
  const stale = existing !== undefined
    && (updatedAt < existingAt || (updatedAt === existingAt && existing.status === 'completed' && input.status !== 'completed'));
  const base = stale ? existing : { status: input.status, conclusion: input.conclusion, updatedAt: new Date(updatedAt).toISOString() };
  const next: CommitSuite = {
    id: input.id,
    name: input.name ?? existing?.name ?? 'GitHub Actions',
    workflowPath: input.workflowPath ?? existing?.workflowPath ?? null,
    status: base.status,
    conclusion: base.conclusion,
    htmlUrl: input.htmlUrl ?? existing?.htmlUrl ?? null,
    updatedAt: base.updatedAt,
    recordedAt: existing && existing.status === base.status && existing.conclusion === base.conclusion ? existing.recordedAt : now,
  };
  const differs = !existing || existing.status !== next.status || existing.conclusion !== next.conclusion
    || existing.workflowPath !== next.workflowPath || existing.name !== next.name;
  commit.suites.set(input.id, next);
  if (!differs) return;
  record.version += 1;
  trim(record);
  emitRepoChange(repository);
}

/** The commit's record; a commit seen for the first time (a wait names it before its CI starts) begins now. */
export function commitRecord(repository: string, branch: string, sha: string, now: number = Date.now()): CommitRecord {
  const record = branchRecord(repository, branch);
  let commit = record.commits.get(sha);
  if (!commit) {
    commit = { sha, firstSeenAt: now, suites: new Map(), checkedAt: null };
    record.commits.set(sha, commit);
    trim(record);
  }
  return commit;
}

/** A runs read answered: it listed the branch's newest commits, or (with `sha`) every suite of one commit. */
export function recordCiCheck(
  repository: string,
  branch: string,
  check: { hasCiWorkflow?: boolean; sha?: string; at: number },
): void {
  const record = branchRecord(repository, branch);
  if (check.hasCiWorkflow !== undefined) record.hasCiWorkflow = check.hasCiWorkflow;
  if (check.sha === undefined) {
    record.checkedAt = check.at;
  } else {
    const commit = record.commits.get(check.sha);
    if (commit) commit.checkedAt = check.at;
  }
  record.version += 1;
  emitRepoChange(repository);
}

/** The newest commit CI was started for: never a bookkeeping commit, which starts no CI run. */
export function ciHeadOf(record: BranchRecord | undefined): CommitRecord | null {
  if (!record) return null;
  let head: CommitRecord | null = null;
  for (const commit of record.commits.values()) {
    if (ciSuitesOf(record, commit).length === 0) continue;
    if (!head || commit.firstSeenAt > head.firstSeenAt) head = commit;
  }
  return head;
}

/**
 * The CI head, when the ring knows which workflow this suite belongs to. Null: ask GitHub (PAN-7561). Before the first read of
 * the runs the ring does not know the commits from before the start, and the late end of an older run would pass for the head.
 */
export function ciHeadSaidByEvents(repository: string, branch: string, sha: string, suiteId: string): string | null {
  const record = readBranchRecord(repository, branch);
  // Without the CI workflow the head is the newest commit, which the ring does not claim to know.
  if (!record || record.checkedAt === null || record.hasCiWorkflow === false || !record.commits.get(sha)?.suites.get(suiteId)?.workflowPath) return null;
  const head = ciHeadOf(record);
  if (!head) return null;
  // A newer commit may have CI too, as long as the workflow of one of its suites is not known.
  const isHidden = [...record.commits.values()].some((commit) => commit.firstSeenAt > head.firstSeenAt && [...commit.suites.values()].some((suite) => suite.workflowPath === null));
  return isHidden ? null : head.sha;
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'cancelled']);

/**
 * Whether what events said about a commit is what the pulse says about it, so that its runs need no read (PAN-7561).
 * The pulse also counts the checks of other apps: then the two may differ, and one read settles it.
 */
export function eventsAgree(repository: string, branch: string, sha: string, rollup: 'success' | 'failure' | 'pending' | 'none' | undefined): boolean {
  const suites = [...readBranchRecord(repository, branch)?.commits.get(sha)?.suites.values() ?? []];
  if (suites.length === 0 || suites.some((suite) => suite.workflowPath === null)) return false;
  const running = suites.some((suite) => suite.status !== 'completed');
  const failed = suites.some((suite) => FAILED.has(suite.conclusion ?? ''));
  if (rollup === 'pending') return running;
  // GitHub says `pending` as long as anything runs, so after a final answer nothing may run here either.
  return !running && (rollup === 'success' ? !failed : rollup === 'failure' && failed);
}

/** The push of this commit came in as an event. */
export function notePushedCommit(repository: string, branch: string, sha: string): void {
  commitRecord(repository, branch, sha).pushed = true;
}

/** There was no network, so events of these commits may be missing. */
export function doubtPushedCommits(): void {
  for (const record of liveRing.values()) for (const commit of record.commits.values()) delete commit.pushed;
}

/**
 * PAN-7576: every suite of the newest commit of the branch, from events alone, or null when GitHub has to be asked: its
 * push or a workflow name was missed, no CI ran for it, the pulse says something else about it, or another commit is as
 * new or newer. An event can still be missing here, so the answer is shown and confirmed later.
 */
export function pushedSuites(repository: string, branch: string, sha: string, rollup: 'success' | 'failure' | 'pending' | 'none'): CommitSuite[] | null {
  const record = readBranchRecord(repository, branch);
  const commit = record?.commits.get(sha);
  if (!record || !commit?.pushed || !eventsAgree(repository, branch, sha, rollup)) return null;
  // The pulse can be behind the events: then this commit is not the newest one.
  if ([...record.commits.values()].some((other) => other !== commit && other.suites.size > 0 && other.firstSeenAt >= commit.firstSeenAt)) return null;
  const suites = [...commit.suites.values()];
  return suites.some(isCiSuite) ? suites : null;
}

export interface CiVerdict {
  sha: string;
  conclusion: string;
  url: string | null;
  at: string;
}

/**
 * The branch's CI verdict: the newest commit whose CI concluded `success` or
 * `failure` (PAN-6765). A queued, running or cancelled run is no verdict.
 */
export function ciVerdictOf(record: BranchRecord | undefined): CiVerdict | null {
  if (!record) return null;
  const newestFirst = [...record.commits.values()].sort((a, b) => b.firstSeenAt - a.firstSeenAt);
  for (const commit of newestFirst) {
    const suites = ciSuitesOf(record, commit);
    if (suites.length === 0 || suites.some((suite) => suite.status !== 'completed')) continue;
    const decisive = suites.find((suite) => suite.conclusion === 'failure') ?? suites.find((suite) => suite.conclusion === 'success');
    if (decisive) return { sha: commit.sha, conclusion: decisive.conclusion!, url: decisive.htmlUrl, at: decisive.updatedAt };
  }
  return null;
}

/**
 * PAN-7036: the commits whose CI passed, newest first, by the rule the CI waits
 * use. A run whose jobs were all skipped verified nothing, so one suite must
 * have concluded `success`.
 */
export function greenCommitsOf(record: BranchRecord | undefined): string[] {
  if (record?.hasCiWorkflow !== true) return [];
  return [...record.commits.values()]
    .sort((a, b) => b.firstSeenAt - a.firstSeenAt)
    .filter((commit) => {
      const suites = ciSuitesOf(record, commit);
      return suites.some((suite) => suite.conclusion === 'success')
        && workflowRunsState(suites.map((suite) => ({
          id: Number(suite.id), workflow: suite.workflowPath ?? `suite:${suite.id}`, status: suite.status, conclusion: suite.conclusion,
        }))) === 'green';
    })
    .map((commit) => commit.sha);
}

/** Tests only. */
export function resetCommitRingForTests(): void {
  liveRing.clear();
}
