/**
 * Task ownership of shared projects at `${OVERDECK_HOME}/team-ownership.json` (PRD PAN-6520 D-3).
 *
 * A task is one open issue of a project shared with a team. Its ownership record says who answers the task's
 * decisions: `{ v: 1, tasks: { "<projectKey>/<ISSUE-ID>": { owner, revision, updatedAt } } }`, where `owner` is a
 * teammate (`{ kind: 'member', userId }`), the host operator (`{ kind: 'operator' }`) or `null` (unowned), and
 * `revision` increases by exactly 1 on every write. A task without a record has no stored owner; the effective
 * owner it then has (derived from the work agent's provenance) is computed by `factory-queue.ts`, not here.
 *
 * Why a file and not overdeck.db: ownership is not derivable from git, the tracker or the PR, and overdeck.db is a
 * rebuildable cache. Same reasoning as `team-links.json` (PAN-630 D-12).
 *
 * Primary process only (NFR-4): only the primary dashboard process reads and writes this file; peer dashboards
 * never write it. There is no cross-process lock.
 *
 * Written atomically (temp file in the same directory, then rename) with mode 0600, like `team-links.ts`. Every
 * read-modify-write runs on one serialized promise chain, so two updates in this process cannot both pass the
 * same compare-and-set. A corrupt or unreadable file is never silently replaced: reading it throws an Error naming
 * the path, and every update reads first, so an update refuses too. A failed write changes neither the file nor
 * the in-memory copy. Records are never deleted.
 *
 * The in-memory copy is loaded by `primeWorkOwnership()` at dashboard start and replaced after every successful
 * write. Once primed, every successful file read also refreshes it (unless a write landed meanwhile), and a read
 * that finds the file corrupt drops it until a later read succeeds, so a repaired or moved-aside file takes effect
 * without a restart and push routing never trusts ownership the file no longer backs. `peekWorkOwnership()` reads
 * it synchronously for its one sync caller, the Needs-you push service's event subscriber
 * (`isQuestionRoutedToTeammate` in `factory-queue.ts`), which cannot await a file read.
 *
 * Imports only Node built-ins and `../paths.js`.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';

export const WORK_OWNERSHIP_FILENAME = 'team-ownership.json';

export type WorkOwner = { kind: 'member'; userId: string } | { kind: 'operator' };

export interface WorkOwnershipRecord {
  owner: WorkOwner | null;
  revision: number;
  /** ISO 8601 time of the last write. */
  updatedAt: string;
}

interface WorkOwnershipFile {
  v: 1;
  tasks: Record<string, WorkOwnershipRecord>;
}

/** Absolute path of the ownership file under the current OVERDECK_HOME. */
export function workOwnershipPath(): string {
  return join(getOverdeckHome(), WORK_OWNERSHIP_FILENAME);
}

function taskKey(projectKey: string, issueId: string): string {
  return `${projectKey}/${issueId.toUpperCase()}`;
}

function isWorkOwner(value: unknown): value is WorkOwner {
  if (typeof value !== 'object' || value === null) return false;
  const owner = value as Record<string, unknown>;
  if (owner.kind === 'operator') return true;
  return owner.kind === 'member' && typeof owner.userId === 'string' && owner.userId !== '';
}

function isRecord(value: unknown): value is WorkOwnershipRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.owner === null || isWorkOwner(record.owner)) &&
    typeof record.revision === 'number' &&
    Number.isInteger(record.revision) &&
    record.revision >= 0 &&
    typeof record.updatedAt === 'string'
  );
}

function isWorkOwnershipFile(value: unknown): value is WorkOwnershipFile {
  if (typeof value !== 'object' || value === null) return false;
  const file = value as Record<string, unknown>;
  if (file.v !== 1 || typeof file.tasks !== 'object' || file.tasks === null || Array.isArray(file.tasks)) return false;
  return Object.values(file.tasks).every(isRecord);
}

/** Every record by task key; `{}` when the file does not exist. Throws an Error naming the path when it is corrupt. */
async function readAll(): Promise<Record<string, WorkOwnershipRecord>> {
  const path = workOwnershipPath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  if (!isWorkOwnershipFile(parsed)) throw new Error(`Cannot read ${path}: unexpected shape`);
  return { ...parsed.tasks };
}

