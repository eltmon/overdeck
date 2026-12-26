/**
 * PAN-7055: the record of who used the host's memory when it ran out.
 *
 * On entry to the `shedding` level the memory-pressure patrol calls
 * `recordMemoryPressure`, which appends to `<OVERDECK_HOME>/metrics/memory-pressure.jsonl`
 * twice for one entry (same `at`; the last line wins):
 *
 *   1. at once, the memory reading alone (`groups: null`), so a host that freezes
 *      while the process table is being read still leaves a record;
 *   2. then the same record with the top process groups by resident memory.
 *
 * Every append is fsynced before it counts as written, because the host may need
 * a hard reset minutes later. The file keeps the newest `MAX_RECORDS` entries.
 *
 * Command lines can hold secrets, so none is recorded: a group carries short
 * process names and, when it runs under an Overdeck launcher, the agent or
 * conversation id read from the launcher's path.
 *
 * The host is paging when this runs. The process table comes from the shared
 * single-flight runtime census (its `ps` is killed after 10 s). Reading every
 * command line can be what stalls it, so if it fails one `ps` without command
 * lines runs after it, never beside it. One record is written at a time.
 */
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import { logDeaconEvent } from '../persistent-logger.js';
import type { RuntimeCensus, RuntimeProcessRecord } from '../runtime-census.js';

export const MEMORY_PRESSURE_FILE = 'memory-pressure.jsonl';
export const MAX_RECORDS = 20;
export const MAX_GROUPS = 10;
const MAX_NAMES_PER_GROUP = 3;
const MAX_NAME_LENGTH = 40;
const PS_TIMEOUT_MS = 10_000;

const execFileAsync = promisify(execFile);

export interface MemoryPressureGroup {
  pgid: number;
  /** Distinct process names, largest first. Never arguments. */
  names: string[];
  processes: number;
  /** Resident memory. Swapped-out and compressed pages are not in it. */
  rssBytes: number;
  /** Agent or conversation id, e.g. `agent-pan-7055` or `conv-20261223-3f2a`. */
  owner: string | null;
}

export interface MemoryPressureReading {
  /** ISO time the host entered the level; identifies the record. */
  at: string;
  /** Null when macOS reported critical pressure but gave no usable reading (PAN-7076). */
  availableBytes: number | null;
  totalBytes: number;
  swapFreeBytes: number | null;
  swapTotalBytes: number | null;
  /** Governor trigger kind, e.g. `hard` or `mac-pressure-critical`. */
  trigger: string | null;
}

export interface MemoryPressureRecord extends MemoryPressureReading {
  v: 1;
  /** Null until the process table was read, or when it could not be. */
  groups: MemoryPressureGroup[] | null;
}

type ProcessRow = Pick<RuntimeProcessRecord, 'pid' | 'ppid' | 'pgid' | 'rssBytes' | 'comm'> & { command?: string };

/** Resolved per call so tests that move `OVERDECK_HOME` see the new path. */
export function memoryPressurePath(): string {
  return join(getOverdeckHome(), 'metrics', MEMORY_PRESSURE_FILE);
}

const OWNER_ID = /^(?:agent|conv|planning|strike|lane)-[A-Za-z0-9][A-Za-z0-9-]{0,80}$/;
const LAUNCHER_PATH = /\/(?:agents|conversations)\/([A-Za-z0-9-]+)\/launcher\.sh(?:\s|$)/;
/** The app bundle at the start of a macOS command, e.g. `Google Chrome`. */
const MAC_APP_PATH = /^\/(?:System\/)?Applications\/(?:Utilities\/)?([^/]+)\.app\//;

/**
 * Resolves a pid to the agent or conversation it runs under, by walking up to a
 * tmux pane or to a shell running that agent's `launcher.sh` (Herdr panes).
 */
export function createProcessOwnerLookup(census: RuntimeCensus): (pid: number) => string | null {
  const sessionByPanePid = new Map<number, string>();
  for (const [sessionName, panes] of census.panesBySession) {
    for (const pane of panes) sessionByPanePid.set(pane.panePid, sessionName);
  }
  return (pid) => {
    const visited = new Set<number>();
    let current = pid;
    while (current > 1 && !visited.has(current)) {
      visited.add(current);
      const session = sessionByPanePid.get(current);
      if (session) return session;
      const process = census.processesByPid.get(current);
      if (!process) return null;
      const launched = LAUNCHER_PATH.exec(process.command)?.[1];
      if (launched && OWNER_ID.test(launched)) return launched;
      current = process.ppid;
    }
    return null;
  };
}

/**
 * macOS `ps` prints `comm` as the executable's path, cut to 16 characters because
 * it is not the last column, so there the name comes from the first word of the
 * command line: the same path in full, before any argument.
 */
function processName(process: ProcessRow): string {
  const app = process.command ? MAC_APP_PATH.exec(process.command)?.[1] : undefined;
  const path = process.comm.startsWith('/') && process.command ? process.command.split(/\s/, 1)[0]! : process.comm;
  const name = app ?? path.slice(path.lastIndexOf('/') + 1);
  return name.replace(/[^\w .+@()-]/g, '_').trim().slice(0, MAX_NAME_LENGTH) || 'unknown';
}

