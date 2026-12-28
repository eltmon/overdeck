import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

import { RUNNING_WRITES } from './running-writes.js';

// tests/setup/overdeck-home.ts points HOME at a temp dir and records the
// real one here first, so the guard still knows which home to protect.
const realHome = process.env.OVERDECK_TEST_REAL_HOME ?? homedir();
const realOverdeckHome = resolve(realHome, '.overdeck');
// Claude Code transcripts are irreplaceable conversation history (PAN-3915).
const realClaudeProjects = resolve(realHome, '.claude', 'projects');
const blockedRealHomeRoots = [realOverdeckHome, realClaudeProjects];
// Claude Code's own config: spawn paths pre-trust workspace dirs in it
// (PAN-3905). The prefix also covers its temp file (`.claude.json.tmp-<pid>`)
// and lock dir (`.claude.json.lock`), so a blocked write leaves no litter.
const realClaudeJson = resolve(realHome, '.claude.json');
const allowedRealHomeWrites = new Set<string>();

function pathString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString();
  if (value instanceof URL) return fileURLToPath(value);
  return null;
}

function blockedRealHomeTarget(value: unknown): string | null {
  const rawPath = pathString(value);
  if (!rawPath) return null;
  const resolved = resolve(rawPath);
  if (allowedRealHomeWrites.has(resolved)) return null;
  if (resolved === realClaudeJson || resolved.startsWith(`${realClaudeJson}.`)) return resolved;
  return blockedRealHomeRoots.some(root => resolved === root || resolved.startsWith(`${root}${sep}`))
    ? resolved
    : null;
}

function assertNotRealOverdeckHome(targets: unknown[]): void {
  for (const target of targets) {
    const blocked = blockedRealHomeTarget(target);
    if (blocked) {
      throw new Error(`[test-guard] write to REAL home blocked: ${blocked} — set OVERDECK_HOME/HOME to a temp dir or inject the root`);
    }
  }
}

function allowRealOverdeckHomeWriteForTest(path: string): void {
  allowedRealHomeWrites.add(resolve(path));
}

(globalThis as typeof globalThis & {
  allowRealOverdeckHomeWriteForTest?: typeof allowRealOverdeckHomeWriteForTest;
}).allowRealOverdeckHomeWriteForTest = allowRealOverdeckHomeWriteForTest;

/** The writes that are under way, by path. The runner waits for them before a test clears up (`tests/setup/runner.ts`). */
const running = new Map<Promise<unknown>, string>();
(globalThis as Record<symbol, unknown>)[RUNNING_WRITES] = running;
/** `OVERDECK_TEST_SLOW_WRITES=<ms>` makes every write that late, as on a loaded machine: to look for tests that do not wait. */
const slowMs = Number(process.env.OVERDECK_TEST_SLOW_WRITES ?? 0);
const later = setTimeout;

function track<T>(path: unknown, write: () => Promise<T>): Promise<T> {
  const done = slowMs > 0 ? new Promise<void>((go) => { later(go, slowMs); }).then(write) : write();
  const target = pathString(path);
  if (target === null) return done;
  running.set(done, resolve(target));
  const over = () => { running.delete(done); };
  done.then(over, over);
  // A promise of its own: `over` handles the failure of `done`, and a write that nobody waits for has to stay an unhandled one.
  return done.then((value) => value);
}

/** Whether a test or a helper of the tests called, and not the code under test: that may remove and try again on purpose. */
function isCalledByTest(): boolean {
  const caller = (new Error().stack ?? '').split('\n').slice(1).find((line) => !line.includes('no-real-home-writes'));
  return caller !== undefined && /\.test\.ts|\/tests\/|\/__tests__\//.test(caller);
}

/** A test that removes a folder in which something is still written fails by chance (ENOTEMPTY), so here it always does. */
function assertNobodyWritesIn(target: unknown): void {
  const folder = pathString(target);
  if (folder === null) return;
  const root = resolve(folder);
  for (const path of running.values()) {
    if (path !== root && !path.startsWith(`${root}${sep}`)) continue;
    if (!isCalledByTest()) return;
    throw new Error(`[test-guard] ${path} is still being written while the test removes ${root}. Either the clean-up itself started that write: \`await writesHaveEnded()\` (tests/helpers/writes-have-ended.ts) before the removal. Or the test ran into its time limit, and its body goes on.`);
  }
}

function guarded<T extends (...args: never[]) => unknown>(
  original: T,
  pathArgIndexes: number[],
): T {
  return function guardedFsWrite(this: unknown, ...args: unknown[]) {
    assertNotRealOverdeckHome(pathArgIndexes.map(index => args[index]));
    return Reflect.apply(original, this, args);
  } as T;
}

function guardedPromise<T extends (...args: never[]) => Promise<unknown>>(
  original: T,
  pathArgIndexes: number[],
): T {
  return function guardedPromiseFsWrite(this: unknown, ...args: unknown[]) {
    try {
      assertNotRealOverdeckHome(pathArgIndexes.map(index => args[index]));
    } catch (error) {
      return Promise.reject(error);
    }
    return track(args[pathArgIndexes.at(-1)!], () => Reflect.apply(original, this, args) as Promise<unknown>);
  } as T;
}

