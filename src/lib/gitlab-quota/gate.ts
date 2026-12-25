/**
 * PAN-5824: the GitLab rate-limit gate.
 *
 * GitLab.com's free plan allows one user 100 API requests a minute, shared by
 * the dashboard, every `pan` command and every agent's `glab`. Every GitLab
 * call Overdeck makes goes through `gitLabCall`, over either transport (the
 * direct REST client or a `glab` exec):
 *
 * - A 429 records a pause for the host, sized by `Retry-After`. Until it ends,
 *   a call to that host is refused here with `GitLabRateLimitedError` and
 *   costs no request. The pause is shared with other processes through
 *   `~/.overdeck/gitlab-quota/pause.json`.
 * - When a response says little of the budget is left, background callers stop
 *   until it resets, so merge and verdict calls keep the rest.
 * - Inside `waitForGitLab`, an essential call waits for the pause to end and
 *   tries again, up to a limit. Nothing else ever waits.
 *
 * A refusal is always an error. Callers must never read it as "no MR".
 *
 * The caller names and the essential set are the GitHub quota's
 * (`withGitHubCaller`, `NON_ESSENTIAL_GITHUB_CALLERS`), so one piece of work
 * has one name on both forges. The pause state is kept apart from
 * `github-quota/pause.json`, because its pools feed the GitHub banner, doctor
 * and telemetry.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { NON_ESSENTIAL_GITHUB_CALLERS, type GitHubQuotaCaller } from '@overdeck/contracts';

import { currentGitHubCaller } from '../github-quota/caller-context.js';
import { laneForGitHubCaller } from '../github-quota/no-answer.js';
import { currentNetworkLane, defaultNetworkLane, networkCall, type NetworkLane } from '../network/network-call.js';
import { getOverdeckHome } from '../paths.js';
import { countGitLabCall } from './call-counter.js';

/** The host charged when a `glab` call does not say which one it reaches. */
export const DEFAULT_GITLAB_HOST = 'gitlab.com';
/** The burst window; the pause when a 429 carries no `Retry-After` (a `glab` exec never shows it). */
export const GITLAB_DEFAULT_PAUSE_MS = 60_000;
/** No header can pause a host for longer than this. */
export const GITLAB_MAX_PAUSE_MS = 10 * 60_000;
/** Background callers stop once less than this fraction of the budget is left. */
export const GITLAB_BACKGROUND_RESERVE_FRACTION = 0.3;
/** How long one `waitForGitLab` scope waits in total before it gives up. */
export const GITLAB_WAIT_LIMIT_MS = 3 * 60_000;

/** GitLab refused a call for its rate limit, or the call was not sent because a pause is active. */
export class GitLabRateLimitedError extends Error {
  /** Only background callers are stopped, to keep the rest of the budget for merges and verdicts. */
  readonly backgroundOnly: boolean;

  constructor(readonly host: string, readonly untilMs: number, options: { cause?: unknown; backgroundOnly?: boolean } = {}) {
    const what = options.backgroundOnly ? 'background calls' : 'calls';
    super(`GitLab rate limit (HTTP 429) on ${host}: ${what} paused until ${new Date(untilMs).toISOString()}`, { cause: options.cause });
    this.name = 'GitLabRateLimitedError';
    this.backgroundOnly = options.backgroundOnly === true;
  }
}

/** Epoch milliseconds at which each kind of stop ends. */
interface HostPause {
  /** GitLab refused a call: nobody may call. */
  refusedUntil: number;
  /** Little budget is left: only essential callers may call. */
  lowUntil: number;
}

const pauses = new Map<string, HostPause>();
const waitScope = new AsyncLocalStorage<{ deadline: number }>();

function pauseFilePath(): string {
  return join(getOverdeckHome(), 'gitlab-quota', 'pause.json');
}

let fileCache: { key: string; hosts: Record<string, number> } | null = null;

/** `refusedUntil` per host as other processes recorded it. Bounded sync read, cached on path, mtime and size. */
function readSharedPauses(): Record<string, number> {
  try {
    const path = pauseFilePath();
    const stats = statSync(path);
    const key = `${path}:${stats.mtimeMs}:${stats.size}`;
    if (fileCache?.key === key) return fileCache.hosts;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const hosts: Record<string, number> = {};
    if (parsed && typeof parsed === 'object') {
      for (const [host, until] of Object.entries(parsed)) {
        if (typeof until === 'number' && Number.isFinite(until)) hosts[host] = until;
      }
    }
    fileCache = { key, hosts };
    return hosts;
  } catch {
    return {};
  }
}

