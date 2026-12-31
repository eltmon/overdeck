/**
 * PAN-5754 D-12: Claude Code's Linux sandbox needs `bwrap` (package `bubblewrap`) and `socat`.
 * `pan install` sets both up (PAN-6073): socat is Overdeck's own checksum-verified copy in
 * `~/.overdeck/bin/isolation/`, and bubblewrap comes from the package manager. An isolated Claude
 * Code launch without them is refused, and the refusal and `pan doctor` point at `pan install`.
 *
 * Claude Code runs outside the sandbox and finds both binaries on PATH. Directories an isolated
 * agent can write may be on PATH, so a launch never trusts PATH as it stands. The launcher drops
 * every PATH entry an agent could change (`pathFilterLines`), then puts directories holding only
 * the sandbox binaries at the front (`LaunchIsolation.pathPrepend`). Nothing is ever appended.
 * - socat: Overdeck's directory, once `resolveManagedSocat()` has verified the file against its pin.
 *   Where that copy is unavailable (no build for this CPU), a socat on PATH is used under the rule below.
 * - bwrap (and that fallback socat): the first one on PATH that passes `untrustedReason`. The launch
 *   links it into `<owner isolation dir>/sandbox-bin`, which must pass the same check.
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';

import { ensureSocatInstalled, resolveManagedSocat, type SocatDeps } from '../isolation-prereqs/socat.js';
import { hookNodeCandidates } from '../hook-node.js';
import { shellQuote } from '../shell-quote.js';

export const CLAUDE_SANDBOX_PREREQUISITES = ['bwrap', 'socat'] as const;
export type SandboxPrerequisite = (typeof CLAUDE_SANDBOX_PREREQUISITES)[number];

export const ISOLATION_ESCAPE_HATCH = 'or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated';
export const SANDBOX_PREREQUISITE_FIX = `Run pan install to set it up, ${ISOLATION_ESCAPE_HATCH}`;

export interface SandboxPrerequisiteDeps {
  platform?: NodeJS.Platform;
  /** The PATH searched for bwrap, and for socat when Overdeck's copy is unavailable. Defaults to `process.env.PATH`. */
  searchPath?: string;
  /** The Nodes to try for the write guard, in order. Defaults to `hookNodeCandidates()`. */
  hookNodes?: readonly string[];
  /** Seams for Overdeck's socat (home, pins, download). */
  socat?: SocatDeps;
}

export interface ClaudeSandboxBinaries {
  /** Overdeck's verified socat directory (its real path), when that copy is used. */
  managedSocatDir: string | null;
  /** Real paths of binaries taken from PATH; the launch links each into its `sandbox-bin`. */
  linked: Partial<Record<SandboxPrerequisite, string>>;
  missing: SandboxPrerequisite[];
  /** The real path of the Node that runs the write guard (PAN-8130), or why there is none. */
  guardNode: { path: string } | { refused: string };
  /** Why a binary that exists was not used, or why Overdeck's socat could not be installed. */
  notes: string[];
}

export function isUnder(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
}

/** `roots` by their real paths (a root that does not exist yet keeps its own spelling), so they compare with real paths. */
export async function realWritableRoots(roots: readonly string[]): Promise<string[]> {
  return [...new Set(await Promise.all(roots.map(async (root) => realpath(root).catch(() => root))))];
}

/**
 * Why an isolated agent, or another user, could change the file or directory at the real path
 * `real`, or null when neither can. It is refused when it lies in or under a root the agent can
 * write, or when it or any directory above it is owned by another user (not root, not this user),
 * world-writable, or writable by a group other than this user's primary group. A root-owned
 * directory with the sticky bit above it (such as `/tmp`) is allowed: nobody can rename what is
 * in it. Group-writable directories of this user's own primary group are allowed, so a checkout
 * under a 002 umask still works.
 */
export async function untrustedReason(real: string, writableRoots: readonly string[]): Promise<string | null> {
  if (isUnder(real, writableRoots)) return `${real} is in a directory an isolated agent can write`;
  const uid = process.getuid?.() ?? -1;
  const gid = process.getgid?.() ?? -1;
  for (let path = real; ; path = dirname(path)) {
    const info = await stat(path).catch(() => null);
    if (info === null) return `${path} cannot be read`;
    if (info.uid !== 0 && info.uid !== uid) return `${path} is owned by another user`;
    const othersWrite = (info.mode & 0o002) !== 0 || ((info.mode & 0o020) !== 0 && info.gid !== gid);
    const stickyRootDir = path !== real && info.isDirectory() && info.uid === 0 && (info.mode & 0o1000) !== 0;
    if (othersWrite && !stickyRootDir) return `${path} is writable by other users`;
    if (path === dirname(path)) return null;
  }
}

