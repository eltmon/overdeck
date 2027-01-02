/**
 * The per-issue pipeline journal — an append-only log of what Overdeck DID.
 *
 * PAN-3917 deleted the stored per-issue pipeline record, and rightly so: state
 * is what git, the tracker, the PR and the terminal backend say. But between
 * "PR opened" and "review posted" nothing on disk said what Overdeck was
 * doing, so `pan show` could only answer `in-review`, a work agent told to
 * "confirm the pipeline state change" had nothing to look at and polled for
 * ten minutes (PAN-3705), and a dashboard restart mid-convoy lost the convoy
 * with nothing left to re-dispatch from.
 *
 * This is the one piece of stored pipeline state brought back, and it is
 * deliberately not a status:
 *
 *   - **Append-only.** The server writes one entry at the moment it performs
 *     an action and never rewrites it. There is no update, no delete, no
 *     repair routine, and no API that exports one.
 *   - **Not authority.** Readers take the last entry plus the PR. If the two
 *     disagree, the PR wins and the journal is merely stale. A polyrepo
 *     approval's reviewed heads are not read from here: since PAN-5786 they
 *     are the server's record (`review-run-records.ts`), because the work
 *     agent can write this file.
 *   - **Event-based, never polled.** Appending fires `pipeline.entry` on the
 *     existing pipeline-notifier; consumers subscribe.
 *   - **Disposable.** It lives in the workspace runtime dir beside
 *     `verification-latest.json` and dies with the workspace. An automatic
 *     removal copies it first, for display only (`workspaces/kept-records.ts`).
 *
 * An unwritable journal must never break the action that produced it, so every
 * write failure is logged and swallowed.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';

import { notifyPipeline } from '../pipeline-notifier.js';

export type PipelineJournalEntryType =
  | 'verification.started' | 'verification.passed' | 'verification.failed' | 'verification.deferred'
  | 'verification.deferral-escalated' | 'verification.retry-refused' | 'verification.refused'
  | 'review.started' | 'review.verdict-held' | 'review.reminded'
  | 'review.requested' | 'review.dispatched' | 'review.redispatched' | 'review.halted' | 'review.verdict'
  | 'review.verdict-refused' | 'review.aborted' | 'review.synthesis-gave-up'
  | 'review.verdict-deferred' | 'review.verdict-replay-gave-up'
  | 'review.stalled' | 'review.stall-escalated' | 'review.dispatch-failed' | 'review.resume-declined' | 'review.budget-refused'
  | 'review.approval-carried' | 'review.stale-approval-rerequested' | 'review.skipped-merged'
  | 'uat.verdict' | 'feedback.delivered' | 'feedback.skipped' | 'feedback.held'
  | 'feedback.undelivered' | 'feedback.waiting' | 'feedback.followup_filed' | 'feedback.followup_failed' | 'feedback.followup_settled'
  | 'merge.attempted' | 'merge.completed' | 'merge.failed'
  | 'merge.retrying' | 'merge.repair-requested' | 'merge.refusal-escalated'
  | 'strike.landed'
  | 'conflict.repair-requested' | 'conflict.repair-escalated'
  | 'blocked.declared' | 'blocked.woken'
  | 'handoff.requested' | 'handoff.deferred' | 'handoff.retried' | 'handoff.started' | 'handoff.abandoned' | 'planning.finalized'
  | 'workspace.adopted' | 'workspace.adoption-failed' | 'workspace.synced-to-pr-head'
  | 'members.adopted'
  | 'operator.decision-requested' | 'operator.decision-answered' | 'operator.decision-withdrawn'
  | 'operator.push-requested' | 'operator.push-observed'
  | 'stack.reclaimed' | 'stack.restored' | 'stack.evicted'
  | 'close-out.deploy-observed' | 'close-out.completed'
  | 'reopen.reset'
  | 'part.next-requested'
  | 'release.accepted';

export interface PipelineJournalEntry {
  /** ISO timestamp, stamped at append time. */
  at: string;
  type: PipelineJournalEntryType;
  issueId: string;
  /** Who acted, e.g. 'pan-done' | 'pan-review-request' | 'webhook' | 'deacon-lite' | 'remote-reap' | 'merge-button' | 'complete-planning'. */
  source?: string;
  data?: Record<string, unknown>;
}

