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
 */
import type { SessionNode } from '@overdeck/contracts';
import type { SpecialistChip, SpecialistStatus, SpecialistVerdict } from './SpecialistStrip';

export const REVIEW_SPECIALIST_ROLES = ['security', 'correctness', 'performance', 'requirements'] as const;

const REVIEWER_ID_ROLE = /-review-([a-z]+)$/i;

/**
 * Adapt legacy Agent records (drawer) to reviewer SessionNodes: specialists
 * register as agents named agent-<issue>-review-<role>. Supervisors and the
 * bare coordinator agent don't get chips — they aren't verdict reviewers.
 */
export function agentsToReviewerSessions(agents: readonly { id: string; status: string; model?: string; startedAt?: string }[]): SessionNode[] {
  const out: SessionNode[] = [];
  for (const agent of agents) {
    const match = REVIEWER_ID_ROLE.exec(agent.id);
    if (!match) continue;
    const role = match[1].toLowerCase();
    if (role === 'supervisor') continue;
    const live = agent.status === 'running' || agent.status === 'starting' || agent.status === 'healthy';
    out.push({
      type: 'reviewer',
      role,
      sessionId: agent.id,
      model: agent.model ?? '',
      status: agent.status === 'error' || agent.status === 'failed' ? 'error' : live ? 'running' : 'stopped',
      presence: live ? 'active' : 'ended',
      startedAt: agent.startedAt ?? '',
    } as SessionNode);
  }
  return out;
}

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
 * convoy run, proven by at least one per-role reviewer session. Roles of that
 * run with no session yet are queued. No reviewer session means no convoy
 * ran (quick mode), so there are no chips: the review agent's own
 * conversation carries the verdict.
 */
export function deriveSpecialistChips(reviewerSessions: SessionNode[]): SpecialistChip[] {
  const byRole = new Map<string, SessionNode>();
  for (const session of reviewerSessions) {
    if (session.type === 'reviewer' && session.role) byRole.set(session.role, session);
  }
  if (byRole.size === 0) return [];
  const roles = new Set<string>([...REVIEW_SPECIALIST_ROLES, ...byRole.keys()]);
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