/**
 * The real path of the first `name` on `searchPath` that passes `untrustedReason`. Empty and
 * relative entries are skipped; refused candidates are described in `notes`.
 */
async function usableOnPath(name: string, searchPath: string, writableRoots: readonly string[], notes: string[]): Promise<string | null> {
  for (const dir of searchPath.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const real = await realpath(join(dir, name)).catch(() => null);
    if (real === null) continue;
    const file = await stat(real).catch(() => null);
    if (!file?.isFile() || (file.mode & 0o111) === 0) continue;
    const reason = await untrustedReason(real, writableRoots);
    if (reason === null) return real;
    notes.push(`${name} at ${join(dir, name)}: ${reason}`);
  }
  return null;
}

/**
 * Why an isolated agent could change the Node at the real path `real`, and so switch the guard off, or null.
 * Milder than `untrustedReason`: this Node also runs Overdeck itself, and good ones fail that rule. Homebrew
 * makes its folders writable by the group `admin`, and an unpacked nodejs.org archive can belong to another
 * uid. The agent is in neither place. On Windows the mode bits say nothing: every file looks writable there.
 */
async function guardNodeReason(real: string, writableRoots: readonly string[], platform: NodeJS.Platform): Promise<string | null> {
  if (isUnder(real, writableRoots)) return `${real} is in a directory an isolated agent can write`;
  if (platform === 'win32') return null;
  for (let path = real; ; path = dirname(path)) {
    const info = await stat(path).catch(() => null);
    if (info === null) return `${path} cannot be read`;
    const sticky = info.isDirectory() && (info.mode & 0o1000) !== 0;
    if ((info.mode & 0o002) !== 0 && !sticky) return `${path} is writable by every user`;
    if (path === dirname(path)) return null;
  }
}

/** The first Node that the agent cannot change. Real paths are used, so that no link on the way counts. */
async function findGuardNode(nodes: readonly string[], roots: readonly string[], platform: NodeJS.Platform): Promise<ClaudeSandboxBinaries['guardNode']> {
  const refused = new Set<string>();
  for (const node of nodes) {
    const real = await realpath(node).catch(() => null);
    if (real === null) continue;
    const reason = await guardNodeReason(real, roots, platform);
    if (reason === null) return { path: real };
    refused.add(reason);
  }
  return { refused: [...refused].join('; ') || 'Node.js was not found' };
}

/**
 * The sandbox binaries a launch would use. `install: true` (a launch) installs Overdeck's socat
 * first when it is missing or does not match its pin; `pan doctor` only looks. `writableRoots` are
 * the directories the agent can write (its policy's `allowWrite`).
 */
export async function findClaudeSandboxBinaries(
  options: { install: boolean; writableRoots: readonly string[] },
  deps: SandboxPrerequisiteDeps = {},
): Promise<ClaudeSandboxBinaries> {
  const roots = await realWritableRoots(options.writableRoots);
  const platform = deps.platform ?? process.platform;
  const guardNode = await findGuardNode(deps.hookNodes ?? hookNodeCandidates(), roots, platform);
  const result: ClaudeSandboxBinaries = { managedSocatDir: null, linked: {}, missing: [], notes: [], guardNode };
  if (platform !== 'linux') return result;
  const socatDeps: SocatDeps = { platform, ...deps.socat };
  const searchPath = deps.searchPath ?? process.env.PATH ?? '';

  let managed = await resolveManagedSocat(socatDeps);
  if (managed === null && options.install) {
    const outcome = await ensureSocatInstalled(socatDeps);
    managed = await resolveManagedSocat(socatDeps);
    if (managed === null) result.notes.push(outcome.message);
  }
  if (managed !== null) {
    // Verified bytes in a directory the agent could change are refused, not worked around.
    const real = await realpath(managed);
    const reason = await untrustedReason(real, roots);
    if (reason === null) result.managedSocatDir = dirname(real);
    else {
      result.missing.push('socat');
      result.notes.push(`Overdeck's socat: ${reason}`);
    }
  } else {
    const socat = await usableOnPath('socat', searchPath, roots, result.notes);
    if (socat === null) result.missing.push('socat');
    else result.linked.socat = socat;
  }

  const bwrap = await usableOnPath('bwrap', searchPath, roots, result.notes);
  if (bwrap === null) result.missing.unshift('bwrap');
  else result.linked.bwrap = bwrap;
  return result;
}

export type ClaudeSandboxFinder = typeof findClaudeSandboxBinaries;

const TEST_FINDER = Symbol.for('overdeck.agentIsolation.sandboxFinderForTests');

