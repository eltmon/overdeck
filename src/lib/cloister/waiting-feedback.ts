/**
 * deliverWaitingFeedback (PAN-8472): the deacon-lite routine that delivers the
 * feedback that waited for memory.
 *
 * A relay that finds too little memory to start the work agent journals a
 * `feedback.waiting` entry with the message (feedback-delivery-record.ts). The
 * pipeline journal is the only record, so a restart loses nothing. Each patrol
 * takes, for each issue, the newest waiting entry of each kind that nothing has
 * overtaken:
 *
 * - the journal went on (`movedOn`, as for undelivered feedback), or the same
 *   kind was then reported as undelivered;
 * - the pull request is merged, closed, replaced or has a newer commit. A draft
 *   ends nothing, because checks fail on a draft too, and an approval does not
 *   end an entry that is advice on an approved pull request.
 *
 * The oldest of these goes first. While the resolver still answers "waits for
 * memory" the next one is asked, because its agent may be running. One patrol
 * makes at most one delivery attempt, and so starts at most one agent.
 */
import { existsSync } from 'node:fs';

import type { MessageDeliveryOutcome } from '../agents/messaging.js';
import { isIssueResting } from '../projects/resting-issue.js';
import { withExternalReviewCheckouts } from '../workspace-manager/issue-members.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import { deliverRepair } from './conflict-repair.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import { recordFeedbackDelivered, recordFeedbackUndelivered, type VerdictFeedbackKind } from './feedback-delivery-record.js';
import { resolveIssueFeedbackTarget, type IssueFeedbackTarget } from './feedback-target.js';
import { appendPipelineEntry, readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { feedbackHead, hasOneRepository, movedOn, readPrLocally, settledByPr } from './undelivered-feedback-patrol.js';
import { VERIFICATION_STUCK_PAUSE_PREFIX } from './verification-escalation.js';

const ROUTINE = 'deliverWaitingFeedback';

/** The sender a message of each kind goes out as, as its relay sends it. */
const MESSAGE_SOURCE: Readonly<Record<VerdictFeedbackKind, string>> = {
  review: 'review-verdict',
  coderabbit: 'coderabbit-feedback',
  uat: 'internal',
  ci: 'internal',
  verification: 'internal',
  conflict: 'conflict-repair',
};

export interface WaitingCase {
  readonly issueId: string;
  readonly workspacePath: string;
  readonly kind: VerdictFeedbackKind;
  readonly at: string;
  readonly message: string;
  readonly dedupKey: string;
  readonly source: string;
  /** The commit the feedback is about, possibly abbreviated. */
  readonly head: string | null;
  /** What the relay journals with a delivery of this kind. */
  readonly details: Record<string, unknown>;
}

type PrRead = NonNullable<Awaited<ReturnType<typeof readPrLocally>>>;

export interface WaitingFeedbackDeps {
  listWorkspaces: () => ReadonlyArray<{ issueId?: string | null; path: string }>;
  isResting: (issueId: string) => boolean;
  /** Whether the issue has one repository, so that one pull request speaks for all of it. */
  hasOneRepository: (issueId: string, workspacePath: string) => Promise<boolean>;
  /** Null when the pull request could not be read. */
  readPr: (issueId: string) => Promise<PrRead | null>;
  resolveTarget: (issueId: string, options: { itemId?: string; keepPause?: (reason: string) => boolean }) => Promise<IssueFeedbackTarget>;
  deliver: (agentId: string, message: string, dedupKey: string, source: string) => Promise<MessageDeliveryOutcome>;
}

const defaultDeps: WaitingFeedbackDeps = {
  listWorkspaces: () => withExternalReviewCheckouts(listOurWorkspaces()),
  isResting: isIssueResting,
  hasOneRepository,
  readPr: readPrLocally,
  resolveTarget: (issueId, options) => resolveIssueFeedbackTarget(issueId, options),
  deliver: deliverRepair,
};

/** Entries whose wait this process has reported, so that a wait is logged once. */
const reportedWaits = new Set<string>();

export function __resetWaitingFeedbackForTests(): void {
  reportedWaits.clear();
}

const textOf = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null;

function endsWait(later: PipelineJournalEntry, kind: VerdictFeedbackKind): boolean {
  if (kind === 'conflict' && (later.type === 'conflict.repair-requested' || later.type === 'conflict.repair-escalated')) return true;
  return movedOn(later, kind) || (later.type === 'feedback.undelivered' && later.data?.['kind'] === kind);
}

/** The newest waiting entry of each kind in one journal that nothing in it has ended. */
export function waitingCases(issueId: string, workspacePath: string, entries: readonly PipelineJournalEntry[]): WaitingCase[] {
  const cases: WaitingCase[] = [];
  const seen = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== 'feedback.waiting') continue;
    const { kind: rawKind, dedupKey: rawKey, message: rawMessage, reason: _reason, ...details } = entry.data ?? {};
    const kind = textOf(rawKind) as VerdictFeedbackKind | null;
    const dedupKey = textOf(rawKey);
    const message = textOf(rawMessage);
    if (!kind || !(kind in MESSAGE_SOURCE) || seen.has(kind)) continue;
    seen.add(kind);
    if (!dedupKey || !message || entries.slice(index + 1).some((later) => endsWait(later, kind))) continue;
    cases.push({
      issueId, workspacePath, kind, at: entry.at, message, dedupKey, details,
      source: entry.source ?? ROUTINE,
      head: feedbackHead(entries, index, kind),
    });
  }
  return cases;
}

