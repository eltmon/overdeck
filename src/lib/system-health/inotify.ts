/**
 * inotify watch/instance accounting for the local user.
 *
 * inotify watches are a per-UID kernel budget (fs.inotify.max_user_watches)
 * shared by every process the user runs — host processes and Docker
 * containers alike, since containers share the kernel and (in Overdeck's
 * setups) the same uid. When the budget is exhausted, any program that
 * tries to add a watch fails with ENOSPC; the classic symptom is a Vite
 * dev server dying at startup while everything else looks healthy
 * (PAN-3063, the 2026-07-25 MIN-898 incident).
 *
 * The kernel exposes no aggregate usage counter, so the only way to measure
 * usage is to walk /proc/<pid>/fd for anon_inode:inotify descriptors and sum
 * the `inotify wd:` lines in the matching fdinfo files. Unprivileged scans
 * can only read same-uid processes, which conveniently matches the per-UID
 * scope of the budget itself.
 */
import { Worker, type WorkerOptions } from 'node:worker_threads';

export interface InotifyConsumer {
  pid: number;
  watches: number;
  command: string;
}

export interface InotifySample {
  watchesUsed: number;
  watchesMax: number | null;
  instancesUsed: number;
  instancesMax: number | null;
  topConsumers: InotifyConsumer[];
}

export interface InotifyScanAdapters {
  readdir(path: string): Promise<string[]>;
  readlink(path: string): Promise<string>;
  readFile(path: string): Promise<string>;
}

/** The parts of a `worker_threads.Worker` the scan uses; lets tests substitute a fake. */
export interface InotifyScanWorker {
  once(event: 'message', listener: (sample: InotifySample | null) => void): unknown;
  once(event: 'error' | 'exit', listener: () => void): unknown;
  terminate(): Promise<number>;
  unref(): void;
}

export interface SampleInotifyOptions {
  /** Hard time budget for the /proc walk before it gives up and returns null (default 5000 ms). */
  deadlineMs?: number;
  /** Injectable clock for adapter-path deadline tests (default Date.now). */
  now?: () => number;
  /** Root of the proc filesystem the worker walks (default '/proc'); tests point it at a fixture tree. */
  procRoot?: string;
  /** Worker constructor seam for host-guard tests (default `new Worker`). */
  createWorker?: (script: string, options: WorkerOptions) => InotifyScanWorker;
}

const INOTIFY_TOP_CONSUMER_COUNT = 5;
export const INOTIFY_SCAN_DEADLINE_MS = 5_000;
/** Extra time the host gives the worker past its own deadline before terminating it. */
const WORKER_TERMINATE_GRACE_MS = 1_000;

/** Bounded concurrency for the async adapter path (tests and custom adapters). */
const PID_SCAN_CONCURRENCY = 8;
const FD_SCAN_CONCURRENCY = 16;

/** Counts `inotify wd:` entries in a /proc/<pid>/fdinfo/<fd> payload. */
export function countInotifyWatches(fdinfoContent: string): number {
  let count = 0;
  for (const line of fdinfoContent.split('\n')) {
    if (line.startsWith('inotify wd:')) count += 1;
  }
  return count;
}

