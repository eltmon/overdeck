/** The panel of a conversation whose session is not up yet and whose first message is not in this browser. */
import { Loader2 } from 'lucide-react';
import type { SetupWait } from '../CommandDeck/conversation-types';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { SetupWaitNotice } from './SetupWaitNotice';

export function StartingView({ conversationName, setupWait }: { conversationName: string; setupWait?: SetupWait }) {
  return (
    <div className={styles.conversationEmptyState}>
      <p className={styles.conversationEmptyStateTitle}>
        {!setupWait && <Loader2 size={16} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6, animation: 'spin 1s linear infinite' }} />}
        {setupWait ? 'Waiting for setup' : 'Starting…'}
      </p>
      <div className={styles.conversationEmptyStateSubtitle}>
        {setupWait ? <SetupWaitNotice wait={setupWait} conversationName={conversationName} /> : 'Waiting for the session to start.'}
      </div>
    </div>
  );
}