/** Whether the pull request has overtaken the feedback. An unreadable one has not. */
async function overtaken(waiting: WaitingCase, deps: WaitingFeedbackDeps): Promise<boolean> {
  if (!(await deps.hasOneRepository(waiting.issueId, waiting.workspacePath).catch(() => false))) return false;
  const pr = await deps.readPr(waiting.issueId);
  if (!pr) return false;
  const prNumber = waiting.details['prNumber'];
  return settledByPr(
    { kind: waiting.kind, head: waiting.head, prNumber: typeof prNumber === 'number' ? prNumber : null },
    { ...pr, draft: false, ...(waiting.details['stage'] === 'approved' ? { approved: false } : {}) },
  ) !== null;
}

/** Ask for the agent and send it the message. Null while it waits for memory; else what came of the one attempt. */
async function attempt(waiting: WaitingCase, deps: WaitingFeedbackDeps): Promise<string | null> {
  const { issueId, workspacePath, kind, dedupKey, source, details } = waiting;
  const name = `${issueId}'s ${kind} feedback`;
  const fail = (reason: string): string => {
    recordFeedbackUndelivered(workspacePath, { issueId, kind, dedupKey, reason, source, details });
    return `${ROUTINE}: ${name} was not delivered: ${reason}`;
  };
  try {
    const itemId = textOf(details['slotItemId']);
    const target = await deps.resolveTarget(issueId, {
      ...(itemId ? { itemId } : {}),
      // The verification doors keep the stuck pause, whenever their message goes out.
      ...(kind === 'verification' || kind === 'ci'
        ? { keepPause: (reason: string) => reason.startsWith(VERIFICATION_STUCK_PAUSE_PREFIX) }
        : {}),
    });
    if ('waitsForMemory' in target) return null;
    if ('needsYou' in target) return fail(target.reason);
    const outcome = await deps.deliver(target.agentId, waiting.message, dedupKey, MESSAGE_SOURCE[kind]);
    if (!outcome.delivered) return fail(`Feedback delivery to ${target.agentId} failed: ${outcome.reason ?? 'delivery was not accepted'}`);
    // The conflict patrol counts its own entry type, so a conflict message is journaled as that.
    if (kind === 'conflict') {
      appendPipelineEntry(workspacePath, { type: 'conflict.repair-requested', issueId, source, data: { ...details, agentId: target.agentId } });
    } else {
      recordFeedbackDelivered(workspacePath, { issueId, kind, dedupKey, agentId: target.agentId, source, details });
    }
    return `${ROUTINE}: delivered ${name} to ${target.agentId}`;
  } catch (err) {
    return fail(`Feedback delivery failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function deliverWaitingFeedback(
  tick?: DeaconTickContext,
  overrides: Partial<WaitingFeedbackDeps> = {},
): Promise<string[]> {
  const deps: WaitingFeedbackDeps = {
    ...defaultDeps,
    ...(tick ? { listWorkspaces: () => withExternalReviewCheckouts(tick.getWorkspaces()) } : {}),
    ...overrides,
  };
  const actions: string[] = [];
  const waiting: WaitingCase[] = [];
  try {
    for (const workspace of deps.listWorkspaces()) {
      const issueId = workspace.issueId?.toUpperCase();
      if (!issueId || !existsSync(workspace.path) || deps.isResting(issueId)) continue;
      waiting.push(...waitingCases(issueId, workspace.path, readPipelineJournal(workspace.path)));
    }
    waiting.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    for (const next of waiting) {
      try {
        if (await overtaken(next, deps)) continue;
        const action = await attempt(next, deps);
        if (action !== null) {
          actions.push(action);
          break;
        }
        const key = `${next.workspacePath}:${next.at}`;
        if (reportedWaits.has(key)) continue;
        reportedWaits.add(key);
        actions.push(`${ROUTINE}: ${next.issueId}'s ${next.kind} feedback waits until memory is free`);
      } catch (err) {
        console.warn(`[deacon-lite] Could not judge the waiting feedback of ${next.issueId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    console.error(`[deacon-lite] ${ROUTINE} failed:`, err);
  }
  return actions;
}
