import { registeredCommonDir } from '../git/host-git-dir.js';
import { hostGitEnv } from '../git/folder-git.js';
import { isHarnessNativeTarget } from '../context-layers/native-instructions.js';
import { chmodSync, existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, statSync, renameSync, rmSync, rmdirSync, realpathSync } from 'fs';
import path, { join, dirname, extname, relative, resolve, type PlatformPath } from 'path';
import { realpath } from 'fs/promises';
import { homedir } from 'os';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { TemplatePlaceholders, replacePlaceholders } from '../workspace-config.js';
import { PRE_WORKTREE_METADATA_DIRS } from './types.js';
import { withoutGitRepoExecGuard } from '../git-repo-exec-guard.js';
import { configureFeatureBranchUpstream } from '../workspaces/feature-branch-upstream.js';
import { deleteLocalBranch } from '../git/branch-delete.js';
import { fetchAgain } from '../git/fetch-again.js';
import { folderStaysLocal } from '../projects/stays-local.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/**
 * Validate feature name (alphanumeric and hyphens only)
 */
export function validateFeatureName(name: string): boolean {
  return /^[a-zA-Z0-9-]+$/.test(name);
}

const PRE_REBASE_HOOK_MARKER = '# OVERDECK MANAGED PRE-REBASE GUARD';
const PRE_REBASE_ORIGINAL_SUFFIX = '.overdeck-original';
const PRE_REBASE_HOOK_PREFIX = [
  '#!/bin/sh',
  PRE_REBASE_HOOK_MARKER,
  'if [ "$OVERDECK_PAN_GIT_OP" != "1" ] && [ -n "$OVERDECK_AGENT_ID" ]; then',
  '  echo "Overdeck agents must not run git rebase directly." >&2',
  '  echo "Use pan sync-main <ISSUE-ID> to sync main or pan done <ISSUE-ID> to submit." >&2',
  '  exit 1',
  'fi',
  '',
].join('\n');

/**
 * Keep a generated hooks directory that lives inside the worktree out of
 * `git status`. With husky, `core.hooksPath` is `.husky/_` — a tracked-repo
 * path husky self-ignores by writing a `*` .gitignore into it on install.
 * `installPreRebaseHook` creates that directory itself in a fresh worktree,
 * long before `prepare: husky` ever runs, so without this the generated guard
 * lands as `?? .husky/_/pre-rebase` and every new workspace is born dirty —
 * which 409s the planning→work auto-handoff (PAN-3266).
 *
 * Directories under `.git/` need nothing: git never reports them.
 */
function ensureGeneratedHooksDirIsIgnored(targetPath: string, hooksDir: string): void {
  const relativeDir = relative(targetPath, hooksDir).replace(/\\/g, '/');
  if (!relativeDir || relativeDir.startsWith('..') || relativeDir === '.git' || relativeDir.startsWith('.git/')) {
    return;
  }
  const ignorePath = join(hooksDir, '.gitignore');
  if (existsSync(ignorePath)) return;
  try {
    writeFileSync(ignorePath, '*\n', 'utf-8');
  } catch {
    // Non-fatal: a dirty status is recoverable, a failed worktree create is not.
  }
}

async function repositoryHooksDir(targetPath: string, fresh: boolean): Promise<string> {
  const pinned = fresh ? undefined : await hostGitEnv(targetPath);
  const { stdout } = await execFileAsync('git', ['rev-parse', '--git-path', 'hooks'], {
    cwd: targetPath,
    encoding: 'utf-8',
    env: withoutGitRepoExecGuard({ ...(pinned ?? process.env) }),
  });
  const dir = resolve(targetPath, stdout.trim());
  // Without a hooks path git names the folder Overdeck made; the hooks are the registered repository's.
  return pinned && dirname(dir) === pinned.GIT_COMMON_DIR ? join(await registeredCommonDir(pinned.GIT_COMMON_DIR!), 'hooks') : dir;
}

/**
 * Install the agent-only rebase guard in Git's configured hooks directory, or in `hooksPath` (relative to
 * the worktree) when the caller has just configured that for this worktree. `fresh`: the caller has just made
 * the worktree, so no agent has written its settings, and perhaps no project registers its repository yet
 * (`pan workspace add-repo --new`); plain git finds the folder.
 */
