/**
 * Reads a file that must lie inside given folders (PAN-8250). An agent names the path and the dashboard reads it with
 * the user's rights, so the location of the open handle decides, and the bytes come from that same handle: a link that
 * leads out, or a file that is exchanged after the check, brings nothing. The browser upload (`browser/agent-upload.ts`)
 * uses the same two steps with its own errors.
 */
import { constants } from 'node:fs';
import { open, readlink, realpath as fsRealpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

// O_NONBLOCK makes opening a FIFO return at once; a FIFO is then refused as not a regular file.
export const OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;

/** Where the file behind an open handle is; null when that cannot be established. */
export async function handleLocation(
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
export async function readBytes(handle: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(buffer, filled, size - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

export type ReadInside =
  | { readonly ok: true; readonly location: string; readonly bytes: Buffer }
  | { readonly ok: false; readonly why: 'missing' | 'outside' | 'too_big' };

export interface ReadInsideOptions {
  readonly realpath?: ((path: string) => Promise<string>) | undefined;
  /** Whether `/proc/self/fd` names the file behind a handle. Linux only; tests turn it off. */
  readonly procFd?: boolean | undefined;
}

/** Whether `location` is one of the folders or below one. */
function isInsideAny(roots: readonly string[], location: string): boolean {
  return roots.some((root) => {
    const relative = path.relative(root, location);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

/**
 * The bytes of `requested` (an absolute path) and where the file really is. A folder, a device and a file that was
 * removed are `missing`.
 */
export async function readFileInside(requested: string, roots: readonly string[], maxBytes: number, options: ReadInsideOptions = {}): Promise<ReadInside> {
  const realpath = options.realpath ?? ((target: string) => fsRealpath(target));
  const procFd = options.procFd ?? process.platform === 'linux';
  const folders = await Promise.all(roots.map((root) => realpath(root).catch(() => root)));
  // An early refusal, so that a path outside is normally never opened. The check of the open handle decides.
  const named = await realpath(requested).catch(() => null);
  if (named === null) return { ok: false, why: 'missing' };
  if (!isInsideAny(folders, named)) return { ok: false, why: 'outside' };
  const handle = await open(requested, OPEN_FLAGS).catch(() => null);
  if (handle === null) return { ok: false, why: 'missing' };
  try {
    const location = await handleLocation(handle, requested, realpath, procFd);
    if (location === null || !isInsideAny(folders, location)) return { ok: false, why: 'outside' };
    const stats = await handle.stat();
    if (stats.nlink === 0 || !stats.isFile()) return { ok: false, why: 'missing' };
    if (stats.size > maxBytes) return { ok: false, why: 'too_big' };
    return { ok: true, location, bytes: await readBytes(handle, stats.size) };
  } finally {
    await handle.close();
  }
}
