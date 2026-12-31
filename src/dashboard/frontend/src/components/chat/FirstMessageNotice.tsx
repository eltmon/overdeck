/**
 * PAN-7143: the one-line status under the timeline while a new conversation's
 * first message shows from the browser's record. It stands in for the full-pane
 * placeholders the panel would otherwise show (starting, failed, ended, history
 * errors), so the text stays visible. Renders the first case that applies.
 */
import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { isNativeShell } from '../../lib/nativeShell';
import type { SetupWait } from '../CommandDeck/conversation-types';
import { SettingsPathText } from '../settings-path/SettingsPathText';
import { SetupWaitNotice } from './SetupWaitNotice';

const LINK_BUTTON_CLASS = 'ml-[6px] underline text-muted-foreground hover:text-foreground disabled:opacity-60';

export interface FirstMessageNoticeProps {
  conversationName: string;
  /** PAN-8132: the message is kept until this is out of the way. */
  setupWait?: SetupWait;
  spawnError: string | null;
  starting: boolean;
  historyError: string | null;
  fetchFailed: boolean;
  ended: boolean;
  transcriptMissing: boolean;
  onRetry: () => void;
  onArchive?: () => void;
  archivePending?: boolean;
}

export function FirstMessageNotice({ conversationName, setupWait, spawnError, starting, historyError, fetchFailed, ended, transcriptMissing, onRetry, onArchive, archivePending = false }: FirstMessageNoticeProps) {
  let content: ReactNode = null;
  if (setupWait) {
    content = <SetupWaitNotice wait={setupWait} conversationName={conversationName} />;
  } else if (spawnError) {
    content = (
      <>
        <span>Failed to start: <SettingsPathText text={spawnError} /></span>
        <button type="button" className={LINK_BUTTON_CLASS} hidden={isNativeShell()} onClick={() => onArchive?.()} disabled={archivePending}>
          {archivePending ? 'Archiving…' : 'Archive'}
        </button>
      </>
    );
  } else if (starting) {
    content = (
      <>
        <Loader2 size={12} className="mr-[6px] inline-block animate-spin align-[-2px]" aria-hidden />
        <span>Starting… Waiting for the session to start.</span>
      </>
    );
  } else if (historyError) {
    content = <span>Session could not be resolved: <SettingsPathText text={historyError} /></span>;
  } else if (fetchFailed) {
    content = (
      <>
        <span>Couldn&apos;t load history.</span>
        <button type="button" className={LINK_BUTTON_CLASS} onClick={onRetry}>Retry</button>
      </>
    );
  } else if (ended) {
    content = (
      <span>
        {transcriptMissing
          ? "This conversation's transcript file no longer exists on disk."
          : 'The session ended before any messages were saved.'}
      </span>
    );
  }
  if (!content) return null;
  return (
    <div className="shrink-0 px-[16px] pt-[4px]" role="status" data-testid="first-message-notice">
      <div className="mx-auto max-w-[760px] text-xs text-muted-foreground">{content}</div>
    </div>
  );
}
