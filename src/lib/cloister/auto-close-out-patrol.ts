/**
 * PAN-4547: automatic close-out, restored as a deacon-lite routine.
 *
 * PAN-3917 removed automatic close-out, so a merged and deployed issue sat in
 * `verifying-on-main` until someone ran `pan close`. This routine closes it
 * the way `pan close <id> --force` does: it runs the lifecycle `closeOut`
 * workflow with no `--accept-*` overrides, so the Definition-of-Done gate
 * decides. The gate returns before any destructive step, so a missed row
 * leaves the issue open and untouched.
 *
 * Each pass (at most every `AUTO_CLOSE_OUT_SCAN_INTERVAL_MS`):
 *
 * 1. Reads `close_out.auto` and `close_out.auto_delay_minutes` from
 *    cloister.toml, so a Settings change applies on the next pass. With
 *    `auto: false` it does nothing.
 * 2. Lists the open issues labelled `verifying-on-main` on every GitHub
 *    tracker, and those that a merged pull request of another issue closes by
 *    reference (PAN-7265, `closed-by-reference.ts`). Only GitHub states the phase as a label, so other trackers are
 *    out of scope: close those out by hand.
 * 3. Skips an issue the operator holds: the `parked` label, or an operator
 *    pause of its work agent (`getIssuePause`; an unreadable pause counts as a
 *    hold). The pause is read again just before close-out, because the merge
 *    and deploy reads take time, and `closeOut` reads it a third time after
 *    the gate passes (`ctx.auto`).
 * 4. Waits `auto_delay_minutes` from the deploy that contains the merge. The
 *    first pass that sees the live build contain the merge commit journals
 *    `close-out.deploy-observed`, and that entry's time is the anchor, so a
 *    later reload does not restart the clock. When the deploy row does not
 *    apply to the project (it skips), the merge time is the anchor. Row 8 is
 *    probed on every scan from the merge on, until it passes. An issue merged
 *    at least the delay ago whose merge is still not live gets one activity
 *    entry naming row 8.
 * 5. Runs close-out. On success it sends the same membership-refresh signal
 *    `pan close` sends. On a gate miss it posts one activity entry naming the
 *    missed rows; the entry id is keyed on the set of missed rows, so the
 *    store's idempotency key keeps it to one post across passes and deacon
 *    restarts, and a different set of misses posts again.
 *
 * The candidates come from lists that are read again only after issues changed
 * (PAN-7396), so an issue is read once more, fresh, right before its close-out.
 *
 * Just before close-out it reads what says the issue is not finished (PAN-7259,
 * `lifecycle/close-out-holds.ts`): no merged pull request that finishes it, an
 * open pull request, or a pushed branch with unmerged commits. Such an issue
 * waits. Its issue page gets one activity entry with the reason and what to do;
 * a different set of reasons posts again.
 *
 * What it learned about a waiting issue survives a restart (PAN-7419): its merge,
 * and why it waits. The reasons are read again when the issue or a pull request
 * that names it changed (`changeMark`), and after `KEPT_WAIT_MAX_MS` in any case,
 * because a deleted branch, or a pull request that names the issue only in its
 * text, changes neither. A missed Definition of Done is kept as well, for
 * `AUTO_CLOSE_OUT_RETRY_MS`: its rows also depend on this machine. Right before
 * a close-out everything is read afresh.
 *
 * What is old is spread out (PAN-7441): in the first pass of a process a kept
 * reason that only became too old still counts, and a pass examines at most
 * `AUTO_CLOSE_OUT_MAX_PER_PASS` issues at GitHub, the least recently examined
 * first. The others go on as far as they can without a question. An issue of
 * which nothing is kept waits for the second pass, so the ones that an earlier
 * life did not get to are no burden for a start.
 *
 * What the dashboard says about a waiting issue comes from here too (PAN-7452):
 * each look notes the issue's outlook (`close-out-outlook.ts`). A look that learned
 * nothing notes nothing, so the last outlook stays. When the delay is over nothing is
 * noted before the holds are read, or a held issue would show as closing for a moment.
 *
 * An issue that waits is logged with the row it waits on when that changes, not
 * on every pass (PAN-7123).
 *
 * A miss or a failure backs the issue off for `AUTO_CLOSE_OUT_RETRY_MS`. Never throws.
 *
 * PAN-7611: an issue that a merge closed, and that nobody reopened, goes the same way. It is judged like an open one and
 * never reopened. Its delay counts from its last merge, because its workspace is gone. One that a person or a command
 * closed is no candidate, and who closed it is read again right before its close-out. What keeps it from being
 * finished is said in an entry of its own (`closed-ticket-entry.ts`), because the dashboard shows an outlook only for open issues.
 */
