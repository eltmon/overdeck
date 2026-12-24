/**
 * Child-process spawn counts by source (PAN-6151), and the busiest
 * `<command> <subcommand> <caller>` keys per window (PAN-6174).
 *
 * Each async spawn (`execFile`, `exec`, `spawn`, `fork`) forks the dashboard
 * process and costs main-thread time, so the event-loop monitor reports how
 * many started in its window. A program the spawn helper starts (PAN-7253) costs
 * that time no more; it is counted with the others and once more by itself.
 * Counted through the built-in `child_process` diagnostics channel and the helper's; `spawnSync`/`execSync` do not publish there, and server
 * code must not use them.
 */
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ChildProcess } from 'node:child_process';
import { basename } from 'node:path';

import { HELPER_START_CHANNEL } from '../../../lib/spawn-helper/client.js';

export type ChildSpawnSource = 'git' | 'gh' | 'glab' | 'other';
export type ChildSpawnCounts = Record<ChildSpawnSource, number>;

export function emptyChildSpawnCounts(): ChildSpawnCounts {
  return { git: 0, gh: 0, glab: 0, other: 0 };
}

/** The spawned command's argv after `sh -c` unwrapping: `exec('git status')` reads as `git status`. */
function commandArgv(spawnfile: string | null | undefined, spawnargs: readonly string[] | null | undefined): string[] {
  const command = basename(spawnfile ?? '');
  if ((command === 'sh' || command === 'bash') && spawnargs?.[1] === '-c' && spawnargs[2]) {
    return spawnargs[2].trim().split(/\s+/);
  }
  return [command, ...(spawnargs ?? []).slice(1)];
}

/** The command a spawn runs: the binary's basename, or the first word of a `sh -c` line. */
export function spawnCommandName(spawnfile: string | null | undefined, spawnargs: readonly string[] | null | undefined): string {
  return basename(commandArgv(spawnfile, spawnargs)[0] ?? '') || 'unknown';
}

/** Options that take a value (`tmux -L <socket> -f <conf>`, `git -C <dir> -c <k=v>`). */
const OPTIONS_WITH_VALUE = new Set(['-L', '-S', '-f', '-C', '-c']);

/** The first non-option argument (`status`, `capture-pane`), or '' when there is none. */
export function spawnSubcommand(spawnfile: string | null | undefined, spawnargs: readonly string[] | null | undefined): string {
  const args = commandArgv(spawnfile, spawnargs).slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (OPTIONS_WITH_VALUE.has(arg)) { i += 1; continue; }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return '';
}

/** `exec('git …')` arrives as `/bin/sh -c "git …"`; count it by its first word. */
export function classifyChildSpawn(
  spawnfile: string | null | undefined,
  spawnargs: readonly string[] | null | undefined,
): ChildSpawnSource {
  const command = spawnCommandName(spawnfile, spawnargs);
  return command === 'git' || command === 'gh' || command === 'glab' ? command : 'other';
}

/**
 * Wrappers every caller goes through; the frame above them names the caller.
 * `get` is the settled-TTL cache (src/lib/concurrency.ts); `try`/`catch` are
 * Effect.tryPromise's callbacks (verified with real spawn stacks, PAN-6174).
 */
const PLUMBING_FRAMES = new Set([
  'childSpawnListener', 'helperStartListener', 'execFileAsync', 'execAsync', 'runGit', 'git', 'runDu',
  'backgroundExecFile', 'execFileRead', 'execFileOnce', 'startProgram', 'startDirectly', 'execDirectly', 'backgroundGh', 'defaultExec', 'runGh', 'tmuxExecAsync', 'get', 'try', 'catch',
]);
/** How many callers `/api/metrics/summary` names (PAN-5972: enough to account for nearly every spawn). */
export const CHILD_SPAWN_CALLERS_PER_WINDOW = 60;
/** How many of them the event-loop warning names. */
export const CHILD_SPAWN_CALLERS_LOGGED = 8;
const MAX_TRACKED_CALLERS = 200;
const OVERFLOW_CALLER = '(other callers)';

