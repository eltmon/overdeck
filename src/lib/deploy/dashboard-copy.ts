/**
 * Dashboard copies: the dashboard runs from files no later npx, npm or CLI run
 * can replace (PAN-7119).
 *
 * `npx @overdeck/core` starts the dashboard from `~/.npm/_npx/<hash>/`. A later
 * `npx`, an `npm install -g` or a connect-runtime update replaces those files
 * in place, and the running server can no longer load its content-hashed lazy
 * chunks: every first-time `import()` fails and conversation starts answer
 * HTTP 500. npm unlinks and extracts rather than writing in place, so a
 * hard-linked copy keeps the old inodes and the old version.
 *
 * A copy lives at `<OVERDECK_HOME>/dashboard-copies/<version>-<fingerprint>/`
 * and holds the package at `node_modules/@overdeck/core` with its
 * dependencies beside it. It is built under a temporary name, verified, then
 * renamed into place, so it is never half-written; an existing copy is never
 * rewritten, because a changed mtime would mark a running server incoherent.
 */

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, readFileSync, realpathSync } from 'node:fs';
import {
  copyFile as fsCopyFile,
  link as fsLink,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  statfs as fsStatfs,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { isNpxCacheRoot, isRuntimePackageRoot, runtimePackageRoot } from '../anywhere/runtime-paths.js';
import { getOverdeckHome, packageRoot } from '../paths.js';
import { dashboardServerBootFailure } from './dashboard-bundle-integrity.js';

export type InstallKind = 'npx' | 'runtime' | 'npm-global';

export interface DashboardCopyRecord {
  version: string;
  fingerprint: string;
  sourceRoot: string;
  sourceKind: InstallKind;
  createdAt: string;
}

export interface DashboardCopyDeps {
  link: (existingPath: string, newPath: string) => Promise<void>;
  copyFile: (src: string, dest: string, mode: number) => Promise<void>;
  /** Free bytes available to this user on the filesystem holding `path`. */
  freeBytes: (path: string) => Promise<number>;
}

const INSTALL_KINDS: readonly InstallKind[] = ['npx', 'runtime', 'npm-global'];
const PACKAGE_SEGMENTS = ['node_modules', '@overdeck', 'core'] as const;
const FINGERPRINT_FILES = ['package.json', join('dist', 'cli', 'index.js'), join('dist', 'dashboard', 'server.js')] as const;
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK']);
const MAX_IN_FLIGHT = 64;
const RECORD_FILE = 'copy.json';
const CHANGED_DURING_COPY = 'The npm package changed while it was being copied; run the command again';

const defaultDeps: DashboardCopyDeps = {
  link: (existingPath, newPath) => fsLink(existingPath, newPath),
  copyFile: (src, dest, mode) => fsCopyFile(src, dest, mode),
  freeBytes: async (path) => {
    const stats = await fsStatfs(path);
    return Number(stats.bavail) * Number(stats.bsize);
  },
};

/** `path` with symlinks resolved, or just normalized when it does not exist. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function endsInPackageSegments(root: string): boolean {
  const parts = resolve(root).split(/[\\/]/);
  return PACKAGE_SEGMENTS.every((segment, i) => parts[parts.length - PACKAGE_SEGMENTS.length + i] === segment);
}

function copyPackageRoot(copyDir: string): string {
  return join(copyDir, ...PACKAGE_SEGMENTS);
}

/** `<home>/dashboard-copies`. */
export function dashboardCopiesDir(home: string = getOverdeckHome()): string {
  return join(home, 'dashboard-copies');
}

/** The npm-managed kind of the package root `root`, or null when nothing later can replace it. */
export function installKindOf(root: string, home: string = getOverdeckHome()): InstallKind | null {
  if (!endsInPackageSegments(root)) return null;
  if (isInside(canonicalPath(root), canonicalPath(dashboardCopiesDir(home)))) return null;
  if (isNpxCacheRoot(root)) return 'npx';
  if (isRuntimePackageRoot(root, home)) return 'runtime';
  // <prefix>/lib/node_modules/@overdeck/core: the folder holding node_modules is `lib`.
  if (basename(dirname(dirname(dirname(resolve(root))))) === 'lib') return 'npm-global';
  return null;
}

function parseRecord(raw: string): DashboardCopyRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const strings = ['version', 'fingerprint', 'sourceRoot', 'sourceKind', 'createdAt'] as const;
  if (!strings.every((key) => typeof record[key] === 'string')) return null;
  if (!INSTALL_KINDS.includes(record.sourceKind as InstallKind)) return null;
  return {
    version: record.version as string,
    fingerprint: record.fingerprint as string,
    sourceRoot: record.sourceRoot as string,
    sourceKind: record.sourceKind as InstallKind,
    createdAt: record.createdAt as string,
  };
}

