/**
 * PAN-7580: why a merge was refused, and what has to happen next. Pure.
 *
 * A refusal is journaled as `merge.failed`, or as `merge.retrying` when its
 * reason passes by itself and the merge is tried again. It is open until a later
 * entry shows that something moved on: a merge, a new review or a new
 * verification. A new attempt ends a failure, but not a wait: it is part of it.
 * While a refusal is open, one of three things holds:
 *
 * - GitHub does not let Overdeck write a new version of a workflow file. The
 *   issue's agent is asked once per head to merge the target branch.
 * - The workspace is not at the head that was reviewed (PAN-8279). The agent is
 *   asked once per head to get its commits reviewed, or to catch up.
 * - The reason passes by itself. The merge is tried again, and a person hears of
 *   it after `PASSING_REASON_LIMIT_MS`.
 * - Anything else needs a person.
 *
 * Only journal entries decide whether a person is asked, never the clock: the
 * derived state is cached, and would miss the moment. `merge-refusal-repair.ts`
 * writes the entry that says so.
 */
import { isConnectionFailure } from '../network/failure.js';
import type { PipelineJournalEntry } from './pipeline-journal.js';

/** How long a reason that passes by itself is tried again before a person hears of it. */
export const PASSING_REASON_LIMIT_MS = 45 * 60_000;

/** A reason that passes by itself. `checks`: they still run or have not started; the queue waits for them itself. */
export type PassingReason = 'no-answer' | 'rate-limit' | 'not-yet' | 'checks';

/** Whose right to change workflow files was missing: the GitHub App's, or that of the `gh` login. */
export type WorkflowFileRefusedTo = 'app' | 'gh';

const WORKFLOW_FILE_REFUSAL = /refusing to allow an? (.{1,40}?) to create or update workflow/i;

/** GitHub refused to write a workflow file; null for every other answer. */
export function workflowFileRefusal(message: string): WorkflowFileRefusedTo | null {
  const who = WORKFLOW_FILE_REFUSAL.exec(message)?.[1];
  if (who === undefined) return null;
  return /^GitHub App$/i.test(who) ? 'app' : 'gh';
}

/** The workflow files an answer or a check names, without their folder. */
export function workflowFilesIn(message: string): string[] {
  return [...new Set([...message.matchAll(/\.github\/workflows\/([\w.-]+\.ya?ml)/g)].map((match) => match[1]!))];
}

/** PAN-8279: the merge door's own words for a workspace that is not at the reviewed head (`merge-target.ts`, `merge-strike.ts`). */
const UNREVIEWED_WORKSPACE = /(?:workspace|worktree) HEAD [0-9a-f]{7,64} is not (?:the PR head|the approved head|its reviewed head|[0-9a-f]{12}, the commit this merge lands)/;

/** The merge was refused because the workspace is ahead of or behind the head that was reviewed. */
export function unreviewedWorkspaceRefusal(message: string): boolean {
  return UNREVIEWED_WORKSPACE.test(message);
}

const NOT_YET = /Timed out waiting for GitHub PR|Base branch was modified|what changed is not known yet/i;
const RATE_LIMIT = /rate limit|abuse detection|\bHTTP 429\b|(?:failed: |status code: )429\b|\bquota\b.*\bpause/i;
/**
 * A server that failed, a request that ran out of time, and Overdeck's own words for one that it did not send
 * (`NetworkPausedError`). Not every "timed out": a local check that did is no missing answer.
 */
const NO_ANSWER = /(?:failed: |HTTP |status code: )5\d\d\b|\bE(?:CONNRESET|CONNREFUSED|TIMEDOUT|NOTFOUND|AI_AGAIN)\b|GitHub API .{1,200}? timed out|something went wrong while executing your query|is not reachable; not asked|\bnot asked: /i;

/** How a failure after the merge begins: nothing about it may lead to another try. */
export const MERGED_BUT = 'The pull request is merged, but the work after it failed';

