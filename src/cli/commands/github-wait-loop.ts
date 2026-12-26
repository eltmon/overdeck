/**
 * PAN-6698 WI-8: what `pan pr wait` and `pan ci wait` share. The dashboard
 * waits, one chunk per request; this loop repeats the request until the
 * condition is met or `--timeout` passes.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { WaitOutcome } from '../../dashboard/server/services/github-wait/predicates.js';
import { WAIT_CHUNK_MS } from '../../lib/mcp/tool.js';

const execFileAsync = promisify(execFile);

/** D-9. */
export const WAIT_EXIT = { success: 0, failure: 1, timeout: 2, unavailable: 3, usage: 4, superseded: 5 } as const;
export const DEFAULT_WAIT_TIMEOUT = '30m';
const MAX_WAIT_MS = 6 * 60 * 60_000;
/** A dashboard that answered before may be restarting (`pan reload`): keep asking this long. */
export const RESTART_GRACE_MS = 2 * 60_000;
export const RESTART_RETRY_MS = 5_000;

export interface GitHubWaitCliDeps {
  fetch: (path: string) => Promise<Response>;
  gh: (args: string[]) => Promise<string>;
  git: (args: string[]) => Promise<string>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export function defaultGitHubWaitCliDeps(): GitHubWaitCliDeps {
  return {
    fetch: async (path) => (await import('../../lib/dashboard-client/agent-credential.js')).dashboardFetch(path),
    gh: async (args) => (await (await import('../../lib/github-quota/run-gh.js')).runGh(args, { caller: 'cli' })).stdout,
    git: async (args) => (await execFileAsync('git', args, { timeout: 5_000 })).stdout,
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  };
}

/** A problem with what the user asked for: printed, exit 4. */
export class WaitUsageError extends Error {
  override readonly name = 'WaitUsageError';
}

/** `45s`, `30m`, `2h`, or a bare number of seconds; from 1 s to 6 h. */
export function parseWaitTimeout(text: string): number {
  const match = /^(\d+)(s|m|h)?$/.exec(text.trim());
  const ms = match ? Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[(match[2] ?? 's') as 's' | 'm' | 'h'] : 0;
  if (ms < 1_000 || ms > MAX_WAIT_MS) throw new WaitUsageError(`--timeout must be a duration from 1s to 6h, such as 45s, 30m or 2h; got ${text}.`);
  return ms;
}

/** The `owner/repo` of the checkout's `origin`. */
export async function originRepository(deps: Pick<GitHubWaitCliDeps, 'git'>): Promise<string> {
  const { githubRepoFromRemoteUrl } = await import('../../lib/projects/infer-tracker.js');
  const url = await deps.git(['remote', 'get-url', 'origin']).catch(() => '');
  const repository = githubRepoFromRemoteUrl(url);
  if (!repository) throw new WaitUsageError('This directory has no GitHub origin remote. Run it in a checkout, or name the repository.');
  return repository;
}

/** Null when the dashboard cannot answer (not running, a peer, or an older build without the route). */
export async function dashboardGet(path: string, deps: GitHubWaitCliDeps): Promise<{ status: number; body: Record<string, unknown> } | null> {
  let response: Response;
  let body: unknown;
  try {
    response = await deps.fetch(path);
    body = await response.json();
  } catch {
    return null;
  }
  const answer = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (response.status >= 500) return null;
  if (response.status === 404 && !['unknown-pr', 'no-pr', 'unknown-ci'].includes(String(answer['error']))) return null;
  return { status: response.status, body: answer };
}

export interface WaitLoopSpec {
  /** For the messages: `pan pr wait`. */
  verb: string;
  /** For the messages: `PR eltmon/overdeck#42`. */
  subject: string;
  timeoutMs: number;
  json: boolean;
  /** The wait route with its query, without `timeoutMs`; read before each request. */
  path: () => string;
  /** One line about the state in an answer. A new line is printed only when it changes. */
  describe: (answer: Record<string, unknown>) => string;
  /** One direct GitHub read, judged by the same rules; null when it decides nothing. */
  fallback: () => Promise<{ outcome: WaitOutcome; line: string } | null>;
}

export async function runWaitLoop(spec: WaitLoopSpec, deps: GitHubWaitCliDeps): Promise<number> {
  const deadline = Date.now() + spec.timeoutMs;
  let shown: string | null = null;
  let lastAnswerAt: number | null = null;

  const finish = (outcome: WaitOutcome, line: string, answer: Record<string, unknown>): number => {
    const newer = outcome.supersededBy ? `; a newer commit replaced it, wait on ${outcome.supersededBy}` : '';
    deps.stdout(spec.json ? JSON.stringify(answer) : `${spec.subject}: ${outcome.reason} (${line})${newer}${outcome.detail ? `\n${outcome.detail}` : ''}`);
    return WAIT_EXIT[outcome.outcome];
  };

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (spec.json) deps.stdout(JSON.stringify({ status: 'timeout' }));
      deps.stderr(`${spec.subject}: still waiting${shown ? ` (${shown})` : ''} when --timeout passed.`);
      return WAIT_EXIT.timeout;
    }
    const answer = await dashboardGet(`${spec.path()}&timeoutMs=${Math.min(WAIT_CHUNK_MS, remaining)}`, deps);

    if (!answer) {
      if (lastAnswerAt !== null && Date.now() - lastAnswerAt < RESTART_GRACE_MS) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(RESTART_RETRY_MS, remaining)));
        continue;
      }
      const direct = await spec.fallback().catch(() => null);
      if (direct) return finish(direct.outcome, direct.line, { status: 'done', ...direct.outcome, source: 'github' });
      deps.stderr(`Overdeck dashboard is not running, so \`${spec.verb}\` cannot wait without polling GitHub. Start it with \`pan up\`, or re-run later.`);
      return WAIT_EXIT.unavailable;
    }
    if (answer.status === 401 || answer.status === 403) {
      deps.stderr(`${spec.subject}: the dashboard refused the request (HTTP ${answer.status}: ${String(answer.body['error'] ?? 'refused')}).`);
      return WAIT_EXIT.unavailable;
    }
    if (answer.status !== 200) {
      // A PR that was seen a moment ago did not stop existing: ask again.
      if (answer.status === 404 && shown !== null) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(RESTART_RETRY_MS, remaining)));
        continue;
      }
      deps.stderr(`${spec.subject}: ${answer.status === 404 ? 'not found' : String(answer.body['error'])}.`);
      return WAIT_EXIT.usage;
    }

    lastAnswerAt = Date.now();
    const line = spec.describe(answer.body);
    if (answer.body['status'] === 'done') {
      const { outcome, reason, supersededBy, detail } = answer.body as unknown as WaitOutcome;
      return finish({ outcome, reason, ...(supersededBy ? { supersededBy } : {}), ...(detail ? { detail } : {}) }, line, answer.body);
    }
    if (line !== shown) {
      deps.stderr(`${spec.subject}: ${line}`);
      shown = line;
    }
  }
}

/** Run a wait command and set the exit code; a usage problem prints one line. */
export async function exitWith(run: () => Promise<number>, deps: GitHubWaitCliDeps): Promise<void> {
  try {
    process.exitCode = await run();
  } catch (error) {
    if (!(error instanceof WaitUsageError)) throw error;
    deps.stderr(error.message);
    process.exitCode = WAIT_EXIT.usage;
  }
}