async function writeAll(tasks: Record<string, WorkOwnershipRecord>): Promise<void> {
  const home = getOverdeckHome();
  const temp = join(home, `${WORK_OWNERSHIP_FILENAME}.${randomUUID()}.tmp`);
  const file: WorkOwnershipFile = { v: 1, tasks };
  await mkdir(home, { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, workOwnershipPath());
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** The in-memory copy; undefined until `primeWorkOwnership()` (or a write) has loaded it, and while the file is corrupt. */
let cache: Record<string, WorkOwnershipRecord> | undefined;
/** True once `primeWorkOwnership()` or a write has run; only then do reads refresh the copy. */
let tracking = false;
/** Bumped by every successful write, so a read that raced a write does not put older data back. */
let generation = 0;

/** Reads the whole file and keeps the in-memory copy in step with what it found. */
async function readTracked(): Promise<Record<string, WorkOwnershipRecord>> {
  const started = generation;
  try {
    const tasks = await readAll();
    // Replace the copy only when the file says something else, so an unchanged read keeps the same objects.
    if (tracking && generation === started && (cache === undefined || JSON.stringify(cache) !== JSON.stringify(tasks))) cache = tasks;
    return tasks;
  } catch (error) {
    if (tracking) cache = undefined;
    throw error;
  }
}

let writes: Promise<unknown> = Promise.resolve();

/** Runs one read-modify-write after every earlier one in this process has settled. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = writes.then(task, task);
  writes = next.catch(() => undefined);
  return next;
}

/** The stored record, or null when the task has none. Throws an Error naming the path when the file is corrupt. */
export async function readWorkOwnership(projectKey: string, issueId: string): Promise<WorkOwnershipRecord | null> {
  const tasks = await readTracked();
  return tasks[taskKey(projectKey, issueId)] ?? null;
}

/** Every stored record of one project by upper-case issue id, from one read. Throws like `readWorkOwnership`. */
export async function readProjectWorkOwnership(projectKey: string): Promise<Record<string, WorkOwnershipRecord>> {
  const tasks = await readTracked();
  const prefix = `${projectKey}/`;
  const out: Record<string, WorkOwnershipRecord> = {};
  for (const [key, record] of Object.entries(tasks)) if (key.startsWith(prefix)) out[key.slice(prefix.length)] = record;
  return out;
}

/** Sync cache read: undefined before `primeWorkOwnership()` resolved, else the record or null. */
export function peekWorkOwnership(projectKey: string, issueId: string): WorkOwnershipRecord | null | undefined {
  if (cache === undefined) return undefined;
  return cache[taskKey(projectKey, issueId)] ?? null;
}

/** Loads the file into the in-memory copy. Rejects (leaving the copy as it was) when the file is corrupt. */
export function primeWorkOwnership(): Promise<void> {
  return serialized(async () => {
    tracking = true;
    await readTracked();
  });
}

/**
 * One serialized read-modify-write. `decide` sees the stored record (null when none) and returns
 * `{ next: { owner } }` to write `{ owner, revision: (current?.revision ?? 0) + 1, updatedAt: now }`,
 * or `{ next: null }` to write nothing. Resolves with `decide`'s `result`; rejects (writing nothing) on an I/O error.
 */
export function updateWorkOwnership<T>(
  projectKey: string,
  issueId: string,
  decide: (current: WorkOwnershipRecord | null) => { next: { owner: WorkOwner | null } | null; result: T },
): Promise<T> {
  return serialized(async () => {
    const tasks = await readTracked();
    const key = taskKey(projectKey, issueId);
    const current = tasks[key] ?? null;
    const { next, result } = decide(current);
    if (next === null) return result;
    const record: WorkOwnershipRecord = {
      owner: next.owner === null ? null : next.owner.kind === 'member' ? { kind: 'member', userId: next.owner.userId } : { kind: 'operator' },
      revision: (current?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    const updated = { ...tasks, [key]: record };
    await writeAll(updated);
    generation += 1;
    tracking = true;
    cache = updated;
    return result;
  });
}

export function _resetWorkOwnershipForTests(): void {
  cache = undefined;
  tracking = false;
  generation = 0;
  writes = Promise.resolve();
}
