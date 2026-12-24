/**
 * `execFile` through the small helper process when one runs (PAN-7253).
 *
 * The dashboard server starts the helper; every other process (a `pan` command, a test) has none, and there
 * both functions are `execFile`. They give the same results and the same errors.
 *
 * - `execFileRead` is for a program that only reads: when the helper dies, it is asked again directly.
 * - `execFileOnce` is for a program that writes only what its caller can throw away and begin anew, such as a
 *   temporary git index (PAN-7387). When the helper dies, it rejects with `SpawnHelperLostError`.
 * - A merge, a push, a commit on a branch or a message to an agent can do neither, so it uses `execFile`.
 */
import { execFile, spawn, type ChildProcess, type ExecFileOptions } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Published for each program the helper is asked to start, with the caller on the stack: `{ file, args }`. */
export const HELPER_START_CHANNEL = 'overdeck:spawn-helper-start';
const starts = channel(HELPER_START_CHANNEL);

/** A program that ignores the signal of its `timeout` is killed this long after it, so that it does not take the helper down with it. */
const KILL_GRACE_MS = 2_000;
/** How long after a program must have ended the helper may stay silent before it counts as hung. */
const ANSWER_GRACE_MS = 5_000;
/** The same for a program without a time limit. */
const ANSWER_LIMIT_MS = 5 * 60_000;
const RESTART_DELAY_MS = 1_000;
const RESTART_DELAY_MAX_MS = 60_000;
/** A helper that lived this long starts the delays anew. */
const STABLE_AFTER_MS = 60_000;

/** The options the helper takes; with any other one the program is started directly. */
const HELPER_OPTIONS = new Set(['cwd', 'env', 'encoding', 'timeout', 'maxBuffer', 'killSignal']);

export interface ReadOptions extends ExecFileOptions {
  /** Written to the program's standard input, which then ends. Without it the input stays open, as with `execFile`. */
  input?: string;
  /** Kill the program with SIGKILL this long after it began, whatever its `killSignal` did. */
  killAfterMs?: number;
}
export interface ReadResult { stdout: string; stderr: string }

interface Answer {
  id: number;
  failed?: true;
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  failure?: { message: string; name: string; errno?: number; syscall?: string; path?: string };
  refused?: string;
}
interface Waiting {
  answer: (answer: Answer, stdout: Buffer, stderr: Buffer) => void;
  /** The helper is gone: the caller starts the program itself. */
  lost: () => void;
}
interface Helper { process: ChildProcess; startedAt: number; waiting: Map<number, Waiting> }

let wanted = false;
let helper: Helper | null = null;
let restartDelayMs = RESTART_DELAY_MS;
let restartTimer: NodeJS.Timeout | null = null;
let lastId = 0;

const script = join(import.meta.dirname, 'spawn-helper.mjs');

function launch(): void {
  restartTimer = null;
  // NODE_OPTIONS is for the server: an inspector port, for example, can be opened only once.
  const { NODE_OPTIONS: _serverOnly, ...env } = process.env;
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ['--expose-gc', '--max-semi-space-size=1', script], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  } catch (error) {
    launchLater(error);
    return;
  }
  // Without a free file descriptor Node gives a child without pipes, and its error comes as an event.
  if (!child.stdin || !child.stdout) {
    child.once('error', () => undefined);
    launchLater('it has no pipes');
    return;
  }
  const current: Helper = { process: child, startedAt: Date.now(), waiting: new Map() };
  helper = current;
  const lost = (): void => {
    if (helper !== current) return;
    helper = null;
    child.kill('SIGKILL');
    for (const { lost: startDirectly } of current.waiting.values()) startDirectly();
    current.waiting.clear();
    if (!wanted) return;
    if (Date.now() - current.startedAt >= STABLE_AFTER_MS) restartDelayMs = RESTART_DELAY_MS;
    launchLater('it ended');
  };
  child.once('error', lost).once('exit', lost);
  child.stdin.on('error', lost);
  readFrames(child.stdout, (answer, stdout, stderr) => {
    const waiting = current.waiting.get(answer.id);
    current.waiting.delete(answer.id);
    waiting?.answer(answer, stdout, stderr);
  }, lost);
}

function launchLater(reason: unknown): void {
  console.warn(`[spawn-helper] ${reason instanceof Error ? reason.message : String(reason)}; the server starts programs itself for ${restartDelayMs / 1000} s`);
  restartTimer = setTimeout(launch, restartDelayMs);
  restartTimer.unref?.();
  restartDelayMs = Math.min(restartDelayMs * 2, RESTART_DELAY_MAX_MS);
}

/** Collects the chunks of one frame and hands it over whole, so a large output is copied once. */
function readFrames(stream: NodeJS.ReadableStream, frame: (answer: Answer, stdout: Buffer, stderr: Buffer) => void, broken: () => void): void {
  let chunks: Buffer[] = [];
  let have = 0;
  let need = 12;
  stream.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    have += chunk.length;
    while (have >= need) {
      const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, have);
      const [json, out, err] = [data.readUInt32LE(0), data.readUInt32LE(4), data.readUInt32LE(8)];
      need = 12 + json + out + err;
      if (have < need) {
        chunks = [data];
        return;
      }
      const [outAt, errAt] = [12 + json, 12 + json + out];
      try {
        frame(JSON.parse(data.toString('utf8', 12, outAt)) as Answer, data.subarray(outAt, errAt), data.subarray(errAt, need));
      } catch (error) {
        console.warn(`[spawn-helper] unreadable answer: ${error instanceof Error ? error.message : String(error)}`);
        broken();
        return;
      }
      const rest = data.subarray(need);
      chunks = rest.length > 0 ? [rest] : [];
      have = rest.length;
      need = 12;
    }
  });
}

