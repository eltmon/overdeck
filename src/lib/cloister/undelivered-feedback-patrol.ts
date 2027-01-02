/**
 * watchUndeliveredFeedback (PAN-7274): the deacon-lite routine that owns every Needs-you row about
 * feedback that reached nobody, from the first notice until the row goes away.
 *
 * The rows used to be raised by whoever failed to deliver, under a random id, so nothing could take
 * them away again: three of four were long settled on 2026-12-24. Now the pipeline journal is the
 * record (`feedback.undelivered`, and `verification.failed` with `undelivered`), and each patrol
 * judges every open case again from facts, so a deacon restart loses nothing:
 *
 * 1. **Settled** when the journal went on (a new review request, verification run, verdict, a
 *    delivery of the same kind or a message of it that waits for memory, or the merge), when the pull request is a draft, merged, closed,
 *    approved, replaced by another one or has a newer commit, or when the conversation that wrote
 *    the change, or the issue's work agent, has had a turn since then, or a conversation was
 *    started on the issue. A settled case's row is replaced by a diagnostic row with the same id.
 *    The pull request is asked only for an issue with one repository. `getPrFacts` knows one pull
 *    request per issue, so with several repositories it can be another one than the feedback is
 *    about, and the head a review names there is a digest of all heads, not a commit.
 * 2. **Flywheel first.** An open case is told to a running Flywheel once, with what to do.
 * 3. **Then the operator.** `UNDELIVERED_RAISE_AFTER_MS` after that, a case that is still open gets
 *    its one Needs-you row. A pull request that cannot be read raises nothing in that patrol.
 *
 * It also sends the Flywheel's line about a review that found the same blocker again
 * (PAN-7298, repeated-blocker-notice.ts).
 *
 * "Told", "raised" and "cleared" are at-most-once keys in the event store, so none of them repeats
 * after a restart. The routine never throws.
 */
import { existsSync } from 'node:fs';

import { UNDELIVERED_FEEDBACK_ID_PREFIX, UNDELIVERED_VERIFICATION_ID_PREFIX } from '@overdeck/contracts';

import { emitActivityEntryOnce, type ActivityEmitOutcome, type EmitActivityOptions } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';
import type { AuthorConversation } from '../overdeck/issue-author-conversation.js';
import { withExternalReviewCheckouts } from '../workspace-manager/issue-members.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import { REVIEW_NOT_CONVERGING_PREFIX } from './feedback-delivery-record.js';
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import type { PrFacts } from './pr-facts.js';
import { tellFlywheelOfRepeatedBlockers } from './repeated-blocker-notice.js';
import { FAILURE_ANNOUNCE_MAX_AGE_MS, isAnnouncedRunnerFailure } from './verification-failure-patrol.js';

/** How long the Flywheel has a case for itself before the operator sees it. */
export const UNDELIVERED_RAISE_AFTER_MS = 10 * 60_000;
/** A raised row can stay for hours, so its pull request is read from the forge this often, not every patrol. */
export const RAISED_PR_READ_INTERVAL_MS = 5 * 60_000;

const ROUTINE = 'watchUndeliveredFeedback';
const CALLER = `deacon-lite:${ROUTINE}`;

export type UndeliveredKind = 'review' | 'uat' | 'coderabbit' | 'ci' | 'verification' | 'conflict';

/** What reached nobody, and whether the noun takes "have". */
const KIND_TEXT: Readonly<Record<UndeliveredKind, { readonly noun: string; readonly plural?: true }>> = {
  review: { noun: 'The review' },
  uat: { noun: 'The failed browser test' },
  coderabbit: { noun: 'The CodeRabbit comments', plural: true },
  ci: { noun: 'The failed CI checks', plural: true },
  verification: { noun: 'The failed checks', plural: true },
  conflict: { noun: 'The merge conflict message' },
};
const FEEDBACK_KINDS: ReadonlySet<unknown> = new Set<UndeliveredKind>(['review', 'uat', 'coderabbit', 'ci', 'verification', 'conflict']);

export interface UndeliveredCase {
  readonly kind: UndeliveredKind;
  /** The activity id of the case's row; it names the journal entry, so a later case is another row. */
  readonly rowId: string;
  /** When the delivery failed. A turn before this can be the failed delivery's own prompt. */
  readonly at: number;
  /** The commit the feedback is about, possibly abbreviated. */
  readonly head: string | null;
  readonly prNumber: number | null;
  readonly reason: string;
  readonly feedbackPath: string | null;
}

