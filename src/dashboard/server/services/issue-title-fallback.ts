/**
 * Fallback resolution for issues that have aged out of the tracker sync
 * window.
 *
 * The resource tree surfaces any issue that still owns local resources
 * (workspaces, agent sessions, records, planning artifacts) — including
 * issues closed long ago, which the shared issue service no longer syncs.
 * Without a tracker row, discovery falls back to the bare identifier as the
 * row title, so the tree renders "MIN-852 — MIN-852" (PAN-3337). The issue
 * view (drawer/cockpit) has the same hole: its header reads the read-model
 * issue list, which drops closed issues older than `closedWindowDays`, so
 * the header falls back to "Issue details" (PAN-3659).
 *
 * Resolve those issues on demand. PAN-7396: many issues go out as one request
 * (100 for GitHub, 50 for Linear), and one request at a time per tracker.
 * Successes are memoized for the process lifetime (rows of closed issues do
 * not churn — but an open one can close, PAN-6923: a caller that passes
 * `rereadOpen` gets a fresh read once the memoized open issue is more than
 * `OPEN_ISSUE_MAX_AGE_MS` old). "Not found" is remembered for a day, any other
 * refusal of the tracker for 10 minutes, with its kind, so the per-issue route
 * (PAN-5171) can tell a real 404 from a tracker outage.
 *
 * A tracker that was not asked or did not answer says nothing about any issue:
 * nothing is remembered per issue, and that tracker is left alone for a while.
 */

import { Effect } from 'effect';

import { withNetworkLane, type NetworkLane } from '../../../lib/network/network-call.js';
import { resolveGitHubIssue, resolveTrackerType } from '../../../lib/tracker-utils.js';
import { createJiraTrackerForIssue, createTracker } from '../../../lib/tracker/factory.js';
import { ISSUES_PER_REQUEST, readGitHubIssueBatch, type GitHubIssueRef } from '../../../lib/tracker/github-issue-batch.js';
import type { Issue, IssueTracker, TrackerType } from '../../../lib/tracker/interface.js';
import type { LinearTracker } from '../../../lib/tracker/linear.js';
import { isRepositoryDeferred } from '../../../lib/github-state/deferred.js';
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { changedSince, onIssueChanges } from '../../../lib/issue-changes.js';
import { askOnceMore } from '../../../lib/github-quota/second-try.js';
import type { KeptAnswers } from '../../../lib/kept-answers.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { askAgainAt, noAnswerBackoffMs, trackerGaveNoAnswer } from '../../../lib/tracker/missing-answer.js';

const FAILURE_RETRY_MS = 10 * 60 * 1000;
const NOT_FOUND_RETRY_MS = 24 * 60 * 60 * 1000;
// PAN-6923: not exported — three test files mock this module with
// resolveMissingIssue alone, and a new imported value would break them.
const OPEN_ISSUE_MAX_AGE_MS = 10 * 60 * 1000;
const LOOKUP_TIMEOUT = '10 seconds';
const TITLES_LIMIT_MS = 1_000;
const LINEAR_ISSUES_PER_REQUEST = 50;
/** Per-pass cap for trackers whose issues are read one by one (Jira, Rally, GitLab). */
const MAX_SINGLE_LOOKUPS_PER_PASS = 8;
/** After a start it takes about 3 seconds until GitHub said what changed. Then what was saved mostly holds (PAN-7648). */
export const CHANGES_WAIT_MS = 10_000;
const NO_ANSWER_WAIT = { firstMs: 30_000, maxMs: 5 * 60_000 };

export type IssueLookupFailure = 'not-found' | 'unavailable';
/** `partial`: read without its body. */
type LookupResult = { kind: 'found'; issue: Issue; partial?: true } | { kind: IssueLookupFailure };
type Lookups = Map<string, LookupResult>;

const resolvedIssues = new Map<string, { issue: Issue; at: number; partial: boolean }>();
/** PAN-7496: GitHub's answers survive a restart. `at`: before the question left (ms). */
type KeptIssue = { issue: Issue; at: number };
let kept: Pick<KeptAnswers<KeptIssue>, 'get' | 'set'> | null = null;
const KEPT = 'issue';

