/** Read-only orchestration hygiene audit, with explicitly requested safe fixes. */
import { confirmClosedForRemoval } from './cloister/issue-closed.js';
import { workLostByRemoval } from './workspaces/removal-guard.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { statSync } from 'fs';
import { join } from 'path';
import type { HygieneReport } from '@overdeck/contracts';
import { cleanRemovalEnv, worktreeAdminDir } from './git/worktree-admin.js';
import { hostGitEnv } from './git/folder-git.js';
import { listAgentStates } from './agents.js';
import { deleteLocalBranch } from './git/branch-delete.js';
import { runGh } from './github-quota/run-gh.js';
import { listSessionsSync } from './tmux.js';
import { findProjectByPath } from './projects.js';
import { hasOwnTicketsRepository, ticketsNameOf } from './projects/issues-repo.js';
import { isIssueOurs } from './projects/responsible.js';
import { gitHubRepoForListing } from './overdeck/github-listing-repos.js';
import { getOverdeckHome } from './paths.js';
import { ownRepositoryRows } from './pr-head-repository.js';
import { isExternalReviewWorktree } from './workspace-manager/issue-members.js';
import { RALLY_ID } from './issue-id-pattern.js';

const execFileAsync = promisify(execFile);
const BACKUP_RE = /(?:\.backup-[^/]*|\.bak|\.orig)$/i;
const TREE_EXCLUSIONS = ['.pan/continues/', 'graphify-out/'];

export interface HygieneOptions {
  root: string;
  skip?: string[];
  since?: string;
  fixSafe?: boolean;
  diskFloorGb?: number;
}

export interface HygieneRunner {
  /** `env`: for `git worktree remove` (`cleanRemovalEnv`); git runs with `hostGitEnv` of `cwd` by default. */
  run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string>;
  agents(): Array<{ id: string; role?: string; status: string; paused?: boolean; troubled?: boolean }>;
  sessions(): Array<{ name: string }>;
  /** PAN-7304: why an issue workspace must stay although its branch or GitHub's list says it is finished, or null. */
  keepWorkspace?(path: string, root: string): Promise<string | null>;
}

interface PullRequestRow {
  number: number;
  headRefName: string;
  isCrossRepository?: boolean;
  state: string;
  mergedAt?: string | null;
  mergeable?: string;
  reviewDecision?: string;
  isDraft?: boolean;
  url: string;
  labels?: Array<{ name: string }>;
  statusCheckRollup?: Array<{ status?: string; conclusion?: string }>;
}

interface WorktreeRow { path: string; branch: string | null }
interface BranchRow { name: string; remote: boolean; committedAt: number }

export const defaultHygieneRunner: HygieneRunner = {
  async run(command, args, cwd, env) {
    const gitEnv = env ?? (command === 'git' || command === 'gh' ? await hostGitEnv(cwd) : undefined);
    // PAN-6698: `gh` goes through the metered door; every other binary execs directly.
    const { stdout } = command === 'gh'
      ? await runGh(args, { caller: 'cli', cwd, timeout: 30_000, env: gitEnv })
      : await execFileAsync(command, args, { cwd, env: gitEnv, encoding: 'utf-8', timeout: 30_000 });
    return stdout;
  },
  agents: () => listAgentStates(),
  sessions: () => listSessionsSync(),
  keepWorkspace: async (path, root) => {
    const issueId = new RegExp(`/feature-(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)(?:-strike|-slot-\\d+)?$`, 'i').exec(path)?.[1]?.toUpperCase();
    if (!issueId) return null;
    return await workLostByRemoval(path, issueId, { projectPath: root }) ?? await confirmClosedForRemoval(issueId);
  },
};

async function safely(runner: HygieneRunner, command: string, args: string[], cwd: string): Promise<string> {
  try { return await runner.run(command, args, cwd); } catch { return ''; }
}

export function parseDurationMs(input = '4w'): number {
  const match = input.match(/^(\d+)([hdw])$/i);
  if (!match) throw new Error(`Invalid duration "${input}"; use hours/days/weeks such as 24h, 7d, or 4w`);
  const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[match[2].toLowerCase() as 'h' | 'd' | 'w'];
  return Number(match[1]) * unit;
}

export function parseGitStatus(raw: string): { files: string[]; backups: string[] } {
  const files = raw.split('\n').filter(Boolean).map((line) => line.slice(3))
    .map((path) => path.includes(' -> ') ? path.split(' -> ').at(-1)! : path)
    .filter((path) => !TREE_EXCLUSIONS.some((prefix) => path.startsWith(prefix)));
  return { files, backups: files.filter((path) => BACKUP_RE.test(path)) };
}

export function classifyPullRequest(pr: PullRequestRow): HygieneReport['prs'][number]['blocking'] {
  const labels = pr.labels?.map((label) => label.name.toLowerCase()) ?? [];
  if (labels.some((label) => label.includes('awaiting-uat') || label.includes('uat-required'))) return 'awaiting-UAT';
  const checks = pr.statusCheckRollup ?? [];
  if (checks.some((check) => check.conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion))) return 'failing-checks';
  if (checks.some((check) => check.status && check.status !== 'COMPLETED')) return 'test-pending';
  if (pr.isDraft || !['APPROVED', ''].includes(pr.reviewDecision ?? '')) return 'review-pending';
  return 'clean';
}

