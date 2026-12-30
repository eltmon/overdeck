import { openSettingsSection } from '../lib/settingsSection';

/** Whether meaning-based conversation search ran for this query (PAN-5850). */
export type PaletteSemanticStatus =
  | { state: 'ok' }
  | { state: 'dropped'; reason: 'timed-out' | 'embed-failed' }
  | { state: 'building'; progressPercent: number }
  | { state: 'off'; reason?: 'no-key' };

function noticeText(status: PaletteSemanticStatus | undefined): string | null {
  if (status?.state === 'building') return `Keyword and title matches only. Meaning-based search is being prepared (${status.progressPercent}% done).`;
  if (status?.state !== 'dropped') return null;
  return status.reason === 'timed-out'
    ? 'Keyword and title matches only. Meaning-based search took too long and was skipped.'
    : 'Keyword and title matches only. Meaning-based search failed for this query.';
}

/** The one line above the results of the search window: why meaning-based search did not run, or the offer to set it up (PAN-8159). */
export function PaletteSemanticNotice({ status, onClose }: { status: PaletteSemanticStatus | undefined; onClose: () => void }) {
  if (status?.state === 'off' && status.reason === 'no-key') {
    const setUp = () => {
      onClose();
      // The window closes first, as for a selected result.
      setTimeout(() => openSettingsSection('conversation-search'), 50);
    };
    return (
      <div data-testid="palette-search-offer" className="text-xs text-muted-foreground px-4 py-2">
        Overdeck can also search inside conversations, with an OpenAI key.{' '}
        <button
          type="button"
          onClick={setUp}
          // cmdk opens the selected row on Enter, wherever the focus is.
          onKeyDown={(e) => { if (e.key === 'Enter') e.stopPropagation(); }}
          className="underline underline-offset-2 hover:text-foreground"
        >
          Set it up
        </button>
      </div>
    );
  }
  const text = noticeText(status);
  return text && (
    <div role="status" data-testid="palette-semantic-notice" className="text-xs text-muted-foreground px-4 py-2">
      {text}
    </div>
  );
}