import { waitsForFirstLists } from '../github-quota/first-start.js';
import { existsSync } from 'node:fs';

import { CLOSE_OUT_HOLD_ACTIVITY_PREFIX, type ActivityAudience } from '@overdeck/contracts';
import { PARKED_LABEL } from '../backlog/pickup.js';
import type { CloseOutHold } from '../lifecycle/close-out-holds.js';
import type { DodRowResult } from '../lifecycle/dod.js';
import type { LifecycleContext, WorkflowResult } from '../lifecycle/types.js';
import type { KeptAnswers } from '../kept-answers.js';
import { closedTicketEntry, endClosedTicketEntries, tellAboutClosedTicket, type ClosedTicketEntry } from './closed-ticket-entry.js';
import { heldOutlook, howAHeldIssueCloses, type CloseOutOutlook } from './close-out-outlook.js';
import { closeOutDelayMinutes } from './close-out-settings.js';
import { hasWorkOfItsOwn, type AutoCloseOutCandidate } from './closed-by-reference.js';
import { appendPipelineEntry, readPipelineJournal } from './pipeline-journal.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { KnowableSince } from './repository-mark.js';

export const AUTO_CLOSE_OUT_SCAN_INTERVAL_MS = 5 * 60_000;
export const AUTO_CLOSE_OUT_RETRY_MS = 30 * 60_000;
/** Issues examined at GitHub in one pass, and so also the most that it closes. */
export const AUTO_CLOSE_OUT_MAX_PER_PASS = 3;
/** A held issue's reasons are posted again after this long: the event store keeps an entry for 7 days. */
export const CLOSE_OUT_HOLD_REPOST_MS = 5 * 24 * 60 * 60_000;

/** How long a reason to wait is believed while nothing about the issue changed. */
export const KEPT_WAIT_MAX_MS = 6 * 60 * 60_000;
/** How long after its first look the patrol waits to learn what changed, before it asks GitHub about every issue. */
export const UNKNOWN_CHANGES_WAIT_MS = 15 * 60_000;
/** The next look while the local GitHub state does not know a repository yet, as in the first seconds after a start. */
const UNKNOWN_CHANGES_SCAN_MS = 60_000;

export interface AutoCloseOutSettings {
  auto: boolean;
  /**
   * `close_out.auto_delay_minutes` exactly as cloister.toml holds it. The
   * patrol validates it, so a hand-edited `false` or `""` is not coerced to 0.
   */
  delayMinutes: unknown;
}

export interface AutoCloseOutMerge {
  mergedAt: string;
  mergeCommit?: string;
  /** PAN-7265: the issue has no pull request of its own; this one, of another issue, closes it by reference. */
  closedBy?: number;
}

/** Why an issue has no merge to count from yet: the text the log shows for DoD row 4. */
export interface AutoCloseOutWait {
  waitingOn: string;
  /** A read failed, so this says nothing about the issue. */
  unread?: true;
}

/**
 * What is kept of an issue: its merge, or the log line that says why it waits. `retry`: only until the next try is due.
 * `told`: the entry about a closed issue that is up (PAN-7611).
 */
export type KeptCloseOut = { merge: AutoCloseOutMerge } | { wait: string; pullRequests: string[]; outlook?: CloseOutOutlook; retry?: true } | { told: string };

/** What of an issue can change while it waits. */
export interface CloseOutChangeMark {
  updatedAt: string;
  /** The pull requests that name it, with their state. Those that are known: one that is absent says nothing. */
  pullRequests: string[];
}

