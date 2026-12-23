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

/** Which glyph draws the status; one per row of the priority table. */
export type ConversationStatusVariant =
  | 'forking'
  | 'spawn-failed'
  | 'fork-failed'
  | 'permission'
  | 'usage-limit'
  | 'pending-input'
  | 'unsent'
  | 'stalled'
  | 'compacting'
  | 'working'
  | 'background'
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
  /** PAN-7006: the first message was delivered but never started a turn. */
  firstMessageUnsent?: boolean | null;
  /** PAN-7020: background Bash tasks still running after the turn ended. */
  runningBackgroundTaskCount?: number | null;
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
  /** The glyph to draw. The slot switches on this, never on `label` copy. */
  variant: ConversationStatusVariant;
  /** Tooltip and accessible label for the status glyph. */
  label: string;
  /** The glyph pulses to draw the eye. */
  pulse: boolean;
  /** The meta line's ACTIVITY word; null means show the relative time. */
  activityWord: string | null;
}

const ACTIVITY_WORD: Partial<Record<ConversationStatusKind, string>> = {
  live: 'Working',
  'needs-you': 'Needs you',
  limited: 'Limited',
};

function status(kind: ConversationStatusKind, variant: ConversationStatusVariant, label: string, pulse = false): ConversationStatus {
  return { kind, variant, label, pulse, activityWord: ACTIVITY_WORD[kind] ?? null };
}

/** Resolves a row's status, highest priority first (PRD §4.3). */
export function resolveConversationStatus(input: ConversationStatusInput): ConversationStatus {
  // Any fork status but 'failed' is in flight ('summarizing', 'spawning',
  // 'injecting', 'handoff', …), the same rule the list, the lifecycle sweeper
  // and the row's fork badge use.
  if (input.forkStatus && input.forkStatus !== 'failed') return status('live', 'forking', 'Forking');
  if (input.spawnError) return status('error', 'spawn-failed', 'Spawn failed');
  if (input.forkStatus === 'failed') return status('error', 'fork-failed', 'Fork failed');
  if (input.isAwaitingPermission) return status('needs-you', 'permission', 'Waiting for your permission', true);
  if (input.usageLimited) return status('limited', 'usage-limit', 'Blocked on usage limit');
  if ((input.pendingInputCount ?? 0) > 0) return status('needs-you', 'pending-input', 'Needs your input', true);
  if (input.firstMessageUnsent && input.sessionAlive) {
    return status('needs-you', 'unsent', 'First message not sent: open the terminal', true);
  }
  if (input.stalledSince) return status('stuck', 'stalled', 'Agent stalled');
  if (input.isCompacting) return status('live', 'compacting', 'Compacting', true);
  if (input.isWorking) {
    return status('live', 'working', input.currentTool ? getPhaseLabel(toolNameToPhase(input.currentTool)) : getPhaseLabel('thinking'));
  }
  // PAN-7020: the turn ended but a background command it started still runs.
  const waiting = input.runningBackgroundTaskCount ?? 0;
  if (input.sessionAlive && waiting > 0) {
    return {
      kind: 'live',
      variant: 'background',
      label: `Waiting on ${waiting} background ${waiting === 1 ? 'task' : 'tasks'}`,
      pulse: false,
      activityWord: 'Waiting',
    };
  }
  if (input.offlineLinked) return status('offline', 'offline', 'Offline');
  if (input.sessionAlive) return status('idle', 'idle', 'Idle');
  return status('ended', 'ended', 'Ended');
}
