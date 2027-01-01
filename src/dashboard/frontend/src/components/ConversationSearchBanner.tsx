import { useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, KeyRound } from 'lucide-react';

import { useConversationSearchStatus } from '../hooks/useConversationSearchStatus';
import { searchWorksAgain, STOPPED_KEY_TEXT, stoppedKey } from '../lib/conversationSearchTrouble';
import { requestSettingsSection } from '../lib/settingsSection';

interface ConversationSearchBannerProps {
  /** Switches the app to the Settings tab; the banner deep-links into it. */
  onOpenSettings?: () => void;
}

/** Holds `<failure>:<settings|env>`, never a time: each new failure moves the time (PAN-8159). */
const DISMISSED_KEY = 'overdeck:conversation-search-strip-dismissed';

const actionClass =
  'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-warning/40 bg-background px-2.5 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-warning/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning/50';

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(DISMISSED_KEY);
    else window.localStorage.setItem(DISMISSED_KEY, value);
  } catch {
    // Without storage it comes back on the next load.
  }
}

/**
 * Shown only while the OpenAI key of conversation search, which worked before, is expired, rejected
 * or without credit. A missing key and every other fault stand in the Conversation Search card in
 * Settings (PAN-8159).
 */
export function ConversationSearchBanner({ onOpenSettings }: ConversationSearchBannerProps = {}) {
  const { data: status } = useConversationSearchStatus();
  const [dismissed, setDismissed] = useState(readDismissed);
  const failure = stoppedKey(status);
  const worksAgain = searchWorksAgain(status);

  // The next failure after a success is news, so it shows again.
  if (worksAgain && dismissed !== null) setDismissed(null);
  useEffect(() => {
    if (worksAgain) writeDismissed(null);
  }, [worksAgain]);

  if (!failure) return null;
  const fromEnv = status?.apiKeySource?.kind === 'env';
  const stopped = `${failure}:${fromEnv ? 'env' : 'settings'}`;
  if (dismissed === stopped) return null;

  const title = `Conversation search: ${STOPPED_KEY_TEXT[failure]}`;
  const detail = failure === 'no-credit'
    ? "Overdeck can't search inside conversations until the OpenAI account has credit."
    : fromEnv
      ? "The key was set outside Overdeck's settings."
      : "Overdeck can't search inside conversations until you replace the key.";

  const openKeySettings = () => {
    requestSettingsSection('provider-openai');
    onOpenSettings?.();
  };
  const dismiss = () => {
    writeDismissed(stopped);
    setDismissed(stopped);
  };

  // One slim line in the system-notices row (PAN-2908), so it sits beside
  // other notices instead of stacking a two-line block above the page.
  return (
    <div
      role="status"
      className="flex min-w-0 flex-1 items-center gap-2 bg-warning/10 px-4 py-1"
      data-testid="conversation-search-banner"
    >
      <AlertTriangle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
      <p
        className="min-w-0 flex-1 text-xs sm:truncate text-warning-foreground"
        title={`${title}. ${detail} OpenAI said: ${status?.health?.lastErrorReason}`}
      >
        <span className="font-medium">{title}</span>
        {/* On a phone there is room for the title only, and it wraps. */}
        <span className="text-muted-foreground max-sm:hidden">{' · '}{detail}</span>
      </p>
      {failure === 'no-credit' ? (
        <a
          href="https://platform.openai.com/settings/organization/billing/"
          target="_blank"
          rel="noreferrer"
          className={actionClass}
        >
          <ExternalLink className="size-3.5 text-warning-foreground" aria-hidden="true" />
          OpenAI billing
        </a>
      ) : fromEnv ? (
        <a
          href="https://overdeck.ai/features/conversations#when-search-is-not-working"
          target="_blank"
          rel="noreferrer"
          className={actionClass}
        >
          <ExternalLink className="size-3.5 text-warning-foreground" aria-hidden="true" />
          How to change it
        </a>
      ) : (
        <button type="button" onClick={openKeySettings} className={actionClass}>
          <KeyRound className="size-3.5 text-warning-foreground" aria-hidden="true" />
          Replace OpenAI key
        </button>
      )}
      <button type="button" onClick={dismiss} className="shrink-0 px-1 text-xs text-warning-foreground hover:underline">
        Dismiss
      </button>
    </div>
  );
}
