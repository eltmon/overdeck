import { describe, expect, it } from 'vitest';

import { withCookieMutationLock } from '../mutation-lock.js';

// PAN-6045 §5.8: one cookie mutation per profile at a time.

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('withCookieMutationLock', () => {
  it('runs calls for one key one at a time, in order', async () => {
    const events: string[] = [];
    const gate = deferred();
    const first = withCookieMutationLock('p-1', async () => {
      events.push('first start');
      await gate.promise;
      events.push('first end');
    });
    const second = withCookieMutationLock('p-1', async () => {
      events.push('second');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['first start']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['first start', 'first end', 'second']);
  });

  it('runs calls for different keys at once', async () => {
    const gate = deferred();
    const events: string[] = [];
    const first = withCookieMutationLock('p-1', async () => {
      events.push('p-1');
      await gate.promise;
    });
    await withCookieMutationLock('p-2', async () => {
      events.push('p-2');
    });
    expect(events).toEqual(['p-1', 'p-2']);
    gate.resolve();
    await first;
  });

  it('releases the lock when the holder throws', async () => {
    await expect(
      withCookieMutationLock('p-3', async () => {
        throw new Error('write failed');
      }),
    ).rejects.toThrow('write failed');
    await expect(withCookieMutationLock('p-3', async () => 'ran')).resolves.toBe('ran');
  });
});
