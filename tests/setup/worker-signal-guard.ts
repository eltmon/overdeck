/**
 * PAN-4925: code under test that signals a fixture PID (one read from a
 * mocked pidfile or state row) reaches the real `process.kill` unless the
 * test spies it. On CI that PID can belong to the Vitest worker running the
 * test itself, which kills the worker ("Worker exited unexpectedly") while
 * every reported test stays green. This guard refuses a non-zero signal to
 * the worker, its parent, PID 0, or PID -1, so a missing spy fails the test
 * instead of silently sending a real SIGTERM.
 *
 * PAN-6932: the same signal can reach a sibling Vitest worker — another
 * process whose parent is the same main process — for example when a test's
 * code under test does its own real port teardown. The guard refuses those
 * too, on Linux, by reading `/proc/<pid>/stat`.
 *
 * Pure logic, no `vitest` import, no global side effects — so the meta test
 * can exercise every refusal with a fake `kill` and synthetic PIDs.
 */

import { readFileSync } from 'node:fs';

export type KillFn = (pid: number, signal?: string | number) => boolean;

export interface WorkerSignalGuard {
  kill: KillFn;
  drainRefusals(): string[];
  assertNoPendingRefusals(): void;
}

// Captured at load, before any test file can mock node:fs.
const readProcFile = readFileSync;

/** The parent PID from /proc/<pid>/stat, or null when it cannot be read (macOS, or the process is gone). */
export function readParentPid(
  pid: number,
  read: (path: string) => string = (path) => readProcFile(path, 'utf8'),
): number | null {
  try {
    const stat = read(`/proc/${pid}/stat`);
    // "pid (comm) state ppid …": comm may contain spaces and parentheses.
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

/** PID 1 adopts orphans, so a main process running as PID 1 proves nothing about its children. */
export function isSiblingWorker(
  pid: number,
  mainPid: number,
  parentOf: (pid: number) => number | null = readParentPid,
): boolean {
  return mainPid > 1 && parentOf(Math.abs(pid)) === mainPid;
}

export function createWorkerSignalGuard(options: {
  kill: KillFn;
  protectedPids: readonly number[];
  isSibling?: (pid: number) => boolean;
}): WorkerSignalGuard {
  const refusals: string[] = [];

  const kill: KillFn = (pid, signal) => {
    const isNonZeroSignal = signal !== 0;
    if (isNonZeroSignal && options.protectedPids.includes(pid)) {
      const message = `[test-guard] refused process.kill(${pid}, ${String(signal ?? 'SIGTERM')}): that PID is this Vitest worker, the Vitest main process, or a process group — spy process.kill in the test (PAN-4925)`;
      refusals.push(message);
      console.error(message);
      throw new Error(message);
    }
    if (isNonZeroSignal && options.isSibling?.(pid)) {
      const message = `[test-guard] refused process.kill(${pid}, ${String(signal ?? 'SIGTERM')}): that PID is another Vitest worker — inject the port or PID lookup, or spy process.kill in the test (PAN-6932)`;
      refusals.push(message);
      console.error(message);
      throw new Error(message);
    }
    return options.kill(pid, signal);
  };

  return {
    kill,
    drainRefusals(): string[] {
      return refusals.splice(0, refusals.length);
    },
    assertNoPendingRefusals(): void {
      const pending = this.drainRefusals();
      if (pending.length > 0) throw new Error(pending.join('\n'));
    },
  };
}

export function installWorkerSignalGuard(
  target: { pid: number; ppid: number; kill: KillFn },
  registerAfterEach: (hook: () => void) => void,
): WorkerSignalGuard {
  const installedKey = Symbol.for('overdeck.test.noWorkerSignals');
  const withGuard = target as unknown as Record<symbol, WorkerSignalGuard>;
  const existing = withGuard[installedKey];
  if (existing) return existing;

  const original = target.kill.bind(target);
  const guard = createWorkerSignalGuard({
    kill: original,
    protectedPids: [target.pid, target.ppid, 0, -1, -target.pid, -target.ppid],
    isSibling: (pid) => isSiblingWorker(pid, target.ppid),
  });
  target.kill = guard.kill;
  withGuard[installedKey] = guard;
  registerAfterEach(() => guard.assertNoPendingRefusals());
  return guard;
}
