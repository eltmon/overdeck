/**
 * PAN-5754 D-12: Claude Code's Linux sandbox needs `bwrap` (package `bubblewrap`) and `socat`.
 * `pan install` sets both up (PAN-6073): socat is Overdeck's own checksum-verified copy in
 * `~/.overdeck/bin/isolation/`, and bubblewrap comes from the package manager. An isolated Claude
 * Code launch without them is refused, and the refusal and `pan doctor` point at `pan install`.
 *
 * Claude Code runs outside the sandbox and finds both binaries on PATH. Directories an isolated
 * agent can write may come early on PATH, so a launch never trusts PATH order as it stands: it uses
 * only binaries the agent cannot change, and puts a directory holding nothing but them at the front
 * of PATH (`LaunchIsolation.pathPrepend`). Nothing is ever appended.
 * - socat: Overdeck's directory, once `resolveManagedSocat()` has verified the file against its pin.
 *   Where that copy is unavailable (no build for this CPU), a socat on PATH is used under the rule below.
 * - bwrap (and that fallback socat): the first one on PATH whose real file is not in or under a
 *   directory the agent can write and is not writable by other users. The launch links it into
 *   `<owner isolation dir>/sandbox-bin`, which the sandbox cannot write either.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, realpath, rename, stat, symlink, unlink } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';

import { ensureSocatInstalled, resolveManagedSocat, type SocatDeps } from '../isolation-prereqs/socat.js';

export const CLAUDE_SANDBOX_PREREQUISITES = ['bwrap', 'socat'] as const;
export type SandboxPrerequisite = (typeof CLAUDE_SANDBOX_PREREQUISITES)[number];

export const ISOLATION_ESCAPE_HATCH = 'or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated';
export const SANDBOX_PREREQUISITE_FIX = `Run pan install to set it up, ${ISOLATION_ESCAPE_HATCH}`;

export interface SandboxPrerequisiteDeps {
  platform?: NodeJS.Platform;
  /** The PATH searched for bwrap, and for socat when Overdeck's copy is unavailable. Defaults to `process.env.PATH`. */
  searchPath?: string;
  /** Seams for Overdeck's socat (home, pins, download). */
  socat?: SocatDeps;
}

export interface ClaudeSandboxBinaries {
  /** Overdeck's verified socat directory, when that copy is used. */
  managedSocatDir: string | null;
  /** Real paths of binaries taken from PATH; the launch links each into its `sandbox-bin`. */
  linked: Partial<Record<SandboxPrerequisite, string>>;
  missing: SandboxPrerequisite[];
  /** Why a binary that exists was not used, or why Overdeck's socat could not be installed. */
  notes: string[];
}

function isUnder(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
}

/**
 * The real path of the first `name` on `searchPath` the agent cannot change: a regular executable
 * file whose real path is outside every root in `writableRoots`, and which neither it nor its
 * directory lets other users write. Candidates refused for those reasons are described in `notes`.
 */
async function usableOnPath(name: string, searchPath: string, writableRoots: readonly string[], notes: string[]): Promise<string | null> {
  for (const dir of searchPath.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const real = await realpath(join(dir, name)).catch(() => null);
    if (real === null) continue;
    const file = await stat(real).catch(() => null);
    if (!file?.isFile() || (file.mode & 0o111) === 0) continue;
    const parent = await stat(dirname(real)).catch(() => null);
    if ((file.mode & 0o022) !== 0 || parent === null || (parent.mode & 0o022) !== 0) {
      notes.push(`${name} at ${real} is writable by other users`);
    } else if (isUnder(real, writableRoots)) {
      notes.push(`${name} at ${real} is in a directory an isolated agent can write`);
    } else {
      return real;
    }
  }
  return null;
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
  const result: ClaudeSandboxBinaries = { managedSocatDir: null, linked: {}, missing: [], notes: [] };
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return result;
  const socatDeps: SocatDeps = { platform, ...deps.socat };
  const searchPath = deps.searchPath ?? process.env.PATH ?? '';
  const roots = await Promise.all(options.writableRoots.map(async (root) => realpath(root).catch(() => root)));

  let managed = await resolveManagedSocat(socatDeps);
  if (managed === null && options.install) {
    const outcome = await ensureSocatInstalled(socatDeps);
    managed = await resolveManagedSocat(socatDeps);
    if (managed === null) result.notes.push(outcome.message);
  }
  if (managed !== null) result.managedSocatDir = dirname(managed);
  else {
    const socat = await usableOnPath('socat', searchPath, roots, result.notes);
    if (socat === null) result.missing.push('socat');
    else result.linked.socat = socat;
  }

  const bwrap = await usableOnPath('bwrap', searchPath, roots, result.notes);
  if (bwrap === null) result.missing.unshift('bwrap');
  else result.linked.bwrap = bwrap;
  return result;
}

/** The launch refusal: what is missing, why, `pan install`, and the escape hatch. */
export function claudeSandboxUnavailableMessage(binaries: ClaudeSandboxBinaries): string {
  const why = binaries.notes.length > 0 ? `; ${binaries.notes.join('; ')}` : '';
  return `agent isolation: Claude Code sandbox unavailable (missing: ${binaries.missing.join(', ')}${why}). ${SANDBOX_PREREQUISITE_FIX}`;
}

/**
 * Link each binary taken from PATH into `dir` (removing a link this launch no longer uses) and
 * return the PATH entries to prepend, in order: `dir` when it holds a link, then Overdeck's socat
 * directory. Each link is made under a fresh name and renamed into place.
 */
export async function sandboxPathEntries(binaries: ClaudeSandboxBinaries, dir: string): Promise<string[]> {
  const linked = CLAUDE_SANDBOX_PREREQUISITES.filter((name) => binaries.linked[name] !== undefined);
  if (linked.length > 0) await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of CLAUDE_SANDBOX_PREREQUISITES) {
    const target = binaries.linked[name];
    if (target === undefined) {
      await unlink(join(dir, name)).catch(() => undefined);
      continue;
    }
    const temp = join(dir, `.${name}.${randomBytes(6).toString('hex')}`);
    await symlink(target, temp);
    await rename(temp, join(dir, name)).catch(async (error: unknown) => {
      await unlink(temp).catch(() => undefined);
      throw error;
    });
  }
  return [...(linked.length > 0 ? [dir] : []), ...(binaries.managedSocatDir ? [binaries.managedSocatDir] : [])];
}