export interface AutoCloseOutDeps {
  readSettings(): Promise<AutoCloseOutSettings>;
  /**
   * Open issues labelled `verifying-on-main`, on every GitHub tracker, and those that a merged pull
   * request of another issue closes by reference (PAN-7265). Also the labelled ones that a merge closed (PAN-7611).
   */
  listCandidates(): Promise<AutoCloseOutCandidate[]>;
  /**
   * PAN-7419: the issue's last change and the pull requests that name it. Null while they are not known yet;
   * undefined when nobody will know, and then every look reads GitHub.
   */
  changeMark?(candidate: AutoCloseOutCandidate): CloseOutChangeMark | 'deferred' | null | undefined;
  /** Survives a restart of the deacon. */
  kept?: Pick<KeptAnswers<KeptCloseOut>, 'get' | 'has' | 'set' | 'delete' | 'keys'>;
  /** PAN-7452: what the dashboard shows of the waiting issue; null when it is not known. */
  noteOutlook(issueId: string, outlook: CloseOutOutlook | null): void;
  /** `getIssuePause(issueId).status`. */
  issuePause(issueId: string): 'unpaused' | 'paused' | 'unknown';
  /** The issue's merge time and commit, or why it does not count as merged yet. */
  readMerge(issueId: string): Promise<AutoCloseOutMerge | AutoCloseOutWait>;
  resolveContext(issueId: string): LifecycleContext | null;
  /** The issue's workspace path (where its pipeline journal lives), or null. */
  workspacePath(issueId: string): string | null;
  /** DoD row 8 (`checkDeployRow`) for this merge commit. */
  checkDeploy(ctx: LifecycleContext, merge: AutoCloseOutMerge): Promise<DodRowResult>;
  /** What says the issue is not finished (PAN-7259); empty when nothing does. */
  readHolds(ctx: LifecycleContext): Promise<CloseOutHold[]>;
  /** PAN-7293: why the GitHub issue is not known to be this ticket (`githubIssueWriteRefusal`), or null. */
  writeRefusal(issueId: string): Promise<string | null>;
  /** PAN-7396: the labels of the open issue, read now: the list it came from may be old. Null when it is closed or nobody can say. */
  readOpenLabels(issueId: string): Promise<string[] | null>;
  /** PAN-7611: the labels of an issue that a merge closed, read now. Null when it is open, when a person closed it, or when nobody can say. */
  readClosedLabels(issueId: string): Promise<string[] | null>;
  /** PAN-7611: whether GitHub has said which issues of its repository wait, so that one that is no candidate is over. */
  knowsWaiting(issueId: string): boolean;
  /** PAN-7611: puts the entry about a closed issue up; null ends it. False when it could not be stored. */
  setClosedTicketEntry(issueId: string, entry: ClosedTicketEntry | null): Promise<boolean>;
  runCloseOut(ctx: LifecycleContext): Promise<WorkflowResult>;
  notifyClosed(issueId: string): Promise<void>;
  /** `emitOnceOutcome`: post an activity entry once per id. */
  announce(id: string, entry: { level: 'info' | 'warn'; audience: ActivityAudience; message: string; issueId: string; details?: string }): Promise<'posted' | 'duplicate' | 'failed'>;
}

const VERIFYING_ON_MAIN_LABEL = 'verifying-on-main';

let lastScanAt: number | null = null;
let firstScanAt: number | null = null;
const knowableSince = new KnowableSince();
/** Until a pass of this process had its candidates. */
let firstPass = true;
/** When each issue was last examined at GitHub. */
const examinedAt = new Map<string, number>();
const retryAfter = new Map<string, number>();
const mergeMemo = new Map<string, AutoCloseOutMerge>();
/** The last wait logged per issue, so an unchanged wait is logged once, not every pass (PAN-7123). */
const lastWait = new Map<string, string>();
/** The reasons last posted per issue, and the period they were posted in (PAN-7259). */
const lastHold = new Map<string, { reasons: string; period: number }>();
/** Fallback anchor when the issue has no workspace to journal into. */
const deployObservedInMemory = new Map<string, number>();

let passInFlight: Promise<void> | null = null;

/** Test seam: forget the scan throttle, back-offs, in-memory anchors and any pass in flight. */
export function __resetAutoCloseOutPatrolForTests(): void {
  passInFlight = null;
  lastScanAt = null;
  firstScanAt = null;
  knowableSince.clear();
  firstPass = true;
  examinedAt.clear();
  retryAfter.clear();
  mergeMemo.clear();
  lastWait.clear();
  lastHold.clear();
  deployObservedInMemory.clear();
}

function journalDeployObservedAt(workspacePath: string | null, mergeCommit: string): number | null {
  if (!workspacePath || !existsSync(workspacePath)) return null;
  let found: number | null = null;
  for (const entry of readPipelineJournal(workspacePath)) {
    if (entry.type !== 'close-out.deploy-observed' || entry.data?.['mergeCommit'] !== mergeCommit) continue;
    const at = Date.parse(entry.at);
    if (Number.isFinite(at) && (found === null || at < found)) found = at;
  }
  return found;
}

/**
 * When the delay clock started: the first observation of a live build that
 * contains the merge, or the merge time when the deploy row does not apply.
 * Null while the live build does not contain the merge yet.
 */