/** Pure: the largest process groups by resident memory. */
export function topMemoryGroups(
  processes: Iterable<ProcessRow>,
  ownerOf: (pid: number) => string | null,
  limit: number = MAX_GROUPS,
): MemoryPressureGroup[] {
  const byPgid = new Map<number, ProcessRow[]>();
  for (const process of processes) {
    if (process.rssBytes <= 0) continue; // kernel threads and zombies
    const members = byPgid.get(process.pgid);
    if (members) members.push(process);
    else byPgid.set(process.pgid, [process]);
  }
  return [...byPgid]
    .map(([pgid, members]) => ({ pgid, members, rssBytes: members.reduce((sum, member) => sum + member.rssBytes, 0) }))
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, limit)
    .map(({ pgid, members, rssBytes }) => {
      const largestFirst = members.sort((a, b) => b.rssBytes - a.rssBytes);
      let owner: string | null = null;
      for (const member of largestFirst) {
        owner = ownerOf(member.pid);
        if (owner) break;
      }
      return {
        pgid,
        names: [...new Set(largestFirst.map(processName))].slice(0, MAX_NAMES_PER_GROUP),
        processes: members.length,
        rssBytes,
        // A tmux session can carry any name; only an Overdeck id is recorded.
        owner: owner && OWNER_ID.test(owner) ? owner : null,
      };
    });
}

/**
 * Parses `ps -axo pid=,ppid=,pgid=,rss=,ucomm=`. Only the first word of a name is
 * kept: npm puts its own arguments in its process name (`npm exec <package>`).
 */
export function parseProcessNames(output: string): ProcessRow[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    if (!match) return [];
    return [{
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      rssBytes: Number(match[4]) * 1024,
      comm: match[5]!,
    }];
  });
}

async function readProcessNames(): Promise<string> {
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,pgid=,rss=,ucomm='], {
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

function parseRecords(text: string): MemoryPressureRecord[] {
  const byTime = new Map<string, MemoryPressureRecord>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const record = JSON.parse(line) as MemoryPressureRecord | null;
      if (record?.v === 1 && typeof record.at === 'string') byTime.set(record.at, record);
    } catch {
      // A line torn by the freeze it was recording.
    }
  }
  return [...byTime.values()];
}

/** The kept records, oldest first; empty when there is no file yet. */
export async function readMemoryPressureRecords(filePath: string = memoryPressurePath()): Promise<MemoryPressureRecord[]> {
  try {
    return parseRecords(await readFile(filePath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Persist a new directory entry; best effort (not every platform can fsync a directory). */
async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } catch { /* best effort */ }
}

/** Append one record and fsync it. */
export async function appendMemoryPressureRecord(
  record: MemoryPressureRecord,
  filePath: string = memoryPressurePath(),
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const handle = await open(filePath, 'a', 0o600);
  try {
    // The leading newline keeps this record apart from a last line that a freeze cut short.
    await handle.appendFile(`\n${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(filePath));
}

/** Rewrite the file as one line per entry, keeping the newest `MAX_RECORDS`. */
export async function trimMemoryPressureRecords(filePath: string = memoryPressurePath()): Promise<void> {
  const records = (await readMemoryPressureRecords(filePath)).slice(-MAX_RECORDS);
  const temp = `${filePath}.${process.pid}.tmp`;
  try {
    const handle = await open(temp, 'w', 0o600);
    try {
      await handle.writeFile(records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, filePath);
    await syncDirectory(dirname(filePath));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export interface MemoryPressureRecordDeps {
  append: (record: MemoryPressureRecord) => Promise<void>;
  trim: () => Promise<void>;
  /** Runs only when the census has no process table. */
  readProcessNames: () => Promise<string>;
  log: (line: string) => void;
}

const defaultDeps: MemoryPressureRecordDeps = {
  append: (record) => appendMemoryPressureRecord(record),
  trim: () => trimMemoryPressureRecords(),
  readProcessNames,
  log: logDeaconEvent,
};

async function readGroups(
  census: Promise<RuntimeCensus | null>,
  deps: MemoryPressureRecordDeps,
): Promise<MemoryPressureGroup[]> {
  const table = await census;
  if (table?.processAvailable) {
    return topMemoryGroups(table.processesByPid.values(), createProcessOwnerLookup(table));
  }
  return topMemoryGroups(parseProcessNames(await deps.readProcessNames()), () => null);
}

let recordInFlight = false;

/**
 * Record one entry to the shedding level. Never rejects: a failure is one deacon
 * log line. A call made while an earlier record is still being written is skipped.
 */
export async function recordMemoryPressure(
  reading: MemoryPressureReading,
  census: Promise<RuntimeCensus | null>,
  overrides: Partial<MemoryPressureRecordDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  // Handled here at once: it may reject while the first write is still running.
  const table = census.catch(() => null);
  if (recordInFlight) {
    deps.log('[deacon] memory-pressure-record: skipped, the previous record is still being written');
    return;
  }
  recordInFlight = true;
  const step = async (name: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      deps.log(`[deacon] memory-pressure-record: ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  try {
    await step('writing the reading', () => deps.append({ v: 1, ...reading, groups: null }));
    await step('writing the process groups', async () => {
      await deps.append({ v: 1, ...reading, groups: await readGroups(table, deps) });
    });
    await step('trimming', () => deps.trim());
  } finally {
    recordInFlight = false;
  }
}
