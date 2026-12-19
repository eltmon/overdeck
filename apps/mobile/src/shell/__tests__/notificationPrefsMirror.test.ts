import { DEFAULT_PHONE_NOTIFICATION_PREFERENCES, type PhoneNotificationPreferences } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';

import { installNotificationPrefsMirror } from '../notificationPrefsMirror';
import type { StoredNotificationPrefs } from '../notificationPrefs';

function stored(prefs: PhoneNotificationPreferences): StoredNotificationPrefs {
  return { revision: 1, prefs };
}

interface DeferredCall {
  arg: string;
  resolve: () => void;
  reject: (error: unknown) => void;
  promise: Promise<void>;
}

/** A mirror mock whose calls stay pending until the test resolves or rejects them. */
function makeDeferredMirror(): { mirror: (prefsJson: string) => Promise<void>; calls: DeferredCall[] } {
  const calls: DeferredCall[] = [];
  const mirror = vi.fn((prefsJson: string) => {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    calls.push({ arg: prefsJson, resolve, reject, promise });
    return promise;
  });
  return { mirror, calls };
}

function fakeChangeListeners(): { onChange: (listener: () => void) => () => void; fire: () => void } {
  const listeners = new Set<() => void>();
  return {
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fire: () => {
      for (const listener of listeners) listener();
    },
  };
}

describe('installNotificationPrefsMirror (PAN-6649 WI-5)', () => {
  it('calls mirror once on install with the current prefs JSON', async () => {
    const { mirror, calls } = makeDeferredMirror();
    const { onChange } = fakeChangeListeners();
    installNotificationPrefsMirror({ mirror, read: () => stored(DEFAULT_PHONE_NOTIFICATION_PREFERENCES), onChange });
    await Promise.resolve();
    expect(mirror).toHaveBeenCalledTimes(1);
    expect(calls[0].arg).toBe(JSON.stringify(DEFAULT_PHONE_NOTIFICATION_PREFERENCES));
    calls[0].resolve();
  });

  it('coalesces changes that arrive while a write is pending into exactly one follow-up write with the latest prefs', async () => {
    const { mirror, calls } = makeDeferredMirror();
    let current: PhoneNotificationPreferences = DEFAULT_PHONE_NOTIFICATION_PREFERENCES;
    const { onChange, fire } = fakeChangeListeners();
    installNotificationPrefsMirror({ mirror, read: () => stored(current), onChange });
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    // Two changes arrive while the install-time write is still pending.
    current = { ...current, muted: ['question'] };
    fire();
    current = { ...current, muted: ['plan'] };
    fire();
    await Promise.resolve();
    expect(calls).toHaveLength(1); // no concurrent second write started

    calls[0].resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(calls[1].arg).toBe(JSON.stringify({ ...DEFAULT_PHONE_NOTIFICATION_PREFERENCES, muted: ['plan'] }));

    calls[1].resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(2); // nothing further queued
  });

  it('warns on a rejected write, and the next change still writes', async () => {
    const { mirror, calls } = makeDeferredMirror();
    const warn = vi.fn();
    let current: PhoneNotificationPreferences = DEFAULT_PHONE_NOTIFICATION_PREFERENCES;
    const { onChange, fire } = fakeChangeListeners();
    installNotificationPrefsMirror({ mirror, read: () => stored(current), onChange, warn });
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    const failure = new Error('write failed');
    calls[0].reject(failure);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).toHaveBeenCalledWith('[overdeck] notification prefs mirror failed', failure);
    expect(calls).toHaveLength(1);

    current = { ...current, muted: ['finished'] };
    fire();
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(calls[1].arg).toBe(JSON.stringify({ ...DEFAULT_PHONE_NOTIFICATION_PREFERENCES, muted: ['finished'] }));
    calls[1].resolve();
  });

  it('stops writing after the uninstaller runs', async () => {
    const { mirror, calls } = makeDeferredMirror();
    const { onChange, fire } = fakeChangeListeners();
    const uninstall = installNotificationPrefsMirror({ mirror, read: () => stored(DEFAULT_PHONE_NOTIFICATION_PREFERENCES), onChange });
    await Promise.resolve();
    calls[0].resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    uninstall();
    fire();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(1); // the change listener was removed: no write
  });
});
