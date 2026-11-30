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
 * Every step uses `lstat` and never follows a symlink, touches only entries the
 * current user owns, removes only group and other bits (the owner keeps its
 * own, including execute), and tolerates entries that vanish or refuse.
 */
import { chmod, lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const GROUP_OTHER_BITS = 0o077;
const LAUNCHER_FILE = /launcher\.sh$/;
const STATE_DIRS = ['agents', 'conversations'] as const;

export interface HomePermissionsResult {
  /** Paths whose mode this run changed. */
  tightened: string[];
}

/** Remove group and other bits from one entry the current user owns; true when its mode changed. */
async function tighten(path: string, expect: 'dir' | 'file'): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (expect === 'dir' ? !stat.isDirectory() : !stat.isFile()) return false;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
    if ((stat.mode & GROUP_OTHER_BITS) === 0) return false;
    await chmod(path, stat.mode & 0o7700 & ~GROUP_OTHER_BITS);
    return true;
  } catch {
    return false; // vanished, refused or unreadable: never abort the caller
  }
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
  const root = resolve(home);
  if (root === '/' || root === resolve(homedir())) return false;
  return tighten(root, 'dir');
}

/**
 * Make `home` owner-only, with `agents/`, `conversations/` and every
 * `<state dir>/<name>/*launcher.sh` under them. Refuses `/` and the user's own
 * home directory, so a misconfigured OVERDECK_HOME never tightens either.
 */
export async function tightenOverdeckHome(home: string): Promise<HomePermissionsResult> {
  const root = resolve(home);
  if (root === '/' || root === resolve(homedir())) return { tightened: [] };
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
