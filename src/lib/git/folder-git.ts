/**
 * PAN-6850: how host git may run in a folder that an agent may be able to write, when the caller knows only
 * the folder (conversation snapshots, vault captures, diffs, status reads).
 *
 * An agent can rewrite the `.git` of some worktrees (`<workspace>/.swarm/worker-N/.git`: the sandbox
 * write-denies only the `.git` of the workspace and of its direct children, and only one that exists at
 * launch). Git that opens that `.git` reads a config of the agent's: `git add` and `git status` run its
 * `filter.<x>.clean`, `git diff` and `git blame` its `diff.<x>.textconv`. Checking the pointer first does not
 * help, because any difference between the check and git lets a repository through.
 *
 * So the folder's `.git` is never read. The registered checkouts say which worktrees exist
 * (`<git dir>/worktrees/<name>/gitdir`), and git runs with `GIT_DIR` and `GIT_WORK_TREE` set to that record,
 * the way `trustedGitEnv` does it. Nothing in the folder can change which repository git uses.
 *
 * Not every harness's sandbox keeps an agent from adding a record, or from writing its own (Codex cannot
 * deny a path inside a writable folder). Two files of a record decide which git config applies:
 * - `commondir` names the shared git dir, whose `config` and `info/attributes` git reads. `GIT_COMMON_DIR` is
 *   set to the registered one, so git takes them from there whatever the file says. (Refs still follow the
 *   file in git 2.43.0. They run no command.)
 * - `config.worktree` adds settings, and no variable replaces it. A record is used only while that file holds
 *   nothing but the settings Overdeck and `git sparse-checkout` write (`SAFE_SETTINGS`).
 * A folder that two records name is refused. Hooks and fsmonitor are off in the pinned environment.
 *
 * - `recorded`: the folder is in a registered checkout or in a worktree one records. Git runs pinned.
 * - `refused`: the folder is in a workspace folder, or in a linked worktree, and no record covers it: a
 *   repository nested in the worktree, or a workspace folder that is no worktree (a polyrepo wrapper).
 * - `own`: no agent's folder (a project nobody registered, a clone inside a primary checkout). There is no
 *   record to pin to and no sandbox that can write there, so git finds the repository itself.
 *
 * Reads files only; spawns no git. It reads `projects.yaml` itself, because `projects.ts` imports Effect and
 * the vault modules, which use this, must not (NFR-7).
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { applyGitRepoExecGuard } from '../git-repo-exec-guard.js';
import { getOverdeckHome } from '../paths.js';
import { canonicalPathAsync } from '../projects/path-containment.js';
import { findGitToplevel, readGitDirs } from './git-dir-fs.js';

export type FolderGit =
  | { readonly kind: 'recorded'; /** The top of the worktree. */ readonly top: string; readonly env: NodeJS.ProcessEnv }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'own' };

interface RegisteredProject {
  path?: string;
  workspace?: { workspaces_dir?: string; repos?: Array<{ path: string }> };
}

interface PinnedGitDirs {
  gitDir: string;
  /** The shared git dir; equal to `gitDir` for a checkout that is no linked worktree. */
  commonDir: string;
}

interface Registry {
  /** Every registered checkout, with its git dirs. */
  checkouts: Map<string, PinnedGitDirs>;
  /** The shared git dir of each; its `worktrees/` holds the records. */
  commonDirs: Set<string>;
  workspacesDirs: Set<string>;
}

const real = (path: string): Promise<string> => realpath(path).catch(() => resolve(path));

let parsedProjects: { file: string; mtimeMs: number; size: number; projects: RegisteredProject[] } | null = null;

/** The projects `projects.yaml` registers, parsed again only when the file changed; none when it is missing. */
async function registeredProjects(): Promise<RegisteredProject[]> {
  const file = join(getOverdeckHome(), 'projects.yaml');
  let text: string;
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(file);
    if (parsedProjects?.file === file && parsedProjects.mtimeMs === info.mtimeMs && parsedProjects.size === info.size) return parsedProjects.projects;
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let parsed: { projects?: Record<string, RegisteredProject | null> | null } | null;
  try {
    parsed = parseYaml(text);
  } catch {
    // The parser's message quotes lines of the file, which can hold secrets (PAN-5743).
    throw new Error(`cannot parse ${file}, which says which repositories are registered`);
  }
  const projects = Object.values(parsed?.projects ?? {}).filter((project): project is RegisteredProject => project !== null);
  parsedProjects = { file, mtimeMs: info.mtimeMs, size: info.size, projects };
  return projects;
}

