/**
 * The local copy of all refs of the hosted vault (PAN-4297 D-7), encrypted as they arrived:
 *
 *     <root>/refs/<name>   the value of one ref
 *     <root>/state.json    { githubId, vaultId, seq }: whose refs these are and how new
 *
 * The state is written after the refs it describes, so a crash only makes the next pull repeat a part. A
 * mirror that is filled from zero grows in `refs.next` and is swapped in when it is complete, so that a
 * reader does not take a ref that has not arrived for one that does not exist. Writers hold `lock()`;
 * readers do not.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock } from '../file-lock.js';
import { readOrNull, writeAtomic } from './dir.js';
import { assertRefName, type VaultRef } from './types.js';

/** Longer than one request may take: the holder touches the lock before each. */
const LOCK_STALE_MS = 150_000;
const LOCK_MAX_ATTEMPTS = 20_000;

export interface MirrorState {
  /** Null when the sign-in did not learn it. */
  githubId: number | null;
  vaultId: string | null;
  seq: number;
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

  /** Null when there is no usable state: then the refs mean nothing. */
  async readState(): Promise<MirrorState | null> {
    const raw = await readOrNull(this.statePath);
    if (raw === null) return null;
    try {
      const { githubId, vaultId, seq } = JSON.parse(raw.toString('utf8')) as Partial<MirrorState>;
      const valid = (githubId === null || typeof githubId === 'number') && (vaultId === null || typeof vaultId === 'string') && Number.isSafeInteger(seq);
      return valid ? { githubId, vaultId, seq: seq! } : null;
    } catch {
      return null;
    }
  }

  async writeState(state: MirrorState): Promise<void> {
    await writeAtomic(this.statePath, Buffer.from(`${JSON.stringify(state)}\n`));
  }

  async readRef(name: string): Promise<VaultRef | null> {
    const value = await readOrNull(this.refPath('refs', name));
    return value === null ? null : { value, version: refVersion(value) };
  }

  async listRefs(prefix: string): Promise<Array<{ name: string; version: string }>> {
    const refs: Array<{ name: string; version: string }> = [];
    for (const kind of await this.entries('refs')) {
      for (const id of await this.entries(join('refs', kind))) {
        const name = `${kind}/${id}`;
        if (id.endsWith('.tmp') || !name.startsWith(prefix)) continue;
        const ref = await this.readRef(name);
        if (ref !== null) refs.push({ name, version: ref.version });
      }
    }
    return refs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async writeRefs(refs: readonly MirrorValue[]): Promise<void> {
    await this.writeInto('refs', refs);
  }

  /** Begins a mirror from zero; the present one stays readable. */
  async startNext(): Promise<void> {
    await rm(join(this.root, 'refs.next'), { recursive: true, force: true });
    await mkdir(join(this.root, 'refs.next'));
  }

  async writeNext(refs: readonly MirrorValue[]): Promise<void> {
    await this.writeInto('refs.next', refs);
  }

  /** Replaces the refs with the new ones. Without the state in between, so a crash leads to a new pull. */
  async finishNext(state: MirrorState): Promise<void> {
    await rm(this.statePath, { force: true });
    await rm(join(this.root, 'refs'), { recursive: true, force: true });
    await rename(join(this.root, 'refs.next'), join(this.root, 'refs'));
    await this.writeState(state);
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

  private async writeInto(folder: string, refs: readonly MirrorValue[]): Promise<void> {
    for (const { name, value } of refs) await writeAtomic(this.refPath(folder, name), value);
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
