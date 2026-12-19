import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { OVERDECK_PROJECT_GITIGNORE_ENTRIES, OVERDECK_WORKSPACE_ROOT_SYNC_ENTRIES } from '../workspace-sync-paths.js';

const execAsync = promisify(exec);

/**
 * PAN-6778: the environment for git at the polyrepo wrapper. An inherited GIT_DIR or GIT_WORK_TREE
 * would make it initialise, stage or commit in another repository and exit 0.
 */
function wrapperGitEnv(): NodeJS.ProcessEnv {
  const { GIT_DIR: _gitDir, GIT_WORK_TREE: _workTree, ...env } = process.env;
  return env;
}

export interface PolyrepoWorkspaceRepoRef {
  name: string;
}

/**
 * PAN-2386: ensure a polyrepo scaffold workspace has a .gitignore that excludes
 * sub-repository directories. The scaffold repo is separate from the sub-repos;
 * without these entries, git status shows hundreds of untracked files and blocks
 * agent auto-start.
 *
 * Returns the entries that were added (the `removed` half is kept in the return
 * shape for callers that still report it; nothing is removed any more).
 */
export function ensurePolyrepoWorkspaceGitignore(
  workspacePath: string,
  repos: readonly PolyrepoWorkspaceRepoRef[],
): { added: string[]; removed: string[] } {
  const gitignorePath = join(workspacePath, '.gitignore');
  let content = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf-8') : '';
  const removed: string[] = [];

  const normalizedLines = content.split('\n').map(l => l.trim()).filter(Boolean);
  const added: string[] = [];

  for (const repo of repos) {
    const entry = `${repo.name}/`;
    if (!normalizedLines.includes(entry) && !normalizedLines.includes(repo.name)) {
      added.push(entry);
    }
  }

  // PAN-2541: the workspace .overdeck/ dir is disposable issue runtime
  // (continue.json, transcripts, feedback). Without this entry the scaffold
  // repo shows `?? .overdeck/` and agents invent local .git/info/exclude edits.
  const runtimeEntries: string[] = [];
  if (!normalizedLines.includes('.overdeck/') && !normalizedLines.includes('.overdeck')) {
    runtimeEntries.push('.overdeck/');
  }
  // Generated devcontainer harness (`pan workspace render-devcontainer`):
  // `.devcontainer/` (rendered compose/config) and `dev` (symlink into it).
  // These are reproducible runtime artifacts, never commit targets — without
  // the entries, `pan done` preflight fails on the untracked files and agents
  // try to delete workspace infrastructure to unblock it (MIN-896/MIN-898).
  if (!normalizedLines.includes('.devcontainer/') && !normalizedLines.includes('.devcontainer')) {
    runtimeEntries.push('.devcontainer/');
  }
  if (!normalizedLines.includes('dev')) {
    runtimeEntries.push('dev');
  }

  // PAN-5199: Overdeck's own sync output in the wrapper root (skills, agents,
  // settings, .mcp.json, .hume-config, .env). Without these, `?? .claude/…`
  // refuses every work-agent start. One shared list: ../workspace-sync-paths.ts.
  const syncEntries = [...OVERDECK_PROJECT_GITIGNORE_ENTRIES, ...OVERDECK_WORKSPACE_ROOT_SYNC_ENTRIES]
    .filter(entry => !normalizedLines.includes(entry) && !normalizedLines.includes(entry.replace(/\/$/, '')));

  if (added.length === 0 && runtimeEntries.length === 0 && removed.length === 0 && syncEntries.length === 0) {
    return { added, removed };
  }

  if (content && !content.endsWith('\n')) {
    content += '\n';
  }
  if (added.length > 0) {
    if (!normalizedLines.some(l => l.includes('Polyrepo') || l.includes('polyrepo'))) {
      content += '\n# Polyrepo sub-repositories\n';
    }
    content += added.join('\n') + '\n';
  }
  if (runtimeEntries.length > 0) {
    content += '\n# Overdeck workspace runtime (PAN-2541: disposable issue runtime; devcontainer harness is generated)\n';
    content += runtimeEntries.join('\n') + '\n';
    added.push(...runtimeEntries);
  }
  if (syncEntries.length > 0) {
    content += '\n# Overdeck sync output (PAN-5199: written by Overdeck into the workspace root, never work product)\n';
    content += syncEntries.join('\n') + '\n';
    added.push(...syncEntries);
  }
  writeFileSync(gitignorePath, content, 'utf-8');
  return { added, removed };
}