async function deployAnchor(
  issueId: string,
  ctx: LifecycleContext,
  merge: AutoCloseOutMerge,
  mergedAtMs: number,
  now: number,
  closed: boolean,
  deps: AutoCloseOutDeps,
): Promise<{ at: number; recorded?: true } | { at: null; deploy: DodRowResult }> {
  if (!merge.mergeCommit) return { at: mergedAtMs };
  const workspacePath = deps.workspacePath(issueId);
  const memoKey = `${issueId}:${merge.mergeCommit}`;
  const journaled = journalDeployObservedAt(workspacePath, merge.mergeCommit);
  if (journaled !== null) return { at: journaled };
  const remembered = deployObservedInMemory.get(memoKey);
  if (remembered !== undefined) return { at: remembered };

  const deploy = await deps.checkDeploy(ctx, merge);
  if (deploy.status === 'skip') return { at: mergedAtMs };
  if (deploy.status !== 'pass') return { at: null, deploy };
  // An issue without work of its own has no journal, and that of a closed one is gone with its workspace. Each deacon
  // restart would start their delay again.
  if (merge.closedBy !== undefined || closed) return { at: mergedAtMs };

  deployObservedInMemory.set(memoKey, now);
  if (workspacePath && existsSync(workspacePath)) {
    appendPipelineEntry(workspacePath, {
      type: 'close-out.deploy-observed',
      issueId,
      source: 'deacon-lite',
      data: { mergeCommit: merge.mergeCommit },
    });
  }
  return { at: now, recorded: true };
}

/** The activity feed cuts a sentence at 400 characters; the details keep the whole reason. */
const MISS_REASON_MAX = 160;

function missReason({ id, observed }: DodRowResult): string {
  const text = observed.split('\n')[0]!.trim();
  return text ? `${id} (${text.length > MISS_REASON_MAX ? `${text.slice(0, MISS_REASON_MAX - 1).trimEnd()}…` : text})` : id;
}

function missDetails(rows: readonly DodRowResult[]): string {
  return rows.map((row) => `Row ${row.num} (${row.id}) ${row.title}: ${row.observed}`).join('\n');
}

const missReasons = (rows: readonly DodRowResult[]): string => [...rows].sort((a, b) => a.id.localeCompare(b.id)).map(missReason).join(', ');

async function announceMisses(
  issueId: string,
  rows: readonly DodRowResult[],
  audience: ActivityAudience,
  deps: AutoCloseOutDeps,
): Promise<string> {
  const misses = rows.map((row) => row.id).sort();
  const reasons = missReasons(rows);
  await deps.announce(`auto-close-out-miss:${issueId}:${misses.join(',')}`, {
    level: 'warn',
    audience,
    message: `Automatic close-out held ${issueId}: Definition-of-Done row${misses.length > 1 ? 's' : ''} missed: ${reasons}`,
    issueId,
    details: missDetails(rows),
  });
  return `auto-close-out: ${issueId} stays open, DoD missed ${reasons}`;
}

/**
 * Post why an unfinished issue stays open: when the reasons change, also back to
 * earlier ones, and again after `CLOSE_OUT_HOLD_REPOST_MS`, because the issue
 * page shows the newest entry. After a deacon restart the period in the id keeps
 * unchanged reasons to one post. A post that fails is tried again on the next
 * scan that finds the hold. Returns the log line.
 */
async function announceHolds(issueId: string, holds: readonly CloseOutHold[], now: number, deps: AutoCloseOutDeps): Promise<string> {
  // A read that failed says nothing about the issue: it is logged, and the next scan reads again.
  const reasons = holds.filter((hold) => hold.kind !== 'unreadable').map((hold) => hold.text);
  const key = [...reasons].sort().join('|');
  const period = Math.floor(now / CLOSE_OUT_HOLD_REPOST_MS);
  const last = lastHold.get(issueId);
  if (reasons.length > 0 && (last?.reasons !== key || last.period !== period)) {
    const outcome = await deps.announce(`${CLOSE_OUT_HOLD_ACTIVITY_PREFIX}${issueId}:${last && last.reasons !== key ? now : period}:${key}`, {
      level: 'info',
      audience: 'timeline',
      message: `Automatic close-out leaves ${issueId} open: ${reasons.join('; ')}`,
      issueId,
      details: howAHeldIssueCloses(issueId),
    });
    if (outcome !== 'failed') lastHold.set(issueId, { reasons: key, period });
  }
  return `auto-close-out: ${issueId} waits: ${holds.map((hold) => hold.text).join('; ')}`;
}

