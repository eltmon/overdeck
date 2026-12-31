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

import { permissionWaitLabel, type ConversationStartWait } from '@overdeck/contracts';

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
  /** The reason a fork failed, for the activity word's tooltip (PAN-7110). */
  forkError?: string | null;
  spawnError?: string | null;
  /** PAN-8169: what a conversation that has not started yet waits for. */
  startWait?: ConversationStartWait | null;
  stalledSince?: string | null;
  isWorking?: boolean | null;
  currentTool?: string | null;
  sessionAlive?: boolean | null;
  pendingInputCount?: number | null;
  pendingAskUserQuestion?: { toolUseId: string } | null;
  /** PAN-7006: the first message was delivered but never started a turn. */
  firstMessageUnsent?: boolean | null;
  /** PAN-7020: background Bash tasks still running after the turn ended. */
  runningBackgroundTaskCount?: number | null;
  /** PAN-7057: a tool call has waited for permission since then. */
  approvalWaitingSince?: string | null;
  /** For the wait's age. */
  nowMs?: number;
  /** Store flag: the session waits on a permission prompt. */
  isAwaitingPermission: boolean;
  /** Store flag: the session is compacting its history. */
  isCompacting: boolean;
  /** A usage-limit hold entry exists for the session. */
  usageLimited: boolean;
  /** PAN-7651: what the row says of a broken connection to Claude; null or absent without one. */
  connectionBreak?: string | null;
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
  /** PAN-7057: "Waiting for approval, 22 h", which the row shows in place of its meta line; null otherwise. */
  approvalWait: string | null;
  /** PAN-7110: the reason behind the activity word (a spawn or fork error, a stall, a fork step), for its tooltip; null otherwise. */
  detail: string | null;
}

const ACTIVITY_WORD: Partial<Record<ConversationStatusKind, string>> = {
  live: 'Working',
  'needs-you': 'Needs you',
  limited: 'Limited',
};

/** PAN-7110: these variants name themselves on the meta line instead of the kind's word. */
const VARIANT_ACTIVITY_WORD: Partial<Record<ConversationStatusVariant, string>> = {
  stalled: 'Stalled',
  'spawn-failed': 'Spawn failed',
  'fork-failed': 'Fork failed',
};

/** PAN-7110: the fork progress word, as the row's fork chip has always said it. */
function forkProgressWord(forkStatus: string): string {
  if (forkStatus === 'summarizing') return 'Summarizing…';
  if (forkStatus === 'spawning') return 'Spawning…';
  if (forkStatus === 'handoff') return 'Handing off…';
  return 'Injecting…';
}

function formatStalledTime(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function approvalStatus(variant: 'permission' | 'pending-input', input: ConversationStatusInput): ConversationStatus {
  const label = permissionWaitLabel(input.approvalWaitingSince, input.nowMs ?? Date.now());
  return { ...status('needs-you', variant, label, true), approvalWait: label };
}

function status(kind: ConversationStatusKind, variant: ConversationStatusVariant, label: string, pulse = false, detail: string | null = null): ConversationStatus {
  return { kind, variant, label, pulse, activityWord: VARIANT_ACTIVITY_WORD[variant] ?? ACTIVITY_WORD[kind] ?? null, approvalWait: null, detail };
}

/** PAN-8169: a conversation that waits for its first start. Its line is the tooltip. */
function startWaitStatus({ state, line }: ConversationStartWait): ConversationStatus {
  if (state === 'needs-you') return status('needs-you', 'pending-input', line, true, line);
  if (state === 'failed') return { ...status('error', 'spawn-failed', 'Did not start', false, line), activityWord: 'Did not start' };
  return { ...status('live', 'forking', 'Getting ready', false, line), activityWord: 'Getting ready' };
}

/** Resolves a row's status, highest priority first (PRD §4.3). */
export function resolveConversationStatus(input: ConversationStatusInput): ConversationStatus {
  // Any fork status but 'failed' is in flight ('summarizing', 'spawning',
  // 'injecting', 'handoff', …), the same rule the list, the lifecycle sweeper
  // and the row's fork badge use.
  if (input.forkStatus && input.forkStatus !== 'failed') {
    return { ...status('live', 'forking', 'Forking', false, `Fork: ${input.forkStatus}`), activityWord: forkProgressWord(input.forkStatus) };
  }
  if (input.startWait) return startWaitStatus(input.startWait);
  if (input.spawnError) return status('error', 'spawn-failed', 'Spawn failed', false, input.spawnError);
  if (input.forkStatus === 'failed') return status('error', 'fork-failed', 'Fork failed', false, input.forkError || 'Fork failed');
  // A Codex approval keeps the pending-input glyph: its dialog opens from there.
  const codexApproval = input.pendingAskUserQuestion?.toolUseId.startsWith('codex-approval:') ?? false;
  if (input.isAwaitingPermission || (input.approvalWaitingSince && !codexApproval)) return approvalStatus('permission', input);
  if (input.usageLimited) return status('limited', 'usage-limit', 'Blocked on usage limit');
  if (input.connectionBreak) return { ...status('stuck', 'stalled', input.connectionBreak, false, input.connectionBreak), activityWord: 'Connection broke' };
  if (input.approvalWaitingSince) return approvalStatus('pending-input', input);
  if ((input.pendingInputCount ?? 0) > 0) return status('needs-you', 'pending-input', 'Needs your input', true);
  if (input.firstMessageUnsent && input.sessionAlive) {
    return status('needs-you', 'unsent', 'First message not sent: open the terminal', true);
  }
  if (input.stalledSince) {
    return status('stuck', 'stalled', 'Agent stalled', false, `Waiting on agent: no activity since ${formatStalledTime(input.stalledSince)}`);
  }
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
      approvalWait: null,
      detail: null,
    };
  }
  if (input.offlineLinked) return status('offline', 'offline', 'Offline');
  if (input.sessionAlive) return status('idle', 'idle', 'Idle');
  return status('ended', 'ended', 'Ended');
}
