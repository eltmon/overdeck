/** PAN-8432 — what a screen reader hears of a send. */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { installAnnouncer, resetAnnouncerForTests } from '../announcer';
import { resetComposerStore, useComposerStore } from '../composerStore';

const CONV = 'conv-test';
const WAITS = 'Message waits until you answer the permission prompt.';
const store = () => useComposerStore.getState();

/** What the live region holds; it keeps a text for 3 seconds. */
const spoken = (): (string | null)[] => {
  vi.advanceTimersByTime(250);
  return [...document.querySelectorAll('[data-testid="announcer"] p')].map((line) => line.textContent);
};

beforeEach(() => {
  vi.useFakeTimers();
  resetComposerStore();
  resetAnnouncerForTests();
  installAnnouncer();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('composerStore announcements', () => {
  it('speaks once for a message that is received and then acknowledged', () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'c1' });
    store().markReceived(CONV, 'c1');
    store().acknowledgeOptimistic(CONV, 'hello', 'c1');
    store().acknowledgeOptimistic(CONV, 'hello', 'c1');
    expect(spoken()).toEqual(['Message sent.']);
  });

  it('never says sent for a message that the server received and could not deliver', () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'c1' });
    store().markReceived(CONV, 'c1');
    store().failSend(CONV, 'hello', 'prompt', { clientMessageId: 'c1', error: 'not delivered' });
    expect(spoken()).toEqual([]);
  });

  it('says that a held message waits, and that it was sent only after its release', async () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'c1' });
    store().markReceived(CONV, 'c1');
    store().hold(CONV, 'c1');
    expect(spoken()).toEqual([WAITS]);

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    await store().releaseHeld(CONV);
    expect(spoken()).toEqual([WAITS, 'Message sent.']);
  });

  it('says that a message behind a held one waits too', () => {
    store().addOptimistic(CONV, 'first', 0, { clientMessageId: 'c1' });
    store().hold(CONV, 'c1');
    store().addOptimistic(CONV, 'second', 0, { clientMessageId: 'c2' });
    expect(store().holdBehindHeld(CONV, 'c2')).toBe(true);
    expect(spoken()).toEqual([WAITS, `${WAITS}\u00a0`]);
  });
});
