/**
 * PAN-7991: removes the work folder of a finished ticket 3 days after the ticket was closed.
 *
 * The close-out and the closed-issue reaper remove most folders right after the close. This hourly pass is for the ones
 * that were left, for example because of pictures in `.tmp/`. It asks, in this order, and the first reason keeps the folder:
 *
 * 1. the ticket was closed at least 3 days ago, by the date of its tracker;
 * 2. a merged pull request covers its commits;
 * 3. no work would be lost, in no repository of the workspace and not beside them, and nobody keeps the folder on purpose;
 * 4. nobody uses it (`workspaces/folder-use.ts`);
 * 5. git would agree: only files that Overdeck wrote are untracked, nothing is changed, no worktree is locked;
 * 6. the tracker once more, right before the removal. Then the records are copied (`workspaces/kept-records.ts`).
 *
 * Git removes each worktree itself, never with force, so it has the last word. The branches stay. A reason goes to the
 * activity feed and is stored nowhere else. What is remembered here is only when to ask a tracker or a forge again.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

import { emitActivityEntryPortable } from '../activity-logger.js';
import { registeredWorktreeGitEnv } from '../git/trusted-git-env.js';
import { cleanRemovalEnv, worktreeAdminDir } from '../git/worktree-admin.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { withNetworkLane } from '../network/network-call.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';
import { getProjectSync } from '../projects.js';
import { isIssueOurs } from '../projects/responsible.js';
import { parsePorcelainStatusEntries } from '../state-plane.js';
import { trackerGaveNoAnswer } from '../tracker/missing-answer.js';
import { teardownWorkspaceDockerByName } from '../workspace-manager/docker.js';
import { isExternalReviewWorktree } from '../workspace-manager/issue-members.js';
import { checkSpanningTeardown, removeEmptyParents } from '../workspace-manager/member-teardown.js';
import { removeWorkspaceDirectory } from '../workspace-manager/remove-directory.js';
import { removeWorkspaceNetwork } from '../workspace-manager/remove-network.js';
import { collectClosedIssueWorkspaces, type ClosedIssueWorkspaceReport, type ClosedIssueWorkspaceRow } from '../workspaces/closed-issue-workspaces.js';
import { folderUse } from '../workspaces/folder-use.js';
import { findCheckoutsInTmp } from '../workspaces/ignored-work.js';
import { keepFolderRecords, whyRecordsStay } from '../workspaces/kept-records.js';
import { isOverdeckRuntimeFile } from '../workspaces/overdeck-runtime-files.js';
import { loadOverdeckWrittenPaths } from '../workspaces/overdeck-written-paths.js';
import { commitsLostByBranchRemoval, reportKeptWorkspace, workLostByRemoval } from '../workspaces/removal-guard.js';
import { retireIssueWorkspaceRow } from '../workspaces/retire-issue-row.js';
import { settleWorkspaceCheckouts, uncommittedWorkPaths, type SettledCheckouts } from '../workspaces/uncommitted-work.js';
import { flushAdvisoryFollowupsBeforeReap } from './advisory-followup-patrol.js';
import { loadCloisterConfigSync } from './config.js';
import { readLiveTrackerIssue } from './issue-closed.js';

const execFileAsync = promisify(execFile);

const DAY_MS = 24 * 60 * 60_000;
const WAIT_MS = 3 * DAY_MS;
/** Git deletes up to 1.5 GB here. Ending it halfway would leave half a folder that git still lists. */
const REMOVE_TIMEOUT_MS = 15 * 60_000;
const GIT_OPTIONS = { encoding: 'utf-8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 } as const;

/** A folder stays: with a reason, or in silence because its time has not come. */
class Stays extends Error {
  constructor(readonly reason: string | null) { super(reason ?? 'not due'); }
}

/** Lives as long as the process. An issue that is no longer among the closed ones loses its entries. */
export class RemovalMemory {
  /** What the tracker said. `closedAt` is null without a usable date; then it is asked again after a day. */
  readonly closes = new Map<string, { closedAt: number | null; reason: string | null; askedAt: number }>();
  /** The merge check, for the HEAD of every checkout. */
  readonly merges = new Map<string, { heads: string; reason: string | null; askedAt: number }>();
  /** Since when an issue rests whose removal failed after the tracker or the forge was asked. */
  readonly rests = new Map<string, number>();

  forgetIf(isGone: (issueId: string) => boolean): void {
    for (const map of [this.closes, this.merges, this.rests]) for (const id of map.keys()) if (isGone(id)) map.delete(id);
  }
}
const processMemory = new RemovalMemory();

const DEFAULTS = {
  closedIssues: (): Promise<Pick<ClosedIssueWorkspaceReport, 'rows' | 'trackerReadsPaused'>> => collectClosedIssueWorkspaces({ dirSize: async () => null }),
  readIssue: (issueId: string) => readLiveTrackerIssue(issueId),
  commitsLost: (issueId: string, projectPath: string) => commitsLostByBranchRemoval(issueId, projectPath),
  use: (folder: string, issueId: string) => folderUse(folder, issueId),
  removeDocker: (issueLower: string): Promise<unknown> => teardownWorkspaceDockerByName(issueLower, { wipeVolumes: 'caches' }),
  removeNetwork: async (projectKey: string, issueLower: string, folder: string): Promise<unknown> => {
    const project = getProjectSync(projectKey);
    return project && removeWorkspaceNetwork(project, issueLower, folder);
  },
  report: (issueId: string, folder: string, reason: string) => reportKeptWorkspace(issueId, folder, reason),
  announce: (issueId: string, message: string): Promise<unknown> =>
    emitActivityEntryPortable({ source: 'cloister', level: 'info', audience: 'timeline', issueId, message }),
  now: () => Date.now(),
  memory: processMemory,
};
export type FinishedFolderDeps = typeof DEFAULTS;

const firstLine = (error: unknown): string => {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return ((typeof stderr === 'string' && stderr.trim()) || (error instanceof Error ? error.message : String(error))).split('\n')[0] ?? '';
};
const isInside = (root: string, path: string): boolean => path === root || path.startsWith(root + sep);
const git = async (args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> =>
  (await execFileAsync('git', args, { ...GIT_OPTIONS, cwd, ...(env ? { env } : {}) })).stdout;

/** Asks the tracker. Throws {@link Stays} unless it says that the ticket was closed at least 3 days ago. */
async function askTracker(issueId: string, { readIssue, memory, now }: FinishedFolderDeps): Promise<void> {
  try {
    const { state, closedAt } = await withGitHubEvent('clean-up', issueId, () => withNetworkLane('foreground', () => readIssue(issueId)));
    const time = closedAt ? Date.parse(closedAt) : NaN;
    memory.closes.set(issueId, {
      closedAt: Number.isNaN(time) ? null : time, askedAt: now(),
      reason: state === 'closed' && Number.isNaN(time) ? 'the tracker does not say when the ticket was closed' : null,
    });
  } catch (error) {
    // Not asked, or no answer: that says nothing about the ticket.
    if (trackerGaveNoAnswer(error)) throw new Stays(null);
    memory.closes.set(issueId, { closedAt: null, askedAt: now(), reason: `the tracker gave no clear answer: ${firstLine(error)}` });
  }
  assertDue(issueId, memory, now());
}

function assertDue(issueId: string, memory: RemovalMemory, now: number): void {
  const close = memory.closes.get(issueId);
  if (!close?.closedAt || now - close.closedAt < WAIT_MS) throw new Stays(close?.reason ?? null);
}

async function assertMerged(row: ClosedIssueWorkspaceRow, settled: SettledCheckouts, { commitsLost, memory, now }: FinishedFolderDeps): Promise<void> {
  const heads = (await Promise.all(settled.checkouts.map(async (dir) =>
    `${dir} ${(await git(['rev-parse', '--verify', '--quiet', 'HEAD'], dir, settled.envs.get(dir)).catch(() => '')).trim()}`))).sort().join('\n');
  let known = memory.merges.get(row.issueId);
  if (known?.heads !== heads || now() - known.askedAt >= DAY_MS) {
    known = { heads, reason: await withGitHubEvent('clean-up', row.issueId, () => commitsLost(row.issueId, row.projectPath)), askedAt: now() };
    memory.merges.set(row.issueId, known);
  }
  if (known.reason) throw new Stays(`no merged pull request: ${known.reason}`);
}

/**
 * The files that no `git status` lists, because the folder itself is no checkout: the wrapper of an older polyrepo
 * workspace, or a folder that lost its `.git`. They go only when Overdeck wrote them. In a wrapper its `.tmp/` goes too,
 * since the records take it along.
 */
async function assertNoLooseFiles(folder: string, issueId: string, checkouts: readonly string[]): Promise<void> {
  if (checkouts.includes(folder)) return;
  const isWrapper = checkouts.length > 0;
  const written = isWrapper ? await loadOverdeckWrittenPaths(folder, issueId) : new Set<string>();
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(folder, path);
      if (checkouts.includes(path)) continue;
      if (isWrapper && name === '.tmp' && entry.isDirectory()) {
        const [repository] = await findCheckoutsInTmp(folder, ['.tmp/']);
        if (repository) throw new Stays(`a git repository in the .tmp/ folder of ${folder}: ${repository}`);
      } else if (entry.isDirectory()) {
        await visit(path);
      } else if (!entry.isFile() || !(isOverdeckRuntimeFile(name) || written.has(name))) {
        throw new Stays(isWrapper
          ? `it holds a file outside of its repositories that Overdeck did not write: ${name}`
          : 'it is no git worktree, and it holds files that Overdeck did not write');
      }
    }
  };
  await visit(folder);
}

