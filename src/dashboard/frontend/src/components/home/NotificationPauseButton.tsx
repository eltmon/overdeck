/**
 * PAN-6264 (WI-7, FR-6, FR-7) — the Home header's one-click notification
 * pause. Structured like `HomeSendButton.tsx`: a main half and an arrow
 * half that opens a `role="menu"` dropdown portaled to `document.body`,
 * positioned by `useFloatingPickerPosition` and styled with
 * `styles.pickerDropdown`, closed by an outside mousedown or Escape.
 *
 * Not paused: clicking the main half pauses indefinitely; the arrow opens a
 * menu with the three duration choices. Paused: one button shows "Paused
 * until <time>" (or "Paused") and resumes on click; there is no arrow half.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, BellOff, ChevronDown } from 'lucide-react';
import { toast } from 'sonner';
import type { NotificationPauseChoice } from '@overdeck/contracts';
import { useFloatingPickerPosition } from '../chat/useFloatingPickerPosition';
import { formatPausedUntil, pauseNotifications, resumeNotifications, useNotificationPauseView } from '../../lib/notificationPause';
import styles from '../CommandDeck/styles/command-deck.module.css';

const DURATION_CHOICES: Array<{ choice: NotificationPauseChoice; label: string }> = [
  { choice: 'hour', label: 'Pause for 1 hour' },
  { choice: 'morning', label: 'Pause until tomorrow 8:00' },
  { choice: 'indefinite', label: 'Pause until I turn it back on' },
];

export function NotificationPauseButton() {
  const { paused, until } = useNotificationPauseView();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const arrowRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style: menuStyle } = useFloatingPickerPosition(open, wrapperRef, menuRef, { preferredHeight: 160 });

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (wrapperRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false);
        arrowRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  async function runPause(choice: NotificationPauseChoice) {
    setOpen(false);
    setBusy(true);
    const error = await pauseNotifications(choice);
    setBusy(false);
    if (error) toast.error(error);
  }

  async function runResume() {
    setBusy(true);
    const error = await resumeNotifications();
    setBusy(false);
    if (error) toast.error(error);
  }

  if (paused) {
    const text = until ? `Paused until ${formatPausedUntil(until)}` : 'Paused';
    return (
      <button
        type="button"
        data-testid="notification-pause-button"
        aria-label={`${text}, resume notifications`}
        title="Notifications are paused. Click to resume."
        disabled={busy}
        onClick={() => void runResume()}
        className="inline-flex items-center gap-1.5 rounded-md border border-warning/32 bg-warning/8 px-2.5 py-1 text-xs font-medium text-warning-foreground transition-colors hover:bg-warning/16 disabled:opacity-50"
      >
        <BellOff className="h-3.5 w-3.5" />
        {text}
      </button>
    );
  }

  return (
    <div ref={wrapperRef} className="inline-flex shrink-0">
      <button
        type="button"
        data-testid="notification-pause-button"
        aria-label="Pause notifications"
        title="Pause notifications"
        disabled={busy}
        onClick={() => void runPause('indefinite')}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <Bell className="h-3.5 w-3.5" />
      </button>
      <button
        ref={arrowRef}
        type="button"
        aria-label="Choose how long to pause notifications"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((o) => !o)}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <ChevronDown className="h-3 w-3" />
      </button>

      {open && createPortal(
        <div ref={menuRef} role="menu" aria-label="Pause notifications" className={styles.pickerDropdown} style={menuStyle}>
          <div className="flex w-full flex-col p-1">
            {DURATION_CHOICES.map(({ choice, label }) => (
              <button
                key={choice}
                type="button"
                role="menuitem"
                className={styles.pickerOption}
                onClick={() => void runPause(choice)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