/** Only the primary dashboard calls this. */
export function keepLookedUpIssues(store: typeof kept): void {
  kept = store;
}
const failedLookups = new Map<string, { at: number; until: number; kind: IssueLookupFailure }>();
/** Issues whose last question got no answer. It never stops the next question. */
const unanswered = new Set<string>();
/** Until when questions wait for what changed; null before the first of them. One time for all, so a silent GitHub holds up nothing twice. */
let changesWaitEnds: number | null = null;
/** Kept apart by lane: a person's question must not wait behind background ones. */
const inFlight = { foreground: new Map<string, Promise<Lookups>>(), background: new Map<string, Promise<Lookups>>() };
/** Trackers that did not answer: no background question before `until`. */
const holds = new Map<TrackerType, { until: number; failures: number }>();
/** Issues whose background question the limit for looks refused, for one second try (PAN-7668). */
const refused = new Set<string>();
/** The background questions of each tracker, one after the other. */
const turns = new Map<TrackerType, Promise<unknown>>();

/** Test seam: forget every memo and hold. */
export function _resetIssueLookupsForTests(): void {
  for (const memo of [resolvedIssues, failedLookups, unanswered, inFlight.foreground, inFlight.background, holds, refused, turns]) memo.clear();
  changesWaitEnds = null;
}

/**
 * Build a tracker bound to the repo/project the issue belongs to.
 * createTracker({ type }) alone is not enough for trackers whose config is
 * per-repo: GitHub needs owner/repo (resolved from the issue prefix), and
 * without them the factory throws — which silently broke this fallback for
 * every GitHub-tracked issue (PAN-3659).
 */
function trackerForIssue(issueId: string): IssueTracker | null {
  const trackerType = resolveTrackerType(issueId);
  if (!trackerType) return null;
  if (trackerType === 'github') {
    const resolution = resolveGitHubIssue(issueId);
    if (!resolution.isGitHub) return null;
    return createTracker({ type: 'github', owner: resolution.owner, repo: resolution.repo });
  }
  // PAN-5152: a Jira tracker is bound to the issue's project (key, site, status map).
  if (trackerType === 'jira') return createJiraTrackerForIssue(issueId);
  return createTracker({ type: trackerType });
}

/** One issue through its tracker door. Rejects when the tracker gives no answer. */
async function lookupIssue(issueId: string): Promise<LookupResult> {
  try {
    const tracker = trackerForIssue(issueId);
    if (!tracker) return { kind: 'unavailable' };
    return { kind: 'found', issue: await Effect.runPromise(tracker.getIssue(issueId).pipe(Effect.timeout(LOOKUP_TIMEOUT))) };
  } catch (error) {
    if ((error as { _tag?: unknown } | null)?._tag === 'IssueNotFoundError') return { kind: 'not-found' };
    if (trackerGaveNoAnswer(error)) throw error;
    return { kind: 'unavailable' };
  }
}

async function readGitHubChunk(issues: ReadonlyArray<{ key: string; ref: GitHubIssueRef }>): Promise<Lookups> {
  const answers = await readGitHubIssueBatch(issues.map(({ ref }) => ref));
  return new Map(issues.map(({ key }, index) => {
    const answer = answers[index]!;
    return [key, answer.kind === 'found' ? { ...answer, partial: true as const } : answer];
  }));
}

async function readLinearChunk(keys: readonly string[]): Promise<Lookups> {
  const tracker = createTracker({ type: 'linear' }) as LinearTracker;
  const found = await Effect.runPromise(tracker.getIssuesByRef(keys).pipe(Effect.timeout(LOOKUP_TIMEOUT)));
  return new Map(keys.map((key): [string, LookupResult] => {
    const issue = found.get(key);
    return [key, issue ? { kind: 'found', issue } : { kind: 'not-found' }];
  }));
}

/** One request to a tracker, and the issues it asks about. */
interface Question {
  keys: string[];
  ask: () => Promise<Lookups>;
}

function chunksOf<T>(values: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
}

