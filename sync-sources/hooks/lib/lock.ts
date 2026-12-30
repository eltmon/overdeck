/**
 * PAN-8130: a lock between hook processes, as Node has no flock(2). The lock is the folder
 * `<name>.lock.d`, because `mkdir` succeeds for one process only; `pid` in it names the holder.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { processLives } from './identity.js';

const STALE_MS = 10 * 60_000;
/** The pid is written right after the folder is made, so a folder that still has none lost its maker. */
const NO_PID_STALE_MS = 5_000;
const RETRY_MS = 25;

let takeovers = 0;

function readPid(dir: string): string {
  try {
    return readFileSync(join(dir, 'pid'), 'utf8').trim();
  } catch {
    return '';
  }
}

function tryAcquire(dir: string): boolean {
  try {
    mkdirSync(dir);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // Windows answers EPERM while the holder is just removing the folder.
    if (code === 'EEXIST' || (code === 'EPERM' && process.platform === 'win32')) return false;
    if (code !== 'ENOENT') throw error;
    // First use: the parent folder is missing.
    mkdirSync(dirname(dir), { recursive: true });
    return tryAcquire(dir);
  }
  try {
    writeFileSync(join(dir, 'pid'), String(process.pid));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return true;
}

/** Removes a lock whose holder died. Two waiters can come here together, so it looks again after the rename. */
function removeStale(dir: string): void {
  let age: number;
  try {
    age = Date.now() - statSync(dir).mtimeMs;
  } catch {
    return; // Released just now.
  }
  const pid = readPid(dir);
  const stale = age > STALE_MS || (pid ? !processLives(pid) : age > NO_PID_STALE_MS);
  if (!stale) return;
  const aside = `${dir}.${process.pid}.${takeovers += 1}`;
  try {
    renameSync(dir, aside);
  } catch {
    return; // Another waiter was faster.
  }
  if (readPid(aside) !== pid) {
    // Between the two reads another waiter took it over: this is a living lock, so give it back.
    try {
      renameSync(aside, dir);
      return;
    } catch {
      // A third process holds a new lock already.
    }
  }
  rmSync(aside, { recursive: true, force: true });
}

/**
 * Takes `<name>.lock.d` and returns the function that gives it back, or null when it stays taken for
 * `waitMs`. Throws when the folder cannot be made at all.
 */
export async function acquireLock(name: string, waitMs: number): Promise<(() => void) | null> {
  const dir = `${name}.lock.d`;
  const giveUpAt = Date.now() + waitMs;
  while (!tryAcquire(dir)) {
    removeStale(dir);
    if (Date.now() >= giveUpAt) return null;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  return () => {
    // After a takeover the folder belongs to somebody else.
    if (readPid(dir) === String(process.pid)) rmSync(dir, { recursive: true, force: true });
  };
}

/** Runs `work` under the lock. Returns false, without running it, when `acquireLock` gives none. */
export async function withLock(name: string, waitMs: number, work: () => void | Promise<void>): Promise<boolean> {
  const release = await acquireLock(name, waitMs);
  if (!release) return false;
  try {
    await work();
  } finally {
    release();
  }
  return true;
}
