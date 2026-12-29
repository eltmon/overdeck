/**
 * PAN-6264 (WI-8, FR-8) — the phone Needs-you "Notifications paused" banner.
 * Renders nothing while not paused. Needs-you items keep appearing in the
 * list below (FR-11); only the alert channels are silenced.
 */
import { useState } from 'react';
import { formatPausedUntil, resumeNotifications, useNotificationPauseView } from '../../lib/notificationPause';

export function MobileNotificationsPaused() {
  const { paused, until } = useNotificationPauseView();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!paused) return null;

  async function handleResume() {
    setBusy(true);
    const result = await resumeNotifications();
    setBusy(false);
    setError(result);
  }

  return (
    <>
      <div
        role="status"
        data-component="mobile-notifications-paused"
        className="flex items-center justify-between gap-3 border-b border-border px-4 py-3"
      >
        <span className="text-sm text-foreground">
          {until ? `Notifications paused until ${formatPausedUntil(until)}` : 'Notifications paused until you turn them back on'}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleResume()}
          className="min-h-touch rounded-sm border border-border px-3 text-sm text-foreground"
        >
          Resume
        </button>
      </div>
      {error ? <p className="px-4 py-1 text-xs text-phone-danger">{error}</p> : null}
    </>
  );
}
