/**
 * PAN-2908 · C-DETAIL — assemble specialist chips from the reviewer sessions
 * of a convoy (full-mode) review run.
 *
 * A quick-mode review — the default `roles.review.mode` — runs one
 * `agent-<issue>-review` agent and no per-role lanes, so it yields no chips.
 * The strip never invents lanes that did not run: before this rule every
 * quick review showed four "queued · starts when the convoy slot frees"
 * cards that could never start (the server-side twin is PAN-3675/PAN-4123 in
 * `reviewer-tree.ts`).
 *
 * The sessions come from the server (`useReviewSessions`), which keeps only
 * the current run's lanes. Never build them from agent ids: a per-role agent
 * record can be left over from an earlier convoy run.
 */
import type { SessionNode } from '@overdeck/contracts';
import type { SpecialistChip, SpecialistStatus, SpecialistVerdict } from './SpecialistStrip';

export const REVIEW_SPECIALIST_ROLES = ['security', 'correctness', 'performance', 'requirements'] as const;

function verdictOf(session: SessionNode | undefined): SpecialistVerdict | null {
  const result = session?.roundMetadata?.latestReviewResult;
  if (result === 'APPROVED' || result === 'CHANGES_REQUESTED') return result;
  return null;
}

function statusOf(session: SessionNode): SpecialistStatus {
  if (session.status === 'error' || session.roundMetadata?.latestStatus === 'failed') return 'failed';
  if (session.presence === 'active' || session.presence === 'idle') return 'running';
  return 'done';
}

function lastLineOf(session: SessionNode): string {
  const verdict = verdictOf(session);
  const round = session.roundMetadata?.latestRound;
  if (verdict === 'APPROVED') return `approved${round ? ` · round ${round}` : ''}`;
  if (verdict === 'CHANGES_REQUESTED') return `changes requested${round ? ` · round ${round}` : ''}`;
  if (session.presence === 'active' || session.presence === 'idle') return 'reviewing now…';
  return 'review complete';
}

/**
 * One chip per known specialist role, ordered canonically — but only for a
 * convoy run, proven by at least one per-role reviewer session. A role of
 * that run with no session yet is queued only while the review agent
 * (`type: 'review'`) is live; once it has ended, that lane will never start,
 * so it gets no chip. No reviewer session means no convoy ran (quick mode),
 * so there are no chips: the review agent's own conversation carries the
 * verdict.
 */
export function deriveSpecialistChips(reviewerSessions: SessionNode[]): SpecialistChip[] {
  const byRole = new Map<string, SessionNode>();
  for (const session of reviewerSessions) {
    if (session.type === 'reviewer' && session.role) byRole.set(session.role, session);
  }
  if (byRole.size === 0) return [];
  const reviewLive = reviewerSessions.some((session) =>
    session.type === 'review' && (session.presence === 'active' || session.presence === 'idle'));
  const roles = new Set<string>(reviewLive ? [...REVIEW_SPECIALIST_ROLES, ...byRole.keys()] : byRole.keys());
  return [...roles].map((role): SpecialistChip => {
    const session = byRole.get(role);
    if (!session) {
      return { id: role, name: `review.${role}`, status: 'queued', verdict: null, lastLine: 'starts when the convoy slot frees', hasConversation: false };
    }
    return {
      id: role,
      name: `review.${role}`,
      status: statusOf(session),
      verdict: verdictOf(session),
      lastLine: lastLineOf(session),
      model: session.model,
      hasConversation: true,
    };
  }).sort((a, b) => {
    const ai = REVIEW_SPECIALIST_ROLES.indexOf(a.id as (typeof REVIEW_SPECIALIST_ROLES)[number]);
    const bi = REVIEW_SPECIALIST_ROLES.indexOf(b.id as (typeof REVIEW_SPECIALIST_ROLES)[number]);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
}
