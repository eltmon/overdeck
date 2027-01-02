/**
 * PAN-8472: which feedback of one pipeline journal still waits, and what ends a
 * wait. Pure reading of entries, so that the Flywheel board can ask without the
 * code that starts and messages agents.
 */
import type { VerdictFeedbackKind } from './feedback-delivery-record.js';
import type { PipelineJournalEntry } from './pipeline-journal.js';

export type UndeliveredKind = 'review' | 'uat' | 'coderabbit' | 'ci' | 'verification' | 'conflict';

const VERDICT_TYPE: Partial<Record<UndeliveredKind, PipelineJournalEntry['type']>> = { review: 'review.verdict', uat: 'uat.verdict' };

const textOf = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null;

function headOf(entry: PipelineJournalEntry): string | null {
  const head = textOf(entry.data?.['headSha']) ?? textOf(entry.data?.['head']) ?? textOf(entry.data?.['anchor']);
  return head !== null && /^[0-9a-f]{7,40}$/i.test(head) ? head.toLowerCase() : null;
}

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

/** The sender a message of each kind goes out as, as its relay sends it. */
export const MESSAGE_SOURCE: Readonly<Record<VerdictFeedbackKind, string>> = {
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
      source: entry.source ?? 'deliverWaitingFeedback',
      head: feedbackHead(entries, index, kind),
    });
  }
  return cases;
}
