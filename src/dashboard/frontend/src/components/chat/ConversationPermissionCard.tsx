/**
 * PAN-6195 — a conversation's pending Claude Code permission prompt, answered
 * inside its conversation view.
 *
 * This replaces the PAN-4278 `TerminalPermissionDialog` modal, which popped
 * over whatever page was open and showed the server's parse of the pane — and
 * a long, wrapped or clipped prompt came out unreadable. The card sits above
 * the composer:
 *
 *  - a whole, signed, unclipped prompt (`permissionPromptView` → 'inline')
 *    shows every row the pane drew, Claude Code's safety reason verbatim
 *    (when it has one) and the allow-always scope, with one-click Allow once /
 *    Allow always / Deny, sent as arrows + Enter through
 *    POST /api/conversations/:id/permission;
 *  - anything the server could not parse in full ('terminal': unanswerable,
 *    unsigned, clipped, or with no detail lines) offers only "Open terminal",
 *    where Claude Code draws the prompt exactly and the operator answers it
 *    there.
 *
 * After a successful answer the card stays in "Confirming…" until a later poll
 * stops reporting that prompt — it never hides a prompt optimistically. The
 * feed comes from the shared `['conv-ask-user-question']` query, so the card
 * adds no polling.
 *
 * PAN-8432: a screen reader hears the command and the reason once. The card
 * hands them to the announcer, and a shown toast takes them back, so the card
 * speaks where no toast shows: on the phone, in a separate window, and while
 * notifications are paused. Each answer button is described by both.
 */