type PrRead = Pick<PrFacts, 'exists' | 'draft' | 'merged' | 'closed' | 'approved' | 'headSha' | 'number' | 'checks'>;

export interface UndeliveredFeedbackDeps {
  listWorkspaces: () => ReturnType<typeof listOurWorkspaces>;
  /** Whether the issue has one repository, so that one pull request speaks for all of it. */
  hasOneRepository: (issueId: string, workspacePath: string) => Promise<boolean>;
  /** Null when the forge could not be read. */
  readPr: (issueId: string) => Promise<PrRead | null>;
  findAuthor: (issueId: string, workspacePath: string) => Promise<AuthorConversation | null>;
  hadTurnSince: (session: string, sinceMs: number) => Promise<boolean>;
  /** The session of a conversation started on the issue since then, or null. */
  conversationStartedSince: (issueId: string, sinceMs: number) => Promise<string | null>;
  flywheelRunning: () => Promise<boolean>;
  /** Delivers one message to the Flywheel loop; throws when it is not delivered. */
  tellFlywheel: (message: string) => Promise<void>;
  /** Emits a row at most once per key, across restarts. */
  emitOnce: (row: EmitActivityOptions & { id: string }, onceKey: string) => Promise<ActivityEmitOutcome>;
}

// ============================================================================
// Reading the journal
// ============================================================================