export async function installPreRebaseHook(
  targetPath: string,
  { hooksPath, fresh = false }: { hooksPath?: string; fresh?: boolean } = {},
): Promise<string> {
  // The dashboard's git guard sets core.hooksPath=/dev/null for every git it runs (PAN-5754), so
  // this read-only lookup drops the guard's entries to see the repository's real hooks dir. It
  // runs no hook and no fsmonitor. A copy: the guard stays on process.env (#6110).
  // Pinned (PAN-6875): a hooks path an agent wrote in its worktree's own config must not choose where
  // this writes. Deft sets one there on purpose and passes it.
  const hooksDir = hooksPath ? resolve(targetPath, hooksPath) : await repositoryHooksDir(targetPath, fresh);
  const hookPath = join(hooksDir, 'pre-rebase');

  mkdirSync(hooksDir, { recursive: true });
  ensureGeneratedHooksDirIsIgnored(targetPath, hooksDir);
  const originalHookPath = `${hookPath}${PRE_REBASE_ORIGINAL_SUFFIX}`;
  const existingHook = existsSync(hookPath) ? readFileSync(hookPath, 'utf-8') : '';
  if (!existingHook.includes(PRE_REBASE_HOOK_MARKER)) {
    if (existingHook) {
      rmSync(originalHookPath, { force: true });
      renameSync(hookPath, originalHookPath);
    }
    const hook = [
      PRE_REBASE_HOOK_PREFIX,
      `if [ -x "\${0}${PRE_REBASE_ORIGINAL_SUFFIX}" ]; then`,
      `  exec "\${0}${PRE_REBASE_ORIGINAL_SUFFIX}" "$@"`,
      'fi',
      'exit 0',
      '',
    ].join('\n');
    writeFileSync(hookPath, hook, { encoding: 'utf-8', mode: 0o755 });
  }
  chmodSync(hookPath, 0o755);
  return hookPath;
}

/**
 * Create a git worktree
 * @param repoPath Path to the source git repository
 * @param targetPath Where to create the worktree
 * @param branchName Name of the feature branch to create/checkout
 * @param defaultBranch Base branch to create new branches from (default: 'main')
 */