const JOURNAL_RELATIVE_PATH = join('.overdeck', 'pipeline.jsonl');

export function pipelineJournalPath(workspacePath: string): string {
  return join(workspacePath, JOURNAL_RELATIVE_PATH);
}

/**
 * Append one entry and fire `pipeline.entry`.
 *
 * Returns the stamped entry whether or not the write landed: the caller has
 * already performed the action this records, and a failed journal write is not
 * a reason to fail it.
 */
export function appendPipelineEntry(
  workspacePath: string,
  entry: Omit<PipelineJournalEntry, 'at'>,
): PipelineJournalEntry {
  const stamped: PipelineJournalEntry = { at: new Date().toISOString(), ...entry };
  const path = pipelineJournalPath(workspacePath);
  try {
    // The journal dies with the workspace. `mkdir -p` on a reaped workspace
    // would resurrect the tree as an empty ghost, so a missing workspace is a
    // skip, not a write.
    if (!existsSync(workspacePath)) throw new Error(`workspace ${workspacePath} no longer exists`);
    mkdirSync(dirname(path), { recursive: true });
    // A crash can leave a torn last line with no newline. Appending straight
    // after it would glue this entry onto the torn one and both would be
    // skipped as malformed, so start a fresh line first.
    const separator = endsWithoutNewline(path) ? '\n' : '';
    appendFileSync(path, `${separator}${JSON.stringify(stamped)}\n`, 'utf-8');
    journalCache.delete(path);
  } catch (err) {
    console.warn(
      `[pipeline-journal] Could not append ${stamped.type} for ${stamped.issueId} to ${path}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    notifyPipeline({ type: 'pipeline.entry', issueId: stamped.issueId, entry: stamped });
  } catch (err) {
    console.warn(`[pipeline-journal] Could not notify pipeline.entry for ${stamped.issueId}:`, err);
  }
  return stamped;
}

/** True when the file exists, is non-empty, and its last byte is not `\n`. */
function endsWithoutNewline(path: string): boolean {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return false;
  }
  if (size === 0) return false;
  const fd = openSync(path, 'r');
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Parsed journals keyed by path (PAN-6441 FR-2). An entry is served only while
 * the file's mtime, size and inode are unchanged, so an append by any process
 * (or a recreated workspace) is read fresh; `appendPipelineEntry` also drops
 * its own path. Bounded: the oldest path is evicted past 512.
 */
interface JournalCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly entries: readonly PipelineJournalEntry[];
}
const JOURNAL_CACHE_MAX = 512;
const journalCache = new Map<string, JournalCacheEntry>();

/** Forget one workspace's parsed journal, or every one. */
export function clearPipelineJournalCache(workspacePath?: string): void {
  if (workspacePath) journalCache.delete(pipelineJournalPath(workspacePath));
  else journalCache.clear();
}

function cachedJournal(path: string, stat: Stats): JournalCacheEntry | null {
  const cached = journalCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) return cached;
  return null;
}

/** One journal line, or null when it is blank, torn or not an entry. */
function parseJournalLine(line: string): PipelineJournalEntry | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as PipelineJournalEntry;
    if (parsed && typeof parsed.type === 'string' && typeof parsed.at === 'string') return parsed;
  } catch {
    // A truncated or garbled line is evidence of nothing; skip it.
  }
  return null;
}

/**
 * Read the journal, oldest entry first. A malformed line is skipped rather
 * than throwing — a half-written line must not blind every reader. Returns
 * `null` when the journal cannot be read or stat'd for any reason other than
 * not existing (it is a directory, a permissions error, an I/O error), so a caller that must fail closed can tell that
 * apart from a workspace that simply has no journal yet. Use
 * `readPipelineJournal` when an empty result is an acceptable stand-in for
 * "unreadable". Each call returns a fresh array.
 */
export function tryReadPipelineJournal(
  workspacePath: string,
  opts: { limit?: number } = {},
): PipelineJournalEntry[] | null {
  const path = pipelineJournalPath(workspacePath);
  const slice = (entries: readonly PipelineJournalEntry[]): PipelineJournalEntry[] =>
    opts.limit !== undefined && opts.limit >= 0 ? entries.slice(-opts.limit) : [...entries];
  let stat: Stats;
  try {
    stat = statSync(path);
  } catch (err) {
    journalCache.delete(path);
    // PAN-6482: only ENOENT means "no journal yet". Any other stat error
    // (EACCES, EIO, ENOTDIR, ...) means the journal cannot be verified: fail closed.
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? [] : null;
  }
  const cached = cachedJournal(path, stat);
  if (cached) return slice(cached.entries);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    journalCache.delete(path);
    return null;
  }
  const entries: PipelineJournalEntry[] = [];
  for (const line of raw.split('\n')) {
    const entry = parseJournalLine(line);
    if (entry) entries.push(entry);
  }
  // The stat taken before the read keys the cache: an append that landed in
  // between changes the next stat, so it can never be served stale.
  journalCache.delete(path);
  if (journalCache.size >= JOURNAL_CACHE_MAX) {
    const oldest = journalCache.keys().next().value;
    if (oldest !== undefined) journalCache.delete(oldest);
  }
  journalCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, entries });
  return slice(entries);
}

/** `tryReadPipelineJournal`, with an unreadable journal treated as empty. */
export function readPipelineJournal(
  workspacePath: string,
  opts: { limit?: number } = {},
): PipelineJournalEntry[] {
  return tryReadPipelineJournal(workspacePath, opts) ?? [];
}

/**
 * PAN-3911: a review run that has not posted its verdict. Only the LAST entry
 * overall decides, the same rule stalled-review recovery uses: a verdict,
 * delivered feedback or a failed verification after the request ends the run.
 */
export function isReviewInFlightEntry(entry: Pick<PipelineJournalEntry, 'type'> | null): boolean {
  return entry?.type === 'review.requested' || entry?.type === 'review.dispatched' || entry?.type === 'review.redispatched';
}

/** PAN-5623: a `stack.*` entry records what Overdeck did to an issue's containers, not a pipeline step. */
export function isHousekeepingEntry(entry: Pick<PipelineJournalEntry, 'type'>): boolean {
  return entry.type.startsWith('stack.');
}

/** Feedback that can arrive while a review of the same head still runs. */
const BESIDE_THE_STEP_KINDS: ReadonlySet<unknown> = new Set(['ci', 'uat', 'verification', 'conflict']);

/**
 * PAN-6144: a pipeline step, as the last-step readers mean it. `stack.*`
 * housekeeping, `planning.finalized` (a planner fact written at finalize),
 * `feedback.held` (PAN-6464: CodeRabbit feedback queued while a run is in
 * flight, not a step the run took) and `close-out.deploy-observed` (PAN-4547:
 * the automatic close-out's delay anchor) and `release.accepted` (PAN-6944: a
 * consumer's pinned release receipt) are journaled beside the pipeline and
 * never end or replace a step. Nor does an undelivered CI or browser-test
 * report (PAN-7274): it can land while a review of the same head still runs.
 * Nor does feedback that waits for memory (PAN-8472), under the same rule.
 * Nor do a review that starts beside its verification, a verdict that waits for
 * it, and a reminder (PAN-7335): the verification entry around them stays the step.
 * Nor does the note that all review remarks are settled (PAN-7517): it comes after the merge.
 * Nor does the request for the next part of a ticket (PAN-8466): the merge before it stays the last step.
 */
export function isPipelineStepEntry(entry: Pick<PipelineJournalEntry, 'type' | 'data'>): boolean {
  return !isHousekeepingEntry(entry)
    && entry.type !== 'planning.finalized'
    && entry.type !== 'feedback.held' && entry.type !== 'feedback.followup_settled'
    && entry.type !== 'close-out.deploy-observed'
    && entry.type !== 'release.accepted'
    && entry.type !== 'part.next-requested'
    && entry.type !== 'review.started' && entry.type !== 'review.verdict-held' && entry.type !== 'review.reminded'
    && !((entry.type === 'feedback.undelivered' || entry.type === 'feedback.waiting') && BESIDE_THE_STEP_KINDS.has(entry.data?.kind));
}

/** The last entry that is a pipeline step (non-step entries skipped), or null. */
export function lastPipelineStep(entries: readonly PipelineJournalEntry[]): PipelineJournalEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isPipelineStepEntry(entries[index])) return entries[index];
  }
  return null;
}

// A quick review may start well after verification.passed and has no dispatch
// row. Only a terminal run event closes it. Feedback and CI reports are independent.
const RUN_IN_FLIGHT_TYPES = new Set<PipelineJournalEntryType>([
  'review.requested', 'verification.started', 'verification.passed',
  'review.dispatched', 'review.redispatched', 'review.verdict-deferred', 'review.stalled',
  'review.budget-refused', // owed: Overdeck starts it, the author has nothing to do
]);
const RUN_ENDED_TYPES = new Set<PipelineJournalEntryType>([
  'verification.failed', 'verification.refused', 'verification.deferred', 'review.verdict',
  'review.halted', 'review.aborted', 'review.dispatch-failed', 'review.resume-declined',
  'review.synthesis-gave-up', 'review.verdict-replay-gave-up', 'review.approval-carried',
  'review.skipped-merged', 'merge.completed',
]);

export function pipelineRunInFlight(entries: readonly PipelineJournalEntry[], reviewDispatchedAt?: string): boolean {
  const last = entries.findLast(entry => entry.data?.via !== 'ci'
    && (RUN_IN_FLIGHT_TYPES.has(entry.type) || RUN_ENDED_TYPES.has(entry.type)));
  // PAN-7335: a review that started beside verification can end before the pass, which then says nothing about it.
  const endedBeforePass = last?.type === 'verification.passed'
    && entries.slice(entries.findLastIndex((entry) => entry.type === 'verification.started') + 1, entries.lastIndexOf(last))
      .some((entry) => entry.type.startsWith('review.') && RUN_ENDED_TYPES.has(entry.type));
  if (last && !endedBeforePass && RUN_IN_FLIGHT_TYPES.has(last.type)) return true;
  // The quick reviewer can have a newer dispatch than the last recorded outcome.
  return !!reviewDispatchedAt && (!last || !(Date.parse(last.at) >= Date.parse(reviewDispatchedAt)));
}

/**
 * Why Overdeck stopped containers. A reclaim entry without `reason` predates PAN-5250 and is a
 * memory reclaim; `evicted` is a `stack.evicted` entry (PAN-8174).
 */
export type StackReclaimReason = 'gate-starvation' | 'idle' | 'evicted';

export interface OpenStackReclaim {
  /** Newest open reclaim entry's timestamp. */
  at: string;
  /** Union, in journal order without duplicates, of every open reclaim entry's container names. */
  containers: string[];
  /** Newest open reclaim entry's compose project. */
  composeProject: string | null;
  /** Distinct reasons of the open reclaim entries. */
  reasons: StackReclaimReason[];
  /** PAN-5250 D4: the newest entry alone, for the stop sequences' read-back check. */
  latestAt: string;
  latestContainers: string[];
  /** PAN-5250 FR-9: container name → the service its reclaim entry recorded (from paired data.containers/data.services). */
  recordedServices: Record<string, string>;
}

function reclaimReason(entry: PipelineJournalEntry): StackReclaimReason {
  if (entry.type === 'stack.evicted') return 'evicted';
  return entry.data?.reason === 'idle' ? 'idle' : 'gate-starvation';
}

function recordedServicesOf(entry: PipelineJournalEntry): [string, string][] {
  const names = Array.isArray(entry.data?.containers) ? entry.data.containers : [];
  const services = Array.isArray(entry.data?.services) ? entry.data.services : [];
  return names.flatMap((name: unknown, i): [string, string][] => {
    const service: unknown = services[i];
    return typeof name === 'string' && name.length > 0 && typeof service === 'string' ? [[name, service]] : [];
  });
}

/**
 * PAN-5623/PAN-5250: every `stack.reclaimed` entry after the newest `stack.restored`,
 * merged. Entries without a valid container name are skipped. Null when nothing is open.
 * PAN-8174: a `stack.evicted` entry (PAN-6752) is open in the same way, because the
 * restore door creates a stack again that has no containers left.
 */
export function openStackReclaim(entries: readonly PipelineJournalEntry[]): OpenStackReclaim | null {
  const open: { entry: PipelineJournalEntry; containers: string[] }[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === 'stack.restored') break;
    if (entry.type !== 'stack.reclaimed' && entry.type !== 'stack.evicted') continue;
    const raw = entry.data?.containers;
    const containers = Array.isArray(raw) ? raw.filter((name): name is string => typeof name === 'string' && name.length > 0) : [];
    if (containers.length > 0) open.unshift({ entry, containers });
  }
  if (open.length === 0) return null;
  const latest = open[open.length - 1];
  const project = latest.entry.data?.composeProject;
  return {
    at: latest.entry.at,
    containers: [...new Set(open.flatMap((item) => item.containers))],
    composeProject: typeof project === 'string' ? project : null,
    reasons: [...new Set(open.map((item) => reclaimReason(item.entry)))],
    latestAt: latest.entry.at,
    latestContainers: latest.containers,
    recordedServices: Object.fromEntries(open.flatMap(({ entry }) => recordedServicesOf(entry))),
  };
}

/** PAN-5250 FR-8: whether the open reclaim may be restored by an agent turn. */
export function reclaimRestoresOnTurn(open: OpenStackReclaim | null): boolean {
  return open !== null && open.reasons.includes('gate-starvation');
}

/** PAN-5623 D8: whether this issue was already reclaimed in the episode that opened at `episodeSince`. */
export function reclaimedInEpisode(entries: readonly PipelineJournalEntry[], episodeSince: string): boolean {
  return entries.some((entry) => entry.type === 'stack.reclaimed' && entry.data?.episodeSince === episodeSince);
}

const TAIL_READ_MIN_SIZE = 16_384;
const TAIL_READ_BYTES = 8_192;

function matchesLast(entry: PipelineJournalEntry, prefix?: string): boolean {
  return prefix ? entry.type.startsWith(prefix) : isPipelineStepEntry(entry);
}

/**
 * The last matching entry in the journal's final 8 KB, or null when none is
 * there (the caller then reads the whole file). The chunk's first line may be
 * cut, so it is dropped; a dropped line is older than any line kept.
 */
function lastEntryInTail(path: string, size: number, prefix?: string): PipelineJournalEntry | null {
  const buffer = Buffer.alloc(TAIL_READ_BYTES);
  const fd = openSync(path, 'r');
  let read: number;
  try {
    read = readSync(fd, buffer, 0, TAIL_READ_BYTES, size - TAIL_READ_BYTES);
  } finally {
    closeSync(fd);
  }
  const lines = buffer.toString('utf-8', 0, read).split('\n').slice(1);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = parseJournalLine(lines[index]!);
    if (entry && matchesLast(entry, prefix)) return entry;
  }
  return null;
}

/**
 * The last pipeline step (non-step entries skipped), or the last entry whose
 * type starts with `prefix`. A cached journal answers from memory; a large
 * uncached one is answered from its last 8 KB when the match is there
 * (PAN-6441 FR-2), else from a full read.
 */
export function lastPipelineEntry(
  workspacePath: string,
  prefix?: string,
): PipelineJournalEntry | null {
  const path = pipelineJournalPath(workspacePath);
  try {
    const stat = statSync(path);
    if (!cachedJournal(path, stat) && stat.size > TAIL_READ_MIN_SIZE) {
      const fromTail = lastEntryInTail(path, stat.size, prefix);
      if (fromTail) return fromTail;
    }
  } catch {
    // Unreadable here: the full read below decides, exactly as before.
  }
  const entries = readPipelineJournal(workspacePath);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (matchesLast(entry, prefix)) return entry;
  }
  return null;
}