let writeChain: Promise<void> = Promise.resolve();

/** Share a pause with other processes. Not awaited by callers, and a failed write never fails a call. */
function sharePause(host: string, untilMs: number): void {
  const path = pauseFilePath();
  writeChain = writeChain.then(async () => {
    const now = Date.now();
    const live = Object.fromEntries(Object.entries(readSharedPauses()).filter(([, until]) => until > now));
    const next = { ...live, [host]: Math.max(untilMs, live[host] ?? 0) };
    await mkdir(join(path, '..'), { recursive: true });
    const tmp = `${path}.${process.pid}.${now}.tmp`;
    await writeFile(tmp, `${JSON.stringify(next)}\n`);
    await rename(tmp, path);
  }).catch(() => undefined);
}

/** Resolve once every queued pause write has landed (tests). */
export function flushGitLabPauseWrites(): Promise<void> {
  return writeChain;
}

/** When the host's pause ends, or 0 when GitLab has not refused calls. */
export function gitLabPausedUntil(host: string, nowMs: number = Date.now()): number {
  const key = host.toLowerCase();
  // A clock change or a damaged file must not stop calls for longer than a real pause could.
  const shared = Math.min(readSharedPauses()[key] ?? 0, nowMs + GITLAB_MAX_PAUSE_MS);
  const until = Math.max(pauses.get(key)?.refusedUntil ?? 0, shared);
  return until > nowMs ? until : 0;
}

function headerNumber(headers: Headers | undefined, name: string): number | undefined {
  const raw = headers?.get(name)?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
}

/** When the window in the response headers ends, within the pause bounds. */
function headerUntil(headers: Headers | undefined, nowMs: number): number {
  const retryAfter = headerNumber(headers, 'retry-after');
  const reset = headerNumber(headers, 'ratelimit-reset');
  const until = retryAfter !== undefined
    ? nowMs + retryAfter * 1000
    : reset !== undefined && reset * 1000 > nowMs ? reset * 1000 : nowMs + GITLAB_DEFAULT_PAUSE_MS;
  return Math.min(Math.max(until, nowMs + 1000), nowMs + GITLAB_MAX_PAUSE_MS);
}

function setPause(host: string, patch: Partial<HostPause>): void {
  const current = pauses.get(host) ?? { refusedUntil: 0, lowUntil: 0 };
  pauses.set(host, {
    refusedUntil: Math.max(current.refusedUntil, patch.refusedUntil ?? 0),
    lowUntil: patch.lowUntil ?? current.lowUntil,
  });
}

/** Record a 429 and return the error to throw. */
export function recordGitLabRefusal(host: string, headers?: Headers, cause?: unknown): GitLabRateLimitedError {
  const key = host.toLowerCase();
  const until = headerUntil(headers, Date.now());
  setPause(key, { refusedUntil: until });
  sharePause(key, until);
  return new GitLabRateLimitedError(key, until, { cause });
}

/** Read the budget a successful direct response reports. */
export function recordGitLabBudget(host: string, headers: Headers | undefined): void {
  const remaining = headerNumber(headers, 'ratelimit-remaining');
  const limit = headerNumber(headers, 'ratelimit-limit');
  if (remaining === undefined || !limit) return;
  const low = remaining < limit * GITLAB_BACKGROUND_RESERVE_FRACTION;
  setPause(host.toLowerCase(), { lowUntil: low ? headerUntil(headers, Date.now()) : 0 });
}

