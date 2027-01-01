import * as realFs from 'node:fs';
import * as realFsPromises from 'node:fs/promises';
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

/** A wrapper around a missing function would fail much later, at the first write, without saying what is missing. */
function originalFunction(moduleId: string, module: Record<string, unknown>, name: string): never {
  const original = module[name];
  if (typeof original !== 'function') {
    throw new Error(`[test-guard] ${moduleId} has no function ${name}: the guard for file writes got an incomplete module (docs/TESTING.md, "Partial mocks of a built-in module")`);
  }
  return original as never;
}

function withGuardedSyncFs(moduleId: string, actual: Record<string, unknown>): Record<string, unknown> {
  const constants = actual.constants as Record<string, number> | undefined;
  return {
    ...actual,
    writeFileSync: guarded(originalFunction(moduleId, actual, 'writeFileSync'), [0]),
    appendFileSync: guarded(originalFunction(moduleId, actual, 'appendFileSync'), [0]),
    mkdirSync: guarded(originalFunction(moduleId, actual, 'mkdirSync'), [0]),
    rmSync: guardedRemoval(originalFunction(moduleId, actual, 'rmSync')),
    rmdirSync: guarded(originalFunction(moduleId, actual, 'rmdirSync'), [0]),
    unlinkSync: guarded(originalFunction(moduleId, actual, 'unlinkSync'), [0]),
    renameSync: guarded(originalFunction(moduleId, actual, 'renameSync'), [0, 1]),
    cpSync: guarded(originalFunction(moduleId, actual, 'cpSync'), [0, 1]),
    cp: guarded(originalFunction(moduleId, actual, 'cp'), [0, 1]),
    copyFileSync: guarded(originalFunction(moduleId, actual, 'copyFileSync'), [1]),
    copyFile: guarded(originalFunction(moduleId, actual, 'copyFile'), [1]),
    symlinkSync: guarded(originalFunction(moduleId, actual, 'symlinkSync'), [1]),
    symlink: guarded(originalFunction(moduleId, actual, 'symlink'), [1]),
    truncateSync: guarded(originalFunction(moduleId, actual, 'truncateSync'), [0]),
    truncate: guarded(originalFunction(moduleId, actual, 'truncate'), [0]),
    openSync: guardedOpen(originalFunction(moduleId, actual, 'openSync'), constants),
    open: guardedOpen(originalFunction(moduleId, actual, 'open'), constants),
    createWriteStream: guarded(originalFunction(moduleId, actual, 'createWriteStream'), [0]),
    promises: withGuardedPromiseFs(`${moduleId}.promises`, actual.promises as Record<string, unknown>, constants),
  };
}

function withGuardedPromiseFs(
  moduleId: string,
  actual: Record<string, unknown>,
  constants: Record<string, number> | undefined,
): Record<string, unknown> {
  return {
    ...actual,
    writeFile: guardedPromise(originalFunction(moduleId, actual, 'writeFile'), [0]),
    appendFile: guardedPromise(originalFunction(moduleId, actual, 'appendFile'), [0]),
    mkdir: guardedPromise(originalFunction(moduleId, actual, 'mkdir'), [0]),
    rm: guardedPromiseRemoval(originalFunction(moduleId, actual, 'rm')),
    rmdir: guardedPromise(originalFunction(moduleId, actual, 'rmdir'), [0]),
    unlink: guardedPromise(originalFunction(moduleId, actual, 'unlink'), [0]),
    rename: guardedPromise(originalFunction(moduleId, actual, 'rename'), [0, 1]),
    cp: guardedPromise(originalFunction(moduleId, actual, 'cp'), [0, 1]),
    copyFile: guardedPromise(originalFunction(moduleId, actual, 'copyFile'), [1]),
    symlink: guardedPromise(originalFunction(moduleId, actual, 'symlink'), [1]),
    truncate: guardedPromise(originalFunction(moduleId, actual, 'truncate'), [0]),
    open: guardedPromiseOpen(originalFunction(moduleId, actual, 'open'), constants),
  };
}

// PAN-8307: the originals come from the static imports above, not from `importOriginal()`. Vitest 5.1.2 keeps a mock and
// its original in one record, so a second import that starts while the original loads turns it into an empty module,
// without an error. The imports of this file have ended before it registers a mock. Both objects are built here, so a
// missing function stops the test file before its first test.
const guardedFs = withGuardedSyncFs('node:fs', realFs);
const guardedFsPromises = withGuardedPromiseFs(
  'node:fs/promises',
  realFsPromises,
  realFsPromises.constants,
);

for (const moduleId of ['fs', 'node:fs']) {
  vi.doMock(moduleId, () => guardedFs);
}

for (const moduleId of ['fs/promises', 'node:fs/promises']) {
  vi.doMock(moduleId, () => guardedFsPromises);
}
