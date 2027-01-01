/**
 * PAN-7143: a new conversation's first message, shown from the browser's record
 * until the transcript contains it. The message was already handed to the server
 * with the create, so this row never sends anything: it offers Copy, and Discard
 * once the message will not arrive by itself.
 */
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import type { ChatMessage, FirstMessageStatus } from '../chat-types';
import { forgetFirstMessage } from '../../../lib/firstMessage';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import { MessageSection } from '../headingLevels';
import { MessageRoleIcon } from '../bookmarks/MessageRoleIcon';

const LINK_BUTTON_STYLE = { border: 'none', background: 'transparent', padding: 0, color: 'inherit', textDecoration: 'underline', cursor: 'pointer' } as const;

const STATUS_LABELS: Record<FirstMessageStatus, string> = {
  starting: 'Sends when the session starts',
  waiting: 'Not in the transcript yet',
  unsent: "Not submitted. Check the agent's terminal",
  failed: 'The session failed to start',
  missing: 'Not in the transcript',
};

function LinkButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} style={LINK_BUTTON_STYLE}>
      {label}
    </button>
  );
}

export function FirstMessageRow({ message, children }: { message: ChatMessage; children: ReactNode }) {
  const status = message.firstMessage?.status ?? 'starting';
  const discardable = status === 'unsent' || status === 'failed' || status === 'missing';
  const copy = () => {
    navigator.clipboard.writeText(message.text).then(
      () => toast.success('Message copied'),
      () => toast.error("Couldn't copy the message"),
    );
  };
  return (
    <div className={`${styles.userMessageRow} relative`} data-testid="first-message-row" data-message-id={message.id}>
      <MessageSection speaker="You">
      <div className={styles.userMessageBubble}>
        {children}
        <span className={styles.messageTimestamp}>
          {STATUS_LABELS[status]}
          {' · '}
          <LinkButton label="Copy" onClick={copy} />
          {discardable && message.firstMessage && (
            <>
              {' · '}
              <LinkButton label="Discard" onClick={() => forgetFirstMessage(message.firstMessage!.conversationName)} />
            </>
          )}
        </span>
      </div>
      <MessageRoleIcon message={message} role="user" bookmarkable={false} className="ml-2 mt-3 shrink-0 text-muted-foreground opacity-70" />
      </MessageSection>
    </div>
  );
}
