/**
 * PAN-5990: gitignored files the closed-issue reaper must not delete. `git
 * status` never shows them, but the forced removal of the folder does.
 *
 * By default a checkout that holds a known-precious ignored file keeps the whole
 * workspace, so nothing is lost. Archiving it instead is not built yet. Such files:
 * - `.env` and `.env.*` (not `.env.example`);
 * - databases and dumps: `*.sqlite`, `*.db`, `*.duckdb`, `*.sql`, `*.dump`, `*.rdb`, their `-wal` and
 *   `-journal` files and packed forms, and a Postgres, MySQL or MongoDB data folder (PAN-7304);
 * - keys, secrets and local configuration: `*.pem`, `id_ed25519`, `secrets.json`, `config.local.yaml`,
 *   `.envrc`, `*.tfstate` (PAN-7304), but nothing under `.claude/`;
 * - anything under a `.tmp/` folder (the mockup convention).
 * Files Overdeck generated itself (a rendered `.env`) are passed in and skipped.
 * Ordinary build and cache output never blocks. Any other ignored file goes with
 * the folder: most workspaces hold some that nobody listed (`lib/`, a log, a
 * package store), so keeping every unknown one would keep nearly every folder.
 *
 * Bounds: `--directory` collapses each wholly ignored folder into one entry,
 * so `node_modules/` is never walked. A collapsed folder that is not build,
 * cache or Overdeck output (`backups/`, say) is listed once more on its own,
 * without its `node_modules/`. The rendered `.devcontainer/` is listed too
 * (PAN-6006): people put an `.env` or a database dump beside the compose file.
 * Every git call has a timeout and a buffer cap, and too many such folders is
 * itself a reason to keep the workspace. Git does not list ignored files
 * inside an untracked folder; such a folder's untracked files keep the
 * workspace through `git status` already.
 *
 * PAN-6006: a git checkout inside an ignored folder (`vendor/x/`) is ignored
 * with it, so no `git status` shows it and nothing above names it.
 * `findIgnoredNestedCheckouts` walks the collapsed ignored folders for a
 * `.git`, never into `node_modules/` or build and cache output, and not below
 * a checkout it found. Overdeck's own folders are walked: `.claude/worktrees/`
 * holds checkouts. The walk is bounded in folders and depth; past a
 * bound it throws, and the caller keeps the workspace.
 */
import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { KEY_FILE_NAMES } from '../access-files.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
/** Collapsed ignored folders listed one level further before the scan gives up. */
const MAX_FOLDERS_TO_LIST = 50;

/** Bounds on one checkout's walk for nested checkouts; the largest ignored trees seen hold hundreds of folders, nine deep. */
const MAX_NESTED_WALK_FOLDERS = 20_000;
const MAX_NESTED_WALK_DEPTH = 16;

/** Folders that hold build or cache output: never listed, and never walked for nested checkouts. */
const BUILD_AND_CACHE_FOLDERS = [
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.nyc_output',
  '.vite', '.turbo', '.next', '.nuxt', '.svelte-kit', '.cache', '.parcel-cache',
  '.gradle', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
];
const NOT_WALKED_FOLDERS = new Set(BUILD_AND_CACHE_FOLDERS);
/** Collapsed ignored folders that hold build, cache or Overdeck output, never kept. */
const NOT_LISTED_FOLDERS = new Set([...BUILD_AND_CACHE_FOLDERS, '.swarm', '.overdeck', '.pan', '.claude']);
/** The generated git-hooks folder (`isGeneratedGitHookPath`). */
const HOOKS_FOLDER = '.husky/_/';

/** File names (lower case) that a person may need and nothing rebuilds. */
const PRECIOUS_NAMES: readonly RegExp[] = [
  // Databases and dumps, with their side files and packed forms.
  /.\.(sqlite3?|db3?|duckdb|sql|dump|rdb)(-wal|-shm|-journal)?(\.(gz|zst|xz|bz2|zip))?$/,
  // A file that every Postgres, MySQL or MongoDB data folder holds.
  /^(pg_version|ibdata1|wiredtiger)$/,
  ...KEY_FILE_NAMES,
  // Local configuration and infrastructure state.
  /^\.envrc$/,
  /.\.local(\.[a-z0-9]+)?$/,
  /.\.tfstate(\.backup)?$/,
];

/** The `.claude/` folders the workspace sync writes into. */
export const SYNC_CLAUDE_FOLDERS = ['.claude/skills', '.claude/commands', '.claude/agents'] as const;

/** PAN-6772: `env` is the checkout's trusted git environment (`trustedGitEnv`), when the caller has one. */
async function listIgnored(dir: string, extra: string[], env: NodeJS.ProcessEnv | undefined): Promise<string[]> {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', ...extra],
    { cwd: dir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, ...(env ? { env } : {}) },
  );
  return stdout.split('\0').filter(Boolean);
}

function segments(path: string): string[] {
  return path.replace(/\\/g, '/').split('/').filter(Boolean);
}

