/** Messages that were not sent, with the reason, Resend and Discard. */
import { Copy, RotateCcw, X, XCircle } from 'lucide-react';
import { useComposerStore, type FailedMessage } from '../../lib/composerStore';
import { useConnectionPhase } from '../../lib/connectionState';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { ChatMarkdown } from './ChatMarkdown';

export function FailedMessages({ messages, cwd, issueId, onRetry, onDiscard }: {
  messages: readonly FailedMessage[];
  cwd?: string;
  issueId?: string | null;
  onRetry?: (failedId: string, text: string) => void;
  onDiscard?: (failedId: string) => void;
}) {
  const connectionPhase = useConnectionPhase();
  if (messages.length === 0) return null;
  return (
    <div className={styles.failedOutbox} data-failed-messages="">
      {messages.map((fm) => (
        <div key={fm.id} className={styles.failedMessage}>
          <div className={styles.failedMessageBubble}>
            <ChatMarkdown text={fm.text} cwd={cwd} issueId={issueId} />
          </div>
          <div className={styles.failedMessageActions}>
            <span className={styles.failedMessageLabel}>
              {fm.heldOffline ? 'Waiting to send — will send when the server reconnects'
                : fm.code === 'cancelled' ? 'Cancelled'
                : fm.code === 'not-delivered' ? 'Not delivered — resend'
                : fm.notFoundInTranscript ? 'Not found in transcript'
                : fm.deliveryUnknown ? 'Delivery not confirmed'
                : fm.kind === 'command' ? 'Command request failed' : 'Failed to send'}
            </span>
            {fm.error && (
              <span className={styles.failedMessageReason} title={fm.error}>
                {fm.error}
              </span>
            )}
            {fm.retryable !== false && !(fm.heldOffline && connectionPhase !== 'live') && (
              <button
                className={styles.failedMessageBtn}
                onClick={() => onRetry?.(fm.id, fm.text)}
                title={fm.code === 'cancelled' ? 'Send this message again'
                  : fm.notFoundInTranscript || fm.code === 'not-delivered' ? 'Resend as a new message' : 'Send again'}
              >
                <RotateCcw size={12} />
                Resend
              </button>
            )}
            {fm.heldOffline && (
              <button
                className={styles.failedMessageBtn}
                onClick={() => useComposerStore.getState().cancelHeldOffline(fm.id)}
                title="Don't send this when the server reconnects"
              >
                <X size={12} />
                Cancel
              </button>
            )}
            {fm.kind === 'prompt' && (
              <button
                className={styles.failedMessageBtn}
                onClick={() => { void navigator.clipboard.writeText(fm.text); }}
                title="Copy message text"
              >
                <Copy size={12} />
                Copy
              </button>
            )}
            <button
              className={styles.failedMessageBtn}
              onClick={() => onDiscard?.(fm.id)}
              title="Discard message"
            >
              <XCircle size={12} />
              Discard
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
