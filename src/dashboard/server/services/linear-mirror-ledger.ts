/**
 * The Linear mirror ledger (PAN-6148 WI-3, FR-2, D-4, D-19).
 *
 * One entry per Linear Agent Session the mirror writes to. An entry holds the mark keys of the
 * one-shot ops Linear accepted or the mirror gave up on (`pr:<url>`, `q:<toolUseId>:<index>`,
 * `edge:<type>:<at>`, `terminal`), the hash of the last plan sent, the last derived state posted
 * and the time of the last activity Linear accepted (the keepalive clock). A key is written only
 * after its op is settled, so a failed write never hides an op (D-4).
 *
 * The file is `${OVERDECK_HOME}/integrations/linear-mirror.json`, version 1. Persistence copies
 * `linear-sessions.ts`: directory 0700, a temp file written 0600 then renamed into place, every
 * operation on one promise queue, and memory replaced only after the rename, so a failed write
 * leaves the previous state. Only a missing file starts empty; any other read error rejects. A file
 * that does not parse, or is not version 1, is moved aside to `linear-mirror.json.corrupt-<ms>` and
 * the ledger starts empty; invalid entries are dropped on read. Each write drops entries not
 * updated for 30 days and keeps the newest 1000 by `updatedAt`; an entry keeps its newest 200 keys.
 *
 * The file holds ids, mark keys, hashes, state names, pull request URLs and times only: never a
 * token, a title, question text or tool text (NFR-3).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';

export const LINEAR_MIRROR_FILENAME = 'integrations/linear-mirror.json';
export const LINEAR_MIRROR_MAX_SESSIONS = 1000;
export const LINEAR_MIRROR_MAX_KEYS = 200;
export const LINEAR_MIRROR_RETAIN_MS = 30 * 24 * 3_600_000;

export interface MirrorEntry {
  readonly sessionId: string;
  /** Posted or given-up mark keys, oldest first. */
  readonly keys: readonly string[];
  readonly planHash: string | null;
  /** A DerivedIssueState state name. */
  readonly lastState: string | null;
  /** Milliseconds of the last activity Linear accepted (the keepalive clock). */
  readonly lastPostAt: number | null;
  readonly updatedAt: number;
}

interface LinearMirrorFile {
  readonly v: 1;
  readonly sessions: Readonly<Record<string, MirrorEntry>>;
}

const EMPTY_FILE: LinearMirrorFile = { v: 1, sessions: {} };

export function emptyMirrorEntry(sessionId: string, now: number): MirrorEntry {
  return { sessionId, keys: [], planHash: null, lastState: null, lastPostAt: null, updatedAt: now };
}

/** Appends `key` once and keeps the newest 200 keys. */
export function withKey(entry: MirrorEntry, key: string): MirrorEntry {
  if (entry.keys.includes(key)) return entry;
  const keys = [...entry.keys, key];
  return { ...entry, keys: keys.length > LINEAR_MIRROR_MAX_KEYS ? keys.slice(keys.length - LINEAR_MIRROR_MAX_KEYS) : keys };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function entryOf(value: unknown): MirrorEntry | null {
  if (!isObject(value)) return null;
  const { sessionId, keys, planHash, lastState, lastPostAt, updatedAt } = value;
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string')) return null;
  if (planHash !== null && typeof planHash !== 'string') return null;
  if (lastState !== null && typeof lastState !== 'string') return null;
  if (lastPostAt !== null && !isTime(lastPostAt)) return null;
  if (!isTime(updatedAt)) return null;
  return { sessionId, keys: keys.slice(-LINEAR_MIRROR_MAX_KEYS), planHash, lastState, lastPostAt, updatedAt };
}

/** The parsed file, or null when it is not a version-1 mirror file. Invalid entries are dropped. */
function fileOf(value: unknown): LinearMirrorFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['sessions'])) return null;
  const sessions: Record<string, MirrorEntry> = {};
  for (const [key, raw] of Object.entries(value['sessions'])) {
    const entry = entryOf(raw);
    if (entry !== null && entry.sessionId === key) sessions[key] = entry;
  }
  return { v: 1, sessions };
}

/** Drops entries not updated for 30 days, then keeps the newest 1000 by `updatedAt`. */
function bounded(file: LinearMirrorFile, now: number): LinearMirrorFile {
  const cutoff = now - LINEAR_MIRROR_RETAIN_MS;
  const kept = Object.values(file.sessions)
    .filter((entry) => entry.updatedAt >= cutoff)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LINEAR_MIRROR_MAX_SESSIONS);
  const sessions: Record<string, MirrorEntry> = {};
  for (const entry of kept) sessions[entry.sessionId] = entry;
  return { v: 1, sessions };
}

export class LinearMirrorLedger {
  private state: LinearMirrorFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), LINEAR_MIRROR_FILENAME)) {}

  get(sessionId: string): Promise<MirrorEntry | null> {
    return this.enqueue(async () => (await this.load()).sessions[sessionId] ?? null);
  }

  /** Applies `change` to the entry (a fresh empty entry when absent), writes the file, then replaces memory. */
  update(sessionId: string, now: number, change: (entry: MirrorEntry) => MirrorEntry): Promise<MirrorEntry> {
    return this.enqueue(async () => {
      const current = await this.load();
      const prior = current.sessions[sessionId] ?? emptyMirrorEntry(sessionId, now);
      const next: MirrorEntry = { ...change(prior), sessionId, updatedAt: now };
      const file = bounded({ v: 1, sessions: { ...current.sessions, [sessionId]: next } }, now);
      await this.write(file);
      this.state = file;
      return next;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<LinearMirrorFile> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      // Only a missing file starts empty. Any other read error rejects without caching, so a later
      // write never replaces a ledger this process could not read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = EMPTY_FILE;
      return this.state;
    }
    let parsed: LinearMirrorFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[linear-mirror] ledger was unreadable; moved it to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  private async write(file: LinearMirrorFile): Promise<void> {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}