export async function createWorktree(
  repoPath: string,
  targetPath: string,
  branchName: string,
  defaultBranch: string = 'main',
  options: { strictFetch?: boolean } = {},
): Promise<{ success: boolean; message: string; baseSha?: string }> {
  let worktreeAdded = false;
  try {
    // PAN-3847 (FR-15): fetch the target so the new branch is cut from
    // origin/<default>, not a possibly-stale local ref. Offline falls back to
    // the local ref with a warning naming the risk.
    // CWE-78 residual: validate the config-supplied branch BEFORE any git call —
    // a refspec payload ('+refs/heads/a:refs/heads/b') passes argv safely but
    // would still make git update a local ref.
    const { assertValidBranchName } = await import('../git-utils.js');
    try {
      await assertValidBranchName(defaultBranch, 'createWorktree defaultBranch');
    } catch (invalid) {
      return { success: false, message: invalid instanceof Error ? invalid.message : String(invalid) };
    }
    // PAN-8021: a project that stays on this computer has only its local branches.
    const local = folderStaysLocal(repoPath);
    let baseRef = local ? `refs/heads/${defaultBranch}` : `origin/${defaultBranch}`;
    if (!local) {
      try {
        // CWE-78: defaultBranch comes from per-repo/workspace config — pass it as
        // an argv element, never interpolated into a shell string.
        await fetchAgain(() => execFileAsync('git', ['fetch', 'origin', '--', defaultBranch], { cwd: repoPath }));
      } catch (fetchErr) {
        // PAN-6944: a member worktree must start at the fetched remote branch; never the offline fallback.
        if (options.strictFetch) {
          return { success: false, message: `git fetch origin ${defaultBranch} failed in ${repoPath}: ${fetchErr instanceof Error ? fetchErr.message : String(fetchErr)}` };
        }
        console.warn(`[worktree] git fetch origin ${defaultBranch} failed; cutting ${branchName} from LOCAL ${defaultBranch} — it may be stale or ahead of origin: ${fetchErr instanceof Error ? fetchErr.message : fetchErr}`);
        baseRef = defaultBranch;
      }
    }

    // PAN-4605: an existing remote branch (a PR opened from another worktree)
    // must be checked out, not re-cut from the default branch. A branch that
    // does not exist on origin yet makes this fetch fail — the normal case.
    if (!local) await fetchAgain(() => execFileAsync(
      'git',
      ['fetch', 'origin', `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`],
      { cwd: repoPath },
    )).catch(() => {});

    // Prune stale worktree entries (e.g., from deleted workspaces)
    await execAsync('git worktree prune', { cwd: repoPath });

    // Check if branch exists locally or remotely (exact match, not substring)
    const { stdout: localBranches } = await execAsync('git branch --list', { cwd: repoPath });
    const { stdout: remoteBranches } = await execAsync('git branch -r --list', { cwd: repoPath });

    const localList = localBranches.split('\n').map(b => b.replace(/^[*+\s]+/, '').trim()).filter(Boolean);
    const remoteList = remoteBranches.split('\n').map(b => b.trim()).filter(Boolean);
    const branchExists =
      localList.includes(branchName) ||
      remoteList.includes(`origin/${branchName}`);

    // CWE-78: path, branch, and base ref all travel as argv elements — a config-
    // or operator-supplied value must never reach a shell.
    if (localList.includes(branchName)) {
      // git-config-write-ok: an existing local branch; git sets no upstream and rejects --no-track
      await execFileAsync('git', ['worktree', 'add', targetPath, branchName], { cwd: repoPath });
    } else if (branchExists) {
      // PAN-6734: `--no-track`. A branch that exists only on origin would otherwise get its
      // upstream from git, which replaces the shared config file; configureFeatureBranchUpstream
      // below sets it in place.
      await execFileAsync('git', ['worktree', 'add', '--no-track', targetPath, branchName], { cwd: repoPath });
    } else {
      // Create new branch from the fetched origin ref of the default branch
      await execFileAsync('git', ['worktree', 'add', '--no-track', '-b', branchName, targetPath, baseRef], { cwd: repoPath });
    }
    worktreeAdded = true;
    const baseSha = options.strictFetch
      ? (await execFileAsync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], { cwd: repoPath })).stdout.trim()
      : undefined;

    await configureFeatureBranchUpstream(targetPath, branchName);
    await installPreRebaseHook(targetPath, { fresh: true });

    // Clear unstaged deletions from the new worktree (e.g. .planning/ files that exist on the
    // feature branch but not on main appear as deleted in a fresh worktree). Without this,
    // `git rebase origin/main` fails immediately with "unstaged changes" (PAN-495).
    await execAsync('git restore .', { cwd: targetPath }).catch(() => {});

    return { success: true, message: `Created worktree at ${targetPath}`, ...(baseSha ? { baseSha } : {}) };
  } catch (error) {
    let cleanupFailure = '';
    if (worktreeAdded) {
      try {
        await execFileAsync('git', ['worktree', 'remove', '--force', targetPath], { cwd: repoPath });
      } catch (cleanupError) {
        cleanupFailure = `; cleanup also failed: ${cleanupError}`;
      }
    }
    return { success: false, message: `Failed to create worktree: ${error}${cleanupFailure}` };
  }
}

/**
 * Remove a git worktree
 */
export async function removeWorktree(
  repoPath: string,
  targetPath: string,
  branchName: string,
  /** PAN-6983: `keepBranch` keeps the local branch (an adopted PR's branch). */
  options: { keepBranch?: boolean } = {},
): Promise<{ success: boolean; message: string }> {
  try {
    // CWE-78: path and branch travel as argv elements — double quotes stop a
    // semicolon but never a $(...) substitution or a quote break-out.
    await execFileAsync('git', ['worktree', 'remove', targetPath, '--force'], { cwd: repoPath }).catch(() => {});

    // Optionally delete the branch (never `git branch -D`: it replaces the shared config, PAN-6734)
    if (!options.keepBranch) await deleteLocalBranch(repoPath, branchName, { force: true }).catch(() => {});

    return { success: true, message: `Removed worktree at ${targetPath}` };
  } catch (error) {
    return { success: false, message: `Failed to remove worktree: ${error}` };
  }
}

/**
 * Assign a port from a range
 */
export function assignPort(
  portFile: string,
  featureFolder: string,
  range: [number, number]
): number {
  // Ensure port file exists
  if (!existsSync(portFile)) {
    mkdirSync(dirname(portFile), { recursive: true });
    writeFileSync(portFile, '');
  }

  const content = readFileSync(portFile, 'utf-8');
  const lines = content.split('\n').filter(Boolean);

  // Check if already assigned
  for (const line of lines) {
    const [folder, port] = line.split(':');
    if (folder === featureFolder) {
      return parseInt(port, 10);
    }
  }

  // Find next available port
  const usedPorts = new Set(lines.map(l => parseInt(l.split(':')[1], 10)));
  for (let port = range[0]; port <= range[1]; port++) {
    if (!usedPorts.has(port)) {
      writeFileSync(portFile, content + (content.endsWith('\n') ? '' : '\n') + `${featureFolder}:${port}\n`);
      return port;
    }
  }

  throw new Error(`No available ports in range ${range[0]}-${range[1]}`);
}

