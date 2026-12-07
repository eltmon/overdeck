// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/mutation/cookie-mutation-lock.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.8): Orca keyed the lock by the Electron Session in a WeakMap;
// Overdeck keys it by profile id (a string), so the map drops a key once its last holder releases.
// The import run, the session-cookie keeper's save and restore, and clearing a profile's cookies
// all take it, so a stale write can never undo a later one.

const mutationLocks = new Map<string, Promise<void>>();

/** Waits for every earlier holder of `key`, then returns the release function. */
async function acquireCookieMutationLock(key: string): Promise<() => void> {
  const previous = mutationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  mutationLocks.set(key, tail);
  await previous;
  return () => {
    release();
    if (mutationLocks.get(key) === tail) mutationLocks.delete(key);
  };
}

/** Runs `run` while holding the cookie lock of `key` (a profile id); calls for one key run one at a time. */
export async function withCookieMutationLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const release = await acquireCookieMutationLock(key);
  try {
    return await run();
  } finally {
    release();
  }
}