/** The group of a reason that passes by itself, or null. What GitHub refuses on purpose is never one. */
export function passingReason(message: string): Exclude<PassingReason, 'checks'> | null {
  if (workflowFileRefusal(message) || message.startsWith(MERGED_BUT)) return null;
  if (NOT_YET.test(message)) return 'not-yet';
  if (RATE_LIMIT.test(message)) return 'rate-limit';
  return NO_ANSWER.test(message) || isConnectionFailure({ message }) ? 'no-answer' : null;
}

/** What the merge door tells whoever asked for the merge: the agent takes care of it next. */
export function workflowRefusalNote(prNumber: number | null, files: readonly string[]): string {
  return `GitHub does not let Overdeck merge ${prNumber === null ? 'the pull request' : `PR #${prNumber}`}, because main and the pull request both changed `
    + `${files.join(', ') || 'a workflow file'}. The agent of the issue is asked to merge main into the branch; the new version then goes through review and checks.`;
}

/** The first characters of a head, as the journal and the messages name it. */
export const shortHead = (head: string | null | undefined): string | null => (head ? head.slice(0, 8).toLowerCase() : null);

/** What a refusal journals beside its reason. */
export function refusalData(reason: string, facts: { head?: string | null; prUrl?: string | null }, workflow?: { refusedTo: WorkflowFileRefusedTo; files: readonly string[] }): Record<string, unknown> {
  const refusedTo = workflow?.refusedTo ?? workflowFileRefusal(reason);
  const head = shortHead(facts.head);
  return {
    reason,
    ...(head ? { head } : {}),
    ...(facts.prUrl ? { prUrl: facts.prUrl } : {}),
    ...(refusedTo ? { refusal: 'workflow-files', refusedTo, files: workflow?.files ?? workflowFilesIn(reason) }
      : unreviewedWorkspaceRefusal(reason) ? { refusal: 'unreviewed-workspace' } : {}),
  };
}

/**
 * A failed merge that an agent or a later try takes care of. Nobody is notified of it: when that does not help,
 * `merge.refusal-escalated` follows.
 */
export function handledWithoutPerson(type: string, data: Readonly<Record<string, unknown>> | null | undefined): boolean {
  return type === 'merge.failed' && (data?.['refusal'] === 'workflow-files' || data?.['refusal'] === 'unreviewed-workspace' || Boolean(data?.['passing']));
}

/** Entries after which a refusal says nothing about the pull request any more. */
const CLOSES_REFUSAL: ReadonlySet<string> = new Set(['merge.completed', 'review.requested', 'verification.started', 'review.verdict']);
/** Every entry that opens a refusal, moves it on or ends it: the derived state is worked out again after each. */
export const REFUSAL_ENTRY_TYPES: ReadonlySet<string> = new Set([
  ...CLOSES_REFUSAL, 'merge.attempted', 'merge.failed', 'merge.retrying', 'merge.repair-requested', 'merge.refusal-escalated',
  // An open question of the agent stands for the refusal.
  'operator.decision-requested', 'operator.decision-answered', 'operator.decision-withdrawn',
]);