function guardedRemoval<T extends (...args: never[]) => unknown>(original: T): T {
  return function guardedFsRemoval(this: unknown, ...args: unknown[]) {
    assertNotRealOverdeckHome([args[0]]);
    assertNobodyWritesIn(args[0]);
    return Reflect.apply(original, this, args);
  } as T;
}

function guardedPromiseRemoval<T extends (...args: never[]) => Promise<unknown>>(original: T): T {
  const remove = guardedRemoval(original);
  return async function guardedPromiseFsRemoval(this: unknown, ...args: unknown[]) {
    return Reflect.apply(remove, this, args);
  } as unknown as T;
}

const OPEN_WRITE_BITS = ['O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_APPEND', 'O_TRUNC'];

// open/openSync only write when the flags ask for it; a read-only open of a
// real transcript stays allowed.
function isWriteOpenFlag(flags: unknown, constants: Record<string, number> | undefined): boolean {
  if (typeof flags === 'string') return /[wa+]/.test(flags);
  if (typeof flags === 'number') {
    const writeMask = OPEN_WRITE_BITS.reduce((mask, name) => mask | (constants?.[name] ?? 0), 0);
    return (flags & writeMask) !== 0;
  }
  return false;
}

function guardedOpen<T extends (...args: never[]) => unknown>(
  original: T,
  constants: Record<string, number> | undefined,
): T {
  return function guardedFsOpen(this: unknown, ...args: unknown[]) {
    if (isWriteOpenFlag(args[1], constants)) assertNotRealOverdeckHome([args[0]]);
    return Reflect.apply(original, this, args);
  } as T;
}

function guardedPromiseOpen<T extends (...args: never[]) => Promise<unknown>>(
  original: T,
  constants: Record<string, number> | undefined,
): T {
  return function guardedPromiseFsOpen(this: unknown, ...args: unknown[]) {
    try {
      if (isWriteOpenFlag(args[1], constants)) assertNotRealOverdeckHome([args[0]]);
    } catch (error) {
      return Promise.reject(error);
    }
    return Reflect.apply(original, this, args);
  } as T;
}

function withGuardedSyncFs(actual: Record<string, unknown>): Record<string, unknown> {
  const constants = actual.constants as Record<string, number> | undefined;
  return {
    ...actual,
    writeFileSync: guarded(actual.writeFileSync as never, [0]),
    appendFileSync: guarded(actual.appendFileSync as never, [0]),
    mkdirSync: guarded(actual.mkdirSync as never, [0]),
    rmSync: guardedRemoval(actual.rmSync as never),
    rmdirSync: guarded(actual.rmdirSync as never, [0]),
    unlinkSync: guarded(actual.unlinkSync as never, [0]),
    renameSync: guarded(actual.renameSync as never, [0, 1]),
    cpSync: guarded(actual.cpSync as never, [0, 1]),
    cp: guarded(actual.cp as never, [0, 1]),
    copyFileSync: guarded(actual.copyFileSync as never, [1]),
    copyFile: guarded(actual.copyFile as never, [1]),
    symlinkSync: guarded(actual.symlinkSync as never, [1]),
    symlink: guarded(actual.symlink as never, [1]),
    truncateSync: guarded(actual.truncateSync as never, [0]),
    truncate: guarded(actual.truncate as never, [0]),
    openSync: guardedOpen(actual.openSync as never, constants),
    open: guardedOpen(actual.open as never, constants),
    createWriteStream: guarded(actual.createWriteStream as never, [0]),
    promises: withGuardedPromiseFs(actual.promises as Record<string, unknown>, constants),
  };
}

function withGuardedPromiseFs(
  actual: Record<string, unknown>,
  constants: Record<string, number> | undefined,
): Record<string, unknown> {
  return {
    ...actual,
    writeFile: guardedPromise(actual.writeFile as never, [0]),
    appendFile: guardedPromise(actual.appendFile as never, [0]),
    mkdir: guardedPromise(actual.mkdir as never, [0]),
    rm: guardedPromiseRemoval(actual.rm as never),
    rmdir: guardedPromise(actual.rmdir as never, [0]),
    unlink: guardedPromise(actual.unlink as never, [0]),
    rename: guardedPromise(actual.rename as never, [0, 1]),
    cp: guardedPromise(actual.cp as never, [0, 1]),
    copyFile: guardedPromise(actual.copyFile as never, [1]),
    symlink: guardedPromise(actual.symlink as never, [1]),
    truncate: guardedPromise(actual.truncate as never, [0]),
    open: guardedPromiseOpen(actual.open as never, constants),
  };
}

for (const moduleId of ['fs', 'node:fs']) {
  vi.doMock(moduleId, async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return withGuardedSyncFs(actual);
  });
}

for (const moduleId of ['fs/promises', 'node:fs/promises']) {
  vi.doMock(moduleId, async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return withGuardedPromiseFs(actual, actual.constants as Record<string, number> | undefined);
  });
}
