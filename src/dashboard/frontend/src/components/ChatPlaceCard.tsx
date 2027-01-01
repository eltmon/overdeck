/**
 * ChatPlaceCard — the owner used Overdeck in a Slack channel or Google Chat space for the first time
 * (PAN-7895). Only they can use it there until they allow people. **Add people** opens the dialog with
 * the people of that place (`ChatPlaceDialog`, PAN-8220), and in a new tab the same list in Settings;
 * **Not now** ends the notice at once. Non-blocking.
 *
 * The name of the place is text of other people and renders as React text only.
 */
import { type MouseEvent, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ChatPlaceNoticeRow } from '@overdeck/contracts';

import type { Decision } from '../lib/useDecisions';
import { useNow } from '../hooks/useNow';
import { formatRelativeTime } from '../lib/formatRelativeTime';
import { openNeedsYouDialog } from '../lib/needsYouDialogStore';
import { type AddPeopleTarget, addPeoplePath } from './Settings/anywhere/addPeopleLink';
import { apiError, isOk } from './Settings/anywhere/anywhereApi';
import { CHAT_PLACES_QUERY_KEY, endChatPlace } from './Settings/anywhere/integrationsApi';
import styles from './styles/decisions.module.css';

export function headline({ provider, label }: ChatPlaceNoticeRow): string {
  const kind = provider === 'slack' ? 'Slack channel' : 'Google Chat space';
  return `Overdeck is now in ${label ? `the ${kind} “${label}”` : `a ${kind}`}`;
}

export function ChatPlaceCard({ decision }: { decision: Decision }) {
  const notice = decision.chatPlace;
  const queryClient = useQueryClient();
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!notice) return null;
  const target: AddPeopleTarget = { provider: notice.provider, workspaceId: notice.workspaceId, place: notice.place };

  const handleAdd = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openNeedsYouDialog({ key: `decision:${decision.id}`, decision });
  };

  const handleNotNow = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await endChatPlace(target);
      if (isOk(result)) await queryClient.invalidateQueries({ queryKey: CHAT_PLACES_QUERY_KEY });
      else setError(apiError(result));
    } catch {
      setError('Could not reach the dashboard');
    }
    setBusy(false);
  };

  return (
    <div className={styles.row} data-testid="chat-place-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge}>People to allow</span>
        </div>
        <p className={styles.prompt}>{headline(notice)}</p>
        <p className={styles.meta}>People there can use it once you allow them.</p>
        <p className={styles.meta}>{formatRelativeTime(notice.offeredAt, now)}</p>
        <div className={styles.secretForm}>
          <a href={addPeoplePath(target)} className={styles.answer} onClick={handleAdd}>
            Add people
          </a>
          <button type="button" className={styles.answer} disabled={busy} onClick={() => void handleNotNow()}>
            Not now
          </button>
        </div>
        {error && <p role="alert" className={styles.meta}>{error}</p>}
      </div>
    </div>
  );
}