async function readRegistry(): Promise<Registry> {
  const registry: Registry = { checkouts: new Map(), commonDirs: new Set(), workspacesDirs: new Set() };
  for (const config of await registeredProjects()) {
    if (!config.path) continue;
    const root = await canonicalPathAsync(config.path);
    registry.workspacesDirs.add(await real(join(root, config.workspace?.workspaces_dir ?? 'workspaces')));
    for (const checkout of [root, ...(config.workspace?.repos ?? []).map((repo) => resolve(root, repo.path))]) {
      const dirs = await readGitDirs(checkout);
      if (!dirs) continue;
      const commonDir = await real(dirs.commonDir);
      registry.checkouts.set(await real(checkout), { gitDir: await real(dirs.gitDir), commonDir });
      registry.commonDirs.add(commonDir);
    }
  }
  return registry;
}

const RECORD_FILE_MAX = 64 * 1024;

/** A record's file: '' when it is missing. Throws when it is not a plain small file (a fifo would never end). */
async function readRecordFile(file: string): Promise<string> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info === null) return '';
  if (!info.isFile() || info.size > RECORD_FILE_MAX) throw new Error(`${file} is not a plain file of a worktree record`);
  return readFile(file, 'utf8');
}

/** The path a record file holds, relative to the folder the file is in, or null. */
async function readRecordPath(file: string): Promise<string | null> {
  const text = await readRecordFile(file).then((value) => value.trim(), () => '');
  return text === '' ? null : resolve(dirname(file), text);
}

/**
 * The lines a record's `config.worktree` may hold: whole lines in the one form git writes them, with no
 * quote, comment or backslash, so there is nothing to parse differently from git. Anything else is refused.
 */
const SAFE_SETTINGS = /^(?:\[core\]|\[index\]|\t(?:excludesFile|hooksPath|sparseCheckout|sparseCheckoutCone|sparse) = [^\\"#;\r\n]*|)$/i;

/** Throws when the record at `record` adds a git setting that is not a known safe one. */
async function assertSafeRecordSettings(record: string): Promise<void> {
  const file = join(record, 'config.worktree');
  const unsafe = (await readRecordFile(file)).split('\n').find((line) => !SAFE_SETTINGS.test(line));
  if (unsafe !== undefined) throw new Error(`${file} holds a setting Overdeck does not write there`);
}

/** Worktree folder -> its records, per shared git dir, read again when its `worktrees/` changed. */
const recordCache = new Map<string, { mtimeMs: number; records: Map<string, Set<string>> }>();

async function worktreeRecords(commonDir: string, reread: boolean): Promise<Map<string, Set<string>>> {
  const recordsDir = join(commonDir, 'worktrees');
  const mtimeMs = await stat(recordsDir).then((info) => info.mtimeMs, () => null);
  if (mtimeMs === null) return new Map();
  const cached = recordCache.get(commonDir);
  if (cached && !reread && cached.mtimeMs === mtimeMs) return cached.records;
  const entries = await Promise.all((await readdir(recordsDir).catch(() => [])).sort().map(async (name) => {
    const record = join(recordsDir, name);
    const dotGit = await readRecordPath(join(record, 'gitdir'));
    return dotGit === null ? null : { record, folder: dirname(dotGit), realFolder: await real(dirname(dotGit)) };
  }));
  const records = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (!entry) continue;
    for (const folder of [entry.folder, entry.realFolder]) records.set(folder, (records.get(folder) ?? new Set()).add(entry.record));
  }
  recordCache.set(commonDir, { mtimeMs, records });
  return records;
}

/**
 * The git dir a registered checkout records for the linked worktree at `folder` (a real path), or null.
 * Throws when two records name it, or when its record adds an unknown setting: an agent may have made it.
 */
async function recordedGitDir(folder: string, registry: Registry, reread: boolean): Promise<PinnedGitDirs | null> {
  const found: PinnedGitDirs[] = [];
  for (const commonDir of registry.commonDirs) {
    for (const record of (await worktreeRecords(commonDir, reread)).get(folder) ?? []) {
      // The cached answer still has to be what the record says now.
      const [dotGit, common] = await Promise.all([readRecordPath(join(record, 'gitdir')), readRecordPath(join(record, 'commondir'))]);
      if (dotGit === null || common === null) continue;
      if (await real(dirname(dotGit)) === folder && await real(common) === commonDir) found.push({ gitDir: record, commonDir });
    }
  }
  if (found.length > 1) throw new Error(`${found.map((record) => record.gitDir).join(' and ')} both record ${folder}`);
  if (found.length === 0) return null;
  await assertSafeRecordSettings(found[0]!.gitDir);
  return found[0]!;
}

/** Whether `path` exists; a path that cannot be looked at counts as one. */
async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT' && error.code !== 'ENOTDIR');
}

