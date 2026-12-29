/**
 * The words a session row shows: what the session does now, or how it ended
 * (PAN-7454). Every row component calls this, so two rows of one session
 * cannot disagree. Pure: `useSessionActivityWords` reads the store for it.
 */
import { connectionBreakText, type Activity, type ConnectionBreakEntry, type PrReviewState, type SessionNode } from '@overdeck/contracts';
import type { SessionOutcome } from './sessionOutcome';

/** `live`: the machine works. `waiting`: a person is asked. `attention`: something went wrong. */
export type SessionActivityTone = 'quiet' | 'live' | 'waiting' | 'attention';

/** Text colour of a tone, for surfaces styled with utility classes. */
export const SESSION_TONE_TEXT: Record<SessionActivityTone, string> = {
  quiet: 'text-muted-foreground',
  live: 'text-info-foreground',
  waiting: 'text-warning-foreground',
  attention: 'text-destructive-foreground',
};

export interface SessionActivityWords {
  text: string;
  tone: SessionActivityTone;
}

export interface SessionActivityFacts {
  /** How an ended session ended; null while it is live. */
  outcome: SessionOutcome | null;
  prReviewState?: PrReviewState;
  /** What the harness hooks reported last. */
  activity?: Activity;
  /** PAN-7651: its last turn ended because the connection to Claude broke. */
  connectionBreak?: Pick<ConnectionBreakEntry, 'state'> | null;
}

const TEST_RUNNERS = new Set<SessionNode['type']>(['review', 'reviewer', 'test']);

/** First match wins; the table is in docs/ISSUE-VIEW.md. */
export function sessionActivityWords(
  node: Pick<SessionNode, 'type' | 'presence' | 'awaitingInput' | 'runningBackgroundTaskCount'>,
  { outcome, prReviewState, activity, connectionBreak }: SessionActivityFacts,
): SessionActivityWords {
  if (node.presence === 'ended') {
    if (!outcome || outcome.kind === 'ended') return { text: 'ended', tone: 'quiet' };
    if (outcome.kind === 'ended-unexpectedly') return { text: 'ended unexpectedly', tone: 'attention' };
    return { text: `ended · ${outcome.label.toLowerCase()}`, tone: 'quiet' };
  }
  if (connectionBreak) return { text: connectionBreakText(connectionBreak), tone: connectionBreak.state === 'gave-up' ? 'attention' : 'waiting' };
  if (node.awaitingInput === true || activity === 'waiting') return { text: 'waiting for you', tone: 'waiting' };
  if (node.presence === 'suspended') return { text: 'paused', tone: 'waiting' };
  if (node.presence === 'active' || activity === 'working' || activity === 'thinking') return { text: 'working', tone: 'live' };
  if ((node.runningBackgroundTaskCount ?? 0) > 0) {
    return { text: TEST_RUNNERS.has(node.type) ? 'waiting for its tests' : 'waiting for a command it started', tone: 'live' };
  }
  if (node.type === 'review' && prReviewState === 'approved') return { text: 'approved', tone: 'quiet' };
  if (node.type === 'review' && prReviewState === 'changes-requested') return { text: 'changes requested', tone: 'quiet' };
  return { text: 'idle', tone: 'quiet' };
}