/** True for a `.tmp/` folder (ending in `/`) and for everything below one, but not in `node_modules/`. */
export function isInTmpFolder(path: string): boolean {
  const parts = segments(path);
  return !parts.includes('node_modules') && parts.slice(0, path.endsWith('/') ? parts.length : -1).includes('.tmp');
}

/** True when an ignored path (file, or folder ending in `/`) is a known-precious one. */
export function isPreciousIgnoredPath(path: string): boolean {
  const parts = segments(path);
  if (parts.includes('node_modules')) return false;
  const isFolder = path.endsWith('/');
  if (isInTmpFolder(path)) return true;
  if (isFolder) return false;
  const name = parts[parts.length - 1] ?? '';
  if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) return true;
  if (parts.includes('.claude')) return false;
  return PRECIOUS_NAMES.some((pattern) => pattern.test(name.toLowerCase()));
}

/**
 * The known-precious gitignored files in the checkout at `dir` (relative
 * paths; a `.tmp/` folder is reported as the folder). `generated` holds paths
 * Overdeck wrote itself, which never count. Throws when a listing fails or
 * exceeds its bounds.
 */
export async function findPreciousIgnoredFiles(
  dir: string,
  generated: ReadonlySet<string> = new Set(),
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const found: string[] = [];
  const toList: string[] = [];
  for (const entry of await listIgnored(dir, ['--directory', '--no-empty-directory'], env)) {
    if (segments(entry).includes('node_modules')) continue;
    if (!entry.endsWith('/')) {
      if (isPreciousIgnoredPath(entry) && !generated.has(entry)) found.push(entry);
    } else if (isPreciousIgnoredPath(entry)) {
      found.push(entry);
    } else if (entry !== HOOKS_FOLDER && !NOT_LISTED_FOLDERS.has(segments(entry).at(-1) ?? '')) {
      toList.push(entry);
    }
  }
  if (toList.length > MAX_FOLDERS_TO_LIST) {
    throw new Error(`${toList.length} ignored folders to inspect, more than ${MAX_FOLDERS_TO_LIST}`);
  }
  for (const folder of toList) {
    for (const path of await listIgnored(dir, ['--', folder, ':(exclude,glob)**/node_modules/**'], env)) {
      if (isPreciousIgnoredPath(path) && !generated.has(path)) found.push(path);
    }
  }
  return found;
}

/** Finds the folders with a `.git` at or below each folder it is given, never below one it found. Throws past its bounds. */
function checkoutWalker(isWalked: (name: string) => boolean): { found: string[]; walk: (folder: string, depth: number) => Promise<void> } {
  const found: string[] = [];
  let walked = 0;
  const walk = async (folder: string, depth: number): Promise<void> => {
    if (depth > MAX_NESTED_WALK_DEPTH) throw new Error(`${folder} is nested too deeply to look for git checkouts`);
    if (++walked > MAX_NESTED_WALK_FOLDERS) {
      throw new Error(`more than ${MAX_NESTED_WALK_FOLDERS} gitignored folders to look through for git checkouts`);
    }
    let entries: Dirent[];
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (err) {
      // Removed since the listing: nothing is left to lose.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (entries.some((entry) => entry.name === '.git')) {
      found.push(folder);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isWalked(entry.name)) continue;
      await walk(join(folder, entry.name), depth + 1);
    }
  };
  return { found, walk };
}

/**
 * The git checkouts (absolute paths) inside the gitignored folders of the
 * checkout at `dir`: any folder there that holds a `.git`. `.tmp/` is left to
 * `findPreciousIgnoredFiles`, which keeps it whatever it holds, and to
 * `findCheckoutsInTmp`. Throws when the listing fails or the walk exceeds its bounds.
 */
export async function findIgnoredNestedCheckouts(dir: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
  const { found, walk } = checkoutWalker((name) => !NOT_WALKED_FOLDERS.has(name));
  for (const entry of await listIgnored(dir, ['--directory', '--no-empty-directory'], env)) {
    if (!entry.endsWith('/') || isPreciousIgnoredPath(entry)) continue;
    if (segments(entry).some((part) => NOT_WALKED_FOLDERS.has(part))) continue;
    await walk(join(dir, ...segments(entry)), 0);
  }
  return found;
}

/** PAN-7991: the git checkouts in the `.tmp/` folders among `paths`, as `findPreciousIgnoredFiles` reports them for `dir`. */
export async function findCheckoutsInTmp(dir: string, paths: readonly string[]): Promise<string[]> {
  const { found, walk } = checkoutWalker((name) => name !== 'node_modules');
  for (const path of paths) if (path.endsWith('/') && isInTmpFolder(path)) await walk(join(dir, ...segments(path)), 0);
  return found;
}

/**
 * Ignored files in the workspace sync's `.claude/` folders that the sync did
 * not write (`written`, from `loadOverdeckWrittenPaths`): an operator's own
 * skill, command or agent. Throws when the listing fails.
 */
export async function findUnwrittenSyncFolderFiles(
  dir: string,
  written: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const paths = await listIgnored(dir, ['--', ...SYNC_CLAUDE_FOLDERS], env);
  return paths.filter((path) => !written.has(path));
}
