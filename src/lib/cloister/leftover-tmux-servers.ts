/**
 * PAN-7991: ends the empty tmux servers that tests and probe scripts leave behind.
 *
 * A dashboard starts a tmux server on a socket of its own home, and that server is no child of it. The browser tests
 * end theirs (PAN-7768), but a run that was killed and an agent's own script do not. This routine ends such a server
 * once it has been empty and at least an hour old, and only when it belongs to a temporary home that nobody uses.
 * Anything that cannot be read keeps the server.
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_INSTANCE_NAME, managedInstanceName } from '../instance-name.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';
import { getCanonicalOverdeckHome } from '../paths.js';
import { logDeaconEvent } from '../persistent-logger.js';
import { isRegisteredHome } from '../projects/responsible.js';
import { BOUNDED_TMUX_CHILD } from '../tmux-managed-server.js';
import { parseDashboardServerProcs, readProcessEnv, resolveDashboardIdentity } from './orphan-dashboard-server-reaper.js';

const execFileAsync = promisify(execFile);
const MIN_AGE_SECONDS = 60 * 60;
/** As `foundingPlan` in `tmux-managed-server.ts` starts it. */
const SERVER_ARGS = /^(?:\S*\/)?tmux -L (overdeck-\S+) -f (.+)\/tmux\/overdeck\.tmux\.conf start-server$/;

type RunTmux = (args: string[]) => Promise<string>;
const runTmux: RunTmux = async (args) => (await execFileAsync('tmux', args, { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD })).stdout;

function parseServer(args: string): { socket: string; home: string } | null {
  const match = SERVER_ARGS.exec(args.trim());
  return match && match[1] !== DEFAULT_INSTANCE_NAME ? { socket: match[1]!, home: resolve(match[2]!) } : null;
}

/** True when `args` is the command line of a tmux server of another Overdeck home that has no session. */
export async function isEmptyOverdeckServer(args: string, tmux: RunTmux = runTmux): Promise<boolean> {
  const server = parseServer(args);
  if (!server) return false;
  try {
    return (await tmux(['-L', server.socket, 'list-sessions', '-F', '#{session_name}'])).trim() === '';
  } catch {
    return false;
  }
}

/** Gone, or in a place for temporary files or test homes. Throws when it cannot be told. */
async function isTemporaryHome(home: string): Promise<boolean> {
  const temporary = [tmpdir(), '/tmp', join(getCanonicalOverdeckHome(), 'tmp')].some((root) => home.startsWith(resolve(root) + sep));
  if (temporary || /\/workspaces\/feature-[^/]+\//.test(home)) return true;
  try {
    await stat(home);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

/** Whether the process that a test wrote into its home may still run. */
async function hasLiveOwner(home: string, isAlive: (pid: number) => boolean): Promise<boolean> {
  try {
    const pid = Number(await readFile(join(home, 'test-owner.pid'), 'utf-8'));
    return !Number.isInteger(pid) || pid <= 0 || isAlive(pid);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export interface LeftoverServerDeps {
  /** The output of `ps -eo pid=,etimes=,args=`. */
  listProcesses?: () => Promise<string>;
  tmux?: RunTmux;
  readEnv?: (pid: number) => Promise<NodeJS.ProcessEnv | null>;
  isAlive?: (pid: number) => boolean;
}

export async function endLeftoverTmuxServers(deps: LeftoverServerDeps = {}): Promise<string[]> {
  if (isDeaconGloballyPaused()) return [];
  const tmux = deps.tmux ?? runTmux;
  let listing: string;
  try {
    listing = await (deps.listProcesses ?? (async () =>
      (await execFileAsync('ps', ['-eo', 'pid=,etimes=,args='], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })).stdout))();
  } catch {
    return [];
  }
  const candidates = listing.split('\n').flatMap((line) => {
    const [, age, args] = /^\s*\d+\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    const server = args ? parseServer(args) : null;
    return server && Number(age) >= MIN_AGE_SECONDS && managedInstanceName(server.home) === server.socket ? [{ ...server, args: args! }] : [];
  });
  if (candidates.length === 0) return [];

  const dashboardHomes = new Set<string>();
  for (const { pid } of parseDashboardServerProcs(listing)) {
    const env = await (deps.readEnv ?? readProcessEnv)(pid);
    const identity = env && resolveDashboardIdentity(env);
    if (!identity) return []; // It may be the dashboard of any of these homes.
    dashboardHomes.add(identity.home);
  }

  const actions: string[] = [];
  for (const { socket, home, args } of candidates) {
    try {
      if (dashboardHomes.has(home) || isRegisteredHome(home) || !await isTemporaryHome(home)) continue;
      if (await hasLiveOwner(home, deps.isAlive ?? processIsAlive)) continue;
      if (!await isEmptyOverdeckServer(args, tmux)) continue;
      await tmux(['-L', socket, 'kill-server']);
    } catch {
      continue;
    }
    const message = `Ended the empty tmux server ${socket} of ${home}`;
    logDeaconEvent(`[leftover-tmux-servers] ${message}`);
    actions.push(message);
  }
  return actions;
}
