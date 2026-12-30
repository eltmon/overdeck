/**
 * PAN-4264: `runGh`, the metered `gh` exec door.
 *
 * Every migrated `gh` caller execs through here instead of calling
 * `execFile('gh', …)` directly. One call:
 *
 *   1. resolves the caller (`opts.caller`, else the `withGitHubCaller` context,
 *      else `opts.fallbackCaller`; with none it records `other`, or throws
 *      under a test runner) and the bucket the subcommand spends;
 *   2. checks the hourly limit, so a non-essential caller skips GitHub while
 *      that of its bucket is used up (throws `GitHubQuotaPausedError`). In a
 *      burst pause the door holds the call (PAN-7625);
 *   3. execs `gh` asynchronously, in its turn in `networkCall` (PAN-7396);
 *   4. appends one ledger line — a `gh pr list`/`gh issue list` call is priced
 *      per GraphQL page it actually walked (`priceGhListCall`, PAN-4291), every
 *      other call costs a flat 1 unless `opts.onSuccess` overrides it — or on
 *      a rate-limit refusal records the pause and throws
 *      `GitHubRateLimitedError`. Any other failure is rethrown unchanged
 *      (callers read `stdout`/`stderr` off it) and costs 1 only when stderr
 *      shows GitHub actually answered (an HTTP status or a `GraphQL:` error);
 *      a local failure (bad args, no git remote, ENOENT) costs 0. A request
 *      without an answer is recorded as `unreachable`, and a call that was
 *      never sent (`NetworkPausedError`) not at all.
 *
 * PAN-7438: `gh` runs with its request trace on, so the tally around the call
 * gets every request it sent. The trace is taken out of stderr again before
 * anything reads it.
 *
 * Promise-only by design: no Effect wrapper and no sync twin (NFR-5).
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { NON_ESSENTIAL_GITHUB_CALLERS, type GitHubQuotaBucket, type GitHubQuotaCaller, type GitHubQuotaPool } from '@overdeck/contracts';
import { backgroundExecFile } from '../background-exec.js';
import { isCertificateFailure, isConnectionFailure, isServerAnswer } from '../network/failure.js';
import { NetworkPausedError } from '../network/network-call.js';
import { addToWireTally } from '../network/wire-count.js';
import { execFileRead } from '../spawn-helper/client.js';
import { displayPath } from '../projects/path-containment.js';
import { NO_SIGN_IN, userAccess } from '../user-access.js';
import { currentGitHubCaller, unlabelledGitHubCaller } from './caller-context.js';
import { classifyGitHubRefusal } from './classify.js';
import { asksAnotherHost, familyForGhArgs, ghApiEndpoint, opForGhArgs } from './family.js';
import { fetchGhApi, parseGhApiRead } from './gh-api-fetch.js';
import { priceGhListCall } from './gh-cost.js';
import { readGhJson } from './gh-json-read.js';
import type { Patience } from './burst-pause.js';
import { gitHubNetworkCall, withOnceMore } from './github-door.js';
import { queueLedgerEntry, type LedgerEntry, type LedgerEntryInput } from './ledger.js';
import { assertGitHubCallAllowed, GitHubQuotaPausedError, GitHubRateLimitedError, recordGitHubRefusal } from './pause-gate.js';
import { liftPauseFromHeaders, rateLimitHeaderFields } from './rest-meter.js';
import { assertGhMayLeave } from './stays-local-guard.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;
/** A read that this process answers always has a limit, also where `gh` may run without one. */
const READ_LIMIT_MS = 2 * 60_000;

export interface GhExecOptions {
  cwd?: string;
  timeout: number;
  maxBuffer: number;
  /** Extra environment, merged over `process.env` by the default exec. */
  env?: Record<string, string | undefined>;
  /** The signal sent when `timeout` passes; Node's default is `SIGTERM`. */
  killSignal?: NodeJS.Signals;
}