/**
 * The copy that `root` is the package root of, or null. Sync because
 * `resolvePrimaryDashboardIdentity` is sync; it is one small read.
 */
export function readDashboardCopy(
  root: string = packageRoot,
  home: string = getOverdeckHome(),
): { dir: string; record: DashboardCopyRecord } | null {
  const copiesDir = canonicalPath(dashboardCopiesDir(home));
  const parts = relative(copiesDir, canonicalPath(root)).split(/[\\/]/);
  if (parts.length !== 4 || parts[0] === '' || parts[0] === '..' || parts[0].startsWith('.')) return null;
  if (PACKAGE_SEGMENTS.some((segment, i) => parts[i + 1] !== segment)) return null;
  const dir = join(copiesDir, parts[0]);
  let raw: string;
  try {
    raw = readFileSync(join(dir, RECORD_FILE), 'utf8');
  } catch {
    return null;
  }
  const record = parseRecord(raw);
  return record ? { dir, record } : null;
}

/** The working directory of a dashboard run from a copy: the real `home`, whatever the version. */
export function dashboardCopyWorkingDirectory(
  root: string = packageRoot,
  home: string = getOverdeckHome(),
): string | null {
  return readDashboardCopy(root, home) === null ? null : canonicalPath(home);
}

/**
 * The OVERDECK_HOME whose connect runtime an update of `root` installs into,
 * or null for the global prefix (PAN-7119 D-12). A copy of an npx or runtime
 * install updates into the connect runtime, which needs no sudo.
 */
export function updateRuntimeHome(root: string = packageRoot, home: string = getOverdeckHome()): string | null {
  if (isRuntimePackageRoot(root, home)) return home;
  const kind = readDashboardCopy(root, home)?.record.sourceKind;
  return kind === 'npx' || kind === 'runtime' ? home : null;
}

/** The package root that holds the new version after that update; `root` itself when it is not a copy. */
export function updatedPackageRoot(root: string = packageRoot, home: string = getOverdeckHome()): string {
  if (updateRuntimeHome(root, home) !== null) return runtimePackageRoot(home);
  const copy = readDashboardCopy(root, home);
  return copy?.record.sourceKind === 'npm-global' ? copy.record.sourceRoot : root;
}

/**
 * The first 12 hex characters of SHA-256 over the package's identifying files
 * and its origin (install kind and real source root). The origin is part of
 * the copy's identity: two installs of one version (npx and global, say) get
 * two copies, so each copy's record routes updates to its own install
 * (PAN-7119 review, D-12).
 */
async function fingerprintOf(root: string, origin: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of FINGERPRINT_FILES) hash.update(await readFile(join(root, file)));
  hash.update(`\0${origin}`);
  return hash.digest('hex').slice(0, 12);
}

async function readVersion(root: string): Promise<string> {
  const version = (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version?: unknown }).version;
  if (typeof version !== 'string' || version === '') throw new Error(`No version in ${join(root, 'package.json')}`);
  return version;
}

function errorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** Run `task` over `items` with at most MAX_IN_FLIGHT in flight. */
async function forEachLimited<T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, items.length) }, worker));
}

interface FilePair { src: string; dest: string }

/**
 * Create every directory and symlink of `srcDir` under `destDir` and return
 * the regular files still to link or copy. Symlinks are recreated with the
 * same target and never followed.
 */
async function mirrorTree(srcDir: string, destDir: string): Promise<FilePair[]> {
  const files: FilePair[] = [];
  const dirs: FilePair[] = [{ src: srcDir, dest: destDir }];
  while (dirs.length > 0) {
    const current = dirs.shift() as FilePair;
    await mkdir(current.dest, { recursive: true });
    const entries = await readdir(current.src, { withFileTypes: true });
    for (const entry of entries) {
      const pair = { src: join(current.src, entry.name), dest: join(current.dest, entry.name) };
      if (entry.isSymbolicLink()) await symlink(await readlink(pair.src), pair.dest);
      else if (entry.isDirectory()) dirs.push(pair);
      else if (entry.isFile()) files.push(pair);
    }
  }
  return files;
}