/** The requests that answer for `keys`, by tracker. */
function planQuestions(keys: readonly string[], lane: NetworkLane, results: Lookups): Map<TrackerType, Question[]> {
  const byTracker = new Map<TrackerType, string[]>();
  for (const key of keys) {
    const type = resolveTrackerType(key);
    if (type) byTracker.set(type, [...byTracker.get(type) ?? [], key]);
    else results.set(key, { kind: 'unavailable' });
  }

  const plan = new Map<TrackerType, Question[]>();
  for (const [type, own] of byTracker) {
    const single = (key: string): Question => ({ keys: [key], ask: async () => new Map([[key, await lookupIssue(key)]]) });
    if (type === 'github') {
      const issues = own.flatMap((key) => {
        const ref = resolveGitHubIssue(key);
        if (ref.isGitHub) return [{ key, ref: { owner: ref.owner, repo: ref.repo, number: ref.number } }];
        results.set(key, { kind: 'unavailable' });
        return [];
      });
      // An issue somebody opened is read with its body.
      plan.set(type, issues.length === 1 && lane === 'foreground'
        ? [single(issues[0]!.key)]
        : chunksOf(issues, ISSUES_PER_REQUEST).map((chunk) => ({ keys: chunk.map(({ key }) => key), ask: () => readGitHubChunk(chunk) })));
    } else if (type === 'linear') {
      plan.set(type, chunksOf(own, LINEAR_ISSUES_PER_REQUEST).map((chunk) => ({ keys: chunk, ask: () => readLinearChunk(chunk) })));
    } else {
      plan.set(type, own.slice(0, MAX_SINGLE_LOOKUPS_PER_PASS).map(single));
    }
  }
  return plan;
}

function isHeld(type: TrackerType): boolean {
  return Date.now() < (holds.get(type)?.until ?? 0);
}

async function askRefusedAgain(): Promise<void> {
  const keys = [...refused];
  refused.clear();
  await resolveMissingIssues(keys, { rereadOpen: true });
}

function hold(type: TrackerType, error: unknown): void {
  const failures = (holds.get(type)?.failures ?? 0) + 1;
  holds.set(type, { failures, until: Math.max(Date.now() + noAnswerBackoffMs(failures, NO_ANSWER_WAIT), askAgainAt(error) ?? 0) });
}

