/**
 * PAN-7858: a file outside of the home folder and the projects, opened because a person allowed it.
 *
 * A yes is for one file, by its real path and its identity on the disk, and lives in this module
 * until the server restarts. An allowed folder is a row of `outside_folders`. Only the routes of a
 * person's click (`routes/explorer-outside.ts`) call the two allow functions.
 *
 * `openOutsideFile` is the only way to such a file. It checks the permission at every read and
 * returns the handle it checked, so the file cannot be exchanged between the check and the read. A
 * file that can hold a key, a password or a sign-in is never opened (`src/lib/access-files.ts`).
 */
import { constants } from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { outsideRootId, parseOutsideRootId, type OutsideFileState } from '@overdeck/contracts';

import { isAccessFile } from '../../../lib/access-files.js';
import { addOutsideFolder, listOutsideFolders } from '../../../lib/overdeck/outside-folders.js';
import { OVERDECK_HOME } from '../../../lib/paths.js';
import { isInsidePath, resolveHomeRoot, resolveWriteRoots } from './file-roots.js';

/** What this service knows; the route adds whether the caller is a person. */
export type OutsideFile = Omit<OutsideFileState, 'mayAllow'>;
/** `ok: false`: the file, its folder or its state is not what the page showed. */
export type AllowResult = { ok: boolean; state: OutsideFile };

export class OutsideFileError extends Error {
  constructor(readonly reason: 'not-allowed' | 'missing' | 'not-a-file', message: string) {
    super(message);
    this.name = 'OutsideFileError';
  }
}

/** The yeses: real path to the identity of the file that was allowed there. */
const allowedOnce = new Map<string, string>();

/** A write in place keeps it; a file that replaces another by a rename has a new one. */
function identityOf(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

const realOrNull = (path: string): Promise<string | null> => realpath(path).catch(() => null);

/** The homes whose keys and sign-ins `isAccessFile` protects, as they are named and as they really are. */
export async function overdeckHomes(): Promise<readonly string[]> {
  const homes = [OVERDECK_HOME, join(homedir(), '.overdeck')];
  const real = await Promise.all(homes.map(realOrNull));
  return [...homes, ...real.filter((home) => home !== null)];
}

async function isProtected(realPath: string): Promise<boolean> {
  return isAccessFile(realPath, { overdeckHomes: await overdeckHomes() });
}

function inAllowedFolder(realPath: string): boolean {
  return listOutsideFolders().some((folder) => isInsidePath(folder.path, realPath));
}

async function placeOf(realPath: string): Promise<OutsideFile['place']> {
  if ((await resolveWriteRoots()).some((root) => isInsidePath(root, realPath))) return 'project';
  const home = await resolveHomeRoot();
  return home !== null && isInsidePath(home, realPath) ? 'home' : 'outside';
}

/** The folder a person can allow for an outside file: its real parent folder, never a whole disk or one that holds the home folder. */
async function folderChoice(realPath: string): Promise<Pick<OutsideFile, 'folder' | 'noFolder'>> {
  const path = dirname(realPath);
  const parent = dirname(path);
  if (parent === path) return { noFolder: 'disk' };
  const homes = await Promise.all([resolveHomeRoot(), realOrNull(OVERDECK_HOME)]);
  if (homes.some((home) => home !== null && isInsidePath(path, home))) return { noFolder: 'holds-home' };
  // A mount point is on another device than the folder that holds it.
  if ((await stat(path)).dev !== (await stat(parent)).dev) return { noFolder: 'disk' };
  return { folder: { path, name: basename(path) } };
}

/** The absolute path that `name` of an `outside:` root stands for, or null when it is not one file name in a folder. */
export function outsidePath(rootId: string, name: string): string | null {
  const folder = parseOutsideRootId(rootId);
  if (folder === null || !isAbsolute(folder)) return null;
  if (name === '' || name === '.' || name === '..' || /[/\\\0]/.test(name)) return null;
  return join(folder, name);
}

export async function describeOutsideFile(path: string): Promise<OutsideFile> {
  const at = (real: string) => ({ path: real, rootId: outsideRootId(dirname(real)), name: basename(real) });
  const missing: OutsideFile = { state: 'missing', place: 'outside', ...at(path) };
  const realPath = isAbsolute(path) ? await realOrNull(path) : null;
  if (realPath === null) return missing;
  const stats = await stat(realPath, { bigint: true }).catch(() => null);
  if (stats === null) return missing;

  const found = { place: await placeOf(realPath), ...at(realPath) };
  if (!stats.isFile()) return { state: 'not-a-file', ...found };
  if (await isProtected(realPath)) return { state: 'protected', ...found };

  const identity = identityOf(stats);
  const yes = allowedOnce.get(realPath);
  const allowed = yes === identity || inAllowedFolder(realPath);
  return {
    state: allowed ? 'allowed' : 'ask',
    ...found,
    identity,
    ...(found.place === 'outside' ? await folderChoice(realPath) : {}),
    ...(yes !== undefined && !allowed ? { replaced: true } : {}),
  };
}

const canAllow = (state: OutsideFile, path: string): boolean =>
  (state.state === 'ask' || state.state === 'allowed') && state.path === path;

/** The yes for one file: `path` and `identity` are what the page showed. */
export async function allowFileOnce(path: string, identity: string): Promise<AllowResult> {
  const state = await describeOutsideFile(path);
  if (!canAllow(state, path) || state.identity !== identity) return { ok: false, state };
  allowedOnce.set(path, identity);
  return { ok: true, state: await describeOutsideFile(path) };
}

/** Allows `folder` and all below it; `path` and `folder` are what the page showed. */
export async function allowFolder(path: string, folder: string): Promise<AllowResult> {
  const state = await describeOutsideFile(path);
  if (!canAllow(state, path) || state.folder?.path !== folder) return { ok: false, state };
  addOutsideFolder(folder, Date.now());
  return { ok: true, state: await describeOutsideFile(path) };
}

/** Opens a file that a person allowed. The caller closes the handle. */
export async function openOutsideFile(path: string): Promise<{ handle: FileHandle; realPath: string; stats: Stats }> {
  const refused = () => new OutsideFileError('not-allowed', 'The file is outside of your projects, and nobody allowed it');
  const missing = () => new OutsideFileError('missing', 'File not found');

  const realPath = isAbsolute(path) ? await realOrNull(path) : null;
  if (realPath === null) throw missing();
  if (await isProtected(realPath)) throw refused();
  const yes = allowedOnce.get(realPath);
  const byFolder = inAllowedFolder(realPath);
  if (yes === undefined && !byFolder) throw refused();

  // O_NOFOLLOW: the real path has no link at its end. O_NONBLOCK: a FIFO must not hang the open.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(realPath, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw missing();
    if (error.code === 'ELOOP') throw refused();
    throw error;
  });
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new OutsideFileError('not-a-file', 'The path is not a regular file');
    const identity = identityOf(opened);
    if (yes !== identity) {
      if (!byFolder) throw refused();
      // A folder above the file can have been swapped for a link since the first look.
      const again = await realOrNull(realPath);
      const there = again === realPath ? await stat(realPath, { bigint: true }).catch(() => null) : null;
      if (there === null || identityOf(there) !== identity) throw refused();
    }
    return { handle, realPath, stats: await handle.stat() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
