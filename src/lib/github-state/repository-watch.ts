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
  /** Whether a change arrived that no `next` has answered; asking forgets it. */
  take: () => boolean;
  stop: () => void;
}

export function watchRepository(...names: readonly string[]): RepositoryWatch {
  const local = gitHubLocalState();
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  let changed = false;
  let wake: (() => void) | null = null;
  const releases = local ? names.map((name) => local.hold(name)) : [];
  const unsubscribe = local?.onChange((repositories) => {
    if (!repositories.some((name) => wanted.has(name.toLowerCase()))) return;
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
    take: () => {
      const was = changed;
      changed = false;
      return was;
    },
    stop: () => {
      unsubscribe?.();
      for (const release of releases) release();
    },
  };
}

/** The `owner/repo` of a github.com pull request address, or null for another forge's. */
export function gitHubRepositoryOfUrl(url: string | null | undefined): string | null {
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/i.exec(url ?? '');
  return match ? `${match[1]}/${match[2]}` : null;
}

export interface ForgePace {
  /** Waits until the pull requests at `urls` are worth reading again. */
  wait: (urls: ReadonlyArray<string | null | undefined>, pollMs: number, deadline?: number) => Promise<void>;
  /** Whether one of the watched repositories changed since the last question. */
  changed: () => boolean;
  stop: () => void;
}

/**
 * How long a loop over a changing set of pull requests waits between reads.
 * With the local GitHub state it waits for a change in their repositories, a
 * minute at most. Without it, or while one of them is on another forge, it
 * waits `pollMs`.
 */
export function paceByRepositories(): ForgePace {
  let watch: RepositoryWatch | null = null;
  let watched = '';
  const stop = () => {
    watch?.stop();
    watch = null;
    watched = '';
  };
  const poll = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
  return {
    wait: async (urls, pollMs, deadline = Number.POSITIVE_INFINITY) => {
      const named = urls.filter((url): url is string => Boolean(url));
      const names = named.map(gitHubRepositoryOfUrl);
      const repositories = [...new Set(names.filter((name): name is string => name !== null).map((name) => name.toLowerCase()))].sort();
      if (repositories.length === 0 || !gitHubLocalState()) {
        stop();
        // No address at all: the reads failed, so they are not repeated faster than unprompted ones.
        return poll(gitHubLocalState() && named.length === 0 ? Math.max(pollMs, Math.min(UNPROMPTED_READ_MS, deadline - Date.now())) : pollMs);
      }
      const isNew = repositories.join(' ') !== watched;
      if (isNew) {
        stop();
        watch = watchRepository(...repositories);
        watched = repositories.join(' ');
      }
      // A change during the reads before the watch began was not seen, so its first wait is short.
      if (isNew || names.includes(null)) return poll(pollMs);
      await watch!.next(deadline);
    },
    changed: () => watch?.take() ?? false,
    stop,
  };
}
