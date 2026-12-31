/**
 * The local copy of all refs of the hosted vault (PAN-4297 D-7), encrypted as they arrived:
 *
 *     <root>/refs-<uuid>/<name>   the value of one ref
 *     <root>/state.json           { githubId, vaultId, seq, refs }: whose refs these are, how new, and their folder
 *
 * The state is written after the refs it describes, so a crash only makes the next pull repeat a part. A
 * mirror that is filled from zero grows in a folder of its own, and the one rename that replaces the state
 * switches to it (PAN-8215). A folder name is never used twice, so a reader that finds the same name before
 * and after its work has read one complete set. Writers hold `lock()`; readers do not.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock } from '../file-lock.js';
import { readOrNull, writeAtomic } from './dir.js';
import { HOSTED_HEADER_REF } from './hosted-wire.js';
import { assertRefName, type VaultRef } from './types.js';

/** Longer than one request may take: the holder touches the lock before each. */
const LOCK_STALE_MS = 150_000;
const LOCK_MAX_ATTEMPTS = 20_000;
/** Also what the folders of older versions begin with: `refs` and `refs.next`. */
const FOLDER_PREFIX = 'refs';
const FOLDER_PATTERN = /^refs-[0-9a-f-]{36}$/;

export interface MirrorState {
  /** Null when the sign-in did not learn it. */
  githubId: number | null;
  vaultId: string | null;
  seq: number;
  /** The name of the folder with the refs. */
  refs: string;
}

export interface MirrorValue {
  name: string;
  value: Uint8Array;
}

/** The version of a ref on the wire: the SHA-256 hex of its value. */
export function refVersion(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export class HostedMirror {
  constructor(private readonly root: string) {}

  async lock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true });
    return withFileLock(this.lockPath, fn, { staleMs: LOCK_STALE_MS, maxAttempts: LOCK_MAX_ATTEMPTS });
  }

  /** Called between the requests of a long pull, so that no other process takes the lock for abandoned. */
  async keepLock(): Promise<void> {
    const now = new Date();
    await utimes(this.lockPath, now, now).catch(() => undefined);
  }

  /**
   * Null when there is no usable state: then the refs mean nothing. Refs without a header are not usable
   * either, because setup writes the header first; `seq` 0 without one is a vault that nobody has set up.
   */
  async readState(): Promise<MirrorState | null> {
    const state = await this.parseState();
    if (state === null || state.seq === 0) return state;
    return (await readOrNull(this.refPath(state.refs, HOSTED_HEADER_REF))) === null ? null : state;
  }

  async writeState(state: MirrorState): Promise<void> {
    await writeAtomic(this.statePath, Buffer.from(`${JSON.stringify(state)}\n`));
  }

  async readRef(name: string): Promise<VaultRef | null> {
    assertRefName(name);
    let folder = await this.currentFolder();
    while (folder !== null) {
      const value = await readOrNull(this.refPath(folder, name));
      if (value !== null) return { value, version: refVersion(value) };
      // Missing, or its folder was replaced and deleted.
      const now = await this.currentFolder();
      if (now === folder) return null;
      folder = now;
    }
    return null;
  }

  async listRefs(prefix: string): Promise<Array<{ name: string; version: string }>> {
    let folder = await this.currentFolder();
    while (folder !== null) {
      const refs = await this.listFolder(folder, prefix);
      // A replacement can have deleted a part of the folder before it was read.
      const now = await this.currentFolder();
      if (now === folder) return refs;
      folder = now;
    }
    return [];
  }

  async writeRefs(folder: string, refs: readonly MirrorValue[]): Promise<void> {
    for (const { name, value } of refs) await writeAtomic(this.refPath(folder, name), value);
  }

  /** Makes the folder of a mirror from zero and returns its name; the present one stays readable. */
  async startNext(): Promise<string> {
    const folder = `${FOLDER_PREFIX}-${randomUUID()}`;
    await mkdir(join(this.root, folder));
    await this.deleteFoldersExcept(folder, await this.currentFolder());
    return folder;
  }

  /** Switches the readers to the folder that `state` names. */
  async finishNext(state: MirrorState): Promise<void> {
    await this.writeState(state);
    await this.deleteFoldersExcept(state.refs);
  }

  private get statePath(): string {
    return join(this.root, 'state.json');
  }

  private get lockPath(): string {
    return join(this.root, 'lock');
  }

  /** Checks the name, which can come from the server. */
  private refPath(folder: string, name: string): string {
    assertRefName(name);
    return join(this.root, folder, ...name.split('/'));
  }

  /** What the state file says, whether or not its refs are usable. */
  private async parseState(): Promise<MirrorState | null> {
    const raw = await readOrNull(this.statePath);
    if (raw === null) return null;
    try {
      const { githubId, vaultId, seq, refs } = JSON.parse(raw.toString('utf8')) as Partial<MirrorState>;
      const valid =
        (githubId === null || typeof githubId === 'number') &&
        (vaultId === null || typeof vaultId === 'string') &&
        Number.isSafeInteger(seq) &&
        typeof refs === 'string' &&
        FOLDER_PATTERN.test(refs);
      return valid ? { githubId, vaultId, seq: seq!, refs } : null;
    } catch {
      return null;
    }
  }

  /** For readers: read again at each use, because another process can switch at any time. */
  private async currentFolder(): Promise<string | null> {
    return (await this.parseState())?.refs ?? null;
  }

  /** An error is ignored: the refs that count are in place, and the next replacement tries again. */
  private async deleteFoldersExcept(...keep: Array<string | null>): Promise<void> {
    try {
      for (const entry of await readdir(this.root)) {
        if (entry.startsWith(FOLDER_PREFIX) && !keep.includes(entry)) await rm(join(this.root, entry), { recursive: true, force: true });
      }
    } catch {
      // See above.
    }
  }

  private async listFolder(folder: string, prefix: string): Promise<Array<{ name: string; version: string }>> {
    const refs: Array<{ name: string; version: string }> = [];
    for (const kind of await this.entries(folder)) {
      for (const id of await this.entries(join(folder, kind))) {
        const name = `${kind}/${id}`;
        if (id.endsWith('.tmp') || !name.startsWith(prefix)) continue;
        const value = await readOrNull(this.refPath(folder, name));
        if (value !== null) refs.push({ name, version: refVersion(value) });
      }
    }
    return refs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  private async entries(folder: string): Promise<string[]> {
    try {
      return await readdir(join(this.root, folder));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
