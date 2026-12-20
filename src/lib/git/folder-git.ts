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
 * deny a path inside a writable folder). `pinnedGitEnv` (`host-git-dir.ts`) therefore tells git the shared
 * git dir and the few settings a record may add, so git opens neither its `config.worktree` nor, for config
 * and attributes, its `commondir`. (Refs still follow `commondir` in git 2.43.0. They run no command.)
 * A folder that two records name is refused. Hooks and fsmonitor are off in the pinned environment.
 *
 * - `recorded`: the folder is in a registered checkout or in a worktree one records. Git runs pinned.
 * - `refused`: the folder is in a workspace folder, or in a linked worktree, and no record covers it: a
 *   repository nested in the worktree, or a workspace folder that is no worktree (a polyrepo wrapper).
 *   `wrapper` marks the wrapper of a registered polyrepo project. `hostGitEnv` lets plain git run there.
 * - `own`: no agent's folder (a project nobody registered, a clone inside a primary checkout). There is no
 *   record to pin to and no sandbox that can write there, so git finds the repository itself.
 *
 * PAN-6875: `hostGitEnv` is the same for a caller that must also work in a polyrepo wrapper. New host git
 * that has only a folder uses it.
 *
 * Runs no git in the folder: `pinnedGitEnv` asks git only to parse config files. It reads `projects.yaml` itself, because `projects.ts` imports Effect and
 * the vault modules, which use this, must not (NFR-7).
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { getOverdeckHome } from '../paths.js';
import { canonicalPathAsync } from '../projects/path-containment.js';
import { findGitToplevel, readGitDirs } from './git-dir-fs.js';
import { pinnedGitEnv } from './host-git-dir.js';

export type FolderGit =
  | { readonly kind: 'recorded'; /** The top of the worktree. */ readonly top: string; readonly env: NodeJS.ProcessEnv }
  | { readonly kind: 'refused'; readonly reason: string; /** The wrapper of a registered polyrepo project, or a folder in it outside every repository. */ readonly wrapper?: true; /** Nothing in the folder looks like a repository: a workspace folder that holds only plan files so far. */ readonly noRepository?: true; /** For a worktree that only the wrapper's own repository records (`<wrapper>/.swarm/<name>`): git pinned to that record. */ readonly wrapperEnv?: NodeJS.ProcessEnv }
  | { readonly kind: 'own' };

/** In the message when git is refused because the folder is no recorded worktree, rather than for what it holds. */
export const NO_WORKTREE_RECORD = 'is no worktree a registered checkout records';

/**
 * Git is refused in a folder (`resolveFolderGit`). A caller whose `catch` means "no such file" or "nothing
 * there" must let this one through, unless `noRepository` says that there is nothing to read.
 */
export class GitRefusedError extends Error {
  readonly noRepository: boolean;
  constructor(dir: string, refusal: { readonly reason: string; readonly noRepository?: true }) {
    super(`Refused to run git in ${dir}: ${refusal.reason}`);
    this.name = 'GitRefusedError';
    this.noRepository = refusal.noRepository === true;
  }
}

interface RegisteredProject {
  path?: string;
  workspace?: { type?: string; workspaces_dir?: string; repos?: Array<{ path: string }> };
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
  /** Those of them whose workspaces are polyrepo wrappers: folders no record ever covers. */
  wrapperDirs: Set<string>;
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
  const registry: Registry = { checkouts: new Map(), commonDirs: new Set(), workspacesDirs: new Set(), wrapperDirs: new Set() };
  for (const config of await registeredProjects()) {
    if (!config.path) continue;
    const root = await canonicalPathAsync(config.path);
    const workspacesDir = await real(join(root, config.workspace?.workspaces_dir ?? 'workspaces'));
    registry.workspacesDirs.add(workspacesDir);
    if (config.workspace?.type === 'polyrepo' && config.workspace.repos) registry.wrapperDirs.add(workspacesDir);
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
 * Throws when two records name it: an agent may have made one.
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
  return found[0] ?? null;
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

async function pinned(top: string, { gitDir, commonDir }: PinnedGitDirs): Promise<FolderGit> {
  return { kind: 'recorded', top, env: await pinnedGitEnv({ gitDir, commonDir, workTree: top }) };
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
      const what = nested === null || nested === folder ? `${folder} ${NO_WORKTREE_RECORD}` : `${nested} looks like a git repository inside the worktree ${folder}`;
      if (record === null && nested !== null && nested !== folder && registry.wrapperDirs.has(dirname(folder))) {
        const wrapperGit = await real(join(folder, '.git'));
        const own = await recordedGitDir(nested, { ...registry, commonDirs: new Set([wrapperGit]) }, reread);
        if (own) return { kind: 'refused', reason: `only the wrapper ${folder} records the worktree ${nested}`, wrapperEnv: (await pinnedGitEnv({ ...own, workTree: nested })) };
      }
      const wrapper = record === null && (nested === null || nested === folder) && registry.wrapperDirs.has(dirname(folder));
      return { kind: 'refused', reason: `${what}, so an agent may have written its settings`, ...(wrapper ? { wrapper } : {}), ...(nested === null ? { noRepository: true } : {}) };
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
  if (git.kind === 'refused') throw new GitRefusedError(dir, git);
  return git.kind === 'recorded' ? git.env : undefined;
}

/**
 * PAN-6875: what host git that knows only a folder passes as `env`. Pinned as `gitEnvForFolder` in a linked
 * worktree a registered checkout records. Undefined (plain git) in a registered checkout itself, whose files
 * no agent can write, outside every agent's folder, and in the wrapper of a registered polyrepo project:
 * Overdeck initialises that repository before any agent starts, and no checkout records it, so there is
 * nothing to pin to. A worktree made from that wrapper is pinned to the wrapper's own record of it.
 * Throws everywhere else. A workspace folder of a single-repository project that no
 * record covers is refused too: an agent that can write its record could delete it, and must not get plain
 * git back by doing so.
 *
 * Not for git that answers with a path of the repository (`rev-parse --git-common-dir`, `--git-path`), reads
 * or writes one config file (`config --local`, `--worktree`), or handles worktrees (`worktree-admin.ts`).
 */
export async function hostGitEnv(dir: string): Promise<NodeJS.ProcessEnv | undefined> {
  const git = await resolveFolderGit(dir);
  if (git.kind === 'refused' && git.wrapperEnv) return git.wrapperEnv;
  if (git.kind === 'refused' && !git.wrapper) throw new GitRefusedError(dir, git);
  return git.kind === 'recorded' && git.env.GIT_COMMON_DIR ? git.env : undefined;
}

/** The top of the working tree `dir` is in, or null outside any repository and where git is refused. */
export async function findFolderToplevel(dir: string): Promise<string | null> {
  const git = await resolveFolderGit(dir);
  if (git.kind === 'recorded') return git.top;
  return git.kind === 'own' ? findGitToplevel(dir) : null;
}