import { LATE_PERMISSION_ANSWER_MS, permissionWaitLabel } from '@overdeck/contracts';
import { useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../../lib/needsYouPush';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { useNow } from '../../hooks/useNow';
import { announce } from '../../lib/announcer';
import { LatePermissionNotConfirmed } from '../../lib/latePermission';
import { respondToTerminalPermission } from '../../lib/terminalPermissionAnswer';
import { useTerminalFocusRequest } from '../../lib/terminalFocusRequest';
import { usePermissionDismissals } from '../../lib/permissionDismissals';
import { permissionAnnounceKey, permissionDetail } from '../../lib/permissionSpeech';
import { fetchConversationPendingInput } from '../../lib/useDecisions';
import {
  permissionPromptView,
  terminalPermissionKey,
  type TerminalPendingPermission,
  type TerminalPermissionChoice,
} from '../../lib/permissionPromptView';
import styles from '../styles/decisions.module.css';

const CHOICE_LABELS: Record<TerminalPermissionChoice, string> = {
  'allow-once': 'Allow once',
  'allow-always': 'Allow always',
  deny: 'Deny',
};

/** PAN-6195: the lead names why the card can't show this prompt; the tail says where to answer it. */
function terminalViewText(permission: TerminalPendingPermission, canOpenTerminal: boolean): string {
  const lead = !permission.answerable
    ? "This prompt isn't on the terminal screen."
    : permission.clipped
      ? 'This prompt is taller than the terminal screen, so only its end can be read here.'
      : 'This prompt can only be read in the terminal.';
  return canOpenTerminal
    ? `${lead} ${!permission.answerable ? 'Open the terminal to find it and answer it there.' : 'Read it in the terminal and answer it there.'}`
    : `${lead} Answer it from the dashboard on a computer.`;
}

interface ConversationPermissionCardProps {
  conversationName: string;
  /** Show this conversation's terminal. Every desktop host passes it (PAN-6195); only the phone omits it. */
  onOpenTerminal?: () => void;
}

export function ConversationPermissionCard({ conversationName, onOpenTerminal }: ConversationPermissionCardProps) {
  const queryClient = useQueryClient();
  const polling = useNeedsYouPolling();
  const { data: rows = [] } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const nowMs = useNow(60_000).getTime();

  const dismissedKeys = usePermissionDismissals((s) => s.keys);
  const dismiss = usePermissionDismissals((s) => s.dismiss);
  const listed = (Array.isArray(rows) ? rows : []).find((row) => row.name === conversationName)?.pendingPermission ?? null;
  const listedKey = listed ? terminalPermissionKey(conversationName, listed) : null;
  const permission = listedKey && dismissedKeys.has(listedKey) ? null : listed;
  const key = permission ? listedKey : null;

  const asker = permission ? [permission.agentLabel, permission.toolName ?? permission.header].filter(Boolean).join(' · ') : '';
  const announceKey = permission ? permissionAnnounceKey(conversationName, permission) : null;
  const announceText = permission ? `Permission needed. ${asker}: ${permissionDetail(permission)}` : '';
  useEffect(() => {
    if (announceKey) announce(announceText, announceKey);
  }, [announceKey, announceText]);
  const commandId = useId();
  const reasonId = useId();

  // "Confirming…" ends only when the feed stops reporting the answered prompt
  // (state adjusted during render, React's pattern for state derived from props).
  if (confirmingKey && confirmingKey !== key) setConfirmingKey(null);

  if (!permission || !key) return null;
  // A prompt the predicate sends to the terminal never shows answer buttons,
  // even where no terminal can be opened here (the phone).
  const view = permissionPromptView(permission);
  const confirming = confirmingKey === key;
  const busy = isSubmitting || confirming;

  const answer = async (choice: TerminalPermissionChoice) => {
    if (!permission.signature) return;
    setIsSubmitting(true);
    try {
      const result = await respondToTerminalPermission(conversationName, permission.signature, choice);
      if (result.ok) {
        setConfirmingKey(key);
      } else if (result.code === 'delivery-unconfirmed') {
        toast.warning('The keys were sent but the prompt is still up — answer it in the terminal');
      } else if (result.code === 'prompt-changed' || result.code === 'prompt-gone') {
        toast.info('The permission prompt changed — review it again');
      } else {
        toast.error(result.error ?? `Failed to answer the permission prompt (${result.status})`);
      }
    } catch (error) {
      if (error instanceof LatePermissionNotConfirmed) toast.info(error.message);
      else toast.error(error instanceof Error ? error.message : 'Failed to answer the permission prompt');
    }
    // No `finally`: the React Compiler skips a component that uses one. The
    // catch above never rethrows, so this always runs.
    setIsSubmitting(false);
    void queryClient.invalidateQueries({ queryKey: ['conv-ask-user-question'] });
  };

  // The pane's own lines, which the signature covers; never the hook's preview, which may be cut off.
  const command = permission.detailLines.join('\n');
  const describedBy = [command && commandId, permission.reason && reasonId].filter(Boolean).join(' ') || undefined;
  const late = nowMs - Date.parse(permission.since) > LATE_PERMISSION_ANSWER_MS;
  const alwaysOption = permission.options.find((o) => o.choice === 'allow-always');

  return (
    // Same column as the composer box below it (760px, centred).
    <div className="shrink-0 px-[16px] pt-[4px]">
      <div
        className={`${styles.row} ${styles.rowBlocking} mx-auto max-w-[760px]`}
        role="group"
        aria-label="Permission needed"
        data-testid="conversation-permission-card"
        data-permission-view={view}
      >
        <div className={styles.rowMain}>
          <div className={styles.rowTop}>
            <span className={`${styles.badge} ${styles.badgeBlocking}`}>Permission needed</span>
            <span className={styles.subject}>{asker}</span>
            <span data-testid="permission-wait" className={styles.meta}>{permissionWaitLabel(permission.since, nowMs)}</span>
          </div>
          {view === 'inline' ? (
            <>
              <p className={styles.prompt}>
                {permission.reason
                  ? 'Claude Code is waiting for your answer. Read the command and the warning before you answer.'
                  : 'Claude Code is waiting for your answer before it continues.'}
              </p>
              {command && (
                <pre id={commandId} data-testid="permission-command" className="m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-background px-[10px] py-[8px] font-mono text-[11.5px] text-foreground">
                  {command}
                </pre>
              )}
              {permission.reason && (
                <div id={reasonId} data-testid="permission-reason" className={styles.permissionWarning}>{permission.reason}</div>
              )}
              {late && (
                <p data-testid="permission-late" className={styles.meta}>
                  The workspace may have changed since the agent asked. Allowing asks you to confirm.
                </p>
              )}
              {alwaysOption && (
                <p data-testid="permission-always-scope" className={styles.meta}>
                  Allow always answers &ldquo;{alwaysOption.label}&rdquo;.
                </p>
              )}
            </>
          ) : (
            <p className={styles.prompt}>{terminalViewText(permission, onOpenTerminal !== undefined)}</p>
          )}
          <div className={styles.requestActions}>
            {view === 'inline' && permission.options.map((option) => (
              <button
                key={option.choice}
                type="button"
                className={styles.answer}
                disabled={busy}
                title={option.label}
                aria-describedby={describedBy}
                onClick={() => { void answer(option.choice); }}
              >
                {CHOICE_LABELS[option.choice]}
              </button>
            ))}
            {onOpenTerminal && (
              <button
                type="button"
                className={styles.answer}
                onClick={() => {
                  useTerminalFocusRequest.getState().request(conversationName);
                  onOpenTerminal();
                }}
              >
                Open terminal
              </button>
            )}
            {!permission.answerable && (
              // A hook-only entry with no prompt on screen may be stale (PAN-6014).
              <button type="button" className={styles.answer} onClick={() => dismiss(key)}>
                Dismiss
              </button>
            )}
            {confirming && (
              <span className={styles.meta}>
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                Confirming…
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
