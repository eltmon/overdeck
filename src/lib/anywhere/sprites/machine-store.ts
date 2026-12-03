/**
 * Sprite machine store (PAN-5838 WI-5).
 *
 * The single read/write door for `${OVERDECK_HOME}/sprite-machines.json`: one
 * record per Fly Sprite this server provisioned as a linked machine — the
 * Sprite's name and API id, its Sprites organization, its public URL, the id
 * of the machine link it carries, the Sprite's environment id, its
 * `sprite-<8 hex>` label, and the project it was started for. `org` and
 * `spriteId` are the identifiers cost events use (D-12, PAN-5896).
 *
 * Kept apart from `fly-machines.json` (D-9): every Fly loop reads that file and
 * calls the Machines API by app and machine id, so mixing records would need a
 * filter in each loop. The structure copies `fly/machine-store.ts`: mode 0600,
 * temp file in the same directory then rename, an in-process write queue, and a
 * cross-process lock file (`sprite-machines.json.lock`) around each
 * read-modify-write, because the dashboard adds records while the deacon's sweep
 * removes them. A corrupt file makes every read throw naming the path (the spend
 * cap and the sweep must not act on an empty list that is not really empty), and
 * nothing rewrites it. A change that alters nothing writes nothing. Imports only
 * Node built-ins, `../../paths.js` and `../../vault/file-lock.js`, so the CLI can
 * load it without the dashboard runtime.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../../paths.js';
import { withFileLock } from '../../vault/file-lock.js';

export const SPRITE_MACHINES_FILENAME = 'sprite-machines.json';

export interface SpriteMachineRecord {
  /** `randomUUID()`. */
  id: string;
  /** `MachineLink.id`; null while provisioning. */
  linkId: string | null;
  environmentId: string | null;
  /** `overdeck-sprite-<8 hex>`. */
  spriteName: string;
  /** The Sprites API `id` (D-12). */
  spriteId: string;
  /** The Sprites organization slug (D-12). */
  org: string;
  /** `https://<name>-<org-id>.sprites.app`. */
  url: string;
  /** `sprite-<8 hex>`. */
  label: string;
  projectKey: string | null;
  createdAt: string;
}

export type SpriteMachinePatch = Partial<Omit<SpriteMachineRecord, 'id'>>;

interface SpriteMachinesFile {
  v: 1;
  machines: SpriteMachineRecord[];
}

let writeQueue: Promise<unknown> = Promise.resolve();

export function spriteMachinesPath(): string {
  return join(getOverdeckHome(), SPRITE_MACHINES_FILENAME);
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isNullableText = (value: unknown): boolean => value === null || isText(value);

function isRecord(value: unknown): value is SpriteMachineRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    isText(r.id) &&
    isNullableText(r.linkId) &&
    isNullableText(r.environmentId) &&
    isText(r.spriteName) &&
    isText(r.spriteId) &&
    isText(r.org) &&
    isText(r.url) &&
    isText(r.label) &&
    isNullableText(r.projectKey) &&
    typeof r.createdAt === 'string'
  );
}

