/**
 * conversationStatus — the one status resolver for a conversation row
 * (PAN-6564). A pure function of the row's own fields and the store flags the
 * row already reads, so the status glyph (`ConversationStatusSlot`) and the
 * meta line's ACTIVITY word come from one answer and can never disagree.
 *
 * Design reference: t3code's priority-ordered, pure `resolveThreadStatusPill`
 * (apps/web/src/components/Sidebar.logic.ts @ 61524cc81b). This is a
 * re-implementation of that pattern for Overdeck's fields and `--state-*`
 * colour law, not a copy.
 *
 * Imports no React and no store: callers pass the store flags in.
 */

import { getPhaseLabel, toolNameToPhase } from '../../lib/workingPhase';

export type ConversationStatusKind =
  | 'live'
  | 'error'
  | 'needs-you'
  | 'limited'
  | 'stuck'
  | 'offline'
  | 'idle'
  | 'ended';

export interface ConversationStatusInput {
  forkStatus?: string | null;
  spawnError?: string | null;
  stalledSince?: string | null;
  isWorking?: boolean | null;
  currentTool?: string | null;
  sessionAlive?: boolean | null;
  pendingInputCount?: number | null;
  /** Store flag: the session waits on a permission prompt. */
  isAwaitingPermission: boolean;
  /** Store flag: the session is compacting its history. */
  isCompacting: boolean;
  /** A usage-limit hold entry exists for the session. */
  usageLimited: boolean;
  /** A linked row whose machine is offline. */
  offlineLinked: boolean;
}

export interface ConversationStatus {
  kind: ConversationStatusKind;
  /** Tooltip and accessible label for the status glyph. */
  label: string;
  /** The glyph pulses to draw the eye. */
  pulse: boolean;
  /** The meta line's ACTIVITY word; null means show the relative time. */
  activityWord: string | null;
}

const IN_FLIGHT_FORK = new Set(['summarizing', 'spawning', 'injecting']);

const ACTIVITY_WORD: Partial<Record<ConversationStatusKind, string>> = {
  live: 'Working',
  'needs-you': 'Needs you',
  limited: 'Limited',
};

function status(kind: ConversationStatusKind, label: string, pulse = false): ConversationStatus {
  return { kind, label, pulse, activityWord: ACTIVITY_WORD[kind] ?? null };
}

/** Resolves a row's status, highest priority first (PRD §4.3). */
export function resolveConversationStatus(input: ConversationStatusInput): ConversationStatus {
  if (input.forkStatus && IN_FLIGHT_FORK.has(input.forkStatus)) return status('live', 'Forking');
  if (input.spawnError) return status('error', 'Spawn failed');
  if (input.forkStatus === 'failed') return status('error', 'Fork failed');
  if (input.isAwaitingPermission) return status('needs-you', 'Waiting for your permission', true);
  if (input.usageLimited) return status('limited', 'Blocked on usage limit');
  if ((input.pendingInputCount ?? 0) > 0) return status('needs-you', 'Needs your input', true);
  if (input.stalledSince) return status('stuck', 'Agent stalled');
  if (input.isCompacting) return status('live', 'Compacting', true);
  if (input.isWorking) {
    return status('live', input.currentTool ? getPhaseLabel(toolNameToPhase(input.currentTool)) : getPhaseLabel('thinking'));
  }
  if (input.offlineLinked) return status('offline', 'Offline');
  if (input.sessionAlive) return status('idle', 'Idle');
  return status('ended', 'Ended');
}