/**
 * PAN-6735: make the polyrepo wrapper a git repository when the workspace is created, before any
 * agent launches. The sandbox write-denies `<workspace>/.git` only when it exists at launch (and the
 * whole git dir of a plain repository), so a wrapper first initialised at planning completion left
 * an isolated agent free to create the wrapper's `.git`, whose config host git would then read.
 * Returns a step message when it initialised the wrapper, null when it already was a repository.
 */
export async function initPolyrepoWorkspaceGitAsync(workspacePath: string): Promise<string | null> {
  if (existsSync(join(workspacePath, '.git'))) return null;
  await execAsync('git init --quiet', { cwd: workspacePath, env: wrapperGitEnv() });
  if (!existsSync(join(workspacePath, '.git'))) throw new Error(`git init left no .git in ${workspacePath}`);
  return 'Initialised the polyrepo workspace git repository';
}

/**
 * PAN-2386: commit a freshly-written polyrepo workspace .gitignore so the file
 * itself does not show as untracked and block agent auto-start. Non-fatal: if
 * the commit cannot be made, the workspace is still usable and the caller can
 * surface the warning.
 */
export async function commitPolyrepoWorkspaceGitignoreAsync(workspacePath: string): Promise<string | null> {
  if (!existsSync(join(workspacePath, '.git'))) return null;

  try {
    await execAsync('git add .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
    try {
      await execAsync('git diff --cached --quiet -- .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
      return null;
    } catch {
      // There are staged changes — commit them.
    }

    await execAsync(
      'git commit -m "chore(workspace): add polyrepo scaffold .gitignore" -- .gitignore',
      {
        cwd: workspacePath,
        env: {
          ...wrapperGitEnv(),
          GIT_AUTHOR_NAME: 'Overdeck',
          GIT_AUTHOR_EMAIL: 'agent@overdeck.ai',
          GIT_COMMITTER_NAME: 'Overdeck',
          GIT_COMMITTER_EMAIL: 'agent@overdeck.ai',
        },
      },
    );
    return 'Committed polyrepo workspace .gitignore';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Warning: could not commit workspace .gitignore: ${message}`;
  }
}

export interface PolyrepoGitignoreHealResult {
  /** Entries the ensure added (empty when the .gitignore was already complete). */
  added: string[];
  /** True when the added entries are committed in the wrapper repo. */
  committed: boolean;
  /** Set when the heal could not commit; the original .gitignore was restored. */
  warning: string | null;
}

/**
 * PAN-5199: heal an existing polyrepo wrapper before the start gate reads it.
 * No-op without a wrapper `.git`. Never throws; a failed commit restores the
 * original .gitignore so the tree is exactly as it was.
 */
export async function healPolyrepoWorkspaceGitignoreAsync(
  workspacePath: string,
  repos: readonly PolyrepoWorkspaceRepoRef[],
): Promise<PolyrepoGitignoreHealResult> {
  if (!existsSync(join(workspacePath, '.git'))) return { added: [], committed: false, warning: null };

  try {
    // Precondition: .gitignore is tracked and clean. A real wrapper always
    // meets this, because the planning commit commits .gitignore; an
    // uncommitted edit is never overwritten by the heal.
    try {
      await execAsync('git ls-files --error-unmatch -- .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
    } catch {
      return { added: [], committed: false, warning: null };
    }
    const { stdout: preStatus } = await execAsync('git status --porcelain -- .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
    if (preStatus.trim().length > 0) return { added: [], committed: false, warning: null };

    const { added } = ensurePolyrepoWorkspaceGitignore(workspacePath, repos);
    if (added.length === 0) return { added: [], committed: false, warning: null };

    try {
      const commitMessage = await commitPolyrepoWorkspaceGitignoreAsync(workspacePath);
      const { stdout: postStatus } = await execAsync('git status --porcelain -- .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
      if (postStatus.trim().length === 0) {
        return { added, committed: true, warning: null };
      }
      await execAsync('git restore --source=HEAD --staged --worktree -- .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
      return { added, committed: false, warning: commitMessage ?? 'wrapper .gitignore commit did not land' };
    } catch (err) {
      try {
        await execAsync('git restore --source=HEAD --staged --worktree -- .gitignore', { cwd: workspacePath, env: wrapperGitEnv() });
      } catch {
        // Best effort; fall through to report the original error.
      }
      return { added: [], committed: false, warning: err instanceof Error ? err.message : String(err) };
    }
  } catch (err) {
    return { added: [], committed: false, warning: err instanceof Error ? err.message : String(err) };
  }
}