/**
 * Release a port assignment
 */
export function releasePort(portFile: string, featureFolder: string): boolean {
  try {
    if (!existsSync(portFile)) return true;

    let content = readFileSync(portFile, 'utf-8');
    const lines = content.split('\n').filter(line => !line.startsWith(`${featureFolder}:`));
    writeFileSync(portFile, lines.join('\n'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy project template directories into workspace (replaces symlinks).
 * Recursively copies all files from each source directory.
 */
export const TEXT_EXTENSIONS = new Set([
  '.md', '.sh', '.yml', '.yaml', '.json', '.ts', '.js', '.env', '.txt', '.toml', '.template',
]);

export function isPreWorktreeMetadataOnlyDir(path: string): boolean {
  const entries = readdirSync(path, { withFileTypes: true });
  return entries.every((entry) =>
    PRE_WORKTREE_METADATA_DIRS.has(entry.name) && entry.isDirectory()
  );
}

export function stagePreWorktreeMetadata(workspacePath: string): string | null {
  if (!existsSync(workspacePath)) return null;
  if (!isPreWorktreeMetadataOnlyDir(workspacePath)) return null;

  const stagedPath = `${workspacePath}.pre-worktree-${process.pid}-${Date.now()}`;
  renameSync(workspacePath, stagedPath);
  return stagedPath;
}

function mergeDirectoryWithoutOverwriteSync(source: string, target: string): void {
  if (!existsSync(source)) return;
  mkdirSync(target, { recursive: true });

  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name);
    const targetPath = join(target, entry.name);

    if (entry.isDirectory()) {
      mergeDirectoryWithoutOverwriteSync(sourcePath, targetPath);
    } else if (entry.isFile() && !existsSync(targetPath)) {
      copyFileSync(sourcePath, targetPath);
    }
  }
}

export function restorePreWorktreeMetadata(stagedPath: string | null, workspacePath: string): void {
  if (!stagedPath || !existsSync(stagedPath)) return;
  mergeDirectoryWithoutOverwriteSync(stagedPath, workspacePath);
  rmSync(stagedPath, { recursive: true, force: true });
}

export function copyProjectTemplateDirs(
  sourceDir: string,
  targetDir: string,
  dirs: string[],
  placeholders?: TemplatePlaceholders
): string[] {
  const steps: string[] = [];

  for (const dir of dirs) {
    const sourcePath = join(sourceDir, dir);
    const targetPath = join(targetDir, dir);

    if (!existsSync(sourcePath) || isHarnessNativeTarget(dir)) continue;

    // Recursively copy all files, applying placeholder substitution to text files
    function copyDir(src: string, dest: string): number {
      let count = 0;
      mkdirSync(dest, { recursive: true });
      const entries = readdirSync(src, { withFileTypes: true });
      for (const entry of entries) {
        const srcEntry = join(src, entry.name);
        const destEntry = join(dest, entry.name);
        if (isHarnessNativeTarget(relative(targetDir, destEntry))) continue;
        if (entry.isDirectory()) {
          count += copyDir(srcEntry, destEntry);
        } else if (entry.isFile()) {
          const ext = extname(entry.name).toLowerCase();
          if (placeholders && TEXT_EXTENSIONS.has(ext)) {
            const content = readFileSync(srcEntry, 'utf-8');
            writeFileSync(destEntry, replacePlaceholders(content, placeholders));
          } else {
            copyFileSync(srcEntry, destEntry);
          }
          count++;
        }
      }
      return count;
    }

    const count = copyDir(sourcePath, targetPath);
    steps.push(`Copied ${count} files from project template: ${dir}`);
  }

  return steps;
}

/**
 * Pre-register a directory as trusted in Claude Code's ~/.claude.json so that
 * neither the per-project "Quick safety check" trust prompt nor the global
 * "WARNING: Claude Code running in Bypass Permissions mode" warning blocks
 * spawn.
 *
 * Three acceptances are written:
 *
 * 1. **Per-project** `projects[dir].hasTrustDialogAccepted = true` — suppresses
 *    the "Is this a project you created or one you trust?" prompt for this cwd.
 *
 * 2. **Global** `bypassPermissionsModeAccepted = true` — suppresses the
 *    "Bypass Permissions mode" disclaimer that Claude shows on first launch
 *    under `--dangerously-skip-permissions`. The default selection on that
 *    prompt is "No, exit", so an undismissed dialog tears the session down
 *    the moment any code (dev-channels dismisser, readiness poll) sends Enter.
 *    Spawning under Overdeck implies the user already opted into bypass
 *    via `claude.permissionMode` / `--yolo`, so this is a pre-acknowledgement
 *    of a choice already made, not a silent escalation.
 *
 * 3. **Global** `hasCompletedOnboarding = true` — skips the theme picker of a
 *    new profile. Its `❯` looks like the prompt, so the first message would be
 *    typed into it (PAN-8132, PAN-8169).
 *
 * The field name (`bypassPermissionsModeAccepted`) comes straight from the
 * Claude Code binary — strings(claude.exe) confirms it as the persistence
 * key checked by both the bypass-mode dialog and the headless --bg gate.
 */
export async function preTrustDirectory(dirPath: string): Promise<void> {
  const claudeJsonPath = join(homedir(), '.claude.json');
  // Claude Code keys a project on Windows by its path with forward slashes.
  if (process.platform === 'win32') dirPath = dirPath.replaceAll('\\', '/');
  // A host where Claude Code never ran has no ~/.claude.json yet; it is
  // created below. Claude Code reads it as `{ ...defaults, ...file }`, so a
  // file holding only these keys reads exactly as a missing one plus them.
  if (existsSync(claudeJsonPath) && isTrustCached(claudeJsonPath, dirPath)) return;

  const lockDir = `${claudeJsonPath}.lock`;
  for (let attempt = 0; !tryAcquireClaudeJsonLock(lockDir); attempt++) {
    const delay = CLAUDE_JSON_LOCK_BACKOFF_MS[attempt];
    if (delay === undefined) {
      throw new Error(`${lockDir} is held by another process; ${dirPath} was not pre-trusted`);
    }
    await new Promise<void>(resolveSleep => setTimeout(resolveSleep, delay));
  }
  // Everything under the lock is synchronous, so two calls in one process
  // cannot interleave here either.
  try {
    writeTrustUnderLock(claudeJsonPath, dirPath);
  } finally {
    releaseClaudeJsonLock(lockDir);
  }
}

/**
 * PAN-4242: the directories a Claude Code launch in `cwd` must have trusted.
 * The cwd as given and its real path (Claude Code keys trust by the physical
 * cwd, so a trailing slash or a symlink missed). Inside a git working tree,
 * also the repository root: Claude Code 2.1.x shows its trust dialog for a
 * worktree whose settings pre-approve tool permissions until the main
 * checkout is trusted, even when the worktree is. Home and the root of a drive
 * are never added (Claude Code never saves home-directory trust).
 */
export async function claudeTrustTargets(cwd: string): Promise<string[]> {
  const targets = new Set<string>([cwd]);
  const real = await realpath(cwd).catch(() => null);
  if (real) targets.add(real);
  const root = await gitRepositoryRoot(real ?? cwd);
  if (root) targets.add(root);
  return [...targets];
}

/** The checkout whose `.git` folder is `commonDir`; null for another folder, for home and for the root of a drive. */
export function checkoutToTrust(commonDir: string, home = homedir(), paths: PlatformPath = path): string | null {
  const gitDir = paths.normalize(commonDir); // git prints `C:/x/.git` on Windows
  if (paths.basename(gitDir) !== '.git') return null;
  const root = paths.dirname(gitDir);
  return root === paths.normalize(home) || root === paths.parse(root).root ? null : root;
}

/** Main checkout to trust of the repository holding `dir`, or null outside a work tree. */
async function gitRepositoryRoot(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', timeout: 5000 },
    );
    return checkoutToTrust(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * Claude Code's lock on ~/.claude.json, as its bundled proper-lockfile takes
 * it (2.1.x: `lock(configPath, { lockfilePath: `${configPath}.lock` })`): a
 * directory made with mkdir, stale once its mtime is 10 s old; a live holder
 * refreshes it every 5 s. Claude Code re-reads the file under the lock and
 * applies only its own change. A writer that takes the same lock and does the
 * same loses nobody's update, and nobody loses its update (PAN-3905).
 */
const CLAUDE_JSON_LOCK_STALE_MS = 10_000;
/** About 3 s in total: Claude Code holds the lock for one file write. */
const CLAUDE_JSON_LOCK_BACKOFF_MS = [50, 100, 200, 400, 800, 1600] as const;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function mkdirLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir);
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  }
}