export interface MergeRefusal {
  readonly at: string;
  readonly reason: string;
  /** The first 8 characters of the head that was refused; null in entries from before PAN-7580. */
  readonly head: string | null;
  readonly prUrl: string | null;
  readonly workflowFiles: { readonly refusedTo: WorkflowFileRefusedTo; readonly files: readonly string[] } | null;
  /** PAN-8279: the workspace was not at the reviewed head. The agent is asked about it first. */
  readonly unreviewedWorkspace: boolean;
  readonly passing: { readonly reason: PassingReason; readonly since: string } | null;
  /** The merge gate had proven the approval of this head: only then does a merge begin. A dropped queue entry may lack it. */
  readonly approved: boolean;
  /** The row of an automatic merge was blocked: the scheduler arms it again once the gate passes. */
  readonly rearmed: boolean;
  /** Where a merge that is tried again got stuck: before it began, or at GitHub. Null when nobody tries it again. */
  readonly retried: 'gate' | 'merge' | null;
  /** When the agent was asked about this refusal. */
  readonly askedAt: string | null;
  /** Why a person has to act although an agent or a new try should have settled it. */
  readonly escalated: string | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** The refusal that nothing has settled yet, or null. `entries` are oldest first. */
export function openMergeRefusal(entries: readonly PipelineJournalEntry[]): MergeRefusal | null {
  let askedAt: string | null = null;
  let escalated: string | null = null;
  let attempted = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const { type, at, data, source } = entries[index]!;
    if (CLOSES_REFUSAL.has(type)) return null;
    if (type === 'merge.attempted') attempted = true;
    else if (type === 'merge.repair-requested') askedAt ??= at;
    else if (type === 'merge.refusal-escalated') escalated ??= text(data?.['reason']) ?? 'not settled';
    if (type !== 'merge.failed' && type !== 'merge.retrying') continue;
    if ((attempted && type === 'merge.failed') || data?.['settled'] === true) return null;
    const reason = text(data?.['reason']) ?? 'no reason was recorded';
    const refusedTo = workflowFileRefusal(reason) ?? (data?.['refusal'] === 'workflow-files' ? (data['refusedTo'] === 'gh' ? 'gh' : 'app') : null);
    const passing = text(data?.['passing']) as PassingReason | null;
    return {
      at,
      reason,
      head: text(data?.['head']),
      prUrl: text(data?.['prUrl']),
      workflowFiles: refusedTo ? { refusedTo, files: Array.isArray(data?.['files']) ? data['files'].filter((file) => typeof file === 'string') : workflowFilesIn(reason) } : null,
      unreviewedWorkspace: unreviewedWorkspaceRefusal(reason),
      passing: passing ? { reason: passing, since: text(data?.['since']) ?? at } : null,
      rearmed: data?.['rearmed'] === true,
      approved: source !== 'merge-queue' || passing !== null,
      retried: type === 'merge.retrying' ? (data?.['where'] === 'gate' ? 'gate' : 'merge') : null,
      askedAt,
      escalated,
    };
  }
  return null;
}

/** Whether a person has to act on it now. The caller knows whether the pull request still waits for a merge. */
export function refusalNeedsPerson(refusal: MergeRefusal): boolean {
  return refusal.escalated !== null || (refusal.workflowFiles === null && !refusal.unreviewedWorkspace && refusal.passing === null && !refusal.rearmed);
}

/**
 * Since when the merge waits for this reason at this head, or null when it does not yet. The caller journals
 * `merge.retrying` only then, so one wait has one entry, however often the merge is tried.
 */
export function waitingSince(entries: readonly PipelineJournalEntry[], reason: PassingReason, head: string | null): string | null {
  const open = openMergeRefusal(entries);
  // A gate without an answer does not know the head. That is no other head, or an unstable link would start the time again.
  const sameHead = !open?.head || !head || open.head === head;
  return open?.passing?.reason === reason && sameHead ? open.passing.since : null;
}

const PASSED_NOT: Record<PassingReason, string> = {
  'no-answer': 'GitHub has not answered for 45 minutes. Check the connection of this machine',
  'rate-limit': 'GitHub has taken no more requests for 45 minutes. Wait until its limit ends',
  'not-yet': 'GitHub has not said for 45 minutes whether it can be merged. Look at the pull request on GitHub',
  checks: 'its checks did not finish in time. Look at them on GitHub',
};

/** What a person reads: first what to do and where, then names of permissions. */
export function mergeRefusalText(refusal: MergeRefusal, prNumber: number | null): string {
  const start = `${prNumber === null ? 'The pull request' : `PR #${prNumber}`} is approved, but`;
  if (refusal.workflowFiles) {
    const { refusedTo, files } = refusal.workflowFiles;
    const next = refusedTo === 'app'
      ? 'open the settings of your GitHub App and set the permission Workflows to write'
      : 'run `gh auth refresh -s workflow` in a terminal';
    return `${start} GitHub does not let Overdeck merge it, because main and this pull request both changed ${files.join(', ') || 'a workflow file'}. `
      + `Open the pull request on GitHub and press Merge there. To let Overdeck do it next time, ${next}.`;
  }
  if (refusal.passing) return `${start} ${PASSED_NOT[refusal.passing.reason]}, then press Merge on the issue page.`;
  return `${start} could not be merged. Solve what is named here, then press Merge on the issue page: ${refusal.reason}`;
}