/** True for GitLab's 429 as `glab` prints it (`glab: HTTP 429`, `429 Too Many Requests`). */
export function isGitLabRateLimitText(text: string): boolean {
  return /\bHTTP 429\b|\b429 Too Many Requests\b|\b429 \{/i.test(text);
}

function isRefusal(error: unknown): boolean {
  const { message, stderr } = (error ?? {}) as { message?: unknown; stderr?: unknown };
  // On an exec error the message repeats the command line, whose arguments may hold any text.
  return isGitLabRateLimitText(typeof stderr === 'string' && stderr.trim() ? stderr : String(message ?? ''));
}

export interface GitLabCallOptions {
  /** What the call asks for (`mr view`), for the per-minute count. */
  op: string;
  host?: string | null;
  /** The caller when no enclosing `withGitHubCaller` names one. Unnamed calls are essential. */
  fallbackCaller?: GitHubQuotaCaller;
}

function isEssentialCaller(caller: GitHubQuotaCaller): boolean {
  return !NON_ESSENTIAL_GITHUB_CALLERS.has(caller);
}

/** The operations that surely change nothing. Any other counts as a write, so a new one is never dropped by low-data mode. */
const READS = /^(?:GET |mr (?:list|view)\b|api merge_requests$)/;

function laneFor(caller: GitHubQuotaCaller, op: string): NetworkLane {
  if (!READS.test(op)) return 'foreground';
  return currentNetworkLane()
    ?? (defaultNetworkLane() === 'foreground' ? 'foreground' : laneForGitHubCaller(caller));
}

/** True inside `waitForGitLab`, for an essential caller. */
export function isWaitingForGitLab(): boolean {
  return waitScope.getStore() !== undefined && isEssentialCaller(currentGitHubCaller() ?? 'other');
}

/** How often an essential caller re-asks after joining a load that stopped for background callers only. */
const MAX_JOINED_BACKGROUND_REFUSALS = 3;

/**
 * Run `op`; inside a wait scope, wait out each rate-limit refusal and run it
 * again until the scope's limit. An essential caller that joined a background
 * caller's load may still call, so it asks again at once, in any scope.
 */
export async function retryGitLabRefusals<T>(op: () => Promise<T>): Promise<T> {
  for (let joined = 0; ;) {
    try {
      return await op();
    } catch (error) {
      if (error instanceof GitLabRateLimitedError && error.backgroundOnly) {
        if (isEssentialCaller(currentGitHubCaller() ?? 'pr-cache') && joined++ < MAX_JOINED_BACKGROUND_REFUSALS) continue;
        throw error;
      }
      const scope = isWaitingForGitLab() ? waitScope.getStore() : undefined;
      if (!scope || !(error instanceof GitLabRateLimitedError) || error.untilMs > scope.deadline) throw error;
      // On stderr, so a waiting `pan` command does not look stuck.
      console.warn(`[gitlab-quota] GitLab's rate limit is reached on ${error.host}; waiting until ${new Date(error.untilMs).toISOString()}`);
      await new Promise<void>((resolve) => setTimeout(resolve, Math.max(error.untilMs - Date.now(), 0)));
    }
  }
}

/**
 * Run a load that other readers may join (a single-flight cache entry) with no
 * wait scope, so a background reader never hangs behind a merge that waits.
 * The waiting caller wraps the cached read in `retryGitLabRefusals` instead.
 */
export function withoutGitLabWait<T>(load: () => Promise<T>): Promise<T> {
  return waitScope.exit(load);
}

/**
 * Run one GitLab request through the gate. Throws `GitLabRateLimitedError` for
 * a 429 or an active pause, and `NetworkPausedError` when the call was not sent
 * (PAN-7396); every other error of `run` is rethrown unchanged.
 */
export function gitLabCall<T>(options: GitLabCallOptions, run: () => Promise<T>): Promise<T> {
  const host = (options.host || DEFAULT_GITLAB_HOST).toLowerCase();
  const caller = currentGitHubCaller() ?? options.fallbackCaller ?? 'other';
  return retryGitLabRefusals(async () => {
    const now = Date.now();
    const until = gitLabPausedUntil(host, now);
    if (until > now) throw new GitLabRateLimitedError(host, until);
    const lowUntil = isEssentialCaller(caller) ? 0 : pauses.get(host)?.lowUntil ?? 0;
    if (lowUntil > now) throw new GitLabRateLimitedError(host, lowUntil, { backgroundOnly: true });
    try {
      return await networkCall({ host, lane: laneFor(caller, options.op) }, () => {
        countGitLabCall(caller, options.op);
        return run();
      });
    } catch (error) {
      if (error instanceof GitLabRateLimitedError || !isRefusal(error)) throw error;
      throw recordGitLabRefusal(host, undefined, error);
    }
  });
}

/**
 * Let the essential GitLab calls inside `fn` wait out a rate limit and go on,
 * for at most `limitMs` in all. A pause that ends later than that is thrown at
 * once, so the caller refuses with the reason instead of acting on old facts.
 * A nested scope never waits longer than the one around it.
 */
export function waitForGitLab<T>(fn: () => Promise<T>, limitMs: number = GITLAB_WAIT_LIMIT_MS): Promise<T> {
  const outer = waitScope.getStore();
  const deadline = Date.now() + limitMs;
  return waitScope.run({ deadline: outer ? Math.min(outer.deadline, deadline) : deadline }, fn);
}

/** Test seam: forget this process's pauses and the shared file. */
export async function _resetGitLabGateForTests(): Promise<void> {
  await writeChain;
  await rm(pauseFilePath(), { force: true });
  pauses.clear();
  fileCache = null;
}