/** Ask one tracker, request after request. Stops at the first one that gets no answer. */
async function askTracker(type: TrackerType, questions: readonly Question[], lane: NetworkLane, results: Lookups): Promise<void> {
  for (const [index, { keys, ask }] of questions.entries()) {
    // A person's question goes out also while the tracker counts as silent.
    if (lane !== 'foreground' && isHeld(type)) return;
    try {
      for (const [key, result] of await withNetworkLane(lane, ask)) results.set(key, result);
      holds.delete(type);
    } catch (error) {
      if (trackerGaveNoAnswer(error)) {
        const again = lane === 'foreground' ? null : askOnceMore('the lookup of tickets', error, askRefusedAgain);
        if (again === null) hold(type, error);
        else {
          holds.set(type, { failures: 0, until: again });
          for (const key of questions.slice(index).flatMap((question) => question.keys)) refused.add(key);
        }
        return;
      }
      console.warn(`[issue-lookup] ${type}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      for (const key of keys) results.set(key, { kind: 'unavailable' });
    }
  }
}

async function askTrackers(keys: readonly string[], lane: NetworkLane): Promise<Lookups> {
  const askedAt = Date.now();
  const results: Lookups = new Map();
  await Promise.all([...planQuestions(keys, lane, results)].map(([type, questions]) => {
    if (lane === 'foreground') return askTracker(type, questions, lane, results);
    const turn = (turns.get(type) ?? Promise.resolve()).then(() => askTracker(type, questions, lane, results));
    turns.set(type, turn);
    return turn;
  }));
  for (const key of keys) {
    const result = results.get(key);
    if (!result) unanswered.add(key);
    else remember(key, result, askedAt);
  }
  return results;
}

/** The GitHub issue behind the id, when GitHub holds the ticket. */
function onGitHub(key: string): GitHubIssueRef | null {
  const ref = resolveTrackerType(key) === 'github' ? resolveGitHubIssue(key) : null;
  return ref?.isGitHub ? ref : null;
}

/**
 * Whether GitHub named the issue as changed since: true, false, or null when nobody knows. It is known only while the
 * answers reach the newest change of the repository.
 */
function changedOnGitHub(key: string, { issue, at }: KeptIssue): boolean | null {
  const ref = onGitHub(key);
  if (!ref) return null;
  const repository = `${ref.owner}/${ref.repo}`;
  const changes = changedSince(repository, at);
  const newest = gitHubLocalState()?.issuesChangedAt(repository)?.value;
  if (!changes || newest === undefined || changes.mark !== newest) return null;
  if (changes.states.has(ref.number)) return true;
  if (changes.complete) return false;
  // A list of all open issues says that a closed one is still closed. Of an open one it does not say what changed.
  return issue.state === 'closed' && !changes.allOpen!.has(ref.number) ? false : null;
}

function remember(key: string, result: LookupResult, askedAt: number): void {
  unanswered.delete(key);
  if (result.kind === 'found') {
    resolvedIssues.set(key, { issue: result.issue, at: askedAt, partial: result.partial === true });
    // The body is not kept; whoever opens the issue reads it.
    if (kept && onGitHub(key)) kept.set(key, KEPT, { issue: { ...result.issue, description: '' }, at: askedAt });
    failedLookups.delete(key);
    return;
  }
  const ttl = result.kind === 'not-found' ? NOT_FOUND_RETRY_MS : FAILURE_RETRY_MS;
  failedLookups.set(key, { at: Date.now(), until: Date.now() + ttl, kind: result.kind });
}

/** Its repository waits for its first turn (PAN-7683), so nobody can know yet whether it changed. Only a person's question is asked then. */
function waitsForTurn(key: string): boolean {
  const ref = onGitHub(key);
  return ref !== null && isRepositoryDeferred(`${ref.owner}/${ref.repo}`);
}

function memoized(key: string, options: { rereadOpen?: boolean; withBody?: boolean; lane?: NetworkLane }): Issue | null {
  let memo = resolvedIssues.get(key);
  if (options.lane !== 'foreground' && waitsForTurn(key)) {
    const known = memo ?? kept?.get(key, KEPT)?.value;
    if (known && changedOnGitHub(key, known) !== true) return known.issue;
  }
  if (!memo) {
    const saved = kept?.get(key, KEPT)?.value;
    // From before the start: used only when it is known that nothing changed since.
    if (!saved || changedOnGitHub(key, saved) !== false) return null;
    resolvedIssues.set(key, memo = { ...saved, partial: true });
  }
  if (options.withBody && memo.partial) return null;
  if (!options.rereadOpen) return memo.issue;
  const changed = changedOnGitHub(key, memo);
  if (changed !== null) return changed ? null : memo.issue;
  const stale = memo.issue.state !== 'closed' && Date.now() - memo.at >= OPEN_ISSUE_MAX_AGE_MS;
  return stale ? null : memo.issue;
}

/** Issues that were saved before the start, while nobody knows whether they changed since. */
const unsureOf = (keys: readonly string[]): string[] => keys.filter((key) => {
  const saved = kept?.get(key, KEPT)?.value;
  return saved !== undefined && !waitsForTurn(key) && changedOnGitHub(key, saved) === null;
});

/** Waits until that is known, but only right after a start, and not for a GitHub that stays silent. It says nothing about the issues meanwhile. */
async function untilChangesAreKnown(keys: readonly string[]): Promise<void> {
  const state = gitHubLocalState();
  if (!state || unsureOf(keys).length === 0) return;
  changesWaitEnds ??= Date.now() + CHANGES_WAIT_MS;
  const waitMs = changesWaitEnds - Date.now();
  if (waitMs <= 0) return;
  let stops: Array<() => void> = [];
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>((resolve) => {
    const check = () => { if (unsureOf(keys).length === 0) resolve(); };
    // The list of changes says it, or the pulse: that nothing changed since the last list (PAN-7653).
    stops = [onIssueChanges(check), state.onChange(check)];
    timer = setTimeout(resolve, waitMs);
  });
  for (const stop of stops) stop();
  clearTimeout(timer);
}

/** For somebody who opens the issue, "not found" ages like any failure: it may have been created since. */
function freshFailure(key: string, lane: NetworkLane = 'background'): IssueLookupFailure | null {
  const failed = failedLookups.get(key);
  if (!failed || Date.now() >= failed.until) return null;
  return lane === 'foreground' && Date.now() - failed.at >= FAILURE_RETRY_MS ? null : failed.kind;
}

export interface IssueLookupOptions {
  /** PAN-6923: read a memoized issue again when it is not closed and older than `OPEN_ISSUE_MAX_AGE_MS`. */
  rereadOpen?: boolean;
  /** `foreground` when a person waits for it. */
  lane?: NetworkLane;
}

/**
 * Resolve issues through their trackers, by upper-case id. An issue that is
 * absent from the result is unknown now; `missingIssueFailureKind` says why.
 * Concurrent callers share the question about an issue. Never rejects.
 */
export async function resolveMissingIssues(issueIds: readonly string[], options: IssueLookupOptions = {}): Promise<Map<string, Issue>> {
  const lane = options.lane ?? 'background';
  const keys = [...new Set(issueIds.map((id) => id.toUpperCase()))];
  const readOptions = { rereadOpen: options.rereadOpen, withBody: lane === 'foreground' && keys.length === 1, lane };
  if (lane !== 'foreground') await untilChangesAreKnown(keys);
  const asked = lane === 'foreground' ? inFlight.foreground : inFlight.background;
  const found = new Map<string, Issue>();
  const wanted: string[] = [];
  const shared = new Map<string, Promise<Lookups>>();
  for (const key of keys) {
    const issue = memoized(key, readOptions);
    if (issue) found.set(key, issue);
    else if (freshFailure(key, lane)) continue;
    else if (asked.has(key)) shared.set(key, asked.get(key)!);
    else wanted.push(key);
  }
  if (wanted.length > 0) {
    const asking: Promise<Lookups> = askTrackers(wanted, lane)
      .catch((): Lookups => new Map())
      .finally(() => { for (const key of wanted) asked.delete(key); });
    for (const key of wanted) {
      asked.set(key, asking);
      shared.set(key, asking);
    }
  }
  for (const [key, asking] of shared) {
    const result = (await asking).get(key);
    if (result?.kind === 'found') found.set(key, result.issue);
  }
  return found;
}

/**
 * Resolve one issue that somebody opened. Returns null when it cannot be
 * resolved now — `missingIssueFailureKind` tells a 404 from a tracker outage.
 */
export async function resolveMissingIssue(
  issueId: string,
  options: { rereadOpen?: boolean } = {},
): Promise<Issue | null> {
  const issues = await resolveMissingIssues([issueId], { ...options, lane: 'foreground' });
  return issues.get(issueId.toUpperCase()) ?? null;
}

/**
 * PAN-7353: the issue as its tracker reports it now, past both memos, for a
 * gate that must not act on an old answer. Null on any failure, which is not
 * remembered.
 */
export async function readIssueNow(issueId: string): Promise<Issue | null> {
  const key = issueId.toUpperCase();
  const askedAt = Date.now();
  const result = await withNetworkLane('foreground', () => lookupIssue(key)).catch(() => null);
  if (result?.kind !== 'found') return null;
  remember(key, result, askedAt);
  return result.issue;
}

/** Why the last question about an issue brought no row, or null when none is fresh. */
export function missingIssueFailureKind(issueId: string): IssueLookupFailure | null {
  const key = issueId.toUpperCase();
  return freshFailure(key) ?? (unanswered.has(key) ? 'unavailable' : null);
}

function usableTitle(issue: Issue, issueId: string): string | null {
  const title = issue.title?.trim();
  return title && title.toUpperCase() !== issueId.toUpperCase() ? title : null;
}

/**
 * PAN-7531: the title of an issue that was saved before the start. It says nothing about the state of the issue, so it
 * is good until GitHub names the issue as changed, also while nobody knows yet what changed.
 */
function savedTitle(key: string): string | null {
  if (resolvedIssues.has(key)) return null;
  const saved = kept?.get(key, KEPT)?.value;
  return saved && changedOnGitHub(key, saved) !== true ? usableTitle(saved.issue, key) : null;
}

/**
 * Resolve titles for issues the tracker snapshot missed. Returns only the
 * identifiers that resolved to a real title (memoized or freshly fetched).
 * Waits `TITLES_LIMIT_MS` at most; a later answer is there for the next pass.
 */
export async function resolveMissingIssueTitles(
  issueIds: readonly string[],
): Promise<Map<string, string>> {
  const keys = issueIds.map((id) => id.toUpperCase());
  const result = new Map(keys.flatMap((key): Array<[string, string]> => {
    const title = savedTitle(key);
    return title ? [[key, title]] : [];
  }));
  const wanted = keys.filter((key) => !result.has(key));
  await settleWithin(resolveMissingIssues(wanted), TITLES_LIMIT_MS, () => new Error('titles are late')).catch(() => undefined);
  for (const issueId of wanted) {
    const issue = resolvedIssues.get(issueId)?.issue;
    const title = issue && usableTitle(issue, issueId);
    if (title) result.set(issueId, title);
  }
  return result;
}
