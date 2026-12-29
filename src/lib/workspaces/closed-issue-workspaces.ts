/**
 * Closed-issue workspace disk report and cleanup (PAN-4283).
 *
 * Server-reachable — never imports src/cli (D11). Duplicates the ~10-line
 * `dirSizeBytes` body from src/cli/commands/workspace-list.ts rather than
 * sharing it, to keep the server/CLI boundary intact.
 */

import { execFile } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import { basename, join } from 'path';
import { promisify } from 'util';
import { initializedSubmodules, NESTED_LIST_MAX_BUFFER } from '../git/nested-repositories.js';
import { gitEnvForFolder } from '../git/folder-git.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { confirmClosedForRemoval } from '../cloister/issue-closed.js';
import { readIssueStates, type IssueStates } from '../cloister/issue-state-index.js';
import { readActivePause } from '../github-quota/pause-gate.js';
import { listProjectsSync } from '../projects.js';
import { isBranchMerged } from '../close-out.js';
import { resolveWorkspaceRepoRoots, rootLayout } from '../project-repos.js';
import { defaultMemberBranch, hasRegisteredMembers, memberSourceBranch, readIssueMembersSync, resolveIssueMembers } from '../workspace-manager/issue-members.js';
import { workLostByRemoval } from './removal-guard.js';
import { resolveIssueWorkspaceDirs } from './shapes.js';
import { RALLY_ID } from '../issue-id-pattern.js';

const execFileAsync = promisify(execFile);

const WORKSPACE_ISSUE_DIR_PATTERN = new RegExp(`^feature-(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)(?:-strike|-slot-\\d+)?$`, 'i');

export interface ClosedIssueWorkspaceRow {
  issueId: string;
  projectKey: string;
  projectPath: string;
  polyrepo: boolean;
  paths: string[];
  sizeBytes: number | null;
  /** PAN-6944: the member worktrees of a spanning issue, home excluded, in membership order. Their paths are in `paths`. */
  members?: IssueMemberRoot[];
  /** PAN-6983: the home's source branch when the issue spans projects (an adopted home keeps its PR's branch). */
  homeBranch?: string;
  /** PAN-6944: why the issue's membership could not be read; cleanup keeps the workspace. */
  membershipError?: string;
}

/** PAN-6944: one member worktree of a spanning issue and the registered checkout it belongs to. */
export interface IssueMemberRoot {
  key: string;
  dir: string;
  projectPath: string;
  /** PAN-6983: the member's source branch (`memberSourceBranch`). Absent on hand-built roots: `feature/<issue>`. */
  branch?: string;
}

export interface ClosedIssueWorkspaceReport {
  closedCount: number;
  totalBytes: number;
  unknownSizeCount: number;
  trackerReadsPaused: boolean;
  rows: ClosedIssueWorkspaceRow[];
  computedAt: string;
}

export interface ClosedIssueWorkspaceDeps {
  listProjects: () => Array<{ key: string; config: { path: string; workspace?: { type?: string; workspaces_dir?: string } } }>;
  /** PAN-7396: asked once for the whole report; null when the dashboard's issue list cannot be read. */
  issueStates: (issueIds: readonly string[]) => Promise<IssueStates | null>;
  isClosed: (issueId: string, states: IssueStates | null) => boolean | Promise<boolean>;
  dirSize: (path: string) => Promise<number | null>;
  isTrackerPaused: () => boolean;
  now: () => Date;
  /** PAN-6944: the member worktrees beside the home workspace (none for an ordinary issue); throws on bad membership. */
  memberRoots: (issueId: string, homeWorkspacePath: string) => IssueMemberRoot[];
}