function held(reason: string, details: string, needsYou: boolean): CloseOutOutlook {
  return { status: 'held', reason, details, needsYou };
}

const missedOutlook = (misses: readonly DodRowResult[]): CloseOutOutlook => held('a last check did not pass', missDetails(misses), true);

/** The outlook of an issue whose agent is paused; not known when the pause could not be read. */
function pauseOutlook(pause: 'paused' | 'unknown'): CloseOutOutlook | null {
  return pause === 'paused' ? held('its agent is paused', 'The agent of the issue is paused.', false) : null;
}

function missedRows(result: WorkflowResult): DodRowResult[] {
  return (result.dodGate?.rows ?? []).filter((row) => row.status === 'miss' && !row.acceptedBy);
}

async function announceRefusal(issueId: string, result: WorkflowResult, deps: AutoCloseOutDeps): Promise<string> {
  const misses = missedRows(result);
  if (misses.length > 0) {
    deps.noteOutlook(issueId, missedOutlook(misses));
    return announceMisses(issueId, misses, 'feed', deps);
  }
  const failed = result.steps.find((step) => !step.success && !step.skipped);
  const stepName = failed?.step ?? 'close-out';
  deps.noteOutlook(issueId, held('the close-out failed', `${stepName}${failed?.error ? `: ${failed.error}` : ' failed'}`, true));
  await deps.announce(`auto-close-out-failed:${issueId}:${stepName}`, {
    level: 'warn',
    audience: 'feed',
    message: `Automatic close-out of ${issueId} failed at ${stepName}`,
    issueId,
    ...(failed?.error ? { details: failed.error } : {}),
  });
  return `auto-close-out: ${issueId} close-out failed at ${stepName}${failed?.error ? `: ${failed.error}` : ''}`;
}

/** Why the close-out of an issue that a merge closed did not finish: an entry, and the log line. */
async function tellClosedRefusal(issueId: string, by: number, result: WorkflowResult, deps: AutoCloseOutDeps): Promise<string> {
  const misses = missedRows(result);
  const start = `auto-close-out: ${issueId}, which #${by} closed, is not finished`;
  if (misses.length > 0) {
    const names = misses.map(({ id }) => id).sort().join(', ');
    await tellAboutClosedTicket(issueId, closedTicketEntry(issueId, by, `${misses.length > 1 ? 'these checks' : 'this check'} did not pass: ${names}`, true, missDetails(misses)), deps);
    return `${start}: DoD missed ${missReasons(misses)}`;
  }
  const failed = result.steps.find((step) => !step.success && !step.skipped);
  await tellAboutClosedTicket(issueId, closedTicketEntry(issueId, by, `its close-out failed at ${failed?.step ?? 'close-out'}`, true, failed?.error), deps);
  return `${start}: failed at ${failed?.step ?? 'close-out'}${failed?.error ? `: ${failed.error}` : ''}`;
}

/** The same for what says that the issue is not finished. A read that failed says nothing about it. */
async function tellClosedHolds(issueId: string, by: number, holds: readonly CloseOutHold[], deps: AutoCloseOutDeps): Promise<string> {
  const outlook = heldOutlook(issueId, holds);
  const texts = holds.filter(({ kind }) => kind !== 'unreadable').map(({ text }) => text).join('; ');
  if (outlook?.status === 'held') await tellAboutClosedTicket(issueId, closedTicketEntry(issueId, by, texts, outlook.needsYou), deps);
  return `auto-close-out: ${issueId}, which #${by} closed, waits: ${holds.map(({ text }) => text).join('; ')}`;
}