export function parseProcLimit(content: string): number | null {
  const value = Number(content.trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function readLimit(adapters: InotifyScanAdapters, path: string): Promise<number | null> {
  try {
    return parseProcLimit(await adapters.readFile(path));
  } catch {
    return null;
  }
}

interface PidScan {
  pid: number;
  watches: number;
  instances: number;
}

/**
 * Scans one pid's fds through the adapters. FD readlinks run in batches of
 * FD_SCAN_CONCURRENCY instead of one await per fd, and the deadline is checked
 * between batches so a huge fd table cannot run past the scan budget.
 */
async function scanPid(
  adapters: InotifyScanAdapters,
  pid: number,
  deadlineAtMs: number,
  now: () => number,
): Promise<PidScan | 'timeout' | null> {
  let fds: string[];
  try {
    fds = await adapters.readdir(`/proc/${pid}/fd`);
  } catch {
    return null; // other-uid process, or it exited mid-scan
  }

  let watches = 0;
  let instances = 0;
  for (let i = 0; i < fds.length; i += FD_SCAN_CONCURRENCY) {
    if (now() >= deadlineAtMs) return 'timeout';
    const fdChunk = fds.slice(i, i + FD_SCAN_CONCURRENCY);
    const targets = await Promise.all(fdChunk.map(async (fd) => {
      try {
        return { fd, target: await adapters.readlink(`/proc/${pid}/fd/${fd}`) };
      } catch {
        return null;
      }
    }));
    const inotifyFds = targets.filter(
      (item): item is { fd: string; target: string } => item !== null && item.target.includes('inotify'),
    );
    if (inotifyFds.length === 0) continue;
    instances += inotifyFds.length;
    const counts = await Promise.all(inotifyFds.map(async ({ fd }) => {
      try {
        return countInotifyWatches(await adapters.readFile(`/proc/${pid}/fdinfo/${fd}`));
      } catch {
        return 0; // fd closed between readdir and readFile
      }
    }));
    for (const count of counts) watches += count;
  }
  if (instances === 0) return null;
  return { pid, watches, instances };
}

async function readCommand(adapters: InotifyScanAdapters, pid: number): Promise<string> {
  try {
    const cmdline = await adapters.readFile(`/proc/${pid}/cmdline`);
    const command = cmdline.replaceAll('\0', ' ').trim();
    return command.length > 120 ? `${command.slice(0, 117)}…` : command;
  } catch {
    return `pid ${pid}`;
  }
}

/**
 * Plain CommonJS worker that walks /proc synchronously on its own OS thread
 * (PAN-6482). Sync fs calls in a worker use no libuv threadpool slot and no
 * main-thread event-loop time; the async walk it replaces queued tens of
 * thousands of readlinks on the shared 4-thread pool and took up to 270 s.
 * It computes exactly what the adapter path below computes; the parity test in
 * inotify.test.ts runs both against the same fixture tree.
 */
const INOTIFY_WORKER_SCRIPT = `
const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const root = workerData.procRoot;
const deadline = Date.now() + workerData.deadlineMs;
function readLimit(path) {
  try {
    const value = Number(fs.readFileSync(path, 'utf8').trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}
function readCommand(pid) {
  try {
    const command = fs.readFileSync(root + '/' + pid + '/cmdline', 'utf8').replaceAll('\\0', ' ').trim();
    return command.length > 120 ? command.slice(0, 117) + '…' : command;
  } catch {
    return 'pid ' + pid;
  }
}
function scan() {
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch {
    return null;
  }
  const scans = [];
  for (const entry of entries) {
    if (Date.now() >= deadline) return null;
    if (!/^\\d+$/.test(entry)) continue;
    let fds;
    try {
      fds = fs.readdirSync(root + '/' + entry + '/fd');
    } catch {
      continue;
    }
    let watches = 0;
    let instances = 0;
    for (let i = 0; i < fds.length; i += 1) {
      if ((i & 255) === 255 && Date.now() >= deadline) return null;
      let target;
      try {
        target = fs.readlinkSync(root + '/' + entry + '/fd/' + fds[i]);
      } catch {
        continue;
      }
      if (!target.includes('inotify')) continue;
      instances += 1;
      try {
        const info = fs.readFileSync(root + '/' + entry + '/fdinfo/' + fds[i], 'utf8');
        for (const line of info.split('\\n')) {
          if (line.startsWith('inotify wd:')) watches += 1;
        }
      } catch {
        // fd closed between readdir and readFile
      }
    }
    if (instances > 0) scans.push({ pid: Number(entry), watches, instances });
  }
  const top = scans.slice().sort((a, b) => b.watches - a.watches).slice(0, workerData.topCount);
  return {
    watchesUsed: scans.reduce((sum, s) => sum + s.watches, 0),
    watchesMax: readLimit(root + '/sys/fs/inotify/max_user_watches'),
    instancesUsed: scans.reduce((sum, s) => sum + s.instances, 0),
    instancesMax: readLimit(root + '/sys/fs/inotify/max_user_instances'),
    topConsumers: top.map((s) => ({ pid: s.pid, watches: s.watches, command: readCommand(s.pid) })),
  };
}
parentPort.postMessage(scan());
`;

function defaultCreateWorker(script: string, options: WorkerOptions): InotifyScanWorker {
  return new Worker(script, options);
}

/**
 * Runs the /proc walk in a worker. The worker stops itself at `deadlineMs`; if
 * it does not answer by `deadlineMs + WORKER_TERMINATE_GRACE_MS` the host
 * terminates it and resolves null. As a precaution the worker stays ref'd
 * until it settles, so a short-lived CLI (`pan doctor`) awaiting the scan
 * keeps its event loop alive for the answer; the guard bounds that to about
 * 6 s, and the worker is unref'd once settled.
 */
function sampleInotifyInWorker(
  deadlineMs: number,
  procRoot: string,
  createWorker: (script: string, options: WorkerOptions) => InotifyScanWorker,
): Promise<InotifySample | null> {
  return new Promise<InotifySample | null>((resolve) => {
    let worker: InotifyScanWorker;
    try {
      worker = createWorker(INOTIFY_WORKER_SCRIPT, {
        eval: true,
        execArgv: [],
        workerData: { deadlineMs, procRoot, topCount: INOTIFY_TOP_CONSUMER_COUNT },
      });
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (sample: InotifySample | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      worker.unref();
      resolve(sample);
    };
    const guardTimer = setTimeout(() => {
      void worker.terminate().catch(() => {});
      finish(null);
    }, deadlineMs + WORKER_TERMINATE_GRACE_MS);
    guardTimer.unref?.();

    worker.once('message', (sample) => finish(sample));
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
  });
}

/**
 * Totals inotify watches and instances held by processes this user can read.
 * Returns null when /proc is unavailable (non-Linux) or the scan overruns its
 * deadline (a partial count would under-report usage, PAN-6482).
 *
 * With no adapters the walk runs in a worker thread (production). With
 * explicit adapters it runs on the calling thread through them (tests and
 * custom callers), in bounded batches.
 */
export async function sampleInotify(
  adapters?: InotifyScanAdapters,
  options?: SampleInotifyOptions,
): Promise<InotifySample | null> {
  const deadlineMs = options?.deadlineMs ?? INOTIFY_SCAN_DEADLINE_MS;
  if (adapters === undefined) {
    const procRoot = options?.procRoot ?? '/proc';
    if (process.platform !== 'linux' && options?.procRoot === undefined) return null;
    return sampleInotifyInWorker(deadlineMs, procRoot, options?.createWorker ?? defaultCreateWorker);
  }

  const now = options?.now ?? Date.now;
  const deadlineAtMs = now() + deadlineMs;
  let procEntries: string[];
  try {
    procEntries = await adapters.readdir('/proc');
  } catch {
    return null;
  }
  const pids = procEntries.filter((entry) => /^\d+$/.test(entry)).map(Number);

  const scans: PidScan[] = [];
  for (let i = 0; i < pids.length; i += PID_SCAN_CONCURRENCY) {
    if (now() >= deadlineAtMs) return null;
    const chunk = pids.slice(i, i + PID_SCAN_CONCURRENCY);
    const results = await Promise.all(chunk.map((pid) => scanPid(adapters, pid, deadlineAtMs, now)));
    for (const result of results) {
      if (result === 'timeout') return null;
      if (result) scans.push(result);
    }
  }

  const [watchesMax, instancesMax] = await Promise.all([
    readLimit(adapters, '/proc/sys/fs/inotify/max_user_watches'),
    readLimit(adapters, '/proc/sys/fs/inotify/max_user_instances'),
  ]);

  const top = [...scans]
    .sort((a, b) => b.watches - a.watches)
    .slice(0, INOTIFY_TOP_CONSUMER_COUNT);
  const topConsumers = await Promise.all(top.map(async (scan) => ({
    pid: scan.pid,
    watches: scan.watches,
    command: await readCommand(adapters, scan.pid),
  })));

  return {
    watchesUsed: scans.reduce((sum, scan) => sum + scan.watches, 0),
    watchesMax,
    instancesUsed: scans.reduce((sum, scan) => sum + scan.instances, 0),
    instancesMax,
    topConsumers,
  };
}
