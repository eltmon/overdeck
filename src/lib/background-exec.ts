/**
 * The limit on the child processes the dashboard's background readers run (PAN-6176).
 *
 * Starting a child costs time on the calling thread, more for a larger process, and the dashboard is large.
 * A refresh of many repositories asks for dozens at once. Here at most `BACKGROUND_CHILDREN_MAX` run together,
 * at most `BACKGROUND_STARTS_PER_TURN` start before the event loop gets a turn, and the rest wait, first come,
 * first served. Calls inside `runBackgroundFirst` go before all others: a page shows "loading" until they end.
 *
 * Rules for callers:
 * - Only reads nobody waits for: refreshes, polls, listings. A merge, a kill, a message to an agent, a push and
 *   a liveness check before an action use `execFile` directly, so they never wait here. `runGh` decides by its
 *   caller: `NON_ESSENTIAL_GITHUB_CALLERS` wait here, all others do not.
 * - Only programs that read: they start in the spawn helper (PAN-7253), and one that dies with it runs again.
 * - The slot covers one child and nothing else. Prepare what the command needs before the call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExecFileOptions } from 'node:child_process';

import { execFileRead } from './spawn-helper/client.js';

export const BACKGROUND_CHILDREN_MAX = 8;
export const BACKGROUND_STARTS_PER_TURN = 2;
export const BACKGROUND_CHILD_TIMEOUT_MS = 30_000;
/** A child that ignores the SIGTERM of its timeout (procps `ps` does) is killed, and its slot given back, after this. git needs the SIGTERM: it removes its lock files. */
export const BACKGROUND_KILL_GRACE_MS = 5_000;

// Kept from load time, so a test with fake timers does not stop the queue.
const afterThisTurn = setImmediate;

/** What the children of one `runBackgroundFirst` did. The times of children that ran together add up. */
export interface BackgroundChildrenTiming { children: number; waitedMs: number; ranMs: number }
const first = new AsyncLocalStorage<BackgroundChildrenTiming>();

const waitingFirst: Array<() => void> = [];
const waiting: Array<() => void> = [];
let running = 0;
let startedThisTurn = 0;
let turnScheduled = false;

function startWaiting(): void {
  while (waitingFirst.length + waiting.length > 0 && running < BACKGROUND_CHILDREN_MAX && startedThisTurn < BACKGROUND_STARTS_PER_TURN) {
    running += 1;
    startedThisTurn += 1;
    (waitingFirst.shift() ?? waiting.shift())!();
  }
  if (startedThisTurn === 0 || turnScheduled) return;
  turnScheduled = true;
  afterThisTurn(() => {
    turnScheduled = false;
    startedThisTurn = 0;
    startWaiting();
  });
}

/** Resolves when the caller may start one child; the caller gives the slot back. */
function takeSlot(): Promise<void> {
  return new Promise((resolve) => {
    (first.getStore() ? waitingFirst : waiting).push(resolve);
    startWaiting();
  });
}

/**
 * `execFile` with text output, in its turn. `timeout` (default 30 s) counts from the start of the child, not
 * from the call, and cannot be turned off: a hung child must give its slot back.
 *
 * The child starts after an `await` in this function, not in a queue callback, so its stack still names the
 * caller for the spawn counts in `/api/metrics/summary`.
 */
export async function backgroundExecFile(
  file: string,
  args: readonly string[],
  options: Omit<ExecFileOptions, 'encoding'> = {},
): Promise<{ stdout: string; stderr: string }> {
  const timeout = options.timeout || BACKGROUND_CHILD_TIMEOUT_MS;
  const timing = first.getStore();
  const askedAt = performance.now();
  await takeSlot();
  const startedAt = performance.now();
  let held = true;
  const release = (): void => {
    if (!held) return;
    held = false;
    running -= 1;
    startWaiting();
  };
  let overdue: NodeJS.Timeout | undefined;
  try {
    const killAfterMs = timeout + BACKGROUND_KILL_GRACE_MS;
    // Even a program that no signal ends, or a helper that does not answer, gives its slot back.
    overdue = setTimeout(release, killAfterMs);
    overdue.unref?.();
    return await execFileRead(file, args, { ...options, timeout, killAfterMs });
  } finally {
    clearTimeout(overdue);
    release();
    if (timing) {
      timing.children += 1;
      timing.waitedMs += startedAt - askedAt;
      timing.ranMs += performance.now() - startedAt;
    }
  }
}

/**
 * Run `fn` with its background children before all that wait (PAN-7251). For a short, bounded piece of work that a
 * page waits for, such as a project's first scan after a start. It starts no more children than before, only sooner.
 */
export async function runBackgroundFirst<T>(fn: () => Promise<T>): Promise<{ value: T; timing: BackgroundChildrenTiming }> {
  const timing: BackgroundChildrenTiming = { children: 0, waitedMs: 0, ranMs: 0 };
  return { value: await first.run(timing, fn), timing };
}

/** How many background children run and how many calls wait. */
export function backgroundExecLoad(): { running: number; waiting: number } {
  return { running, waiting: waitingFirst.length + waiting.length };
}
