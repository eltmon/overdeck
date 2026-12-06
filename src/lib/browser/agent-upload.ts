/**
 * The files of an agent upload (PAN-6042 D-10, PAN-6231). `browser_act upload` reads files as the
 * dashboard user, outside the agent's sandbox, so every file must lie inside the caller's upload
 * roots. Each path is opened once, the location of the open handle is checked against the roots,
 * and the bytes are read from that same handle. The page receives bytes, never a path, so no path
 * is resolved again after the check.
 */
import { constants } from 'node:fs';
import { open, readlink, realpath as fsRealpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import type { BrowserCaller } from './agent-caller.js';
import { insideUploadRoots } from './agent-caller.js';
import { BrowserAgentError } from './agent-refs.js';
import type { BrowserUploadFile } from './file-chooser.js';

/** One upload's size limit, all files together: Playwright refuses 50 MiB or more of file bytes in one call. */
export const AGENT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

// O_NONBLOCK makes opening a FIFO return at once; a FIFO is then refused as not a regular file.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;

export interface ReadUploadFilesOptions {
  readonly realpath?: ((path: string) => Promise<string>) | undefined;
  /** Whether `/proc/self/fd` names the file behind a handle. Linux only; tests turn it off. */
  readonly procFd?: boolean | undefined;
}

const notFound = (requested: string) => new BrowserAgentError('bad_request', `Upload file not found: ${requested}`);

const denied = (requested: string) =>
  new BrowserAgentError(
    'browser_upload_path_denied',
    `You can upload only files inside your workspace or ~/.overdeck/tmp; ${requested} is outside them.`,
  );

/** Where the file behind an open handle is; null when that cannot be established. */
async function handleLocation(
  handle: FileHandle,
  requested: string,
  realpath: (path: string) => Promise<string>,
  procFd: boolean,
): Promise<string | null> {
  if (procFd) {
    // The kernel's own name for the open file, so no path is resolved again.
    const location = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
    return location !== null && path.isAbsolute(location) ? location : null;
  }
  // Without /proc: resolve the path again and accept it only when it names the file already open.
  try {
    const location = await realpath(requested);
    const [opened, named] = await Promise.all([handle.stat({ bigint: true }), stat(location, { bigint: true })]);
    return opened.dev === named.dev && opened.ino === named.ino ? location : null;
  } catch {
    return null;
  }
}

/** At most `size` bytes from the start of the handle's file. */
async function readBytes(handle: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(buffer, filled, size - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/**
 * Reads the files of one upload. Refuses a path that is missing (`bad_request`), outside the
 * caller's roots (`browser_upload_path_denied`), not a regular file, or over the size limit.
 */
export async function readUploadFiles(
  caller: BrowserCaller,
  paths: readonly string[],
  options: ReadUploadFilesOptions = {},
): Promise<BrowserUploadFile[]> {
  const realpath = options.realpath ?? ((target: string) => fsRealpath(target));
  const procFd = options.procFd ?? process.platform === 'linux';
  const roots = caller.kind === 'operator' ? [] : await Promise.all(caller.uploadRoots.map((root) => realpath(root).catch(() => root)));
  const files: BrowserUploadFile[] = [];
  let totalBytes = 0;
  for (const requested of paths) {
    // An early refusal, so that a path outside the roots is normally never opened. The check of
    // the open handle below is the one that decides.
    const named = await realpath(requested).catch(() => null);
    if (named === null) throw notFound(requested);
    if (!insideUploadRoots(caller, named, roots)) throw denied(requested);
    const handle = await open(requested, OPEN_FLAGS).catch(() => null);
    if (handle === null) throw notFound(requested);
    try {
      const location = await handleLocation(handle, requested, realpath, procFd);
      if (location === null || !insideUploadRoots(caller, location, roots)) throw denied(requested);
      const stats = await handle.stat();
      // No link is left: the file was removed after it was opened.
      if (stats.nlink === 0) throw notFound(requested);
      if (!stats.isFile()) throw new BrowserAgentError('bad_request', `Upload path is not a file: ${requested}`);
      totalBytes += stats.size;
      if (totalBytes >= AGENT_UPLOAD_MAX_BYTES) {
        throw new BrowserAgentError('bad_request', `One upload takes less than 50 MiB of files; ${requested} goes over that.`);
      }
      // An empty type lets Playwright pick it from the file name.
      files.push({ name: path.basename(location), mimeType: '', buffer: await readBytes(handle, stats.size) });
    } finally {
      await handle.close();
    }
  }
  return files;
}