interface ListedWorktree { dir: string; adminDir: string; locked: string | null }

async function listWorktrees(adminDir: string): Promise<ListedWorktree[]> {
  return (await git(['worktree', 'list', '--porcelain'], adminDir)).split('\n\n').flatMap((block) => {
    const lines = block.split('\n');
    const dir = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const locked = lines.find((line) => line === 'locked' || line.startsWith('locked '));
    return dir ? [{ dir, adminDir, locked: locked === undefined ? null : locked.slice('locked '.length) }] : [];
  });
}

interface PlannedWorktree extends ListedWorktree { ownFiles: string[] }

/** The worktrees in `roots`, the innermost first and those of the workspace folder last. Git must agree to remove each one. */
async function planRemoval(issueId: string, roots: readonly string[], settled: SettledCheckouts): Promise<PlannedWorktree[]> {
  const envs = new Map<string, NodeJS.ProcessEnv>();
  const listed = new Map<string, ListedWorktree>();
  for (const [dir, env] of settled.envs) {
    const path = await realpath(dir);
    envs.set(path, env);
    const adminDir = await worktreeAdminDir(dir, env);
    if (isInside(path, await realpath(adminDir))) throw new Stays(`${dir} is no worktree of a registered checkout`);
    for (const worktree of await listWorktrees(adminDir)) {
      if (existsSync(worktree.dir) && roots.some((root) => isInside(root, worktree.dir))) listed.set(worktree.dir, worktree);
    }
  }
  const missing = [...envs.keys()].find((dir) => !listed.has(dir));
  if (missing) throw new Stays(`git does not list ${missing} as a worktree`);

  const [home] = roots;
  const written = await loadOverdeckWrittenPaths(home!, issueId);
  const rank = (dir: string): number => (isInside(home!, dir) ? 1 : 0);
  const worktrees = [...listed.values()].sort((a, b) => rank(a.dir) - rank(b.dir) || b.dir.length - a.dir.length);
  const plan: PlannedWorktree[] = [];
  for (const worktree of worktrees) {
    const { dir, locked } = worktree;
    if (locked !== null) throw new Stays(`its git worktree ${dir} is locked${locked ? `: ${locked}` : ''}`);
    const status = await git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], dir, envs.get(dir) ?? await registeredWorktreeGitEnv(issueId, dir));
    // A worktree inside this one is removed first.
    const entries = parsePorcelainStatusEntries(status).filter(({ path }) => !listed.has(join(dir, path.replace(/\/+$/, ''))));
    const works = uncommittedWorkPaths(status, dir === home ? written : undefined);
    const refused = entries.find((entry) => entry.status !== '??' || works.includes(entry.path));
    if (refused) throw new Stays(`git would not remove ${dir}: ${refused.path} is ${refused.status === '??' ? 'untracked' : 'changed'}`);
    plan.push({ ...worktree, ownFiles: entries.map(({ path }) => join(dir, path)) });
  }
  return plan;
}

