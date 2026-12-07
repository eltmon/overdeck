/**
 * PAN-6264: the machine-wide notification pause, one `app_settings` row
 * (`notifications.paused_until`): '' = not paused, 'indefinite', or an ISO instant.
 * Expiry is evaluated on every read (no timer). A failed read is "not paused" (fail open).
 */
import type { NotificationPauseRequest, NotificationPauseStatus } from '@overdeck/contracts';

import { getSetting, setSetting } from '../overdeck/control-settings.js';

export const NOTIFICATION_PAUSE_KEY = 'notifications.paused_until';

const NOT_PAUSED: NotificationPauseStatus = { paused: false, until: null };

export function readNotificationPause(nowMs: number = Date.now()): NotificationPauseStatus {
  let raw: string | null;
  try {
    raw = getSetting(NOTIFICATION_PAUSE_KEY);
  } catch (err) {
    console.warn('[notifications] failed to read the pause state:', err);
    return NOT_PAUSED;
  }
  if (raw === null || raw === '') return NOT_PAUSED;
  if (raw === 'indefinite') return { paused: true, until: null };
  const t = Date.parse(raw);
  if (Number.isNaN(t)) {
    console.warn(`[notifications] stored pause value "${raw}" is not a valid instant; treating it as not paused`);
    return NOT_PAUSED;
  }
  if (t <= nowMs) return NOT_PAUSED;
  return { paused: true, until: new Date(t).toISOString() };
}

export function isNotificationsPaused(nowMs: number = Date.now()): boolean {
  return readNotificationPause(nowMs).paused;
}

export function writeNotificationPause(
  request: NotificationPauseRequest,
  nowMs: number = Date.now(),
): NotificationPauseStatus {
  if (!request.paused) {
    setSetting(NOTIFICATION_PAUSE_KEY, '');
  } else if (request.until === null) {
    setSetting(NOTIFICATION_PAUSE_KEY, 'indefinite');
  } else {
    setSetting(NOTIFICATION_PAUSE_KEY, request.until);
  }
  return readNotificationPause(nowMs);
}
