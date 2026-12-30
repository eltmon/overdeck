/**
 * The words for who works on an issue (PAN-7562): "Building: Fix login",
 * "Waiting: Fix login" or "Stalled: no agent since Dec 25". Every surface takes
 * them from here, so the same issue reads the same on Home, on Work, in the left
 * list and on its own page. `issueStanding` in `pipeline-helpers.ts` decides
 * which of them an issue gets; it imports this module, so never import it here.
 */
import { ISSUE_WORDS, type SessionNode } from '@overdeck/contracts';
import type { IssueBuilder } from '../../lib/issueBuilders';

export interface IssueStanding {
  kind: 'planning' | 'building' | 'waiting' | 'stalled';
  /** The full words, for example "Building: Fix login". */
  text: string;
  /** The hover text. */
  title: string;
  /** Since when a waiting conversation waits or a stalled issue rests, in epoch ms; null: not known (PAN-7647). */
  sinceMs?: number | null;
  /** The conversation in `text`. */
  link?: { text: string; href: string };
}

export function hasActivePlanningSession(sessions?: readonly SessionNode[]): boolean {
  if (!sessions) return false;
  return sessions.some(
    (session) => session.type === 'planning' && (session.presence === 'active' || session.presence === 'idle'),
  );
}

/** A planner is at work, and the state of the issue does not say so yet (PAN-7616). */
export const PLANNING_STANDING: IssueStanding = { kind: 'planning', text: ISSUE_WORDS.planning, title: 'A planning agent is writing the plan for this issue.' };

export function builderStanding(builder: IssueBuilder): IssueStanding {
  return {
    kind: builder.kind,
    text: builder.kind === 'building' ? `${ISSUE_WORDS.building}: ${builder.name}` : `Waiting: ${builder.name}`,
    title: builder.hint,
    sinceMs: builder.sinceMs ?? null,
    link: { text: builder.name, href: builder.href },
  };
}

/** `sinceMs` is the newest known activity, 0 when none is known. The year follows when it is not this year. */
export function stalledStanding(sinceMs: number, now: number): IssueStanding {
  const since = new Date(sinceMs);
  const date = since.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(since.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
  return {
    kind: 'stalled',
    text: sinceMs > 0 ? `Stalled: no agent since ${date}` : 'Stalled: no agent',
    title: 'It was started, but no agent or conversation works on it.',
    sinceMs: sinceMs || null,
  };
}
