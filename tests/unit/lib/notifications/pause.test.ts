import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as controlSettings from '../../../../src/lib/overdeck/control-settings.js';
import { isNotificationsPaused, NOTIFICATION_PAUSE_KEY, readNotificationPause, writeNotificationPause } from '../../../../src/lib/notifications/pause.js';

describe('notification pause (PAN-6264)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    controlSettings.setSetting(NOTIFICATION_PAUSE_KEY, '');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('writes an indefinite pause and reads it back', () => {
    writeNotificationPause({ paused: true, until: null });
    expect(readNotificationPause()).toEqual({ paused: true, until: null });
    expect(isNotificationsPaused()).toBe(true);
  });

  it('a timed pause ends by itself at its instant', () => {
    const now = Date.now();
    vi.setSystemTime(now);
    const until = new Date(now + 60 * 60 * 1000).toISOString();
    writeNotificationPause({ paused: true, until });

    expect(isNotificationsPaused()).toBe(true);

    vi.setSystemTime(now + 60 * 60 * 1000);
    expect(isNotificationsPaused()).toBe(false);
  });

  it('writing paused: false reads as not paused', () => {
    writeNotificationPause({ paused: true, until: null });
    writeNotificationPause({ paused: false });
    expect(readNotificationPause()).toEqual({ paused: false, until: null });
  });

  it('a garbage stored value reads as not paused', () => {
    controlSettings.setSetting(NOTIFICATION_PAUSE_KEY, 'garbage');
    expect(readNotificationPause()).toEqual({ paused: false, until: null });
  });

  it('a failed read reads as not paused (fail open)', () => {
    vi.spyOn(controlSettings, 'getSetting').mockImplementation(() => {
      throw new Error('db is locked');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(readNotificationPause()).toEqual({ paused: false, until: null });
    expect(warn).toHaveBeenCalled();
  });
});