export function parseWorktrees(raw: string): WorktreeRow[] {
  return raw.trim().split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    const path = lines.find((line) => line.startsWith('worktree '))?.slice(9) ?? '';
    const branchRef = lines.find((line) => line.startsWith('branch '))?.slice(7);
    return { path, branch: branchRef?.replace(/^refs\/heads\//, '') ?? null };
  }).filter((row) => row.path.length > 0);
}

export function parseBranches(raw: string): BranchRow[] {
  return raw.split('\n').filter(Boolean).map((line) => {
    const [ref, date = ''] = line.split('|');
    const remote = ref.startsWith('origin/');
    return { name: ref.replace(/^origin\//, ''), remote, committedAt: Date.parse(date) || 0 };
  }).filter((row) => row.name.startsWith('feature/'));
}

function parseDiskAvailableGb(raw: string): number {
  const lines = raw.trim().split('\n');
  const fields = lines.at(-1)?.trim().split(/\s+/) ?? [];
  const availableKb = Number(fields[3] ?? 0);
  return Math.round((availableKb / 1_048_576) * 10) / 10;
}

function issueFromBranch(branch: string): { id: string; number: number } | null {
  const match = branch.match(/^[^/]+\/([a-z]+-(\d+))/i);
  return match ? { id: match[1]!.toUpperCase(), number: Number(match[2]) } : null;
}

/** PAN-8020: the closed tickets are listed where the tickets are. Null when that repository is not known. */
function closedIssuesArgs(root: string): string[] | null {
  const project = findProjectByPath(root);
  const tickets = project && hasOwnTicketsRepository(project) ? ticketsNameOf(project) : undefined;
  return tickets === null ? null : ['issue', 'list', ...(tickets ? ['--repo', tickets] : []), '--state', 'closed', '--limit', '500', '--json', 'number'];
}

export async function collectHygieneReport(
  options: HygieneOptions,
  runner: HygieneRunner = defaultHygieneRunner,
): Promise<HygieneReport> {
  const root = options.root;
  const skipped = new Set(options.skip ?? []);
  const thresholdGb = options.diskFloorGb ?? 10;
  const cutoff = Date.now() - parseDurationMs(options.since);
  const empty = (name: string) => skipped.has(name);

  const pushRaw = empty('push') ? '' : await safely(runner, 'git', ['log', '--format=%h %s', 'origin/main..HEAD'], root);
  const commits = pushRaw.split('\n').filter(Boolean);
  const tree = empty('tree') ? { files: [], backups: [] } : parseGitStatus(
    await safely(runner, 'git', ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=dirty'], root),
  );

  const prRepo = empty('prs') ? null : await gitHubRepoForListing(root).catch(() => null);
  const prRaw = empty('prs') ? '[]' : await safely(runner, 'gh', [
    'pr', 'list', ...(prRepo ? ['--repo', prRepo] : []), '--state', 'all', '--limit', '200', '--json',
    'number,headRefName,state,mergedAt,mergeable,reviewDecision,isDraft,url,labels,statusCheckRollup,isCrossRepository',
  ], root);
  let allPrs: PullRequestRow[] = [];
  try { allPrs = JSON.parse(prRaw || '[]') as PullRequestRow[]; } catch { /* surfaced as empty */ }
  const openPrs = allPrs.filter((pr) => pr.state === 'OPEN');
  const prs = openPrs.map((pr) => ({
    number: pr.number,
    branch: pr.headRefName,
    url: pr.url,
    blocking: classifyPullRequest(pr),
  }));

  const agentStates = empty('agents') ? [] : runner.agents();
  const counts: Record<string, number> = {};
  const problems: Array<{ id: string; summary: string; detail?: string; urgent?: boolean }> = [];
  for (const agent of agentStates) {
    const role = agent.role ?? 'unknown';
    if (agent.status !== 'stopped' || agent.paused || agent.troubled) {
      counts[role] = (counts[role] ?? 0) + 1;
    }
    if (agent.troubled || agent.paused || agent.status === 'error') {
      problems.push({ id: agent.id, summary: `${role} agent is ${agent.troubled ? 'troubled' : agent.paused ? 'paused' : agent.status}` });
    }
  }

  const sessions = empty('sessions') ? [] : runner.sessions();
  const stopped = new Set(agentStates.filter((agent) => agent.status === 'stopped').map((agent) => agent.id));
  const zombies = sessions.map((session) => session.name).filter((name) => stopped.has(name));

  const branchRaw = empty('branches') ? '' : await safely(runner, 'git', [
    'for-each-ref', '--format=%(refname:short)|%(committerdate:iso-strict)',
    'refs/heads/feature', 'refs/remotes/origin/feature',
  ], root);
  const branchRows = parseBranches(branchRaw);
  // PAN-6285: a merged fork PR says nothing about this repository's branch of the same name.
  const mergedBranches = new Set(ownRepositoryRows(allPrs).filter((pr) => pr.mergedAt).map((pr) => pr.headRefName));
  const staleBranchRows = branchRows.filter((branch) => mergedBranches.has(branch.name) && branch.committedAt <= cutoff);
  const staleBranches = [...new Set(staleBranchRows.map((branch) => `${branch.remote ? 'origin/' : ''}${branch.name}`))];

  const worktreeRows = empty('workspaces') ? [] : parseWorktrees(
    await safely(runner, 'git', ['worktree', 'list', '--porcelain'], await worktreeAdminDir(root)),
  );
  const branchNames = new Set(branchRows.map((branch) => branch.name));
  const closedArgs = empty('workspaces') ? null : closedIssuesArgs(root);
  const closedRaw = closedArgs ? await safely(runner, 'gh', closedArgs, root) : '[]';
  let closedNumbers = new Set<number>();
  try { closedNumbers = new Set((JSON.parse(closedRaw || '[]') as Array<{ number: number }>).map((issue) => issue.number)); } catch { /* empty */ }
  const staleWorktreeRows = worktreeRows.filter((worktree) => {
    if (!worktree.branch?.startsWith('feature/') || isExternalReviewWorktree(worktree.path)) return false; // PAN-7003
    const issue = issueFromBranch(worktree.branch);
    const terminal = mergedBranches.has(worktree.branch) || (issue !== null && closedNumbers.has(issue.number));
    const oldEnough = (() => { try { return statSync(worktree.path).mtimeMs <= cutoff; } catch { return false; } })();
    return terminal && (!branchNames.has(worktree.branch) || oldEnough) && (issue === null || isIssueOurs(issue.id));
  });

  const diskPaths = [root, getOverdeckHome()];
  const diskValues = await Promise.all(diskPaths.map(async (path) => parseDiskAvailableGb(
    await safely(runner, 'df', ['-Pk', path], root),
  )));
  let availableGb = Math.min(...diskValues.filter((value) => value > 0));
  if (!Number.isFinite(availableGb)) availableGb = 0;
  const fixes: {
    branchesDeleted: string[];
    workspacesRemoved: Array<{ path: string; freedBytes: number }>;
    errors: string[];
  } = { branchesDeleted: [], workspacesRemoved: [], errors: [] };

  if (options.fixSafe) {
    for (const branch of [...new Set(staleBranchRows.map((row) => row.name))]) {
      const local = branchRows.some((row) => row.name === branch && !row.remote);
      const remote = branchRows.some((row) => row.name === branch && row.remote);
      try {
        if (local) {
          // PAN-6734: `git branch -d` semantics (merged only) without replacing the shared config file.
          const outcome = await deleteLocalBranch(root, branch);
          if (outcome !== 'deleted') throw new Error(`local branch not deleted: ${outcome}`);
        }
        if (remote) await runner.run('git', ['push', 'origin', '--delete', branch], root);
        fixes.branchesDeleted.push(branch);
      } catch (error) {
        fixes.errors.push(`${branch}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const worktree of staleWorktreeRows.sort((a, b) => statSync(a.path).mtimeMs - statSync(b.path).mtimeMs)) {
      if (availableGb >= thresholdGb) break;
      const branch = worktree.branch!;
      if (branchNames.has(branch) || openPrs.some((pr) => pr.headRefName === branch) || sessions.some((session) => session.name.includes(branch.replace('feature/', '')))) continue;
      try {
        // Not `safely`: a status that failed or was refused is no clean worktree.
        const dirty = await runner.run('git', ['status', '--porcelain', '--ignore-submodules=dirty'], worktree.path);
        if (dirty.trim()) continue;
        const keep = await runner.keepWorkspace?.(worktree.path, root);
        if (keep) {
          fixes.errors.push(`${worktree.path}: kept, ${keep}`);
          continue;
        }
        const du = await safely(runner, 'du', ['-sk', worktree.path], root);
        const freedBytes = Number(du.trim().split(/\s+/)[0] ?? 0) * 1024;
        await runner.run('git', ['worktree', 'remove', worktree.path], await worktreeAdminDir(root), await cleanRemovalEnv(worktree.path));
        fixes.workspacesRemoved.push({ path: worktree.path, freedBytes });
        availableGb = parseDiskAvailableGb(await safely(runner, 'df', ['-Pk', root], root));
      } catch (error) {
        fixes.errors.push(`${worktree.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const needsAttention = commits.length > 0 || tree.files.length > 0 || prs.some((pr) => pr.blocking !== 'clean')
    || problems.length > 0 || zombies.length > 0 || staleBranches.length > 0 || staleWorktreeRows.length > 0
    || availableGb < thresholdGb || fixes.errors.length > 0;
  const report: HygieneReport = {
    generatedAt: new Date().toISOString(), root, skipped: [...skipped],
    push: { ahead: commits.length, commits }, tree, prs,
    agents: { counts, problems }, sessions: { total: sessions.length, zombies },
    branches: { stale: staleBranches }, workspaces: { stale: staleWorktreeRows.map((row) => row.path) },
    disk: { availableGb, thresholdGb, urgent: availableGb < thresholdGb }, fixes,
    needsAttention,
  };
  return report;
}
