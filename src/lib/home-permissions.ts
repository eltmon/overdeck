/**
 * Owner-only permissions for the Overdeck home (PAN-5743, the PAN-5720 follow-up).
 *
 * The control is the home directory itself: at `0700` no other local user can
 * reach anything under it, whatever the inner modes are, and files created
 * later with the default umask stay unreachable. The sweep also tightens the
 * two directories that hold agent and conversation state, and the launcher
 * scripts written before PAN-5720 made new ones owner-only.
 *
 * It deliberately does not walk the whole home: it holds millions of entries,
 * Traefik's bind-mounted config lives under it, and package-manager trees under
 * `tmp/` hardlink files whose modes belong to caches outside the home.
 *
 * The configured home is resolved with `realpath` first, so a home moved to
 * another disk and linked back is still tightened. Below it, nothing follows a
 * symlink: each entry is opened with `O_NOFOLLOW` and changed through its
 * handle. Only entries the current user owns change, a launcher with more than
 * one hard link is skipped, only group and other bits go (the owner keeps its
 * own, including execute), and entries that vanish or refuse are tolerated.
 */
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const GROUP_OTHER_BITS = 0o077;
const LAUNCHER_FILE = /launcher\.sh$/;
const STATE_DIRS = ['agents', 'conversations'] as const;

export interface HomePermissionsResult {
  /** Paths whose mode this run changed. */
  tightened: string[];
}

/** `O_NOFOLLOW` where the platform has it (0 elsewhere, where lstat is the guard). */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * Remove group and other bits from one entry the current user owns; true when its mode changed.
 * The entry is opened with O_NOFOLLOW and changed through its handle, so a symlink swapped in
 * between the check and the change is never followed. A file with more than one hard link is
 * skipped: its mode belongs to every name it has, some outside the home.
 */
async function tighten(path: string, expect: 'dir' | 'file'): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    if ((await lstat(path)).isSymbolicLink()) return false;
    // O_NONBLOCK: a FIFO named like a launcher must never stall the sync on open.
    handle = await open(path, constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (expect === 'dir' ? !stat.isDirectory() : !stat.isFile()) return false;
    if (expect === 'file' && stat.nlink !== 1) return false;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
    if ((stat.mode & GROUP_OTHER_BITS) === 0) return false;
    await handle.chmod(stat.mode & 0o7700 & ~GROUP_OTHER_BITS);
    return true;
  } catch {
    return false; // vanished, refused or unreadable: never abort the caller
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The home to tighten, symlinks resolved: a home moved to another disk and linked back is still
 * the home. Null when it is missing, or when it is `/` or the user's own home directory.
 */
async function resolveHome(home: string): Promise<string | null> {
  let root: string;
  try {
    root = await realpath(resolve(home));
  } catch {
    return null;
  }
  const userHome = await realpath(homedir()).catch(() => resolve(homedir()));
  return root === '/' || root === userHome ? null : root;
}

/** The entries of a real directory; a symlink to a directory is never entered. */
async function childNames(dir: string): Promise<string[]> {
  try {
    if (!(await lstat(dir)).isDirectory()) return [];
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** Make only the home directory owner-only: the boot path, where a full sweep would cost time. */
export async function tightenOverdeckHomeDirectory(home: string): Promise<boolean> {
  const root = await resolveHome(home);
  return root === null ? false : tighten(root, 'dir');
}

/**
 * Make `home` owner-only, with `agents/`, `conversations/` and every
 * `<state dir>/<name>/*launcher.sh` under them. Refuses `/` and the user's own
 * home directory, so a misconfigured OVERDECK_HOME never tightens either.
 */
export async function tightenOverdeckHome(home: string): Promise<HomePermissionsResult> {
  const root = await resolveHome(home);
  if (root === null) return { tightened: [] };
  const tightened: string[] = [];
  const note = (changed: boolean, path: string) => { if (changed) tightened.push(path); };

  note(await tighten(root, 'dir'), root);
  for (const name of STATE_DIRS) {
    const dir = join(root, name);
    note(await tighten(dir, 'dir'), dir);
    for (const entry of await childNames(dir)) {
      const entryDir = join(dir, entry);
      for (const file of await childNames(entryDir)) {
        if (!LAUNCHER_FILE.test(file)) continue;
        const launcher = join(entryDir, file);
        note(await tighten(launcher, 'file'), launcher);
      }
    }
  }
  return { tightened };
}
