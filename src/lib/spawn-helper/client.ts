/**
 * `execFile` for reads, through the small helper process when one runs (PAN-7253).
 *
 * The dashboard server starts the helper; every other process (a `pan` command, a test) has none, and there
 * `execFileRead` is `execFile`. The two give the same results and the same errors.
 *
 * Only for reads: when the helper dies, what it was running is asked again directly. A merge, a push, a commit
 * or a message to an agent must not run twice, so it uses `execFile`.
 */
import { execFile, spawn, type ChildProcess, type ExecFileOptions } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Published for each program the helper is asked to start, with the caller on the stack: `{ file, args }`. */
export const HELPER_START_CHANNEL = 'overdeck:spawn-helper-start';
const starts = channel(HELPER_START_CHANNEL);

/** How long after a program's own time limit the helper may stay silent before it counts as hung. */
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

function launch(): void {
  // NODE_OPTIONS is for the server: an inspector port, for example, can be opened only once.
  const { NODE_OPTIONS: _serverOnly, ...env } = process.env;
  const child = spawn(process.execPath, ['--expose-gc', '--max-semi-space-size=1', join(import.meta.dirname, 'spawn-helper.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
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
    console.warn(`[spawn-helper] ended; the server starts programs itself for ${restartDelayMs / 1000} s`);
    restartTimer = setTimeout(launch, restartDelayMs);
    restartTimer.unref();
    restartDelayMs = Math.min(restartDelayMs * 2, RESTART_DELAY_MAX_MS);
  };
  child.once('error', lost).once('exit', lost);
  child.stdin!.on('error', lost);
  readFrames(child.stdout!, (answer, stdout, stderr) => {
    const waiting = current.waiting.get(answer.id);
    current.waiting.delete(answer.id);
    waiting?.answer(answer, stdout, stderr);
  }, lost);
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

/** `execFile` with text output, for a program that only reads. Not queued: `backgroundExecFile` is, and uses this. */
export async function execFileRead(file: string, args: readonly string[], options: ReadOptions = {}): Promise<ReadResult> {
  const { killAfterMs, ...plain } = options;
  const current = helper;
  if (!current || typeof (plain.cwd ?? '') !== 'string' || Object.keys(plain).some((name) => !HELPER_OPTIONS.has(name))) {
    return execDirectly(file, args, plain, killAfterMs);
  }
  const { encoding: _text, ...sent } = plain;
  if (starts.hasSubscribers) starts.publish({ file, args });
  const id = ++lastId;
  const settled = await new Promise<{ answer: Answer; stdout: string; stderr: string } | null>((resolve) => {
    const limit = killAfterMs ?? (plain.timeout || ANSWER_LIMIT_MS);
    const silent = setTimeout(() => current.process.kill('SIGKILL'), limit + ANSWER_GRACE_MS);
    silent.unref?.();
    const settle = (result: { answer: Answer; stdout: string; stderr: string } | null): void => {
      clearTimeout(silent);
      resolve(result);
    };
    current.waiting.set(id, {
      answer: (answer, stdout, stderr) => settle(answer.refused === undefined ? { answer, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') } : null),
      lost: () => settle(null),
    });
    // The whole environment each time: the server's own can change, and a git environment must arrive as given.
    const json = Buffer.from(JSON.stringify({ id, file, args, killAfterMs, options: { ...sent, env: sent.env ?? process.env } }));
    const frame = Buffer.allocUnsafe(12 + json.length);
    frame.fill(0, 0, 12).writeUInt32LE(json.length, 0);
    json.copy(frame, 12);
    current.process.stdin!.write(frame);
  });
  if (!settled) return execDirectly(file, args, plain, killAfterMs);
  const { answer, stdout, stderr } = settled;
  if (answer.failed) throw execFileError(file, args, answer, stdout, stderr);
  return { stdout, stderr };
}

async function execDirectly(file: string, args: readonly string[], options: ExecFileOptions, killAfterMs?: number): Promise<ReadResult> {
  const started = execFileAsync(file, args, { ...options, encoding: 'utf-8' });
  const overdue = killAfterMs === undefined ? undefined : setTimeout(() => started.child?.kill('SIGKILL'), killAfterMs);
  overdue?.unref?.();
  try {
    return await started;
  } finally {
    clearTimeout(overdue);
  }
}
