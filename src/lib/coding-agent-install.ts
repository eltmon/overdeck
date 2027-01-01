/**
 * Installs a coding agent the user picked, from the npm registry into `~/.local` (PAN-8103). That
 * needs no admin rights and no `curl`, npm checks the integrity of what it downloads, and Overdeck
 * already searches `~/.local/bin`. Two npm runs in one folder can break each other, so they queue.
 * Antigravity is no npm package: `antigravity-install.ts`.
 */
import { access, constants, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import { harnessBinaryName, npmProgramPaths, resolveHarnessBinary } from './harness-binary.js';
import { ensureManagedTool, managedToolUsable } from './managed-tools/install.js';
import { runPiped } from './piped-run.js';
import { programStarts } from './program-starts.js';
import type { RuntimeName } from './runtimes/types.js';

/** Catalog id (and command) → npm package. */
export const CODING_AGENT_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  pi: '@earendil-works/pi-coding-agent',
  opencode: 'opencode-ai',
} as const;
export type InstallableCodingAgent = keyof typeof CODING_AGENT_PACKAGES;

/** Whether Overdeck has an install for the coding agent with this catalog id, from npm or from Google. */
export function canInstallCodingAgent(id: string): id is InstallableCodingAgent | 'agy' {
  return id === 'agy' || Object.hasOwn(CODING_AGENT_PACKAGES, id);
}

/**
 * The program of a harness, or null when it is not installed. One that does not start counts as not
 * installed only when Overdeck can install it again (PAN-8238).
 */
export async function installedHarnessProgram(harness: RuntimeName): Promise<string | null> {
  const path = await resolveHarnessBinary(harness);
  if (!path || !canInstallCodingAgent(harnessBinaryName(harness))) return path;
  return await programStarts(path) ? path : null;
}

const TIMEOUT_MS = 15 * 60_000;

export interface CodingAgentInstallDeps {
  home?: string;
  ensureNode?: () => ReturnType<typeof ensureManagedTool>;
  run?: typeof runPiped;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  /** Rejects when the file is not there or cannot run. */
  accessExecutable?: (path: string) => Promise<void>;
  starts?: (path: string) => Promise<boolean>;
}

/**
 * npm renames the old package to `.<name>-<8 characters>` while it replaces it, always to the same
 * name. When that run was cut off, the folder stays, and every later install fails with ENOTEMPTY.
 */
async function removeLeftovers(modules: string, npmPackage: string, join: typeof posix.join): Promise<void> {
  const parts = npmPackage.split('/');
  const leftover = new RegExp(`^\\.${parts.pop()}-[A-Za-z0-9]{8}$`);
  const folder = join(modules, ...parts);
  try {
    for (const name of await readdir(folder)) {
      if (leftover.test(name)) await rm(join(folder, name), { recursive: true, force: true });
    }
  } catch {
    // No such folder yet, or one that cannot be deleted: npm then names the cause.
  }
}

/** What npm says went wrong. Its last line only names a log file. */
function npmFailure(lines: readonly string[], exitCode: number): Error {
  const errors = lines.flatMap((line) => /^npm (?:error|ERR!) (.+)/.exec(line)?.[1] ?? []);
  const code = errors.map((line) => /^code (\S+)/.exec(line)?.[1]).find(Boolean);
  const reasons = errors.filter((line) => !/^(?:code|errno|syscall) |^A complete log/.test(line)).slice(0, 3);
  const message = reasons.join(' ') || lines.at(-1) || `npm install exited ${exitCode}`;
  // `isConnectionFailure` reads the code, so a lost network makes the job wait.
  return Object.assign(new Error(message), code ? { code } : {});
}

/** The first of these programs that exists; the error names the usual place. */
async function firstThere(paths: readonly string[], accessExecutable: (path: string) => Promise<void>): Promise<string> {
  for (const path of paths) {
    if (await accessExecutable(path).then(() => true, () => false)) return path;
  }
  throw new Error(`npm finished, but ${paths[0] ?? 'a program for this computer'} is not there.`);
}

async function install(agent: InstallableCodingAgent, onLine: (line: string) => void, deps: CodingAgentInstallDeps): Promise<void> {
  const node = await (deps.ensureNode ?? (() => ensureManagedTool('node')))();
  if (!managedToolUsable(node)) throw node.status === 'failed' ? node.error : new Error(node.message);
  const windows = (deps.platform ?? process.platform) === 'win32';
  const { delimiter, dirname, join } = windows ? win32 : posix;
  const nodeDir = dirname(node.path);
  const prefix = join(deps.home ?? homedir(), '.local');
  await removeLeftovers(join(prefix, ...(windows ? [] : ['lib']), 'node_modules'), CODING_AGENT_PACKAGES[agent], join);
  const lines: string[] = [];
  const exitCode = await (deps.run ?? runPiped)(
    windows ? node.path : join(nodeDir, 'npm'),
    // npm is a .cmd on Windows, which Node starts only through a shell, so its script runs directly.
    [...(windows ? [join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')] : []), 'install', '-g', '--prefix', prefix, '--no-fund', '--no-audit', `${CODING_AGENT_PACKAGES[agent]}@latest`],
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
  const binary = await firstThere(
    windows ? npmProgramPaths(prefix, agent, deps.arch) : [join(prefix, 'bin', agent)],
    deps.accessExecutable ?? ((path) => access(path, constants.X_OK)),
  );
  if (!await (deps.starts ?? programStarts)(binary)) throw new Error(`npm finished, but ${binary} does not start. Try again.`);
}

let queue: Promise<unknown> = Promise.resolve();
let queued = 0;

export function installCodingAgent(
  agent: InstallableCodingAgent,
  onLine: (line: string) => void,
  deps: CodingAgentInstallDeps = {},
): Promise<void> {
  if (queued > 0) onLine('Waiting for another install to finish');
  queued += 1;
  const job = queue.then(() => install(agent, onLine, deps)).finally(() => {
    queued -= 1;
  });
  queue = job.catch(() => undefined);
  return job;
}
