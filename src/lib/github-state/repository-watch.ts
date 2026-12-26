/**
 * PAN-7396: waits for something about a repository to change, for a loop that
 * then reads GitHub itself. Subscribed before the first read, so a change that
 * arrives during a read wakes the next wait at once.
 */
import { gitHubLocalState } from './local-state.js';

/** The most a loop reads while no change is reported: once in this time. */
export const UNPROMPTED_READ_MS = 60_000;
/** Changes come in bursts (one per check); they are not answered faster than this. */
export const PROMPTED_READ_MS = 5_000;

export interface RepositoryWatch {
  /** Resolves at the next change since the last call, or after `UNPROMPTED_READ_MS`, or at `deadline` (ms). */
  next: (deadline: number) => Promise<void>;
  stop: () => void;
}

export function watchRepository(repository: string): RepositoryWatch {
  const local = gitHubLocalState();
  const wanted = repository.toLowerCase();
  let changed = false;
  let wake: (() => void) | null = null;
  const release = local?.hold(repository);
  const unsubscribe = local?.onChange((repositories) => {
    if (!repositories.some((name) => name.toLowerCase() === wanted)) return;
    changed = true;
    wake?.();
  });
  const sleep = (ms: number, early: boolean) => new Promise<void>((resolve) => {
    if (ms <= 0) return resolve();
    const done = () => { clearTimeout(timer); wake = null; resolve(); };
    const timer = setTimeout(done, ms);
    if (early) wake = done;
  });
  return {
    next: async (deadline) => {
      const until = Math.min(deadline, Date.now() + UNPROMPTED_READ_MS);
      await sleep(Math.min(PROMPTED_READ_MS, until - Date.now()), false);
      if (!changed) await sleep(until - Date.now(), true);
      changed = false;
    },
    stop: () => {
      unsubscribe?.();
      release?.();
    },
  };
}
