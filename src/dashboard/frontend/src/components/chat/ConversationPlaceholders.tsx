/**
 * PAN-7143: full-pane placeholders of the conversation panel, moved out of
 * ConversationView unchanged so the panel stays inside its file-size budget.
 */
import { isNativeShell } from '../../lib/nativeShell';
import { SettingsPathText } from '../settings-path/SettingsPathText';
import styles from '../CommandDeck/styles/command-deck.module.css';

/** The messages read failed: the saved history may still be intact. */
export function HistoryFetchFailedView({ onRetry }: { onRetry: () => void }) {
  return (
    <div className={styles.conversationEmptyState}>
      <p className={styles.conversationEmptyStateTitle} style={{ color: 'var(--warning-foreground)' }}>
        ⚠ Couldn&apos;t load history
      </p>
      <p className={styles.conversationEmptyStateSubtitle}>
        The request for this conversation&apos;s messages failed — the saved history may still be intact.
      </p>
      <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
        <button
          className={styles.conversationArchiveBtnLarge}
          onClick={onRetry}
        >
          Retry
        </button>
      </div>
    </div>
  );
}

/** The session failed to start. */
export function SpawnFailedView({ error, onArchive, archivePending }: { error: string | null | undefined; onArchive?: () => void; archivePending?: boolean }) {
  return (
    <div className={styles.conversationEmptyState}>
      <p className={styles.conversationEmptyStateTitle}>Failed to start</p>
      <p className={styles.conversationEmptyStateSubtitle}><SettingsPathText text={error ?? ''} /></p>
      <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
        <button className={styles.conversationArchiveBtnLarge} hidden={isNativeShell()} onClick={() => onArchive?.()} disabled={archivePending}>
          {archivePending ? 'Archiving…' : 'Archive'}
        </button>
      </div>
    </div>
  );
}
