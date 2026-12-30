/**
 * ConversationStatusSlot — the leading status glyph of a conversation row
 * (PAN-6564). It draws whatever `resolveConversationStatus` decided, in the
 * Broadsheet state colours: live is `--state-live` blue, needs-you amber,
 * errors and stalls `--state-stuck` red, idle a filled `--state-waiting` dot,
 * ended and offline a hollow muted ring.
 *
 * The glyph sits in a fixed-width box (12px flat, 10px nested; design brief
 * decision 9), so the title column starts at the same x on every row,
 * whatever the glyph.
 */

import { AlertCircle, Circle, FileCode, Globe, Hourglass, Loader2, Scissors, Search, Terminal, TriangleAlert, Wrench, Zap } from 'lucide-react';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { AwaitingInputIndicator } from '../AwaitingInputIndicator';
import { UsageLimitMark } from '../plan-usage/UsageLimitMark';
import { getPhaseLabel, isSpinnerPhase, toolNameToPhase } from '../../lib/workingPhase';
import type { ConversationStatus } from './conversationStatus';
import styles from './styles/command-deck.module.css';

// ─── WorkingSpinner ───────────────────────────────────────────────────────────

const PHASE_ICONS = {
  init:       Zap,
  thinking:   Loader2,
  bash:       Terminal,
  file:       FileCode,
  search:     Search,
  web:        Globe,
  agent:      Loader2,
  tool:       Wrench,
  processing: Loader2,
} as const;

export function WorkingSpinner({
  size,
  currentTool,
  'aria-label': ariaLabel,
}: {
  size: number;
  currentTool: string | null;
  'aria-label'?: string;
}) {
  const phase = currentTool ? toolNameToPhase(currentTool) : 'thinking';
  const Icon = PHASE_ICONS[phase];
  const label = getPhaseLabel(phase);
  const iconClass = isSpinnerPhase(phase)
    ? styles.conversationWorkingSpinner
    : styles.conversationWorkingPulse;
  return (
    <span title={label} style={{ display: 'contents' }}>
      <Icon
        size={size}
        className={iconClass}
        aria-label={ariaLabel ?? label}
      />
    </span>
  );
}

// ─── ConversationStatusSlot ──────────────────────────────────────────────────

export interface ConversationStatusSlotProps {
  /** The row's fields the glyphs read (structural, so this file never imports ConversationList). */
  conv: {
    name: string;
    currentTool?: string | null;
    pendingInputKinds?: ReadonlyArray<string>;
  };
  status: ConversationStatus;
  /** The usage-limit hold entry, when `status.kind` is `limited`. */
  limitEntry: UsageLimitHoldEntry | null;
  /** PAN-7110: `thread` (12 px) and `thread-small` (11 px) draw inside the thread row's own 14 px mark box. */
  variant: 'flat' | 'nested' | 'thread' | 'thread-small';
  /** Re-opens the conversation's pending dialog (AskUserQuestion, plan mode). */
  onReopenInput: (name: string) => void;
  /** PAN-7110: false draws the needs-you mark without a button (the phone, where the row tap opens it). */
  interactive?: boolean;
  onSelect: (name: string) => void;
}