/**
 * Whether git, climbing from below, might stop at `folder`: at any `.git` entry, readable or not, or at
 * `folder` as a git dir itself (a bare repository, whose `core.worktree` can name the folder).
 */
async function gitMightStopAt(folder: string): Promise<boolean> {
  if (await present(join(folder, '.git'))) return true;
  if (!(await present(join(folder, 'HEAD')))) return false;
  // git finds `objects` and `refs` through `commondir` when there is one.
  const [commondir, objects, refs] = await Promise.all(['commondir', 'objects', 'refs'].map((name) => present(join(folder, name))));
  return Boolean(commondir || (objects && refs));
}

/** Variables that would point git at another repository, index or object store than the pinned one. */
const LOCATION_VARS = ['GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX'];

function pinned(top: string, { gitDir, commonDir }: PinnedGitDirs): FolderGit {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: top };
  applyGitRepoExecGuard(env);
  for (const name of LOCATION_VARS) delete env[name];
  // Set, not checked: git would otherwise read `<gitDir>/commondir`, which an agent may have written.
  if (commonDir !== gitDir) env.GIT_COMMON_DIR = commonDir;
  return { kind: 'recorded', top, env };
}

async function climb(start: string, registry: Registry, reread: boolean): Promise<FolderGit> {
  let nested: string | null = null;
  for (let folder = start; ;) {
    const record = await recordedGitDir(folder, registry, reread);
    const inAgentFolder = record !== null || registry.workspacesDirs.has(dirname(folder));
    if (nested === null) {
      if (record !== null) return pinned(folder, record);
      const checkout = registry.checkouts.get(folder);
      if (checkout !== undefined) return pinned(folder, checkout);
      if (await gitMightStopAt(folder)) nested = folder;
    }
    if (inAgentFolder) {
      const what = nested === null || nested === folder ? `${folder} is no worktree a registered checkout records` : `${nested} looks like a git repository inside the worktree ${folder}`;
      return { kind: 'refused', reason: `${what}, so an agent may have written its settings` };
    }
    const parent = dirname(folder);
    if (parent === folder) return { kind: 'own' };
    folder = parent;
  }
}

/** How host git may run in `dir`; see the module header. Refused when the project registry cannot be read. */
export async function resolveFolderGit(dir: string): Promise<FolderGit> {
  const start = await realpath(dir).catch(() => null);
  if (start === null) return { kind: 'own' }; // git cannot run in a folder that is not there
  if (start.includes('\uFFFD')) return { kind: 'refused', reason: 'its path is not UTF-8' };
  try {
    const registry = await readRegistry();
    const answer = await climb(start, registry, false);
    // `git worktree move` changes a record without changing the folder the cache watches.
    return answer.kind === 'refused' ? await climb(start, registry, true) : answer;
  } catch (error) {
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The environment host git must run with in `dir`: pinned to the recorded worktree, or undefined (the
 * process environment) outside every agent's folder. Throws when git is refused there.
 */
export async function gitEnvForFolder(dir: string): Promise<NodeJS.ProcessEnv | undefined> {
  const git = await resolveFolderGit(dir);
  if (git.kind === 'refused') throw new Error(`Refused to run git in ${dir}: ${git.reason}`);
  return git.kind === 'recorded' ? git.env : undefined;
}

/** The top of the working tree `dir` is in, or null outside any repository and where git is refused. */
export async function findFolderToplevel(dir: string): Promise<string | null> {
  const git = await resolveFolderGit(dir);
  if (git.kind === 'recorded') return git.top;
  return git.kind === 'own' ? findGitToplevel(dir) : null;
}