async function dirSizeBytes(path: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('du', ['-sb', path], { encoding: 'utf-8' });
    const parsed = parseInt(stdout.trim().split(/\s/)[0] ?? '', 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** PAN-6944: the member roots after the home, from the ordered roots, each with its registered checkout; [] for an ordinary issue. */
export function issueMemberRoots(issueId: string, homeWorkspacePath: string): IssueMemberRoot[] {
  if (!hasRegisteredMembers(issueId)) return [];
  const checkouts = new Map((resolveIssueMembers(issueId) ?? []).map((member) => [member.key, member.config.path]));
  return resolveWorkspaceRepoRoots(issueId, homeWorkspacePath)
    .filter((root, index) => index > 0 && rootLayout(root) === 'members')
    .map((root) => {
      const projectPath = checkouts.get(root.repoKey);
      if (!projectPath) throw new Error(`member ${root.repoKey} has no registered checkout`);
      return { key: root.repoKey, dir: root.dir, projectPath, branch: root.sourceBranch };
    });
}

const DEFAULT_DEPS: ClosedIssueWorkspaceDeps = {
  listProjects: () => listProjectsSync(),
  issueStates: readIssueStates,
  isClosed: (issueId, states) => states?.get(issueId) === 'closed',
  dirSize: dirSizeBytes,
  isTrackerPaused: () => readActivePause().length > 0,
  now: () => new Date(),
  memberRoots: issueMemberRoots,
};

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

const REPORT_CACHE_MS = 60_000;
let cachedReport: { report: ClosedIssueWorkspaceReport; computedAtMs: number } | null = null;

/** Clears the 60s default-deps report cache. Call after a cleanup so the next read reflects it. */
export function clearClosedIssueWorkspaceCache(): void {
  cachedReport = null;
}

function issueWorkspaceRows(
  key: string,
  path: string,
  workspaceType: string | undefined,
  workspacesDirName: string | undefined,
): Array<{ issueLower: string; workspacesDir: string; polyrepo: boolean }> {
  const workspacesDir = join(path, workspacesDirName || 'workspaces');
  const polyrepo = workspaceType === 'polyrepo';
  if (!existsSync(workspacesDir)) return [];

  let entries: string[] = [];
  try {
    entries = readdirSync(workspacesDir);
  } catch {
    return [];
  }

  const issueLowerSet = new Set<string>();
  for (const entry of entries) {
    const match = WORKSPACE_ISSUE_DIR_PATTERN.exec(entry);
    if (match?.[1]) issueLowerSet.add(match[1].toLowerCase());
  }
  return Array.from(issueLowerSet).map((issueLower) => ({ issueLower, workspacesDir, polyrepo }));
}

export async function collectClosedIssueWorkspaces(
  deps?: Partial<ClosedIssueWorkspaceDeps>
): Promise<ClosedIssueWorkspaceReport> {
  const useCache = !deps;
  if (useCache && cachedReport && Date.now() - cachedReport.computedAtMs < REPORT_CACHE_MS) {
    return cachedReport.report;
  }

  const resolved: ClosedIssueWorkspaceDeps = { ...DEFAULT_DEPS, ...deps };
  const projects = resolved.listProjects();

  const candidates = projects.flatMap(({ key, config }) =>
    issueWorkspaceRows(key, config.path, config.workspace?.type, config.workspace?.workspaces_dir).map((c) => ({
      ...c,
      projectKey: key,
      projectPath: config.path,
    }))
  );

  const states = await resolved.issueStates(candidates.map((c) => c.issueLower.toUpperCase()));
  const closedFlags = await Promise.all(
    candidates.map((c) => resolved.isClosed(c.issueLower.toUpperCase(), states))
  );
  const closedCandidates = candidates.filter((_, i) => closedFlags[i]);

  const rows = await mapWithConcurrency(closedCandidates, 4, async (c) => {
    const issueId = c.issueLower.toUpperCase();
    const paths = resolveIssueWorkspaceDirs(c.workspacesDir, c.issueLower).map((d) => d.path);
    // PAN-6944: a spanning issue's member worktrees sit in `.members` beside the home; count them under it.
    let members: IssueMemberRoot[] = [];
    let membershipError: string | undefined;
    let homeBranch: string | undefined;
    try {
      members = resolved.memberRoots(issueId, join(c.workspacesDir, `feature-${c.issueLower}`));
      const home = members.length > 0 ? readIssueMembersSync(issueId)?.members[0] : undefined;
      if (home) homeBranch = memberSourceBranch(issueId, home);
    } catch (error) {
      membershipError = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    }
    for (const member of members) if (existsSync(member.dir)) paths.push(member.dir);
    const sizes = await Promise.all(paths.map((p) => resolved.dirSize(p)));
    const sizeBytes = sizes.some((s) => s === null) ? null : sizes.reduce((a, b) => (a ?? 0) + (b ?? 0), 0);
    const row: ClosedIssueWorkspaceRow = {
      issueId,
      projectKey: c.projectKey,
      projectPath: c.projectPath,
      polyrepo: c.polyrepo,
      paths,
      sizeBytes,
      ...(members.length > 0 ? { members } : {}),
      ...(homeBranch ? { homeBranch } : {}),
      ...(membershipError ? { membershipError } : {}),
    };
    return row;
  });

  const report: ClosedIssueWorkspaceReport = {
    closedCount: rows.length,
    totalBytes: rows.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0),
    unknownSizeCount: rows.filter((row) => row.sizeBytes === null).length,
    trackerReadsPaused: states === null || resolved.isTrackerPaused(),
    rows,
    computedAt: resolved.now().toISOString(),
  };

  if (useCache) {
    cachedReport = { report, computedAtMs: Date.now() };
  }
  return report;
}

export interface ClosedIssueWorkspaceCleanupResult {
  removed: Array<{ issueId: string; freedBytes: number | null }>;
  skipped: Array<{ issueId: string; reason: string }>;
}

export interface ClosedIssueWorkspaceCleanupDeps extends ClosedIssueWorkspaceDeps {
  /** `branch` is the source branch to check (PAN-6983); absent, `feature/<issue>`. */
  isMerged: (issueId: string, projectPath: string, branch?: string) => Promise<'merged' | 'unmerged' | 'no-branch'>;
  isDirty: (path: string) => Promise<boolean>;
  /** PAN-7304: what `git status` does not show: commits on no kept branch, `.env` files, work in a nested checkout. */
  lostWork: (path: string, issueId: string, projectPath: string) => Promise<string | null>;
  /** PAN-7304: asked right before `destroy`; why the issue is not known to be closed, or null. */
  notClosed: (issueId: string) => Promise<string | null>;
  destroy: (issueId: string, projectPath: string) => Promise<void>;
}

/** Exported for its real-git test. */
export const DEFAULT_CLEANUP_DEPS: Pick<ClosedIssueWorkspaceCleanupDeps, 'isMerged' | 'isDirty' | 'lostWork' | 'notClosed' | 'destroy'> = {
  lostWork: (path, issueId, projectPath) => workLostByRemoval(path, issueId, { projectPath }),
  notClosed: (issueId) => withGitHubCaller('close-out', () => confirmClosedForRemoval(issueId)),
  isMerged: async (issueId, projectPath, branch) => {
    const result = await withGitHubCaller('close-out', () =>
      isBranchMerged(branch ?? defaultMemberBranch(issueId), projectPath)
    );
    return result.status;
  },
  isDirty: async (path) => {
    const env = await gitEnvForFolder(path); // PAN-6850: never through the folder's own .git
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--ignore-submodules=dirty'], { cwd: path, encoding: 'utf-8', ...(env ? { env } : {}) });
    if (stdout.trim().length > 0) return true;
    const submodules = await initializedSubmodules(path, async (args) =>
      (await execFileAsync('git', [...args], { cwd: path, encoding: 'utf-8', maxBuffer: NESTED_LIST_MAX_BUFFER, ...(env ? { env } : {}) })).stdout);
    // Overdeck does not look inside one, so its work cannot be ruled out; the caller keeps the workspace.
    if (submodules.length > 0) throw new Error(`${path} has initialized submodules: ${submodules.join(', ')}`);
    return false;
  },
  destroy: async (issueId, projectPath) => {
    await execFileAsync('pan', ['workspace', 'destroy', issueId, '--project', projectPath], { timeout: 180_000 });
  },
};

/**
 * Destroys the workspace for every closed, merged, clean, non-polyrepo row.
 * First failing check wins per row (PAN-4283 D7/D8): polyrepo, then
 * unreadable membership, then uncommitted changes, then unmerged, then the
 * destroy call itself. PAN-6944: a spanning issue's member worktrees are
 * checked like the home: clean, and merged into their own checkouts.
 */
export async function cleanupClosedIssueWorkspaces(
  deps?: Partial<ClosedIssueWorkspaceCleanupDeps>
): Promise<ClosedIssueWorkspaceCleanupResult> {
  const resolved: ClosedIssueWorkspaceCleanupDeps = { ...DEFAULT_DEPS, ...DEFAULT_CLEANUP_DEPS, ...deps };
  const report = await collectClosedIssueWorkspaces(deps);

  const results = await mapWithConcurrency(report.rows, 2, async (row): Promise<
    { removed: { issueId: string; freedBytes: number | null } } | { skipped: { issueId: string; reason: string } }
  > => {
    if (row.polyrepo) {
      return { skipped: { issueId: row.issueId, reason: 'polyrepo workspace — run pan workspace destroy by hand' } };
    }
    if (row.membershipError) {
      return { skipped: { issueId: row.issueId, reason: `cannot read the issue's member projects: ${row.membershipError}` } };
    }

    const memberKeyOf = new Map((row.members ?? []).map((member) => [member.dir, member.key]));
    for (const path of row.paths) {
      const memberKey = memberKeyOf.get(path);
      const where = memberKey ? `member ${memberKey} (${basename(path)})` : basename(path);
      let dirty: boolean;
      try {
        dirty = await resolved.isDirty(path);
      } catch {
        return { skipped: { issueId: row.issueId, reason: `cannot read git status in ${where}` } };
      }
      if (dirty) {
        return { skipped: { issueId: row.issueId, reason: `uncommitted changes in ${where}` } };
      }
    }

    // PAN-6944: every member's branch must have merged into its own checkout, home first.
    const checkouts: Array<{ key: string | null; projectPath: string; branch?: string }> = [
      { key: null, projectPath: row.projectPath, ...(row.homeBranch ? { branch: row.homeBranch } : {}) },
      ...(row.members ?? []),
    ];
    for (const { key, projectPath, branch } of checkouts) {
      const mergeState = await resolved.isMerged(row.issueId, projectPath, branch ?? defaultMemberBranch(row.issueId));
      if (mergeState !== 'merged') {
        const reason = mergeState === 'unmerged' ? 'branch not merged' : 'merge state unknown (no local or remote branch)';
        return { skipped: { issueId: row.issueId, reason: key ? `${reason} in member ${key}` : reason } };
      }
    }

    for (const path of row.paths) {
      // A member worktree is judged with its home, through its own project.
      const lost = memberKeyOf.has(path) ? null : await resolved.lostWork(path, row.issueId, row.projectPath);
      if (lost) return { skipped: { issueId: row.issueId, reason: lost } };
    }
    const notClosed = await resolved.notClosed(row.issueId);
    if (notClosed) return { skipped: { issueId: row.issueId, reason: notClosed } };

    try {
      await resolved.destroy(row.issueId, row.projectPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { skipped: { issueId: row.issueId, reason: `destroy failed: ${message.split('\n')[0]}` } };
    }

    return { removed: { issueId: row.issueId, freedBytes: row.sizeBytes } };
  });

  const result: ClosedIssueWorkspaceCleanupResult = {
    removed: results.flatMap((r) => ('removed' in r ? [r.removed] : [])),
    skipped: results.flatMap((r) => ('skipped' in r ? [r.skipped] : [])),
  };
  clearClosedIssueWorkspaceCache();
  return result;
}
