/**
 * Is this home's Herdr session server alive, still starting, or dead? (PAN-7052)
 *
 * A Unix socket file outlives the server that created it: after a host reboot
 * it is still on disk and refuses every connection. "The socket exists" is
 * therefore no proof of a server, and "it did not answer in time" is no proof
 * that there is none. Starting a second server beside a slow one is what
 * callers must avoid, so `dead` needs both facts:
 *
 * 1. nothing listens: the connection is refused, or there is no socket file;
 * 2. no `herdr --session <session> server` process exists.
 *
 * A server that is stopped or overloaded still accepts the connection (the
 * kernel queues it), so it reads `listening`. On macOS a full queue refuses the
 * connection instead; the process check covers that case.
 *
 * On Windows the socket is a named pipe, which lives only as long as its
 * server, and the file is a marker that a crash leaves behind. A pipe that does
 * not exist is proof enough there: Herdr itself refuses a second server on the
 * same pipe. The process list is not asked, because the `ps` of Git for Windows
 * lists only its own processes (PAN-531).
 *
 * Read-only: it opens one connection, sends nothing, and runs one `ps`.
 */
import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';

import { herdrEndpoint } from '../terminal-backends/select.js';

const execFileAsync = promisify(execFile);

const CONNECT_TIMEOUT_MS = 2_000;
const PS_TIMEOUT_MS = 5_000;

/** What one connection attempt to the session socket showed. */
export type HerdrSocketAnswer = 'accepts' | 'refused' | 'absent' | 'unknown';

export type HerdrServerState =
  /** Something accepts connections on the socket. */
  | 'listening'
  /** Nothing listens yet, but a server process for the session exists. */
  | 'process-only'
  /** Nothing listens and no server process exists: safe to start one. */
  | 'dead'
  /** Could not be decided: never start a server on this answer. */
  | 'unknown';

export interface HerdrServerProbe {
  readonly state: HerdrServerState;
  /** One clause for logs and errors. */
  readonly detail: string;
}

export interface HerdrServerProbeDeps {
  readonly connect?: (socketPath: string) => Promise<HerdrSocketAnswer>;
  /** `ps` lines, `<pid> <args>`; rejects when the process table cannot be read. */
  readonly listProcesses?: () => Promise<string>;
  readonly platform?: NodeJS.Platform;
}

/** Open one connection to the socket and close it again. Never rejects. */
export function connectHerdrSocket(socketPath: string): Promise<HerdrSocketAnswer> {
  return new Promise((resolve) => {
    const socket = createConnection(herdrEndpoint(socketPath));
    const finish = (answer: HerdrSocketAnswer): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => finish('unknown'), CONNECT_TIMEOUT_MS);
    socket.once('connect', () => finish('accepts'));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') finish('refused');
      else if (error.code === 'ENOENT') finish('absent');
      else finish('unknown');
    });
  });
}

/**
 * This user's processes: another user's default home also has a session called `overdeck`.
 * The flags are the same on Linux and macOS; `-ww` keeps macOS from cutting long paths.
 */
async function listProcesses(): Promise<string> {
  const uid = process.getuid?.();
  const { stdout } = await execFileAsync('ps', [...(uid === undefined ? ['-A'] : ['-U', String(uid)]), '-ww', '-o', 'pid=,args='], {
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** Pids of `herdr --session <session> server` in `ps` output. Client verbs (`server stop`) do not match. */
export function herdrServerPids(psOutput: string, session: string): number[] {
  return psOutput.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(?:.*\/)?herdr\s+(.*\S)\s*$/.exec(line);
    if (!match) return [];
    const args = match[2]!.split(/\s+/);
    const named = args.includes(`--session=${session}`)
      || args.some((arg, index) => arg === '--session' && args[index + 1] === session);
    return named && args.at(-1) === 'server' ? [Number(match[1])] : [];
  });
}

export async function probeHerdrServer(
  target: { readonly session: string; readonly socket: string },
  deps: HerdrServerProbeDeps = {},
): Promise<HerdrServerProbe> {
  const answer = await (deps.connect ?? connectHerdrSocket)(target.socket);
  if (answer === 'accepts') return { state: 'listening', detail: `${target.socket} accepts connections` };
  if (answer === 'unknown') return { state: 'unknown', detail: `connecting to ${target.socket} gave no clear answer` };
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return { state: 'dead', detail: `no server listens on ${herdrEndpoint(target.socket, platform)}` };
  const socketDetail = answer === 'refused'
    ? `${target.socket} refuses connections`
    : `${target.socket} does not exist`;

  let processes: string;
  try {
    processes = await (deps.listProcesses ?? listProcesses)();
  } catch (error) {
    // A minimal container without `ps` must still be able to start its first server, so there
    // a missing socket file is enough. A `ps` that fails or times out proves nothing.
    if (answer === 'absent' && (error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'dead', detail: socketDetail };
    const reason = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', detail: `${socketDetail}, but the process table could not be read (${reason})` };
  }
  const pids = herdrServerPids(processes, target.session);
  return pids.length > 0
    ? { state: 'process-only', detail: `${socketDetail}, but server process ${pids.join(', ')} for session '${target.session}' exists` }
    : { state: 'dead', detail: `${socketDetail} and no server process for session '${target.session}' exists` };
}