/** The injectable exec seam; the default is async `execFile('gh', args)`. */
export type GhExecFn = (args: string[], options: GhExecOptions) => Promise<{ stdout: string }>;

export interface RunGhOptions {
  /** The caller to record. It wins over an enclosing `withGitHubCaller`. */
  caller?: GitHubQuotaCaller;
  /** PAN-6698: the caller to record when neither `caller` nor an enclosing `withGitHubCaller` names one. */
  fallbackCaller?: GitHubQuotaCaller;
  cwd?: string;
  /** Milliseconds before the exec is killed; default 30 s. `0` means no limit. */
  timeout?: number;
  maxBuffer?: number;
  /**
   * PAN-6698: environment for this exec, merged over `process.env` (a full
   * copy of `process.env` plus additions is fine). A `GH_TOKEN` here that
   * differs from this process's own makes `gh` act as that token, so the call
   * spends that identity's limit: `pool` names it (default `app`, the only
   * token Overdeck hands to `gh` this way).
   */
  env?: Record<string, string | undefined>;
  /** PAN-6698: the pool this exec spends; default `user`, or `app` when `env` adds its own `GH_TOKEN`. */
  pool?: GitHubQuotaPool;
  /** PAN-6698: the signal sent when `timeout` passes (default `SIGTERM`); `SIGKILL` for a `gh` that must not outlive it. */
  killSignal?: NodeJS.Signals;
  exec?: GhExecFn;
  /** Extra ledger fields read from a successful stdout (e.g. GraphQL `rateLimit`). */
  onSuccess?: (stdout: string) => Partial<LedgerEntry>;
  /**
   * PAN-7439: makes the text from the JSON that `gh` prints, in place of `--jq`, which only `gh` itself can run.
   * With `--paginate --slurp` it gets the list of pages. An error in it rejects, as a failed `--jq` does.
   */
  pick?: (json: unknown) => string;
}

/** `gh` writes a line per HTTP request to stderr, unless the user's own `GH_DEBUG` says otherwise. */
function ghEnvironment(env: GhExecOptions['env']): NodeJS.ProcessEnv {
  return { ...process.env, ...env, OVERDECK_GH_METERED: '1', GH_DEBUG: ownGhDebug(env) || '1' };
}

function ownGhDebug(env: GhExecOptions['env']): string | undefined {
  return env?.GH_DEBUG || process.env.GH_DEBUG;
}

/**
 * The requests to GitHub in the trace of a `gh` with `GH_DEBUG=1`, and its stderr as it is without the trace.
 * Checked with gh 2.108.0: `[git …]` for each git command; `* Request at|to|took …` for each request, with the
 * error of a failed connection as `* <error>` before `took`; and a failed DNS lookup is printed once more after
 * `error connecting to …`.
 */
export function readGhTrace(stderr: string): { requests: number; rest: string } {
  const requests = stderr.match(/^\* Request to https:\/\/api\.github\.com(?=[/:?\s]|$)/gm)?.length ?? 0;
  const rest = stderr
    .replace(/^\* .*\n(?=\* Request took )/gm, '')
    .replace(/^(?:\* Request (?:at|to|took) .*|\[git .*\])(?:\n|$)/gm, '')
    .replace(/^(error connecting to .*\n)(?!check your internet connection).*\n(?=check your internet connection)/gm, '$1');
  return { requests, rest };
}

/** Takes the trace out of what the exec gave, a result or an error. `execFile` repeats stderr in the message, and so in the stack. */
function removeGhTrace(outcome: object, stderr: string, rest: string): void {
  if (rest === stderr) return;
  const fields = outcome as Record<string, unknown>;
  for (const name of ['message', 'stack']) {
    const text = fields[name];
    if (typeof text === 'string') fields[name] = text.replace(stderr, () => rest);
  }
  fields.stderr = rest;
}

/** How many requests a `gh` that failed had sent. */
const requestsOfFailed = new WeakMap<object, number>();