function StatusGlyph({ conv, status, limitEntry, variant, onReopenInput, onSelect, interactive = true }: ConversationStatusSlotProps) {
  const size = variant === 'nested' ? 10 : variant === 'thread-small' ? 11 : 12;
  const dotSize = variant === 'nested' || variant === 'thread-small' ? 6 : 7;

  switch (status.variant) {
    case 'forking':
      return <Loader2 size={size} className={styles.conversationWorkingSpinner} aria-label={`Forking ${conv.name}`} />;
    case 'compacting':
      return (
        <span title="Compacting conversation history" style={{ display: 'contents' }}>
          <Scissors size={size} className={styles.conversationWorkingPulse} aria-label={`Compacting ${conv.name}`} />
        </span>
      );
    case 'working':
      return <WorkingSpinner size={size} currentTool={conv.currentTool ?? null} aria-label={`Agent working in ${conv.name}`} />;
    case 'setup':
      return (
        <span title={status.label} style={{ display: 'contents' }}>
          <Hourglass
            size={size}
            className={status.pulse ? styles.conversationPermissionAlert : styles.conversationWorkingPulse}
            aria-label={`${status.label}: ${conv.name}`}
          />
        </span>
      );
    case 'spawn-failed':
    case 'fork-failed':
      return (
        <span title={status.label} style={{ display: 'contents' }}>
          <AlertCircle size={size} className={styles.conversationStatusError} aria-label={`${status.label}: ${conv.name}`} />
        </span>
      );
    case 'permission':
      return (
        <span title={status.label} style={{ display: 'contents' }}>
          <TriangleAlert size={size} className={styles.conversationPermissionAlert} aria-label={`${status.label}: ${conv.name}`} />
        </span>
      );
    case 'pending-input':
      // PAN-1520 — conv has an open AskUserQuestion/plan-mode/etc. Pulses so
      // the row is spottable from a distance, and clicking it re-opens the
      // dialog: dismissing (or losing) the modal must never strand the
      // question with no way back to it.
      return (
        <AwaitingInputIndicator
          kinds={conv.pendingInputKinds}
          size={size}
          onClick={!interactive ? undefined : () => {
            // D13: an agent-request kind has no reopenable dialog payload —
            // requestAskUserQuestionReopen would be a dead click — so open
            // the conversation instead, where the pinned card answers it.
            const kinds = conv.pendingInputKinds ?? [];
            // PAN-5681: a pane choice menu (the usage-limit menu included) is
            // answered from the card in the conversation, so it opens that too.
            const hasDialog = kinds.includes('askUserQuestion') || kinds.includes('exitPlanMode') || kinds.includes('enterPlanMode');
            const answeredInConversation = ['secretRequest', 'machineLink', 'signInRequest', 'paneChoice', 'usageLimit'].some((k) => kinds.includes(k));
            if (answeredInConversation && !hasDialog) onSelect(conv.name);
            else onReopenInput(conv.name);
          }}
        />
      );
    case 'unsent':
      // PAN-7006: the first message sits unsent; the terminal is where one Enter sends it.
      return (
        <span title={status.label} style={{ display: 'contents' }}>
          <TriangleAlert size={size} className={styles.conversationPermissionAlert} aria-label={`${status.label}: ${conv.name}`} />
        </span>
      );
    case 'usage-limit':
      return limitEntry ? <UsageLimitMark entry={limitEntry} size={size} /> : null;
    case 'stalled':
      // PAN-7110: a lane row has no meta line to say "Stalled", so the mark names it.
      return <AlertCircle size={size} className={styles.conversationStalledIcon} role="img" aria-label={`${status.label}: ${conv.name}`} />;
    case 'background':
      return (
        <span title={status.label} style={{ display: 'contents' }}>
          <Hourglass size={size} className={styles.conversationWorkingPulse} aria-label={`${status.label}: ${conv.name}`} />
        </span>
      );
    case 'idle':
      return <Circle size={dotSize} className={`${styles.conversationDot} ${styles.conversationDotIdle}`} aria-label={`Idle: ${conv.name}`} />;
    case 'offline':
    case 'ended':
      return <Circle size={dotSize} className={`${styles.conversationDot} ${styles.conversationDotHollow}`} aria-label={`${status.label}: ${conv.name}`} />;
  }
}

export function ConversationStatusSlot(props: ConversationStatusSlotProps) {
  return (
    <span
      className={props.variant === 'thread' || props.variant === 'thread-small'
        ? 'inline-flex items-center justify-center'
        : `${styles.conversationStatusSlot} ${props.variant === 'nested' ? styles.conversationStatusSlotNested : ''}`}
      data-status-kind={props.status.kind}
    >
      <StatusGlyph {...props} />
    </span>
  );
}