function parseMachines(raw: string, path: string): SpriteMachineRecord[] {
  // A crash can leave a zero-byte file behind (PAN-2623); it holds no records.
  if (raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Sprite machine store ${path} is not valid JSON: ${(error as Error).message}`);
  }
  const file = parsed as Partial<SpriteMachinesFile> | null;
  if (typeof file !== 'object' || file === null || file.v !== 1 || !Array.isArray(file.machines) || !file.machines.every(isRecord)) {
    throw new Error(`Sprite machine store ${path} has an unexpected shape`);
  }
  return file.machines;
}

function readFailure(error: unknown, path: string): never {
  throw new Error(`Cannot read Sprite machine store ${path}: ${(error as Error).message}`);
}

/** Fresh read. Absent ⇒ empty; unreadable or corrupt ⇒ throws naming the path. */
async function readMachines(path: string): Promise<SpriteMachineRecord[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return readFailure(error, path);
  }
  return parseMachines(raw, path);
}

async function writeMachines(path: string, machines: SpriteMachineRecord[]): Promise<void> {
  const home = getOverdeckHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const temp = join(home, `${SPRITE_MACHINES_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  const body: SpriteMachinesFile = { v: 1, machines };
  try {
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/**
 * Serialize read-modify-write cycles within this process. `machines: null`
 * means nothing changed, so nothing is written. A corrupt file throws before
 * any write.
 */
function mutate<T>(change: (machines: SpriteMachineRecord[]) => { machines: SpriteMachineRecord[] | null; result: T }): Promise<T> {
  const run = writeQueue.then(async () => {
    const path = spriteMachinesPath();
    await mkdir(getOverdeckHome(), { recursive: true, mode: 0o700 });
    return withFileLock(`${path}.lock`, async () => {
      const { machines, result } = change(await readMachines(path));
      if (machines !== null) await writeMachines(path, machines);
      return result;
    });
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

/** Every record, freshly read. A corrupt or unreadable file throws naming the path. */
export async function listSpriteMachines(): Promise<SpriteMachineRecord[]> {
  return readMachines(spriteMachinesPath());
}

/**
 * The number of records; counts toward `remote.max_concurrent_agents` (FR-8).
 * Synchronous because `checkRemoteSpendCap` and its callers are synchronous.
 * It reads one small file and spawns nothing. A corrupt file throws, so the cap
 * fails closed.
 */
export function countSpriteMachines(): number {
  const path = spriteMachinesPath();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    return readFailure(error, path);
  }
  return parseMachines(raw, path).length;
}

/** The record carrying `linkId`. Never matches a provisional record (`linkId: null`). */
export async function getSpriteMachineByLinkId(linkId: string): Promise<SpriteMachineRecord | null> {
  if (!linkId) return null;
  return (await listSpriteMachines()).find((record) => record.linkId !== null && record.linkId === linkId) ?? null;
}

/** Write a record, replacing any record with the same `id`. */
export async function upsertSpriteMachine(record: SpriteMachineRecord): Promise<SpriteMachineRecord> {
  if (!isRecord(record)) throw new Error('upsertSpriteMachine: the record has an unexpected shape');
  const stored = { ...record };
  return mutate((machines) => ({
    machines: [...machines.filter((entry) => entry.id !== stored.id), stored],
    result: stored,
  }));
}

/** Merge `patch` into a record. Returns the updated record, or null when none has that id. */
export async function updateSpriteMachine(id: string, patch: SpriteMachinePatch): Promise<SpriteMachineRecord | null> {
  return mutate((machines) => {
    const index = machines.findIndex((record) => record.id === id);
    if (index === -1) return { machines: null, result: null };
    const updated: SpriteMachineRecord = { ...machines[index]!, ...patch, id };
    if (!isRecord(updated)) throw new Error('updateSpriteMachine: the patched record has an unexpected shape');
    const next = machines.slice();
    next[index] = updated;
    return { machines: next, result: updated };
  });
}

/** Delete a record by id. Returns the removed record, or null (and writes nothing) when none has that id. */
export async function removeSpriteMachine(id: string): Promise<SpriteMachineRecord | null> {
  return mutate((machines) => {
    const removed = machines.find((record) => record.id === id) ?? null;
    if (removed === null) return { machines: null, result: null };
    return { machines: machines.filter((record) => record.id !== id), result: removed };
  });
}

/** Test seam: no production caller; tests wait for queued writes to settle. */
export async function _settleSpriteMachineWritesForTests(): Promise<void> {
  await writeQueue;
}

/** Test seam: no production caller; tests drop the write queue between cases. */
export function _resetSpriteMachineStoreForTests(): void {
  writeQueue = Promise.resolve();
}