/**
 * Test seam: the finder an isolated launch uses. `tests/setup.ts` installs one that reports both
 * binaries present and prepends nothing (as the old PATH lookup assumed host tools in tests), so a
 * test that launches an agent neither downloads socat nor depends on the runner's packages. Tests of
 * the lookup itself pass `null`. A global, not an environment variable, so no child process inherits it.
 */
export function setSandboxFinderForTests(finder: ClaudeSandboxFinder | null): void {
  (globalThis as Record<symbol, unknown>)[TEST_FINDER] = finder ?? undefined;
}

/** The finder a launch uses: the test override, else `findClaudeSandboxBinaries`. */
export function sandboxFinder(): ClaudeSandboxFinder {
  return ((globalThis as Record<symbol, unknown>)[TEST_FINDER] as ClaudeSandboxFinder | undefined) ?? findClaudeSandboxBinaries;
}

/** The launch refusal: what is missing, why, `pan install`, and the escape hatch. */
export function claudeSandboxUnavailableMessage(binaries: ClaudeSandboxBinaries): string {
  const why = binaries.notes.length > 0 ? `; ${binaries.notes.join('; ')}` : '';
  return `agent isolation: Claude Code sandbox unavailable (missing: ${binaries.missing.join(', ')}${why}). ${SANDBOX_PREREQUISITE_FIX}`;
}

/**
 * Make `dir` hold exactly a link to each binary taken from PATH, and return the PATH entries to
 * prepend, in order: `dir` when it holds a link, then Overdeck's socat directory. `dir` must be a
 * real directory that passes `untrustedReason`, else this throws (the launch is refused). Anything
 * else in it is removed; a removal that fails throws. Each link is made under a fresh name and
 * renamed into place.
 */
export async function sandboxPathEntries(binaries: ClaudeSandboxBinaries, dir: string, writableRoots: readonly string[]): Promise<string[]> {
  const roots = await realWritableRoots(writableRoots);
  const prepend: string[] = [];
  const linked = CLAUDE_SANDBOX_PREREQUISITES.filter((name) => binaries.linked[name] !== undefined);
  if (linked.length > 0) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error(`agent isolation: ${dir} is not a directory; launch refused`);
    const real = await realpath(dir);
    const reason = await untrustedReason(real, roots);
    if (reason !== null) throw new Error(`agent isolation: sandbox binary directory refused (${reason}). ${SANDBOX_PREREQUISITE_FIX}`);
    for (const entry of await readdir(real)) {
      if (!(linked as string[]).includes(entry)) await rm(join(real, entry), { recursive: true });
    }
    for (const name of linked) {
      const temp = join(real, `.${name}.${randomBytes(6).toString('hex')}`);
      await symlink(binaries.linked[name]!, temp);
      await rename(temp, join(real, name)).catch(async (error: unknown) => {
        await unlink(temp).catch(() => undefined);
        throw error;
      });
    }
    prepend.push(real);
  }
  if (binaries.managedSocatDir) prepend.push(binaries.managedSocatDir);
  return prepend;
}

/**
 * The launcher lines that drop from PATH every entry an isolated agent could change: an empty or
 * relative entry, and one whose spelling or real path lies in or under a root in `realRoots` (real
 * paths). An entry that does not resolve is dropped too. Shell builtins only, each called through
 * `builtin`, so neither a command on the PATH being cleaned nor a function exported into the
 * launcher's environment runs in their place; the launcher runs this before anything else.
 */
export function pathFilterLines(realRoots: readonly string[]): string[] {
  const patterns = realRoots.map((root) => `${shellQuote(root.replace(/\/+$/, '') || '/')}/*`).join('|');
  const dropUnder = patterns ? `case "$PAN_ISO_D/" in ${patterns}) builtin continue ;; esac; case "$PAN_ISO_R/" in ${patterns}) builtin continue ;; esac;` : '';
  return [
    `PAN_ISO_PATH=; PAN_ISO_IFS=$IFS; IFS=:; builtin set -f; for PAN_ISO_D in $PATH; do case $PAN_ISO_D in /*) ;; *) builtin continue ;; esac; `
      + `PAN_ISO_R=$(builtin cd -P -- "$PAN_ISO_D" 2>/dev/null && builtin pwd -P) || builtin continue; ${dropUnder} `
      + `PAN_ISO_PATH=\${PAN_ISO_PATH:+$PAN_ISO_PATH:}$PAN_ISO_D; done; IFS=$PAN_ISO_IFS; builtin set +f; `
      + `builtin export PATH="$PAN_ISO_PATH"; builtin unset PAN_ISO_PATH PAN_ISO_IFS PAN_ISO_D PAN_ISO_R`,
  ];
}
