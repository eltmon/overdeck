/**
 * PAN-7020: how many background Bash tasks a transcript has running, for the
 * conversation list. One incremental scanner per transcript (bounded LRU);
 * the running rule is backgroundTaskWireStatus, shared with the panel poller.
 * Only lstat's mtime of a validated output path is read; no output file is opened.
 */
import { lstat } from 'node:fs/promises';
import { backgroundTaskWireStatus, createBackgroundTaskScanner } from './background-tasks.js';
import type { TaskOutputPathOptions } from './task-output-path.js';

export const BACKGROUND_TASK_COUNT_CACHE_MAX = 64;

interface CountEntry {
  scan: ReturnType<typeof createBackgroundTaskScanner>;
  chain: Promise<unknown>;
}
const entries = new Map<string, CountEntry>();

export function _resetBackgroundTaskCountsForTests(): void { entries.clear(); }
export function _backgroundTaskCountCacheSizeForTests(): number { return entries.size; }

export function countRunningBackgroundTasks(
  sessionFile: string,
  opts?: TaskOutputPathOptions & { now?: () => number; scanBytes?: number },
): Promise<number> {
  let entry = entries.get(sessionFile);
  if (entry) {
    entries.delete(sessionFile); // LRU touch
  } else {
    entry = { scan: createBackgroundTaskScanner(sessionFile, opts), chain: Promise.resolve() };
  }
  entries.set(sessionFile, entry);
  while (entries.size > BACKGROUND_TASK_COUNT_CACHE_MAX) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  const current = entry;
  // Calls on one transcript run one at a time: the scanner's offset is not safe to share.
  const run = current.chain.catch(() => undefined).then(async () => {
    const { tasks } = await current.scan();
    const nowMs = (opts?.now ?? Date.now)();
    let running = 0;
    for (const task of tasks) {
      if (task.status !== 'running') continue;
      const mtimeMs = task.output ? await lstat(task.output.path).then((s) => s.mtimeMs, () => -1) : -1;
      if (backgroundTaskWireStatus(task, mtimeMs, nowMs) === 'running') running += 1;
    }
    return running;
  });
  current.chain = run;
  return run;
}
