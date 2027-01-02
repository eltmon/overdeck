/**
 * Messages that were not sent, with the reason, Resend and Discard. A cancelled one is not red (PAN-8450),
 * and a message that only waits for the server is not drawn here but as a user message (`lib/heldMessages.ts`).
 */
import { Copy, RotateCcw, XCircle } from 'lucide-react';
import type { FailedMessage } from '../../lib/composerStore';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { ChatMarkdown } from './ChatMarkdown';

export function FailedMessages({ messages, cwd, issueId, onRetry, onDiscard }: {
  messages: readonly FailedMessage[];
  cwd?: string;
  issueId?: string | null;
  onRetry?: (failedId: string, text: string) => void;
  onDiscard?: (failedId: string) => void;
}) {
  if (messages.length === 0) return null;
  return (
    <div className={styles.failedOutbox} data-failed-messages="">
      {messages.map((fm) => (
        <div key={fm.id} className={styles.failedMessage}>
          <div className={fm.code === 'cancelled' ? styles.userMessageBubble : styles.failedMessageBubble}>
            <ChatMarkdown text={fm.text} cwd={cwd} issueId={issueId} />
          </div>
          <div className={styles.failedMessageActions}>
            <span className={fm.code === 'cancelled' ? styles.waitingMessageStatus : styles.failedMessageLabel}>
              {fm.code === 'cancelled' ? 'Cancelled'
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
            {fm.retryable !== false && (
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