/** Counts what `gh` sent, from its result or its error, and takes the trace out of it. `answered`: GitHub surely got a request. */
function noteGhTrace(args: readonly string[], options: GhExecOptions, outcome: unknown, answered: boolean): void {
  try {
    const { stderr } = (outcome ?? {}) as GhExecFailure;
    const { requests, rest } = readGhTrace(typeof stderr === 'string' ? stderr : '');
    if (outcome instanceof Error) requestsOfFailed.set(outcome, requests);
    if (typeof stderr === 'string' && !ownGhDebug(options.env)) removeGhTrace(outcome as object, stderr, rest);
    // `gh auth token` reads a local file.
    if (args[0] === 'auth' && args[1] === 'token') return;
    // One process keeps its connection. Without a trace, an answer still proves one request.
    if (requests > 0) addToWireTally({ requests, connections: 1, estimated: false });
    else if (answered) addToWireTally({ requests: 1, connections: 1, estimated: true });
  } catch {
    // An error in counting never fails the call.
  }
}

async function execTraced(args: string[], options: GhExecOptions, exec: GhExecFn): Promise<{ stdout: string }> {
  let result: { stdout: string };
  try {
    result = await exec(args, options);
  } catch (error) {
    noteGhTrace(args, options, error, isServerAnswer(error));
    throw error;
  }
  noteGhTrace(args, options, result, true);
  return result;
}

/**
 * `OVERDECK_GH_METERED=1` tells the agent `gh` shim (launcher-git-guard.ts)
 * that this call is already metered, so a `pan` command run from an agent
 * shell is not counted twice.
 */
function defaultExec(args: string[], options: GhExecOptions): Promise<{ stdout: string }> {
  const { env, ...rest } = options;
  return (isGhRead(args) ? execFileRead : execFileAsync)('gh', args, {
    encoding: 'utf-8',
    ...rest,
    env: ghEnvironment(env),
  });
}

const GH_READS: Record<string, readonly string[]> = {
  pr: ['view', 'list', 'diff', 'checks', 'status'],
  issue: ['view', 'list', 'status'],
  repo: ['view', 'list'],
  run: ['view', 'list'],
  release: ['view', 'list'],
  label: ['list'],
  auth: ['status'],
  search: ['issues', 'prs', 'repos', 'code', 'commits'],
};
/** The options of `gh api` that make it send something. */
const GH_API_SENDS = /^(?:-X|--method|-f|--raw-field|-F|--field|--input)/;