async function totalSize(files: readonly FilePair[]): Promise<number> {
  let size = 0;
  await forEachLimited(files, async ({ src }) => {
    // Read the size before adding: `size += await …` would read `size` first
    // and lose the other workers' additions.
    const fileSize = (await lstat(src)).size;
    size += fileSize;
  });
  return size;
}

/** Null when `copyDir` is a finished, bootable copy; else why it is not. */
function finishedCopyFailure(copyDir: string): string | null {
  try {
    readFileSync(join(copyDir, RECORD_FILE), 'utf8');
  } catch {
    return `No ${RECORD_FILE} in ${copyDir}`;
  }
  return dashboardServerBootFailure(join(copyPackageRoot(copyDir), 'dist', 'dashboard', 'server.js'));
}

/**
 * Make (or reuse) the copy of the package at `root` and return the copy's
 * package root. Hard links when the filesystem allows them; otherwise real
 * copies (`COPYFILE_FICLONE`) after a free-space check. `onBuild` runs once,
 * only when no finished copy exists yet and one is about to be built.
 */
export async function ensureDashboardCopy(
  input: { root: string; kind: InstallKind; home: string; onBuild?: () => void },
  deps: Partial<DashboardCopyDeps> = {},
): Promise<{ root: string; created: boolean }> {
  const { link, copyFile, freeBytes } = { ...defaultDeps, ...deps };
  const sourceRoot = resolve(input.root);
  const version = await readVersion(sourceRoot);
  const origin = `${input.kind}\0${canonicalPath(sourceRoot)}`;
  const fingerprint = await fingerprintOf(sourceRoot, origin);
  const copiesDir = dashboardCopiesDir(input.home);
  const target = join(copiesDir, `${version}-${fingerprint}`);
  const targetRoot = copyPackageRoot(target);

  if (finishedCopyFailure(target) === null) return { root: targetRoot, created: false };

  input.onBuild?.();
  await mkdir(copiesDir, { recursive: true });
  const tmp = join(copiesDir, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    // npx and runtime installs keep dependencies beside the package; a global
    // install nests them inside it.
    const [srcDir, destDir] = input.kind === 'npm-global'
      ? [sourceRoot, copyPackageRoot(tmp)]
      : [dirname(dirname(sourceRoot)), join(tmp, 'node_modules')];
    const files = await mirrorTree(srcDir, destDir);

    const probeSrc = join(sourceRoot, 'package.json');
    const probe = files.find((file) => file.src === probeSrc);
    if (!probe) throw new Error(`No package.json at ${probeSrc}`);
    const rest = files.filter((file) => file !== probe);

    let useLinks = true;
    try {
      await link(probe.src, probe.dest);
    } catch (err) {
      if (!LINK_FALLBACK_CODES.has(errorCode(err) ?? '')) throw err;
      useLinks = false;
    }

    const copy = (file: FilePair) => copyFile(file.src, file.dest, fsConstants.COPYFILE_FICLONE);
    if (useLinks) {
      await forEachLimited(rest, async (file) => {
        try {
          await link(file.src, file.dest);
        } catch (err) {
          if (!LINK_FALLBACK_CODES.has(errorCode(err) ?? '')) throw err;
          await copy(file);
        }
      });
    } else {
      const size = await totalSize(files);
      const free = await freeBytes(copiesDir);
      if (free < size * 2) {
        throw new Error(`Not enough free disk space for a dashboard copy (${formatBytes(size * 2)} needed, ${formatBytes(free)} free)`);
      }
      await forEachLimited(files, copy);
    }

    const tmpRoot = copyPackageRoot(tmp);
    if (await fingerprintOf(sourceRoot, origin) !== fingerprint || await fingerprintOf(tmpRoot, origin) !== fingerprint) {
      throw new Error(CHANGED_DURING_COPY);
    }
    const bootFailure = dashboardServerBootFailure(join(tmpRoot, 'dist', 'dashboard', 'server.js'));
    if (bootFailure !== null) throw new Error(bootFailure);

    const record: DashboardCopyRecord = {
      version,
      fingerprint,
      sourceRoot,
      sourceKind: input.kind,
      createdAt: new Date().toISOString(),
    };
    await writeFile(join(tmp, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);

    try {
      await rename(tmp, target);
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw err;
      // Another process won the race: use its copy, never touch it.
      const failure = finishedCopyFailure(target);
      if (failure !== null) throw new Error(failure);
      return { root: targetRoot, created: false };
    }
    return { root: targetRoot, created: true };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
