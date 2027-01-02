import { useState, useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Circle, Folder, GitFork } from 'lucide-react';
import { toast } from 'sonner';
import { XTerminal } from '../XTerminal';
import { terminalWsPathFor } from '../../lib/linkedConversation';
import { ContextWindowMeter } from '../chat/ContextWindowMeter';
import { ConversationResumeControls } from '../chat/ConversationResumeControls';
import { resumeConversation } from '../chat/conversationResumeApi';
import { toContextWindowSnapshot } from '../../lib/contextWindow';
import { SESSION_ENDED_FALLBACK } from '../../lib/sessionOutcome';
import { Money } from '../shared/Money';
import type { Conversation } from './ConversationList';
import styles from './styles/command-deck.module.css';

// ─── Props ────────────────────────────────────────────────────────────────────

interface ConversationTerminalProps {
  conversation: Conversation;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function ConversationTerminal({ conversation }: ConversationTerminalProps) {
  // Track whether we've triggered a resume (optimistic: show terminal immediately)
  const [resumed, setResumed] = useState(false);
  const [sendResumeContract, setSendResumeContract] = useState(true);
  const queryClient = useQueryClient();

  const resumeMutation = useMutation({
    mutationFn: () => resumeConversation(conversation.name, undefined, undefined, undefined, sendResumeContract),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['conversations'] });
      setResumed(true);
    },
    // A failed resume must say so; without this the button did nothing visible.
    onError: (err: Error) => {
      toast.error(err.message, { duration: 8000 });
    },
  });

  const handleResume = useCallback(() => {
    resumeMutation.mutate();
  }, [resumeMutation]);

  // Determine if the terminal should be shown:
  // - session is alive (active), OR
  // - user just triggered a resume
  const showTerminal = conversation.sessionAlive || resumed;

  const statusColor = conversation.sessionAlive
    ? 'var(--success)'
    : 'var(--muted-foreground)';

  const statusLabel = conversation.sessionAlive ? 'active' : 'ended';

  return (
    <div className={styles.conversationTerminal}>
      {/* Header bar */}
      <div className={`${styles.conversationTerminalHeader} ${styles.conversationHeaderContainer}`}>
        <span className={styles.conversationTerminalTitle}>
          <span className={styles.conversationTerminalTitleText}>
            {conversation.name}
          </span>
        </span>
        {conversation.branch && (
          <span
            className={styles.terminalBranchBar}
            title={`${conversation.isWorktree ? 'Worktree' : 'Local'} · ${conversation.cwd}`}
          >
            {conversation.isWorktree ? <GitFork size={12} /> : <Folder size={12} />}
            <span className={styles.terminalBranchBarMode}>
              {conversation.isWorktree ? 'Worktree' : 'Local'}
            </span>
            <span className={styles.terminalBranchBarText}>{conversation.branch}</span>
          </span>
        )}
        {conversation.totalCost !== undefined && conversation.totalCost > 0 && (
          <span className={styles.featureCost}>
            <Money usd={conversation.totalCost} />
          </span>
        )}
        <ContextWindowMeter usage={toContextWindowSnapshot(conversation.contextUsage ?? null)} />
        <span className={styles.conversationTerminalStatus}>
          <Circle
            size={7}
            style={{ fill: statusColor, color: statusColor }}
          />
          {statusLabel}
        </span>
      </div>

      {/* Body: terminal or resume prompt */}
      <div className={styles.conversationTerminalBody}>
        {showTerminal ? (
          <XTerminal sessionName={conversation.tmuxSession} wsPath={terminalWsPathFor(conversation.name) ?? undefined} />
        ) : (
          <div className={styles.conversationResumeOverlay}>
            <p>{SESSION_ENDED_FALLBACK.label}</p>
            <ConversationResumeControls
              sendResumeContract={sendResumeContract}
              onSendResumeContractChange={setSendResumeContract}
              onResume={handleResume}
              resumePending={resumeMutation.isPending}
              className={styles.conversationResumeControls}
            />
            {resumeMutation.isError && (
              <p style={{ color: 'var(--destructive-foreground)', fontSize: 12 }}>
                {(resumeMutation.error as Error).message}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