async function removeWorktree({ dir, adminDir, ownFiles }: PlannedWorktree): Promise<void> {
  const env = await cleanRemovalEnv(dir);
  for (const file of ownFiles) {
    await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
  let refusal = 'git gave no message';
  await execFileAsync('git', ['worktree', 'remove', dir], { ...GIT_OPTIONS, timeout: REMOVE_TIMEOUT_MS, cwd: adminDir, ...(env ? { env } : {}) })
    .catch((error: unknown) => { refusal = firstLine(error); });
  // The exit code does not say whether git refused: it also fails when git agreed and could not delete one of the files.
  if ((await listWorktrees(adminDir)).some((worktree) => worktree.dir === dir)) throw new Stays(`git did not remove ${dir}: ${refusal}`);
  if (existsSync(dir)) await removeWorkspaceDirectory(dir);
}

/** Removes the folder of one closed issue, or throws {@link Stays}. Gives what could not be cleaned up beside the folder. */
async function removeFolder(row: ClosedIssueWorkspaceRow, folder: string, deps: FinishedFolderDeps): Promise<string[]> {
  const { issueId } = row;
  const issueLower = issueId.toLowerCase();
  const { memory, now } = deps;
  const known = memory.closes.get(issueId);
  if (known && (known.closedAt !== null || now() - known.askedAt < DAY_MS)) assertDue(issueId, memory, now());
  else await askTracker(issueId, deps);
  if (now() - (memory.rests.get(issueId) ?? -Infinity) < DAY_MS) throw new Stays(null);
  if (row.membershipError) throw new Stays(`cannot read the member projects of the issue: ${row.membershipError}`);

  if ((await lstat(folder)).isSymbolicLink()) throw new Stays('it is a link to another folder');
  const settled = await settleWorkspaceCheckouts(folder, issueId);
  await assertMerged(row, settled, deps);

  const lost = await workLostByRemoval(folder, issueId, 'merged', { tmpIsKept: true });
  if (lost) throw new Stays(lost);
  await assertNoLooseFiles(folder, issueId, settled.checkouts);

  const members = (row.members ?? []).filter((member) => existsSync(member.dir));
  const roots = await Promise.all([folder, ...members.map((member) => member.dir)].map((dir) => realpath(dir)));
  for (const dir of roots) {
    const use = await deps.use(dir, issueId);
    if (use) throw new Stays(use);
  }
  const plan = await planRemoval(issueId, roots, settled);
  const tooMuch = await whyRecordsStay(issueId, folder);
  if (tooMuch) throw new Stays(`its records cannot be copied: ${tooMuch}`);

  // From here on a tracker or a forge is asked, so what fails now is tried again only after a day.
  memory.rests.set(issueId, now());
  if ((row.members ?? []).length > 0) {
    // Asks the forge about every member, so it comes after all that this computer knows by itself.
    const gate = await withGitHubEvent('clean-up', issueId, () => checkSpanningTeardown(issueId, folder, { tmpIsKept: true }));
    if (gate.kind !== 'ready') throw new Stays(gate.kind === 'refused' ? gate.reason : 'its member projects are not recorded any more');
  }
  await askTracker(issueId, deps);
  await flushAdvisoryFollowupsBeforeReap(issueId, folder);
  try {
    await keepFolderRecords(issueId, folder);
  } catch (error) {
    throw new Stays(`its records could not be copied: ${firstLine(error)}`);
  }

  for (const worktree of plan) {
    await removeWorktree(worktree);
    if (!isInside(roots[0]!, worktree.dir)) await removeEmptyParents(worktree.dir);
  }
  // What is left: the wrapper of a polyrepo workspace, or a folder that was no worktree.
  if (existsSync(folder)) {
    // Git does not look at these files, so look again for one that is new.
    await assertNoLooseFiles(folder, issueId, settled.checkouts);
    await removeWorkspaceDirectory(folder);
  }
  memory.forgetIf((id) => id === issueId);

  const failures: string[] = [];
  const cleanUp = async (what: string, run: () => Promise<unknown>): Promise<void> => {
    await run().catch((error: unknown) => { failures.push(`${what} of ${issueId}: ${firstLine(error)}`); });
  };
  await cleanUp('Docker stack', () => deps.removeDocker(issueLower));
  await cleanUp('network names', () => deps.removeNetwork(row.projectKey, issueLower, folder));
  await cleanUp('workspace row', () => retireIssueWorkspaceRow(issueId));
  await cleanUp('activity entry', () => deps.announce(issueId, `Overdeck removed the work folder of ${issueId}, 3 days after it was closed. The branch is kept.`));
  return failures;
}

/** One pass over the folders of the closed issues, one at a time. Gives one line per folder that it removed or keeps for a reason. */
export async function removeFinishedFolders(given: Partial<FinishedFolderDeps> = {}): Promise<string[]> {
  if (isDeaconGloballyPaused() || !loadCloisterConfigSync().close_out?.remove_workspace) return [];
  const deps: FinishedFolderDeps = { ...DEFAULTS, ...given };
  const { rows, trackerReadsPaused } = await deps.closedIssues();
  // The dashboard did not answer: that says nothing about the issues.
  if (rows.length === 0 && trackerReadsPaused) return [];
  const closed = new Set(rows.map((row) => row.issueId));
  deps.memory.forgetIf((id) => !closed.has(id));

  const actions: string[] = [];
  for (const row of rows) {
    // Strike and slot folders have their own clean-up.
    const folder = row.paths.find((path) => basename(path) === `feature-${row.issueId.toLowerCase()}`);
    if (!folder || !isIssueOurs(row.issueId) || isExternalReviewWorktree(folder)) continue;
    try {
      const failures = await withGitHubCaller('close-out', () => removeFolder(row, folder, deps));
      actions.push(`removed ${folder}`, ...failures.map((failure) => `could not clean up the ${failure}`));
    } catch (error) {
      const reason = error instanceof Stays ? error.reason : firstLine(error);
      if (reason === null) continue;
      await deps.report(row.issueId, folder, reason);
      actions.push(`kept ${folder}: ${reason}`);
    }
  }
  return actions;
}
