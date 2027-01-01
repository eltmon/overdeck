/**
 * PAN-8199 WI-3: the files of an import, from a folder or an archive that a person named. See docs/managed-bots/library.md.
 *
 * It only reads. A link, a path that leaves the folder, something too big or a program that an archive brings as a hook ends the import.
 * In a folder, hooks are not read, and neither are the places where a tool keeps chats, logs and logins: they are only named.
 */
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

import { MANAGED_BOT_PORTABLE_FILE } from '@overdeck/contracts';

import { readZipDirectory, readZipEntry, ZipFormatError } from '../../../../lib/color-themes/zip-reader.js';
import { expandHome } from '../../../../lib/projects/path-containment.js';

/** Why a source cannot be imported. The message never holds what stands in a file. */
export class ManagedBotImportRefusal extends Error {
  constructor(readonly code: 'not-found' | 'unsafe' | 'too-large' | 'not-readable', message: string) {
    super(message);
    this.name = 'ManagedBotImportRefusal';
  }
}

export interface ManagedBotImportFiles {
  /** With `/` between the parts. One that ends in `/` is a folder that was not entered. */
  readonly paths: readonly string[];
  /** The text of a file of `paths`. */
  read(path: string): Promise<string>;
}

const ENTRIES_MAX = 3_000;
const DEPTH_MAX = 6;
const FILE_MAX_BYTES = 256_000;
const TEXT_MAX_BYTES = 1_000_000;
const ARCHIVE_MAX_BYTES = 20_000_000;
const UNPACKED_MAX_BYTES = 100_000_000;
/** Chats, logs, logins, programs and what other tools keep beside a bot. */
const NOT_ENTERED = new Set(['sessions', 'logs', 'log', 'cache', 'credentials', 'mcp-tokens', 'media', 'output', 'runs', 'node_modules', 'hooks', 'browser', 'sandbox', 'sandboxes', 'state', 'backups']);
const LINK = 0o120000;
const KIND = 0o170000;
const PLAIN = new Set([0, 0o100000, 0o040000]);
/** Text that no tool runs. */
const TEXT_FILE = /\.(?:md|txt|json|ya?ml|toml)$/i;

const isHook = (path: string): boolean => path.split('/').slice(0, -1).includes('hooks') && !TEXT_FILE.test(path);
const tooLarge = (what: string): ManagedBotImportRefusal => new ManagedBotImportRefusal('too-large', what);

/** Counts what one import reads, and refuses what is no text. */
function reader(bytesOf: (path: string) => Promise<Buffer>): (path: string) => Promise<string> {
  let left = TEXT_MAX_BYTES;
  return async (path) => {
    const bytes = await bytesOf(path);
    left -= bytes.length;
    if (left < 0) throw tooLarge(`The texts are longer than ${TEXT_MAX_BYTES / 1_000_000} MB together.`);
    if (bytes.includes(0)) throw new ManagedBotImportRefusal('not-readable', `${path} is not a text.`);
    return bytes.toString('utf8');
  };
}

async function folder(root: string): Promise<ManagedBotImportFiles> {
  const canonical = await realpath(root);
  const paths: string[] = [];
  const links = new Set<string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(join(canonical, dir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (paths.length >= ENTRIES_MAX) throw tooLarge(`The folder has more than ${ENTRIES_MAX} files. Choose the folder of one bot.`);
      if (entry.isSymbolicLink()) links.add(path);
      if (!entry.isDirectory()) paths.push(path);
      else if (depth >= DEPTH_MAX || entry.name.startsWith('.') || NOT_ENTERED.has(entry.name.toLowerCase())) paths.push(`${path}/`);
      else await walk(path, depth + 1);
    }
  };
  await walk('', 1);
  return {
    paths,
    read: reader(async (path) => {
      if (links.has(path)) throw new ManagedBotImportRefusal('unsafe', `${path} is a link to another place. Put the file itself there.`);
      const full = join(canonical, ...path.split('/'));
      const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        // A folder on the way could have become a link since the folder was listed.
        if (relative(canonical, await realpath(full)).split(sep).join('/') !== path) throw new ManagedBotImportRefusal('unsafe', `${path} leads out of the folder.`);
        const stats = await handle.stat();
        if (!stats.isFile()) throw new ManagedBotImportRefusal('not-readable', `${path} is not a file.`);
        if (stats.size > FILE_MAX_BYTES) throw tooLarge(`${path} is larger than ${FILE_MAX_BYTES / 1_000} kB.`);
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    }),
  };
}

