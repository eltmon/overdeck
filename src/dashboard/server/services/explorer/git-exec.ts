/**
 * Explorer git runner (PAN-5183).
 *
 * The one async `spawn('git', …)` wrapper every explorer service uses
 * (NFR-A1). Every call:
 *   - passes `-c core.fsmonitor=false --literal-pathspecs`, so `*`, `?`, `[`
 *     and a leading `:` in a path argument are plain characters. The one
 *     exception is `check-ignore`: git rejects the flag there ("pathspec
 *     magic not supported by this command: 'literal'") and already reads its
 *     paths as literal names, so the runner omits it for that subcommand;
 *   - passes `--ignore-submodules=dirty` to `status` and `diff` (PAN-6850): `ignore = none` in an
 *     agent's `.gitmodules` outranks the dashboard's config entry for it, and git would then run the
 *     filter commands a nested repository's own config names;
 *   - sets `GIT_OPTIONAL_LOCKS=0`, so `git status` never rewrites
 *     `.git/index` and never contends for `index.lock` with an agent;
 *   - sets `GIT_TERMINAL_PROMPT=0`, so git never waits on a credential prompt;
 *   - runs with `hostGitEnv` (PAN-6875), so it never reads settings an agent wrote in its worktree's
 *     record. Where git is refused, the run fails like git does: code 128 and the reason on stderr;
 *   - is killed after `timeoutMs` and when stdout passes `maxBytes`.
 *
 * A non-zero exit resolves normally (callers read `code`); the promise
 * rejects only when git cannot be spawned at all.
 */
import { spawn } from 'node:child_process';
import { hostGitEnv } from '../../../../lib/git/folder-git.js';
import { explorerError } from './errors.js';

export interface GitRunResult {
  /** Exit code; null when the process was killed. */
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface GitRunOptions {
  /** Written to stdin, which is then closed. */
  input?: string;
  /** Default 10_000. */
  timeoutMs?: number;
  /** Stdout cap in bytes. Default 64 MiB. */
  maxBytes?: number;
  /** Merged over the default env (GIT_OPTIONAL_LOCKS, GIT_TERMINAL_PROMPT), overriding on conflict. */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

/** Subcommands that reject `--literal-pathspecs` and take only literal paths. */
const NO_LITERAL_PATHSPECS = new Set(['check-ignore']);
/** Subcommands that look inside a submodule's work tree unless told not to. */
const READS_WORK_TREE = new Set(['status', 'diff']);

function gitArgv(args: readonly string[]): string[] {
  const literal = NO_LITERAL_PATHSPECS.has(args[0] ?? '') ? [] : ['--literal-pathspecs'];
  const [command = '', ...rest] = args;
  const submodules = READS_WORK_TREE.has(command) ? [command, '--ignore-submodules=dirty', ...rest] : args;
  return ['-c', 'core.fsmonitor=false', ...literal, ...submodules];
}

export async function runGit(cwd: string, args: readonly string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  let pinned: NodeJS.ProcessEnv | undefined;
  try {
    pinned = await hostGitEnv(cwd);
  } catch (error) {
    return { code: 128, stdout: Buffer.alloc(0), stderr: (error as Error).message, timedOut: false, truncated: false };
  }

  return new Promise<GitRunResult>((resolve, reject) => {
    const child = spawn('git', gitArgv(args), {
      cwd,
      env: { ...(pinned ?? process.env), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const room = maxBytes - stdoutBytes;
      if (chunk.length > room) {
        if (room > 0) stdoutChunks.push(chunk.subarray(0, room));
        stdoutBytes = maxBytes;
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const room = MAX_STDERR_BYTES - stderrBytes;
      if (room <= 0) return;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stderrChunks.push(kept);
      stderrBytes += kept.length;
    });

    // git may exit before reading all of stdin (or be killed); an EPIPE on
    // stdin is not a failure of the run.
    child.stdin.on('error', () => {});

    child.on('error', (error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(explorerError('EXPLORER_FAILED', `git is not available: ${error.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
      });
    });

    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}
