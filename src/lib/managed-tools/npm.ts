/**
 * Runs npm for Overdeck, with the npm of a good enough Node.js (PAN-8103, shared since PAN-7650).
 * The coding agents (`coding-agent-install.ts`) and the embedding package
 * (`docs/transformers-package.ts`) come from npm this way.
 */
import { posix, win32 } from 'node:path';

import { runPiped } from '../piped-run.js';
import { ensureManagedTool, managedToolUsable } from './install.js';

const TIMEOUT_MS = 15 * 60_000;

export interface NpmRunDeps {
  ensureNode?: () => ReturnType<typeof ensureManagedTool>;
  run?: typeof runPiped;
  platform?: NodeJS.Platform;
}

/** What npm says went wrong, without the lines of a stack trace. Its last line only names a log file. */
function npmFailure(lines: readonly string[], exitCode: number): Error {
  const errors = lines.flatMap((line) => /^npm (?:error|ERR!) (.+)/.exec(line)?.[1] ?? []);
  const code = errors.map((line) => /^code (\S+)/.exec(line)?.[1]).find(Boolean);
  const reasons = errors.filter((line) => !/^(?:code|errno|syscall) |^A complete log|^\s*at /.test(line)).slice(0, 3);
  const message = reasons.join(' ') || lines.at(-1) || `npm install exited ${exitCode}`;
  // `isConnectionFailure` reads the code, so a lost network makes the job wait.
  return Object.assign(new Error(message), code ? { code } : {});
}

/** Runs npm of a good enough Node.js (`ensureManagedTool('node')`). Rejects with what npm says went wrong. */
export async function runNpm(args: readonly string[], onLine: (line: string) => void, deps: NpmRunDeps = {}): Promise<void> {
  const node = await (deps.ensureNode ?? (() => ensureManagedTool('node')))();
  if (!managedToolUsable(node)) throw node.status === 'failed' ? node.error : new Error(node.message);
  const windows = (deps.platform ?? process.platform) === 'win32';
  const { delimiter, dirname, join } = windows ? win32 : posix;
  const nodeDir = dirname(node.path);
  const lines: string[] = [];
  const exitCode = await (deps.run ?? runPiped)(
    windows ? node.path : join(nodeDir, 'npm'),
    // npm is a .cmd on Windows, which Node starts only through a shell, so its script runs directly.
    [...(windows ? [join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')] : []), ...args],
    {
      onLine: (line) => {
        lines.push(line);
        onLine(line);
      },
      timeoutMs: TIMEOUT_MS,
      timeoutLine: 'The install took longer than 15 minutes, so Overdeck stopped it.',
      env: { ...process.env, PATH: [nodeDir, process.env.PATH].filter(Boolean).join(delimiter) },
    },
  );
  if (exitCode !== 0) throw npmFailure(lines, exitCode);
}