async function archive(path: string): Promise<ManagedBotImportFiles> {
  const bytes = await readBounded(path, ARCHIVE_MAX_BYTES);
  // Every name is checked before the first byte is unpacked: no absolute path, no `..`, no second file with the same name.
  const entries = readZipDirectory(bytes);
  if (entries.size > ENTRIES_MAX) throw tooLarge(`The archive has more than ${ENTRIES_MAX} files.`);
  let unpacked = 0;
  for (const { name, mode, uncompressedSize } of entries.values()) {
    if ((mode & KIND) === LINK) throw new ManagedBotImportRefusal('unsafe', `The archive has a link in it: ${name}.`);
    if (!PLAIN.has(mode & KIND)) throw new ManagedBotImportRefusal('unsafe', `${name} in the archive is not a plain file.`);
    if (isHook(name)) throw new ManagedBotImportRefusal('unsafe', `The archive brings a program that another tool would run by itself: ${name}. Take the hooks out and try again.`);
    unpacked += uncompressedSize;
  }
  if (unpacked > UNPACKED_MAX_BYTES) throw tooLarge(`The archive is larger than ${UNPACKED_MAX_BYTES / 1_000_000} MB when it is unpacked.`);
  const names = [...entries.keys()].sort();
  const top = names[0]?.split('/')[0];
  // Packing a folder often puts all of it below its name.
  const prefix = top !== undefined && names.every((name) => name.startsWith(`${top}/`)) ? `${top}/` : '';
  return { paths: names.map((name) => name.slice(prefix.length)), read: reader((name) => readZipEntry(bytes, entries.get(prefix + name)!, FILE_MAX_BYTES)) };
}

async function readBounded(path: string, max: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new ManagedBotImportRefusal('not-readable', 'This is not a file.');
    if (stats.size > max) throw tooLarge(`The file is larger than ${max / 1_000_000} MB.`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** One text, as if it were the only file of a folder. */
export const managedBotImportText = (text: string): ManagedBotImportFiles => ({ paths: [MANAGED_BOT_PORTABLE_FILE], read: reader(async () => Buffer.from(text)) });

/** A folder, a `.zip` or the `.json` of an export. Throws `ManagedBotImportRefusal`. */
export async function openManagedBotImport(named: string): Promise<{ readonly path: string; readonly files: ManagedBotImportFiles }> {
  const path = expandHome(named.trim());
  if (!isAbsolute(path) || path.includes('\0')) throw new ManagedBotImportRefusal('not-found', 'Write the whole path of the folder or file, such as ~/bots/helper.');
  return guarded(async () => {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) throw new ManagedBotImportRefusal('unsafe', `${basename(path)} is a link. Write the path that it leads to.`);
    if (stats.isDirectory()) return { path: await realpath(path), files: await folder(path) };
    if (/\.zip$/i.test(path)) return { path: await realpath(path), files: await archive(path) };
    if (/\.json$/i.test(path)) return { path: await realpath(path), files: managedBotImportText((await readBounded(path, TEXT_MAX_BYTES)).toString('utf8')) };
    throw new ManagedBotImportRefusal('not-readable', 'Choose a folder, a .zip archive or the .json file of an export.');
  });
}

/** Says in plain words why something could not be read. */
export async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ManagedBotImportRefusal) throw error;
    if (error instanceof ZipFormatError) throw new ManagedBotImportRefusal(/limit/.test(error.message) ? 'too-large' : 'unsafe', `The archive cannot be used: ${error.message}.`);
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new ManagedBotImportRefusal('not-found', 'There is nothing at this path on the computer that Overdeck runs on.');
    if (code === 'ELOOP') throw new ManagedBotImportRefusal('unsafe', 'The file is a link to another place.');
    if (code === 'EACCES' || code === 'EPERM') throw new ManagedBotImportRefusal('not-readable', 'Overdeck may not read this path.');
    throw error;
  }
}