function tryAcquireClaudeJsonLock(lockDir: string): boolean {
  if (mkdirLock(lockDir)) return true;
  let lockMtimeMs: number;
  try {
    lockMtimeMs = statSync(lockDir).mtimeMs;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return mkdirLock(lockDir);
    throw error;
  }
  if (lockMtimeMs >= Date.now() - CLAUDE_JSON_LOCK_STALE_MS) return false;
  // Stale: its holder died without releasing it. Break it, as proper-lockfile does.
  try {
    rmdirSync(lockDir);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  return mkdirLock(lockDir);
}

function releaseClaudeJsonLock(lockDir: string): void {
  try {
    rmdirSync(lockDir);
  } catch {
    // Already gone. A lock left behind goes stale after 10 s.
  }
}

interface ClaudeJsonTrust {
  readonly bypassPermissionsModeAccepted?: unknown;
  readonly hasCompletedOnboarding?: unknown;
  readonly projects?: Record<string, { readonly hasTrustDialogAccepted?: unknown } | null>;
}

/**
 * What the last read of ~/.claude.json said, keyed on the file's mtime and
 * size. The file can be megabytes, so a launch whose cwd is already trusted
 * costs one stat, not a parse.
 */
let trustCache: {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly bypassAccepted: boolean;
  readonly onboarded: boolean;
  readonly trusted: ReadonlySet<string>;
} | null = null;

function isTrustCached(claudeJsonPath: string, dirPath: string): boolean {
  if (!trustCache || trustCache.path !== claudeJsonPath) return false;
  const stats = statSync(claudeJsonPath);
  return stats.mtimeMs === trustCache.mtimeMs
    && stats.size === trustCache.size
    && trustCache.bypassAccepted
    && trustCache.onboarded
    && trustCache.trusted.has(dirPath);
}

function rememberTrust(claudeJsonPath: string, data: ClaudeJsonTrust): void {
  const stats = statSync(claudeJsonPath);
  const trusted = new Set<string>();
  for (const [path, project] of Object.entries(data.projects ?? {})) {
    if (project?.hasTrustDialogAccepted === true) trusted.add(path);
  }
  trustCache = {
    path: claudeJsonPath,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    bypassAccepted: data.bypassPermissionsModeAccepted === true,
    onboarded: data.hasCompletedOnboarding === true,
    trusted,
  };
}

/** Read-modify-write of ~/.claude.json. Call it only while holding the lock. */
function writeTrustUnderLock(claudeJsonPath: string, dirPath: string): void {
  const created = !existsSync(claudeJsonPath);
  const data = JSON.parse(created ? '{}' : readFileSync(claudeJsonPath, 'utf8'));
  let dirty = created;

  if (data.bypassPermissionsModeAccepted !== true) {
    data.bypassPermissionsModeAccepted = true;
    dirty = true;
  }

  // PAN-8169: without it the first interactive start waits at the theme picker.
  if (data.hasCompletedOnboarding !== true) {
    data.hasCompletedOnboarding = true;
    dirty = true;
  }

  if (!data.projects) data.projects = {};

  if (data.projects[dirPath]) {
    if (!data.projects[dirPath].hasTrustDialogAccepted) {
      data.projects[dirPath].hasTrustDialogAccepted = true;
      dirty = true;
    }
  } else {
    data.projects[dirPath] = {
      allowedTools: [],
      mcpContextUris: [],
      mcpServers: {},
      enabledMcpjsonServers: [],
      disabledMcpjsonServers: [],
      hasTrustDialogAccepted: true,
      projectOnboardingSeenCount: 0,
      hasClaudeMdExternalIncludesApproved: false,
      hasClaudeMdExternalIncludesWarningShown: false,
    };
    dirty = true;
  }

  if (dirty) {
    // PAN-3905: every Claude Code session on the machine reads this file, and
    // spawns now call this too. Write a sibling temp file and rename it over
    // the real one (resolved through a symlink, keeping its mode), so no
    // reader ever sees a half-written file. A failed write or rename removes
    // the temp file, which is a full copy of the config.
    // A file created here gets 0600: Claude Code later stores its account in it.
    const target = created ? claudeJsonPath : realpathSync(claudeJsonPath);
    const mode = created ? 0o600 : statSync(target).mode & 0o777;
    const tmpPath = `${target}.tmp-${process.pid}`;
    try {
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
      renameSync(tmpPath, target);
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error;
    }
  }
  rememberTrust(claudeJsonPath, data);
}
