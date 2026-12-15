/**
 * Runs one install command with its output piped line by line (PAN-6336, shared since PAN-6557).
 *
 * The browser engine installer and the setup installer use it: both run a long command in the
 * background of a server process, show its latest output line, and must always end.
 */
import { spawn as nodeSpawn } from 'node:child_process';

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Tracks a setup run's output for its failure message: Playwright's first `Error:` line (the root
 * cause, such as `Error: connect ECONNREFUSED`), else the last non-empty line. Colour codes are
 * stripped. `line` answers the cleaned text, or null for a blank line.
 */
export function setupOutputTracker(): { readonly line: (raw: string) => string | null; readonly failure: () => string } {
  let firstError = '';
  let lastLine = '';
  return {
    line: (raw) => {
      const text = raw.replace(ANSI_COLOUR, '').trim();
      if (text === '') return null;
      lastLine = text;
      if (firstError === '' && text.startsWith('Error: ')) firstError = text;
      return text;
    },
    failure: () => firstError || lastLine,
  };
}

export type SpawnPiped = (
  command: string,
  args: string[],
  options: { stdio: ['ignore', 'pipe', 'pipe']; env?: NodeJS.ProcessEnv },
) => Pick<ReturnType<typeof nodeSpawn>, 'stdout' | 'stderr' | 'once' | 'kill'>;

export interface PipedRunOptions {
  readonly onLine: (line: string) => void;
  readonly timeoutMs: number;
  /** The line reported when the timeout kills the child. */
  readonly timeoutLine: string;
  /** Omit to inherit process.env unchanged. */
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn?: SpawnPiped;
}

/**
 * Runs `command` and resolves its exit code; every output line goes to `onLine`. After
 * `timeoutMs` the child is killed and the run resolves 1, as it does when the spawn fails.
 */
export function runPiped(command: string, args: readonly string[], options: PipedRunOptions): Promise<number> {
  const { onLine, timeoutMs, timeoutLine, env, spawn = nodeSpawn } = options;
  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    let child: ReturnType<SpawnPiped>;
    try {
      child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) });
    } catch (error) {
      onLine(error instanceof Error ? error.message : String(error));
      resolve(1);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      onLine(timeoutLine);
      finish(1);
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      let pending = '';
      stream.on('data', (chunk: Buffer | string) => {
        pending += chunk.toString();
        const lines = pending.split(/\r\n|\r|\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) onLine(line);
      });
      stream.on('end', () => {
        if (pending !== '') onLine(pending);
        pending = '';
      });
    }
    child.once('error', (error: Error) => {
      onLine(error.message);
      finish(1);
    });
    child.once('close', (code: number | null) => finish(code ?? 1));
  });
}