/** Start the helper for this process. For the dashboard server, first thing; a second call does nothing. */
export function startSpawnHelper(): void {
  if (wanted) return;
  if (!existsSync(script)) {
    console.error(`[spawn-helper] ${script} is missing from this build; the server starts every program itself`);
    return;
  }
  wanted = true;
  restartDelayMs = RESTART_DELAY_MS;
  launch();
}

export function stopSpawnHelper(): void {
  wanted = false;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  const current = helper;
  helper = null;
  if (!current) return;
  // Its end of input makes the helper end what it runs, and itself.
  current.process.stdin!.end();
  for (const { lost } of current.waiting.values()) lost();
  current.waiting.clear();
}

/** The helper's process id while one runs. */
export function spawnHelperPid(): number | null {
  return helper?.process.pid ?? null;
}

/** The error `execFile` rejects with. */
function execFileError(file: string, args: readonly string[], answer: Answer, stdout: string, stderr: string): Error {
  const cmd = [file, ...args].join(' ');
  const { failure, code = null, killed, signal } = answer;
  if (!failure) return Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { code, killed, signal, cmd, stdout, stderr });
  const { message, name, ...system } = failure;
  const error = name === 'RangeError' ? new RangeError(message) : new Error(message);
  return Object.assign(error, { code, ...(system.syscall ? { ...system, spawnargs: [...args] } : {}), cmd, stdout, stderr });
}

/** The helper died while it ran the program. The program may have done all, some or none of its work, and may still run. */
export class SpawnHelperLostError extends Error {
  override readonly name = 'SpawnHelperLostError';
  constructor(file: string, args: readonly string[]) {
    super(`The spawn helper ended while it ran: ${[file, ...args].join(' ')}`);
  }
}

/** `execFile` with text output, for a program that only reads. Not queued: `backgroundExecFile` is, and uses this. */
export function execFileRead(file: string, args: readonly string[], options: ReadOptions = {}): Promise<ReadResult> {
  return startProgram(file, args, options, (startDirectly) => startDirectly());
}

/** `execFile` with text output that never starts the program twice: rejects with `SpawnHelperLostError` when the helper dies. */
export function execFileOnce(file: string, args: readonly string[], options: ReadOptions = {}): Promise<ReadResult> {
  return startProgram(file, args, options, () => Promise.reject(new SpawnHelperLostError(file, args)));
}

async function startProgram(
  file: string,
  args: readonly string[],
  options: ReadOptions,
  whenLost: (startDirectly: () => Promise<ReadResult>) => Promise<ReadResult>,
): Promise<ReadResult> {
  const { killAfterMs, input, ...plain } = options;
  const startDirectly = (): Promise<ReadResult> => execDirectly(file, args, plain, killAfterMs, input);
  const current = helper;
  if (!current || typeof (plain.cwd ?? '') !== 'string' || Object.keys(plain).some((name) => !HELPER_OPTIONS.has(name))) return startDirectly();
  const { encoding: _text, ...sent } = plain;
  if (starts.hasSubscribers) starts.publish({ file, args });
  const id = ++lastId;
  const settled = await new Promise<{ answer: Answer; stdout: string; stderr: string } | null>((resolve) => {
    const mustEndMs = killAfterMs ?? (plain.timeout ? plain.timeout + KILL_GRACE_MS : undefined);
    const silent = setTimeout(() => current.process.kill('SIGKILL'), (mustEndMs ?? ANSWER_LIMIT_MS) + ANSWER_GRACE_MS);
    silent.unref?.();
    const settle = (result: { answer: Answer; stdout: string; stderr: string } | null): void => {
      clearTimeout(silent);
      resolve(result);
    };
    current.waiting.set(id, {
      answer: (answer, stdout, stderr) => settle({ answer, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') }),
      lost: () => settle(null),
    });
    // The whole environment each time: the server's own can change, and a git environment must arrive as given.
    const json = Buffer.from(JSON.stringify({ id, file, args, input, killAfterMs: mustEndMs, options: { ...sent, env: sent.env ?? process.env } }));
    const frame = Buffer.allocUnsafe(12 + json.length);
    frame.fill(0, 0, 12).writeUInt32LE(json.length, 0);
    json.copy(frame, 12);
    current.process.stdin!.write(frame);
  });
  if (!settled) return whenLost(startDirectly);
  const { answer, stdout, stderr } = settled;
  // Nothing was started: `execFile` does not take these arguments, and says why.
  if (answer.refused !== undefined) return startDirectly();
  if (answer.failed) throw execFileError(file, args, answer, stdout, stderr);
  return { stdout, stderr };
}

async function execDirectly(file: string, args: readonly string[], options: ExecFileOptions, killAfterMs?: number, input?: string): Promise<ReadResult> {
  const started = execFileAsync(file, args, { ...options, encoding: 'utf-8' });
  // A program may end before it read everything; its exit says whether that is an error.
  if (input !== undefined) started.child?.stdin?.on('error', () => undefined).end(input);
  const overdue = killAfterMs === undefined ? undefined : setTimeout(() => started.child?.kill('SIGKILL'), killAfterMs);
  overdue?.unref?.();
  try {
    return await started;
  } finally {
    clearTimeout(overdue);
  }
}