/** Every GraphQL request is a POST with fields; only its text says whether it changes something. */
function isGraphqlQuery(args: readonly string[]): boolean {
  if (args.some((arg) => /^(?:-X|--method|--input|--raw-field|--field|-[fF].)/.test(arg))) return false;
  const texts = args.filter((arg, i) => (args[i - 1] === '-f' || args[i - 1] === '-F') && arg.startsWith('query='));
  return texts.length === 1 && /^query=\s*(?:query\b|\{)/.test(texts[0]!) && !/\bmutation\b/.test(texts[0]!);
}

/** Whether `gh <args>` surely changes nothing, so that it may run a second time (PAN-7253). */
export function isGhRead(args: readonly string[]): boolean {
  const [command = '', subcommand = ''] = args;
  if (command === 'api' && args.includes('graphql')) return isGraphqlQuery(args);
  if (command === 'api') return parseGhApiRead(args) !== null || !args.some((arg) => GH_API_SENDS.test(arg));
  return GH_READS[command]?.includes(subcommand) ?? false;
}

/** PAN-6176: a read-model poller's `gh` waits for its turn among the background children; a merge or a verdict does not. */
function backgroundGh(args: string[], options: GhExecOptions): Promise<{ stdout: string }> {
  const { env, ...rest } = options;
  return backgroundExecFile('gh', args, { ...rest, env: ghEnvironment(env) });
}

let answersApiReads = false;

/** PAN-5972: from now on this process sends plain reads itself (`gh-api-fetch.ts`, `gh-json-read.ts`). For the dashboard server, whose main thread each child process holds up; a `pan` command starts `gh`. */
export function answerGhApiReadsInProcess(on = true): void {
  answersApiReads = on;
}

/**
 * Which user-pool bucket a `gh` invocation spends, and whether its cost of 1
 * is an estimate. `gh pr|issue|repo|release …` run on GraphQL with no visible
 * cost; `gh api <path>` is one REST request (more with `--paginate`);
 * `gh run …` is REST.
 */
export function classifyGhInvocation(args: readonly string[]): { bucket: GitHubQuotaBucket; estimated: boolean } {
  const [command] = args;
  if (command === 'api') {
    const endpoint = ghApiEndpoint(args);
    if (endpoint === 'graphql') return { bucket: 'graphql', estimated: true };
    return { bucket: 'rest', estimated: args.includes('--paginate') };
  }
  if (command === 'pr' || command === 'issue' || command === 'repo' || command === 'release') {
    return { bucket: 'graphql', estimated: true };
  }
  return { bucket: 'rest', estimated: true };
}

interface GhExecFailure {
  message?: string;
  stderr?: unknown;
}

/** A program that writes and sent several requests may have done a part, so it is not run again. */
function mayRunAgain(args: readonly string[], error: unknown): boolean {
  const cause = error instanceof GitHubRateLimitedError ? error.cause : undefined;
  return isGhRead(args) || (typeof cause === 'object' && cause !== null && requestsOfFailed.get(cause) === 1);
}

/** PAN-7850: an other home without a sign-in of its own. `gh` would send the stand-in token and get a 401. */
function assertSignedIn(args: readonly string[], env: RunGhOptions['env']): void {
  const effective = { ...process.env, ...env };
  if (effective.GH_TOKEN !== NO_SIGN_IN || asksAnotherHost(args, effective.GH_HOST)) return;
  const { envFile, home } = userAccess();
  throw new Error(`gh is not signed in for this Overdeck home. Put GITHUB_TOKEN into ${displayPath(envFile)}, or add gh to user_access in ${displayPath(join(home, 'config.yaml'))}.`);
}

/** Exec `gh` through the quota meter and pause gate. */
export async function runGh(args: string[], opts: RunGhOptions = {}): Promise<{ stdout: string }> {
  assertSignedIn(args, opts.env);
  assertGhMayLeave(args, opts.cwd ?? process.cwd());
  return withOnceMore(
    { caller: opts.caller ?? currentGitHubCaller() ?? opts.fallbackCaller, write: !isGhRead(args), mayRepeat: (error) => mayRunAgain(args, error) },
    (patience) => runGhOnce(args, opts, patience),
  );
}

async function runGhOnce(args: string[], opts: RunGhOptions, patience: Patience): Promise<{ stdout: string }> {
  const caller = opts.caller ?? currentGitHubCaller() ?? opts.fallbackCaller ?? unlabelledGitHubCaller('runGh', 'other');
  const { bucket, estimated } = classifyGhInvocation(args);
  // A token the caller adds is an App token; one copied from this process's own environment is not.
  const addsToken = opts.env?.GH_TOKEN !== undefined && opts.env.GH_TOKEN !== process.env.GH_TOKEN;
  const pool: GitHubQuotaPool = opts.pool ?? (addsToken ? 'app' : 'user');
  // PAN-6698 FR-1: every line names the endpoint family and the operation.
  const family = familyForGhArgs(args);
  const op = opForGhArgs(args);
  // The pauses are those of github.com (PAN-7636).
  const elsewhere = asksAnotherHost(args, opts.env?.GH_HOST ?? process.env.GH_HOST);
  if (!elsewhere) assertGitHubCallAllowed(caller, pool, bucket);
  const limit = elsewhere ? undefined : { pool, bucket, family };

  const waits = NON_ESSENTIAL_GITHUB_CALLERS.has(caller);
  // Only a read waits: the limit's programs start in the spawn helper, and one that dies with it runs again.
  const exec = opts.exec ?? (waits && isGhRead(args) ? backgroundGh : defaultExec);
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const base: LedgerEntryInput = { kind: 'call', caller, pool, bucket, cost: 1, estimated, outcome: 'ok', family, op };

  let headerFields: Partial<LedgerEntry> = {};
  const onHeaders = (headers: Headers) => { headerFields = rateLimitHeaderFields(headers); };

  let result: { stdout: string };
  try {
    const limits = { timeout: timeout > 0 ? timeout : READ_LIMIT_MS, maxBuffer, caller, onHeaders, limit, patience };
    const answer = answersApiReads && !opts.exec && !opts.env ? await (args[0] === 'api' ? fetchGhApi : readGhJson)(args, limits) : null;
    // `gh auth token` reads a local file.
    const run = args[0] === 'auth' && args[1] === 'token' ? (start: () => Promise<{ stdout: string }>) => start()
      : (start: () => Promise<{ stdout: string }>) => gitHubNetworkCall({ caller, write: !isGhRead(args), waitLimitMs: timeout, program: true, limit, patience }, start);
    result = answer !== null ? { stdout: answer } : await run(() => execTraced(args, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      timeout,
      maxBuffer,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.killSignal ? { killSignal: opts.killSignal } : {}),
    }, exec));
  } catch (error) {
    if (error instanceof NetworkPausedError || error instanceof GitHubQuotaPausedError) throw error;
    // Classify on stderr, not on the exec message: the message repeats the
    // command line, whose arguments may contain arbitrary text.
    const { message, stderr } = (error ?? {}) as GhExecFailure;
    const refusal = typeof stderr === 'string'
      ? classifyGitHubRefusal({ stderr, family })
      : classifyGitHubRefusal({ message: typeof message === 'string' ? message : String(error), family });
    if (refusal && !elsewhere) {
      // `gh` prints the HTTP status in stderr; it is the only response fact an exec exposes.
      const status = typeof stderr === 'string' ? /\bHTTP (\d{3})\b/.exec(stderr)?.[1] : undefined;
      const pause = await recordGitHubRefusal({
        pool, bucket, caller, refusal,
        ledger: { ...headerFields, family, op, ...(status === undefined ? {} : { status: Number(status) }) },
      });
      throw new GitHubRateLimitedError(pause, { cause: error });
    }
    if (isConnectionFailure(error) || isCertificateFailure(error)) {
      queueLedgerEntry({ ...base, outcome: 'unreachable', cost: 0, estimated: false });
      throw error;
    }
    // A failure GitHub never saw (bad args, no git remote, ENOENT, …) spent
    // nothing: only charge when stderr shows GitHub actually answered.
    const reachedGitHub = typeof stderr === 'string' && (/\bHTTP \d{3}\b/.test(stderr) || /GraphQL:/.test(stderr));
    queueLedgerEntry({ ...base, ...headerFields, outcome: 'error', ...(reachedGitHub ? {} : { cost: 0, estimated: false }) });
    throw error;
  }

  let cost = base.cost;
  try {
    cost = priceGhListCall(args, result.stdout) ?? base.cost;
  } catch {
    // NFR-2: a pricing failure never fails the call, nor over- or under-charges it.
  }

  let extra: Partial<LedgerEntry> = {};
  if (opts.onSuccess) {
    try {
      extra = opts.onSuccess(result.stdout);
    } catch {
      // NFR-2: a metering parse failure never fails the call.
    }
  }
  queueLedgerEntry({ ...base, ...headerFields, cost, ...extra, kind: 'call', caller, pool, bucket, outcome: 'ok' });
  await liftPauseFromHeaders(pool, bucket, headerFields);
  if (opts.pick) result.stdout = opts.pick(JSON.parse(result.stdout));
  return result;
}