function text(entry: PipelineJournalEntry, key: string): string | null {
  const value = entry.data?.[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

function headOf(entry: PipelineJournalEntry): string | null {
  const head = text(entry, 'headSha') ?? text(entry, 'head') ?? text(entry, 'anchor');
  return head !== null && /^[0-9a-f]{7,40}$/i.test(head) ? head.toLowerCase() : null;
}

function kindOf(entry: PipelineJournalEntry): UndeliveredKind | null {
  if (isAnnouncedRunnerFailure(entry)) {
    // A stuck failure's notice is held for the operator and has its own row.
    return text(entry, 'undelivered') && !text(entry, 'stuck') ? 'verification' : null;
  }
  if (entry.type !== 'feedback.undelivered') return null;
  // Advice on an approved pull request is not urgent; the other two have a row of their own that asks for more.
  if (entry.data?.['stage'] === 'approved' || entry.data?.['ownRow'] === true || text(entry, 'reason')?.startsWith(REVIEW_NOT_CONVERGING_PREFIX)) return null;
  const kind = entry.data?.['kind'];
  return FEEDBACK_KINDS.has(kind) ? kind as UndeliveredKind : null;
}

const VERDICT_TYPE: Partial<Record<UndeliveredKind, PipelineJournalEntry['type']>> = { review: 'review.verdict', uat: 'uat.verdict' };

/** Whether a later journal entry shows that the case is over. */
export function movedOn(entry: PipelineJournalEntry, kind: UndeliveredKind): boolean {
  switch (entry.type) {
    case 'review.requested':
    case 'verification.started':
    case 'merge.completed':
      return true;
    case 'review.verdict':
      // Only its own kind: a review of the same head can still end while red CI has reached nobody.
      return kind === 'review';
    case 'uat.verdict':
      return kind === 'uat';
    case 'feedback.delivered':
    case 'feedback.waiting': // PAN-8472: the same feedback is on its way again.
      return entry.data?.['kind'] === kind;
    default:
      return false;
  }
}

/** The commit the feedback of `entries[index]` is about: its own, else its verdict's, else the last one before it. */
export function feedbackHead(entries: readonly PipelineJournalEntry[], index: number, kind: UndeliveredKind): string | null {
  const before = entries.slice(0, index);
  const verdict = VERDICT_TYPE[kind] ? before.findLast((earlier) => earlier.type === VERDICT_TYPE[kind]) : undefined;
  return headOf(entries[index]!) ?? (verdict ? headOf(verdict) : before.map(headOf).findLast((head) => head !== null) ?? null);
}

export interface JournalCases {
  readonly open: readonly UndeliveredCase[];
  /** Cases the journal itself shows to be over. */
  readonly settled: readonly UndeliveredCase[];
}

/** Every undelivered-feedback case of one journal that is not older than the event store's keys. */
export function undeliveredCases(issueId: string, entries: readonly PipelineJournalEntry[], now: number): JournalCases {
  const open: UndeliveredCase[] = [];
  const settled: UndeliveredCase[] = [];
  entries.forEach((entry, index) => {
    const kind = kindOf(entry);
    const at = Date.parse(entry.at);
    if (kind === null || !Number.isFinite(at) || now - at > FAILURE_ANNOUNCE_MAX_AGE_MS) return;
    const prNumber = entry.data?.['prNumber'];
    const found: UndeliveredCase = {
      kind,
      rowId: `${kind === 'verification' ? UNDELIVERED_VERIFICATION_ID_PREFIX : UNDELIVERED_FEEDBACK_ID_PREFIX}${issueId}:${entry.at}`,
      at,
      head: feedbackHead(entries, index, kind),
      prNumber: typeof prNumber === 'number' ? prNumber : null,
      reason: text(entry, 'undelivered') ?? text(entry, 'reason') ?? 'no reason recorded',
      feedbackPath: text(entry, 'feedbackPath'),
    };
    (entries.slice(index + 1).some((later) => movedOn(later, kind)) ? settled : open).push(found);
  });
  return { open, settled };
}

// ============================================================================
// Judging a case
// ============================================================================

function sameCommit(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.toLowerCase().startsWith(short.toLowerCase());
}

/** Why the pull request settles the case, or null. */
export function settledByPr(open: Pick<UndeliveredCase, 'kind' | 'head' | 'prNumber'>, pr: PrRead): string | null {
  if (!pr.exists) return null;
  const name = `#${pr.number}`;
  if (open.prNumber !== null && pr.number !== null && pr.number !== open.prNumber) return `${name} replaced #${open.prNumber}`;
  if (pr.merged) return `${name} is merged`;
  if (pr.closed) return `${name} is closed`;
  if (pr.draft) return `${name} is a draft`;
  if (open.kind === 'review' && pr.approved) return `${name} is approved`;
  if (open.kind === 'ci' && pr.checks === 'green') return `the checks of ${name} pass`;
  if (open.head !== null && pr.headSha !== null && !sameCommit(open.head, pr.headSha)) return `${name} has a newer commit`;
  return null;
}

const subject = (open: UndeliveredCase, issueId: string, prNumber: number | null): string => {
  const { noun, plural } = KIND_TEXT[open.kind];
  return `${noun} of ${prNumber === null ? issueId : `#${prNumber}`} ${plural ? 'have' : 'has'} reached nobody`;
};

// ============================================================================
// The routine
// ============================================================================

/** What this process knows about a case. The event store's keys are the durable part. */
interface Seen {
  /** When the Flywheel was told by this process; the operator waits from here. */
  toldAt?: number;
  told?: boolean;
  raised?: boolean;
  settled?: boolean;
  /** The pull request's last read. */
  prReadAt?: number;
  /** Turns up to here are already ruled out. */
  turnsCheckedTo?: number;
}

const seen = new Map<string, Seen>();

/** A turn's event can be stored a little after it happened. */
const TURN_EVENT_LAG_MS = 60_000;

export function __resetUndeliveredFeedbackPatrolForTests(): void {
  seen.clear();
}

const landed = (outcome: ActivityEmitOutcome): boolean => outcome !== 'failed';

/** PAN-7396: this only words a notice, so what the local state knows is enough. Null: not known. */
export async function readPrLocally(issueId: string): Promise<PrRead | null> {
  const { previewPrFacts } = await import('./pr-facts-preview.js');
  const facts = await previewPrFacts(issueId);
  // An unknown verdict still leaves the pull request's state and head readable (PAN-6710).
  return facts.error && !facts.verdictUnknown ? null : facts;
}

/** Whether the issue has one repository, so that one pull request speaks for all of it. */
export async function hasOneRepository(issueId: string, workspacePath: string): Promise<boolean> {
  const [{ resolveWorkspaceRepoRoots }, { layoutOfRoot }] = await Promise.all([
    import('../project-repos.js'),
    import('../workspace-root-layout.js'),
  ]);
  const roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
  return roots.length === 1 && layoutOfRoot(roots[0]!) === 'single';
}

const defaultDeps: UndeliveredFeedbackDeps = {
  listWorkspaces: listOurWorkspaces,
  hasOneRepository,
  readPr: readPrLocally,
  findAuthor: async (issueId, workspacePath) => {
    const [{ findAuthorConversation }, { getSyncTargetBranch }, { resolveProjectForIssue }, { targetRefOf }] = await Promise.all([
      import('../overdeck/issue-author-conversation.js'),
      import('./verification-sync.js'),
      import('../overdeck/issue-projects.js'),
      import('../projects/stays-local.js'),
    ]);
    const branch = getSyncTargetBranch(workspacePath, resolveProjectForIssue(issueId));
    return findAuthorConversation({ issueId, workspacePath, base: targetRefOf(issueId, branch) });
  },
  hadTurnSince: async (session, sinceMs) =>
    (await import('../overdeck/issue-author-conversation.js')).sessionHadTurnSince(session, sinceMs),
  conversationStartedSince: async (issueId, sinceMs) =>
    (await import('../overdeck/issue-author-conversation.js')).conversationStartedSince(issueId, sinceMs),
  flywheelRunning: async () => (await (await import('../flywheel/derive-status.js')).readFlywheelRun()).run === 'running',
  tellFlywheel: async (message) => {
    const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, CALLER);
    if (!delivery.ok) throw new Error(delivery.failure ?? delivery.path);
  },
  emitOnce: (row, onceKey) => emitActivityEntryOnce(row, onceKey),
};

interface OpenCase {
  readonly issueId: string;
  readonly found: UndeliveredCase;
  readonly state: Seen;
  readonly prNumber: number | null;
  readonly author: AuthorConversation | null;
}

/** Take the case's row out of Needs you, once, when this process or one before it may have raised it. */
async function settle(issueId: string, found: UndeliveredCase, why: string, now: number, deps: UndeliveredFeedbackDeps): Promise<string[]> {
  const state = seen.get(found.rowId);
  if (state?.settled) return [];
  const mayHaveRow = state?.raised === true || now - found.at >= UNDELIVERED_RAISE_AFTER_MS;
  if (mayHaveRow) {
    const outcome = await deps.emitOnce(
      { id: found.rowId, source: 'cloister', level: 'info', audience: 'diagnostic', issueId, message: `${issueId}: undelivered feedback is settled, ${why}` },
      `${found.rowId}:settled`,
    );
    if (!landed(outcome)) return []; // The next patrol tries again.
  }
  seen.set(found.rowId, { ...state, settled: true });
  return state?.told || state?.raised ? [`${ROUTINE}: ${issueId}'s undelivered feedback is settled, ${why}`] : [];
}

async function turnSince(session: string, found: UndeliveredCase, state: Seen, deps: UndeliveredFeedbackDeps): Promise<boolean> {
  return deps.hadTurnSince(session, Math.max(found.at, (state.turnsCheckedTo ?? 0) - TURN_EVENT_LAG_MS));
}

/** Judge one case the journal leaves open. Returns it with its facts, or null when it is settled or not readable. */
async function judge(
  issueId: string, workspacePath: string, found: UndeliveredCase, now: number, deps: UndeliveredFeedbackDeps, actions: string[],
): Promise<OpenCase | null> {
  const state = seen.get(found.rowId) ?? {};
  if (state.settled) return null;
  seen.set(found.rowId, state);

  const author = await deps.findAuthor(issueId, workspacePath);
  for (const session of [author?.session, `agent-${issueId.toLowerCase()}`]) {
    if (!session || !(await turnSince(session, found, state, deps))) continue;
    actions.push(...await settle(issueId, found, `${session} has had a turn since`, now, deps));
    return null;
  }
  const started = await deps.conversationStartedSince(issueId, found.at);
  if (started) {
    actions.push(...await settle(issueId, found, `${started} was started on it`, now, deps));
    return null;
  }
  state.turnsCheckedTo = now;

  // Unknown counts as several: a row too many is better than feedback that nobody hears about.
  if (!(await deps.hasOneRepository(issueId, workspacePath).catch(() => false))) return { issueId, found, state, prNumber: null, author };
  if (state.raised && now - (state.prReadAt ?? 0) < RAISED_PR_READ_INTERVAL_MS) return null;
  const pr = await deps.readPr(issueId);
  if (pr === null) return null;
  state.prReadAt = now;
  const why = settledByPr(found, pr);
  if (why !== null) {
    actions.push(...await settle(issueId, found, why, now, deps));
    return null;
  }
  return { issueId, found, state, prNumber: found.prNumber ?? pr.number, author };
}

/** `pan start` refuses an issue without a plan, so the other way is named too. */
const startHint = (issueId: string): string => `pan start ${issueId}, or a supervised pan handoff in its workspace when it has no plan`;

function flywheelMessage(cases: readonly OpenCase[]): string {
  const lines = cases.map(({ issueId, found, prNumber, author }) => {
    const read = found.feedbackPath ? ` Feedback: ${found.feedbackPath}.` : '';
    const act = author
      ? `Pass it on (pan tell ${author.session}), or start an agent (${startHint(issueId)}).`
      : `Start an agent (${startHint(issueId)}).`;
    return `- ${issueId}: ${subject(found, issueId, prNumber)}. ${act}${read} Reason: ${found.reason}`;
  });
  return `[Deacon] Feedback that no agent received. Settle each one this tick; the operator sees what is still open in ${UNDELIVERED_RAISE_AFTER_MS / 60_000} minutes.\n${lines.join('\n')}`;
}

/** Tell a running Flywheel about the cases nobody told it about yet, in one message. */
async function tellFlywheelFirst(cases: readonly OpenCase[], now: number, deps: UndeliveredFeedbackDeps, actions: string[]): Promise<void> {
  const untold = cases.filter(({ state }) => !state.told && !state.raised);
  if (untold.length === 0 || !(await deps.flywheelRunning())) return;
  const fresh: OpenCase[] = [];
  for (const open of untold) {
    const { issueId, found, state, prNumber } = open;
    // The key is spent before the message goes out, so a failing delivery is not repeated every minute.
    const outcome = await deps.emitOnce(
      { id: `${found.rowId}:flywheel`, source: 'cloister', level: 'info', audience: 'diagnostic', issueId, message: `Told the Flywheel: ${subject(found, issueId, prNumber)}` },
      `${found.rowId}:flywheel`,
    );
    if (!landed(outcome)) continue;
    state.told = true;
    if (outcome === 'duplicate') continue; // A process before this one told it.
    state.toldAt = now;
    fresh.push(open);
  }
  if (fresh.length === 0) return;
  const ids = fresh.map(({ issueId }) => issueId).join(', ');
  try {
    await deps.tellFlywheel(flywheelMessage(fresh));
    actions.push(`${ROUTINE}: told the Flywheel about undelivered feedback on ${ids}`);
  } catch (err) {
    actions.push(`${ROUTINE}: could not tell the Flywheel about ${ids}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function raise(open: OpenCase, now: number, deps: UndeliveredFeedbackDeps, actions: string[]): Promise<void> {
  const { issueId, found, state, prNumber, author } = open;
  if (state.raised || now - (state.toldAt ?? found.at) < UNDELIVERED_RAISE_AFTER_MS) return;
  const act = author ? 'Open the conversation that wrote the change, or start an agent.' : 'Start an agent to work on it.';
  const outcome = await deps.emitOnce({
    id: found.rowId,
    source: 'cloister',
    level: 'warn',
    audience: 'feed',
    needsYou: true,
    issueId,
    message: `${issueId} needs you: ${subject(found, issueId, prNumber)}. ${act}`,
    details: JSON.stringify({ reason: found.reason, ...(found.feedbackPath ? { feedbackPath: found.feedbackPath } : {}) }),
    ...(author ? { link: `/conv/${encodeURIComponent(author.name)}` } : {}),
  }, found.rowId);
  if (!landed(outcome)) return;
  state.raised = true;
  if (outcome !== 'duplicate') actions.push(`${ROUTINE}: told the operator that ${subject(found, issueId, prNumber)}`);
}

export async function watchUndeliveredFeedback(
  now = Date.now(),
  tick?: DeaconTickContext,
  overrides: Partial<UndeliveredFeedbackDeps> = {},
): Promise<string[]> {
  const deps: UndeliveredFeedbackDeps = { ...defaultDeps, ...(tick ? { listWorkspaces: () => tick.getWorkspaces() } : {}), ...overrides };
  const actions: string[] = [];
  const open: OpenCase[] = [];
  try {
    for (const workspace of withExternalReviewCheckouts(deps.listWorkspaces())) {
      const issueId = workspace.issueId?.toUpperCase();
      if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;
      try {
        const entries = readPipelineJournal(workspace.path);
        actions.push(...await tellFlywheelOfRepeatedBlockers(issueId, entries, now - FAILURE_ANNOUNCE_MAX_AGE_MS, deps));
        const cases = undeliveredCases(issueId, entries, now);
        for (const found of cases.settled) actions.push(...await settle(issueId, found, 'the pipeline moved on', now, deps));
        for (const found of cases.open) {
          const judged = await judge(issueId, workspace.path, found, now, deps, actions);
          if (judged) open.push(judged);
        }
      } catch (err) {
        console.warn(`[deacon-lite] Could not judge the undelivered feedback of ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await tellFlywheelFirst(open, now, deps, actions);
    for (const item of open) await raise(item, now, deps, actions);
  } catch (err) {
    console.error(`[deacon-lite] ${ROUTINE} failed:`, err);
  }
  return actions;
}
