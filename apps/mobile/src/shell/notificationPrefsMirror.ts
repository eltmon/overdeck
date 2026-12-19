/**
 * Mirrors the notification preferences into the shared Keychain group so the iOS NotificationService
 * extension can drop paused and muted pushes from machines that send them anyway (PAN-6649 D-7).
 */
import { OverdeckKeys } from '../native/keys';
import { onNotificationPrefsChange, readNotificationPrefs, type StoredNotificationPrefs } from './notificationPrefs';

export interface PrefsMirrorDeps {
  mirror?: (prefsJson: string) => Promise<void>;
  read?: () => StoredNotificationPrefs;
  onChange?: (listener: () => void) => () => void;
  warn?: (message: string, error: unknown) => void;
}

/** Writes the current prefs now and after every change, one write at a time; returns the uninstaller. */
export function installNotificationPrefsMirror(deps: PrefsMirrorDeps = {}): () => void {
  const mirror = deps.mirror ?? ((prefsJson: string) => OverdeckKeys.mirrorNotificationPrefs({ prefs: prefsJson }));
  const read = deps.read ?? readNotificationPrefs;
  const onChange = deps.onChange ?? onNotificationPrefsChange;
  const warn = deps.warn ?? console.warn;

  let running = false;
  let again = false;
  let stopped = false;

  async function flush(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      try {
        await mirror(JSON.stringify(read().prefs));
      } catch (e) {
        warn('[overdeck] notification prefs mirror failed', e);
      }
    } while (again && !stopped);
    running = false;
  }

  void flush();
  const unsubscribe = onChange(() => void flush());

  return () => {
    stopped = true;
    unsubscribe();
  };
}