export async function autoCloseOutVerifiedIssues(now: number, deps: AutoCloseOutDeps): Promise<string[]> {
  if (waitsForFirstLists(now) || (lastScanAt !== null && now - lastScanAt < AUTO_CLOSE_OUT_SCAN_INTERVAL_MS)) return [];
  lastScanAt = now;
  const firstScan = firstScanAt ??= now;

  const actions: string[] = [];
  let settings: AutoCloseOutSettings;
  try {
    settings = await deps.readSettings();
  } catch (err) {
    console.warn(`[deacon-lite] auto close-out could not read close_out settings: ${err instanceof Error ? err.message : String(err)}`);
    return actions;
  }
  if (!settings.auto) {
    // Nobody checks the closed issues now, so nobody would end their entries either.
    await endClosedTicketEntries(() => true, deps);
    return actions;
  }
  const delayMinutes = closeOutDelayMinutes(settings.delayMinutes);
  if (delayMinutes === null) {
    const raw = settings.delayMinutes;
    console.warn(`[deacon-lite] auto close-out is off this pass: close_out.auto_delay_minutes is not a number of minutes (${typeof raw === 'number' ? String(raw) : JSON.stringify(raw) ?? String(raw)})`);
    return actions;
  }
  const delayMs = delayMinutes * 60_000;

  let candidates: AutoCloseOutCandidate[];
  try {
    candidates = await deps.listCandidates();
  } catch (err) {
    console.warn(`[deacon-lite] auto close-out could not list verifying-on-main issues: ${err instanceof Error ? err.message : String(err)}`);
    return actions;
  }

  const isParked = (labels: readonly string[]): boolean => labels.some((label) => label.toLowerCase() === PARKED_LABEL);
  const closedOnes = new Set(candidates.filter(({ closed, labels }) => closed && !isParked(labels)).map(({ issueId }) => issueId));
  await endClosedTicketEntries((issueId) => !closedOnes.has(issueId) && deps.knowsWaiting(issueId), deps);

  const logWait = (issueId: string, line: string): void => {
    if (lastWait.get(issueId) === line) return;
    lastWait.set(issueId, line);
    actions.push(line);
  };

  /** A merged PR stays merged, so its merge needs no mark. The keys of the two never meet. */
  const keptMerge = (issueId: string): AutoCloseOutMerge | undefined => {
    const kept = deps.kept?.get(`merge:${issueId}`, 'merged')?.value;
    return kept && 'merge' in kept ? kept.merge : undefined;
  };
  const forgetMerge = (issueId: string): void => {
    mergeMemo.delete(issueId);
    deps.kept?.delete(`merge:${issueId}`);
  };

  const ageCounts = !firstPass;
  firstPass = false;
  let examined = 0;
  /** The issues whose delay is over, and those of them that this pass did not look at. */
  let due = 0;
  const left: string[] = [];
  // Else the first ones of the list, due again after each back-off, would keep the last ones from ever being examined.
  const inTurn = [...candidates].sort((a, b) => (examinedAt.get(a.issueId) ?? 0) - (examinedAt.get(b.issueId) ?? 0));
  for (const candidate of inTurn) {
    const { issueId, labels, closed } = candidate;
    const note = (outlook: CloseOutOutlook | null): void => { deps.noteOutlook(issueId, closed ? null : outlook); };
    if (isParked(labels)) {
      note(held('it is parked', 'The issue has the label "parked".', false));
      continue;
    }
    const pause = deps.issuePause(issueId);
    if (pause !== 'unpaused') {
      note(pauseOutlook(pause));
      continue;
    }
    const retryAt = retryAfter.get(issueId);
    if (retryAt !== undefined && now < retryAt) continue;

    const mark = deps.changeMark?.(candidate);
    const since = knowableSince.at(issueId, mark === 'deferred', firstScan, now);
    // Its turn can be an hour away, so it is no reason to look again soon (PAN-7683).
    if (mark === 'deferred') continue;
    if (mark === null && now - since < UNKNOWN_CHANGES_WAIT_MS) {
      lastScanAt = now - AUTO_CLOSE_OUT_SCAN_INTERVAL_MS + UNKNOWN_CHANGES_SCAN_MS;
      continue;
    }
    const known = mark ? deps.kept?.get(`wait:${issueId}`, mark.updatedAt) : null;
    const believedFor = known && 'wait' in known.value && known.value.retry ? AUTO_CLOSE_OUT_RETRY_MS : KEPT_WAIT_MAX_MS;
    if (mark && known && 'wait' in known.value && (!ageCounts || now - known.at < believedFor)) {
      // After a start only the newest finished pull requests are known, so only a new one or a new state is a change.
      // The open ones are all known: one that is gone has merged or closed. That of a member project has its repository in front.
      const { wait, pullRequests, outlook } = known.value;
      const openLeft = pullRequests.some((entry) => /^\S*#\d+ open /.test(entry) && !mark.pullRequests.includes(entry));
      if (!openLeft && mark.pullRequests.every((entry) => pullRequests.includes(entry))) {
        logWait(issueId, wait);
        // One that was kept before PAN-7452 has none: the issue stays unknown until it is read again.
        if (outlook) note(outlook);
        continue;
      }
    }
    const keepWait = (line: string, outlook: CloseOutOutlook | null, retry?: true): void => {
      logWait(issueId, line);
      if (mark) deps.kept?.set(`wait:${issueId}`, mark.updatedAt, { wait: line, pullRequests: mark.pullRequests, ...(outlook && !closed ? { outlook } : {}), ...(retry ? { retry } : {}) });
    };
    let examining = false;
    /** False when this pass examined enough others, or is the first and knows nothing of the issue: it then waits for the next one. */
    const mayExamine = (): boolean => {
      if (examining) return true;
      if (examined >= AUTO_CLOSE_OUT_MAX_PER_PASS || (!ageCounts && mark && deps.kept?.has(`wait:${issueId}`) === false)) return false;
      examined += 1;
      examinedAt.set(issueId, now);
      return examining = true;
    };

    try {
      // A merged PR stays merged, so its merge is read once per issue.
      const merge = mergeMemo.get(issueId) ?? keptMerge(issueId) ?? (mayExamine() ? await deps.readMerge(issueId) : null);
      if (!merge) continue;
      const mergedAtMs = 'waitingOn' in merge ? Number.NaN : Date.parse(merge.mergedAt);
      if ('waitingOn' in merge || !Number.isFinite(mergedAtMs)) {
        retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
        const waitingOn = 'waitingOn' in merge ? merge.waitingOn : 'the merge time is not a date';
        const line = `auto-close-out: ${issueId} waits on DoD row 4 (merged): ${waitingOn}`;
        if ('waitingOn' in merge && merge.unread) {
          logWait(issueId, line);
        } else {
          const outlook = held('not every pull request of it is merged', waitingOn, false);
          note(outlook);
          keepWait(line, outlook);
        }
        continue;
      }
      if (mergeMemo.get(issueId) !== merge) {
        mergeMemo.set(issueId, merge);
        deps.kept?.set(`merge:${issueId}`, 'merged', { merge });
      }

      const ctx = deps.resolveContext(issueId);
      if (!ctx) {
        retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
        logWait(issueId, `auto-close-out: ${issueId} waits: no registered GitHub project owns it`);
        note(null);
        continue;
      }

      const anchor = await deployAnchor(issueId, ctx, merge, mergedAtMs, now, closed !== undefined, deps);
      if (anchor.at === null) {
        // Not live yet: look again next scan. Once the merge is at least the
        // delay old, the gate would miss row 8, so say so once.
        retryAfter.set(issueId, now + AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
        note({ status: 'not-live', details: anchor.deploy.observed });
        if (now - mergedAtMs >= delayMs && !closed) {
          // Clears by itself once the merge goes live, so it is history, not news.
          logWait(issueId, await announceMisses(issueId, [anchor.deploy], 'timeline', deps));
        } else {
          logWait(issueId, `auto-close-out: ${issueId} waits on DoD row 8 (deploy): ${anchor.deploy.observed}`);
        }
        continue;
      }
      if ('recorded' in anchor) actions.push(`auto-close-out: ${issueId} live build contains its merge; closing after ${delayMinutes} min`);
      if (now - anchor.at < delayMs) {
        note({ status: 'scheduled', since: new Date(anchor.at).toISOString() });
        continue;
      }
      due += 1;
      if (!mayExamine()) {
        left.push(issueId);
        continue;
      }
      // What comes before is a look at whether something is due. From here on it is the work on this one issue.
      await withGitHubEvent('close-out', issueId, async () => {
        // A person may have closed it since it was listed. Then nothing is said about it either.
        if (closed && await deps.readClosedLabels(issueId) === null) {
          retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
          logWait(issueId, `auto-close-out: ${issueId} waits: GitHub does not confirm that a merge closed it`);
          return;
        }
        const holds = await deps.readHolds(ctx);
        if (holds.length > 0) {
          // The pull request that finishes the issue may be a later one, so its merge is read again.
          forgetMerge(issueId);
          retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
          const line = closed ? await tellClosedHolds(issueId, closed.by, holds, deps) : await announceHolds(issueId, holds, now, deps);
          const outlook = heldOutlook(issueId, holds);
          if (outlook) note(outlook);
          if (holds.some((hold) => hold.kind === 'unreadable')) logWait(issueId, line); else keepWait(line, outlook);
          return;
        }
        // The pull request that finished the issue may have merged after the one the delay counted from.
        const newest = await deps.readMerge(issueId);
        if ('waitingOn' in newest || newest.mergedAt !== merge.mergedAt) {
          forgetMerge(issueId);
          logWait(issueId, `auto-close-out: ${issueId} waits: ${'waitingOn' in newest ? newest.waitingOn : `another pull request finished it at ${newest.mergedAt}, so its delay starts again`}`);
          return;
        }
        const refusal = await deps.writeRefusal(issueId);
        if (refusal) {
          retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
          logWait(issueId, `auto-close-out: ${issueId} is left alone: ${refusal}`);
          note(held('the GitHub issue may not be this ticket', refusal, true));
          return;
        }
        const labelsNow = (await (closed ? deps.readClosedLabels(issueId) : deps.readOpenLabels(issueId)))?.map((label) => label.toLowerCase());
        const wasLabelled = labels.some((label) => label.toLowerCase() === VERIFYING_ON_MAIN_LABEL);
        if (!labelsNow || labelsNow.includes(PARKED_LABEL) || (wasLabelled ? !labelsNow.includes(VERIFYING_ON_MAIN_LABEL) : hasWorkOfItsOwn(labelsNow))) {
          retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
          logWait(issueId, `auto-close-out: ${issueId} waits: ${labelsNow ? 'its labels changed' : closed ? 'GitHub does not confirm that a merge closed it' : 'GitHub does not confirm that it is open'}`);
          if (labelsNow) note(null);
          return;
        }
        // The pause read above is stale after the merge, deploy and hold reads.
        const pauseNow = deps.issuePause(issueId);
        if (pauseNow !== 'unpaused') {
          note(pauseOutlook(pauseNow));
          return;
        }

        const result = await deps.runCloseOut({ ...ctx, auto: true, finishingMerge: { mergedAt: merge.mergedAt, ...(merge.mergeCommit ? { mergeCommit: merge.mergeCommit } : {}) }, ...(merge.closedBy !== undefined ? { closedBy: merge.closedBy } : {}) });
        if (result.success) {
          retryAfter.delete(issueId);
          lastWait.delete(issueId);
          lastHold.delete(issueId);
          forgetMerge(issueId);
          note(null);
          await deps.notifyClosed(issueId);
          await endClosedTicketEntries((id) => id === issueId, deps);
          actions.push(`auto-close-out: closed out ${issueId}`);
        } else if (result.steps.some((step) => step.step === 'close-out:operator-hold')) {
          // closeOut saw a pause that began after the read above: a hold, like
          // the skips at the top of the loop, so no failure entry and no back-off.
          actions.push(`auto-close-out: ${issueId} held, the operator paused it during close-out`);
          note(pauseOutlook('paused'));
        } else if (result.steps.some((step) => step.step === 'close-out:last-look')) {
          // Something changed while the gate read: no failure, and the next look judges it anew.
          forgetMerge(issueId);
          retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
          logWait(issueId, `auto-close-out: ${issueId} waits: ${result.steps.find((step) => step.step === 'close-out:last-look')?.error ?? 'it changed'}`);
          note(null);
        } else {
          retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
          const line = closed ? await tellClosedRefusal(issueId, closed.by, result, deps) : await announceRefusal(issueId, result, deps);
          const misses = missedRows(result);
          if (misses.length > 0) keepWait(line, missedOutlook(misses), true); else logWait(issueId, line);
        }
      });
    } catch (err) {
      retryAfter.set(issueId, now + AUTO_CLOSE_OUT_RETRY_MS);
      console.warn(`[deacon-lite] auto close-out of ${issueId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Every other due issue has a line of its own.
  if (left.length > 0) {
    const why = examined >= AUTO_CLOSE_OUT_MAX_PER_PASS ? `a pass takes at most ${AUTO_CLOSE_OUT_MAX_PER_PASS}` : 'the first pass after a start takes only what was looked at before it';
    actions.push(`auto-close-out: ${due} due, ${due - left.length} taken, ${left.length} left for the next pass (${why}): ${left.join(', ')}`);
  }
  return actions;
}

/**
 * Start a pass beside the deacon-lite tick, or join the one running. A
 * close-out tears a workspace down and can outlast the 60s patrol interval,
 * so the tick never awaits it (the closed-issue reaper's pattern, PAN-6066).
 */
export function runAutoCloseOutPass(
  deps: AutoCloseOutDeps,
  logActions: (actions: readonly string[]) => void,
): Promise<void> {
  if (passInFlight) return passInFlight;
  const pass: Promise<void> = autoCloseOutVerifiedIssues(Date.now(), deps)
    .then(logActions)
    .catch((err) => {
      console.error('[deacon-lite] auto close-out pass failed:', err);
    })
    .finally(() => {
      if (passInFlight === pass) passInFlight = null;
    });
  passInFlight = pass;
  return pass;
}