/** PAN-6174: the first two named, non-plumbing frames of a spawn's stack, joined by `<`. */
export function attributeSpawnCaller(stack: string | undefined): string {
  const names: string[] = [];
  for (const line of (stack ?? '').split('\n')) {
    const match = /^\s*at (?:async )?([^\s(]+) \((.*)\)$/.exec(line);
    if (!match) continue;
    const [, name = '', location = ''] = match;
    if (location.startsWith('node:') || name.includes('<anonymous>') || PLUMBING_FRAMES.has(name)) continue;
    names.push(name);
    if (names.length === 2) break;
  }
  return names.length > 0 ? names.join('<') : 'unknown';
}

/** The key counted per window: `<command> <subcommand> <caller>`, without an empty subcommand. */
export function childSpawnCallerKey(spawnfile: string | null | undefined, spawnargs: readonly string[] | null | undefined, stack: string | undefined): string {
  const subcommand = spawnSubcommand(spawnfile, spawnargs);
  return [spawnCommandName(spawnfile, spawnargs), subcommand, attributeSpawnCaller(stack)].filter(Boolean).join(' ');
}

let counts = emptyChildSpawnCounts();
let callerCounts = new Map<string, { count: number; viaHelper: number }>();
let listener: ((message: unknown) => void) | null = null;
let helperStarts = 0;

/** The spawn helper's starts: file and arguments are known at once, and the caller is on the stack. */
function helperStartListener(message: unknown): void {
  const { file, args } = message as { file: string; args: readonly string[] };
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 16;
  const stack = new Error().stack;
  Error.stackTraceLimit = limit;
  const argv = [file, ...args];
  helperStarts += 1;
  counts[classifyChildSpawn(file, argv)] += 1;
  recordCaller(childSpawnCallerKey(file, argv, stack), 1);
}

function recordCaller(key: string, viaHelper = 0): void {
  const tracked = callerCounts.has(key) || callerCounts.size < MAX_TRACKED_CALLERS ? key : OVERFLOW_CALLER;
  const seen = callerCounts.get(tracked) ?? { count: 0, viaHelper: 0 };
  callerCounts.set(tracked, { count: seen.count + 1, viaHelper: seen.viaHelper + viaHelper });
}

export function startChildSpawnCounter(): void {
  if (listener) return;
  listener = function childSpawnListener(message) {
    const child = (message as { process?: ChildProcess }).process;
    if (!child) return;
    // The caller's frames are on the stack only synchronously, inside
    // `new ChildProcess` (one microtask later they are gone); spawnfile and
    // spawnargs are set only one microtask after the publish (PAN-6151,
    // verified on Node 22) — so the stack is captured now and the spawn read
    // inside the microtask below.
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 16; // 6 Node frames, then up to 10 app frames
    const stack = new Error().stack;
    Error.stackTraceLimit = limit;
    queueMicrotask(() => {
      counts[classifyChildSpawn(child.spawnfile, child.spawnargs)] += 1;
      recordCaller(childSpawnCallerKey(child.spawnfile, child.spawnargs, stack));
    });
  };
  subscribe('child_process', listener);
  subscribe(HELPER_START_CHANNEL, helperStartListener);
}

export function stopChildSpawnCounter(): void {
  if (!listener) return;
  unsubscribe('child_process', listener);
  unsubscribe(HELPER_START_CHANNEL, helperStartListener);
  listener = null;
}

/** The counts since the last take, then zero. */
export function takeChildSpawnCounts(): ChildSpawnCounts {
  const taken = counts;
  counts = emptyChildSpawnCounts();
  return taken;
}

/** How many of the counted starts the spawn helper made since the last take, then zero. */
export function takeHelperStarts(): number {
  const taken = helperStarts;
  helperStarts = 0;
  return taken;
}

export function formatChildSpawnCounts(c: ChildSpawnCounts): string {
  return `git=${c.git} gh=${c.gh} glab=${c.glab} other=${c.other}`;
}

/** `viaHelper`: how many of `count` the spawn helper started (PAN-7253); absent when none. */
export interface ChildSpawnCaller { caller: string; count: number; viaHelper?: number }

/** The window's busiest callers (count descending, then name), then zero. */
export function takeChildSpawnCallers(limit = CHILD_SPAWN_CALLERS_PER_WINDOW): ChildSpawnCaller[] {
  const taken = [...callerCounts].map(([caller, { count, viaHelper }]) => ({ caller, count, ...(viaHelper > 0 ? { viaHelper } : {}) }))
    .sort((a, b) => b.count - a.count || a.caller.localeCompare(b.caller))
    .slice(0, limit);
  callerCounts = new Map();
  return taken;
}

export function formatChildSpawnCallers(callers: readonly ChildSpawnCaller[]): string {
  return callers.slice(0, CHILD_SPAWN_CALLERS_LOGGED).map(({ caller, count }) => `${caller}=${count}`).join(', ');
}

/** Test-only seam: record a caller key as if a spawn with it had just happened. */
export function _recordChildSpawnCallerForTests(key: string): void {
  recordCaller(key);
}

export function _resetChildSpawnCounterForTests(): void {
  stopChildSpawnCounter();
  counts = emptyChildSpawnCounts();
  callerCounts = new Map();
  helperStarts = 0;
}
