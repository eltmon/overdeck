/**
 * Child-process spawn counts by source (PAN-6151).
 *
 * Each async spawn (`execFile`, `exec`, `spawn`, `fork`) forks the dashboard
 * process and costs main-thread time, so the event-loop monitor reports how
 * many started in its window. Counted through the built-in `child_process`
 * diagnostics channel; `spawnSync`/`execSync` do not publish there, and server
 * code must not use them.
 */
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ChildProcess } from 'node:child_process';
import { basename } from 'node:path';

export type ChildSpawnSource = 'git' | 'gh' | 'glab' | 'other';
export type ChildSpawnCounts = Record<ChildSpawnSource, number>;

export function emptyChildSpawnCounts(): ChildSpawnCounts {
  return { git: 0, gh: 0, glab: 0, other: 0 };
}

/** `exec('git …')` arrives as `/bin/sh -c "git …"`; count it by its first word. */
export function classifyChildSpawn(
  spawnfile: string | null | undefined,
  spawnargs: readonly string[] | null | undefined,
): ChildSpawnSource {
  let command = basename(spawnfile ?? '');
  if ((command === 'sh' || command === 'bash') && spawnargs?.[1] === '-c' && spawnargs[2]) {
    command = basename(spawnargs[2].trim().split(/\s+/)[0] ?? '');
  }
  return command === 'git' || command === 'gh' || command === 'glab' ? command : 'other';
}

let counts = emptyChildSpawnCounts();
let listener: ((message: unknown) => void) | null = null;

export function startChildSpawnCounter(): void {
  if (listener) return;
  listener = (message) => {
    const child = (message as { process?: ChildProcess }).process;
    if (!child) return;
    // spawnfile/spawnargs are set one microtask after the publish (verified on Node 22).
    queueMicrotask(() => { counts[classifyChildSpawn(child.spawnfile, child.spawnargs)] += 1; });
  };
  subscribe('child_process', listener);
}

export function stopChildSpawnCounter(): void {
  if (!listener) return;
  unsubscribe('child_process', listener);
  listener = null;
}

/** The counts since the last take, then zero. */
export function takeChildSpawnCounts(): ChildSpawnCounts {
  const taken = counts;
  counts = emptyChildSpawnCounts();
  return taken;
}

export function formatChildSpawnCounts(c: ChildSpawnCounts): string {
  return `git=${c.git} gh=${c.gh} glab=${c.glab} other=${c.other}`;
}

export function _resetChildSpawnCounterForTests(): void {
  stopChildSpawnCounter();
  counts = emptyChildSpawnCounts();
}
