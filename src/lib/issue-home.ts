/**
 * The home project of a ticket (PAN-7807): which one it is, how to choose it, and what to suggest.
 *
 * Ownership. A prefix can be shared by several registered projects; each of its tickets runs in one
 * of them, its home. `resolveProjectFromIssueSync` answers the home to every reader. This module is
 * for the doors: `requireIssueHome` before the first write of a start, and `setIssueHome`, the only
 * way to choose or change a home. The value lives in the issue's membership record
 * (`workspace-manager/issue-members.ts`), which this module imports and never the reverse.
 *
 * Moving. A home that has work stays: `setIssueHome` refuses while another project that shares the
 * prefix (or the old home) has the ticket's workspace, its branch or attached members, and while the
 * old home has an open pull request on that branch. The forge is asked only when a different home is
 * stored, and a read that fails refuses.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';

import { getForgeAdapter } from './forge.js';
import { extractPrefix, parseIssueId } from './issue-id.js';
import { forgetStoredHome, homeWorkspacePath, issueMembersDir, listNames, missingHomeText, readStoredHome } from './issue-home-record.js';
import { issueProjectPath } from './issue-project-path.js';
import { getIssueDraftPath } from './pan-dir/drafts.js';
import { findSpecByIssue } from './pan-dir/specs.js';
import { resolveConfiguredRepos, type ResolvedProjectRepo } from './project-repos.js';
import { getIssuePrefix, getProjectSync, listProjectsSync, projectsForPrefix, resolveProjectFromIssueSync, type ProjectConfig, type ResolvedProject } from './projects.js';
import { issuesRepoStop, issueTicketsProblem } from './projects/issues-repo.js';
import {
  IssueHomeMissingError,
  normalizeRepoPath,
  readIssueMembersSync,
  registryRepositoryIdentity,
  withIssueRecordLock,
  writeIssueRecord,
} from './workspace-manager/issue-members.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;

export type IssueHomeStatus =
  | { kind: 'home'; project: ResolvedProject }
  | { kind: 'missing'; prefix: string; sharers: Array<{ key: string; name: string }>; message: string }
  | { kind: 'unclaimed' };

/** Thrown when a home cannot be chosen; the message names what was found and where. */
export class IssueHomeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssueHomeRefusedError';
  }
}

interface Claimant { key: string; config: ProjectConfig }

/**
 * Whether the ticket has a home, for a door that starts or writes something. Beyond the resolver it
 * compares the stored home when one claimant of the prefix is left: work that was chosen for a
 * project that left the prefix must not move to the last one without a word.
 */
export function issueHomeStatus(issueId: string): IssueHomeStatus {
  const prefix = extractPrefix(issueId);
  const claimants = prefix ? projectsForPrefix(prefix) : [];
  if (!prefix || claimants.length === 0) return { kind: 'unclaimed' };
  const project = resolveProjectFromIssueSync(issueId);
  const stored = readStoredHome(issueId);
  if (project && (stored.kind !== 'home' || stored.home === project.projectKey)) return { kind: 'home', project };
  return {
    kind: 'missing',
    prefix,
    sharers: claimants.map(({ key, config }) => ({ key, name: config.name })),
    message: missingHomeText(issueId, prefix, claimants.map(({ key }) => key)),
  };
}

/**
 * The ticket's home, or null when no project claims its prefix. Throws `IssueHomeMissingError` when it has none,
 * and when `issues_repo` is wrong (PAN-8020): a caller would take "no GitHub issue" for a ticket of another tracker.
 */
export function requireIssueHome(issueId: string): ResolvedProject | null {
  const problem = issueTicketsProblem(issueId);
  if (problem) throw new IssueHomeMissingError(issueId, problem);
  const status = issueHomeStatus(issueId);
  if (status.kind === 'missing') throw new IssueHomeMissingError(issueId, status.message);
  return status.kind === 'home' ? status.project : null;
}

/**
 * Refuses a private ticket whose workspace is older than `issues_repo` (PAN-8090): its number means another issue now.
 * An id that is no issue (a conversation, the Flywheel) passes.
 */
export function assertTicketStartable(issueId: string): void {
  const stop = parseIssueId(issueId ?? '') ? issuesRepoStop(issueId) : null;
  if (stop) throw new IssueHomeMissingError(issueId, stop);
}

/** `requireIssueHome` for a door that starts something, before its first write. */
export function requireStartableIssue(issueId: string): ResolvedProject | null {
  const home = requireIssueHome(issueId);
  assertTicketStartable(issueId);
  return home;
}

/**
 * The folder that a door starts, changes or deletes the ticket in. Throws `IssueHomeMissingError`,
 * which a route answers as 409, for a ticket without a home and for a prefix that no project claims.
 */
export function requireIssueProjectPath(issueId: string): string {
  const path = requireIssueHome(issueId)?.projectPath ?? issueProjectPath(issueId);
  if (path) return path;
  throw new IssueHomeMissingError(issueId, `No registered project has the prefix ${extractPrefix(issueId) ?? issueId} of ${issueId}. Add the project with pan project add, or set its issue_prefix in projects.yaml.`);
}

/**
 * The registered folder of the ticket's project, where `createWorkspace` puts its workspaces. It
 * differs from `requireIssueProjectPath` only when the project's `issue_routing` has a default.
 */
export function requireIssueProjectRoot(issueId: string): string {
  const home = requireIssueHome(issueId);
  return (home && getProjectSync(home.projectKey)?.path) || requireIssueProjectPath(issueId);
}

export interface SharedPrefixHomes {
  /** Upper-case prefix → the projects that share it. A prefix of one project has no entry. */
  shared: Record<string, Array<{ key: string; name: string }>>;
  /** Upper-case ticket → the key of its home, for each ticket of those prefixes that has one. */
  homes: Record<string, string>;
}

/** The folder's entries; none when it does not exist. */
async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

/** Every shared prefix and every known home of its tickets: a stored one, or the one that a workspace gives. */
export async function sharedPrefixHomes(): Promise<SharedPrefixHomes> {
  const claimants = new Map<string, Claimant[]>();
  for (const { config } of listProjectsSync()) {
    for (const prefix of [getIssuePrefix(config), ...(config.issue_prefixes ?? [])]) {
      if (!prefix || claimants.has(prefix.toUpperCase())) continue;
      const sharers = projectsForPrefix(prefix);
      if (sharers.length > 1) claimants.set(prefix.toUpperCase(), sharers);
    }
  }
  const shared = Object.fromEntries([...claimants].map(([prefix, sharers]) => [prefix, sharers.map(({ key, config }) => ({ key, name: config.name }))]));
  if (claimants.size === 0) return { shared, homes: {} };

  const workspaceDirs = new Set([...claimants.values()].flat().map(({ config }) => dirname(homeWorkspacePath(config, 'x'))));
  const [records, ...workspaces] = await Promise.all([issueMembersDir(), ...workspaceDirs].map(namesIn));
  const tickets = new Set([
    ...records!.flatMap((name) => (name.endsWith('.json') ? [name.slice(0, -'.json'.length)] : [])),
    ...workspaces.flat().flatMap((name) => (name.startsWith('feature-') ? [name.slice('feature-'.length)] : [])),
  ].map((id) => id.toUpperCase()));
  const homes: Record<string, string> = {};
  for (const id of tickets) {
    if (!claimants.has(extractPrefix(id) ?? '')) continue;
    const home = resolveProjectFromIssueSync(id);
    if (home) homes[id] = home.projectKey;
  }
  return { shared, homes };
}

export type MissingIssueHome = Pick<Extract<IssueHomeStatus, { kind: 'missing' }>, 'sharers' | 'message'>;

/**
 * What a door that answers outside this machine (Slack, Google Chat, Linear, Rally, GitHub) says for
 * a ticket without a usable home, else null. The message names no path of this machine, and it has no
 * angle brackets, which those places would read as a tag or a link.
 */
export function missingHomeForOutside(issueId: string): MissingIssueHome | null {
  const status = issueHomeStatus(issueId);
  if (status.kind !== 'missing') return null;
  const stored = readStoredHome(issueId);
  const message = stored.kind === 'unreadable' ? status.message.replace(stored.path, basename(stored.path)) : status.message;
  return { sharers: status.sharers, message: message.replace('=<project>', '=PROJECT') };
}

function reposOf({ key, config }: Claimant, issueId: string): ResolvedProjectRepo[] {
  return resolveConfiguredRepos(key, config.path, config, issueId);
}

/** The ticket's local and `origin` branches in one checkout, as git last saw them. A folder without a repository has none. */
async function branchesIn(repo: ResolvedProjectRepo): Promise<string[]> {
  if (!existsSync(repo.repoPath)) return [];
  const args = ['for-each-ref', '--format=%(refname:short)', `refs/heads/${repo.sourceBranch}`, `refs/remotes/origin/${repo.sourceBranch}`];
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: repo.repoPath, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
    return stdout.split('\n').filter(Boolean);
  } catch (error) {
    if (/not a git repository/i.test(String((error as { stderr?: string }).stderr))) return [];
    throw new IssueHomeRefusedError(`Overdeck could not check the branches in ${repo.repoPath}: ${(error as Error).message}`);
  }
}

/** What `project` holds of the ticket: its workspace and its branches, each as "the … in …". */
async function workIn(project: Claimant, issueId: string): Promise<Array<{ kind: 'workspace' | 'branch'; name: string; text: string }>> {
  const workspace = homeWorkspacePath(project.config, issueId);
  const found: Awaited<ReturnType<typeof workIn>> = existsSync(workspace)
    ? [{ kind: 'workspace', name: workspace, text: `the workspace ${workspace}` }]
    : [];
  for (const repo of reposOf(project, issueId)) {
    for (const branch of await branchesIn(repo)) found.push({ kind: 'branch', name: branch, text: `the branch ${branch} in ${repo.repoPath}` });
  }
  return found;
}

/** The open pull requests of the ticket's branch in the project's repositories. */
async function openPullRequestsIn(project: Claimant, issueId: string): Promise<string[]> {
  const identity = registryRepositoryIdentity(project.config);
  const urls: string[] = [];
  const repos = reposOf(project, issueId);
  for (const repo of repos) {
    const repository = repos.length === 1 && identity ? normalizeRepoPath(identity.slice(identity.indexOf(':') + 1)) : undefined;
    try {
      const open = await getForgeAdapter(repo.forge).discoverArtifact({ sourceBranch: repo.sourceBranch, cwd: repo.repoPath, ...(repository ? { repository } : {}) });
      if (open) urls.push(open.url ?? `#${open.id}`);
    } catch (error) {
      throw new IssueHomeRefusedError(`Overdeck could not check the open pull requests of ${repository ?? repo.repoPath}: ${(error as Error).message}`);
    }
  }
  return urls;
}

/** Choose the home of a ticket. Throws `IssueHomeRefusedError`, and then the stored home is as it was. */
export async function setIssueHome(issueId: string, key: string): Promise<void> {
  const id = issueId.toUpperCase();
  const prefix = extractPrefix(id);
  const claimants = prefix ? projectsForPrefix(prefix) : [];
  if (!prefix || claimants.length === 0) throw new IssueHomeRefusedError(`${id} belongs to no registered project, so it needs no home.`);
  if (!claimants.some((claimant) => claimant.key === key)) {
    throw new IssueHomeRefusedError(`${key} does not use the prefix ${prefix}. The home of ${id} can be ${listNames(claimants.map((claimant) => claimant.key))}.`);
  }
  await withIssueRecordLock(id, async () => {
    forgetStoredHome(id);
    const stored = readStoredHome(id);
    if (stored.kind === 'unreadable') throw new IssueHomeRefusedError(missingHomeText(id, prefix, claimants.map((claimant) => claimant.key)));
    if (stored.kind === 'home' && stored.home === key) return;
    if (stored.kind === 'none' && claimants.length === 1) return;
    // A workspace already makes `key` the home: storing that moves nothing.
    if (stored.kind === 'home' || resolveProjectFromIssueSync(id)?.projectKey !== key) {
      await refuseWhenWorkElsewhere(id, key, claimants, stored.kind === 'home' ? stored.home : null);
    }
    // The checks can outlast the lock's stale time, so the record must still say what they were made for.
    forgetStoredHome(id);
    const now = readStoredHome(id);
    if (now.kind !== stored.kind || (now.kind === 'home' && stored.kind === 'home' && now.home !== stored.home)) {
      throw new IssueHomeRefusedError(`The home of ${id} was changed meanwhile. Look at it and try again.`);
    }
    await writeIssueRecord(id, { version: 1, issue: id, home: key, members: [] });
  });
}

async function refuseWhenWorkElsewhere(id: string, key: string, claimants: readonly Claimant[], oldHome: string | null): Promise<void> {
  const found: string[] = [];
  const members = readIssueMembersSync(id)?.members.map((member) => member.key) ?? [];
  if (members.length > 0) found.push(`${oldHome} is its home with the attached projects ${listNames(members)}`);
  const others = claimants.filter((claimant) => claimant.key !== key);
  const oldConfig = oldHome ? getProjectSync(oldHome) : null;
  if (oldHome && oldConfig && !others.some((claimant) => claimant.key === oldHome)) others.push({ key: oldHome, config: oldConfig });
  for (const project of others) {
    const work = (await workIn(project, id)).map(({ text }) => text);
    if (work.length > 0) found.push(`${project.key} has ${listNames(work)}`);
  }
  // The forge is asked last, and only when nothing on this machine has refused already.
  if (found.length === 0 && oldHome && oldConfig) {
    const urls = await openPullRequestsIn({ key: oldHome, config: oldConfig }, id);
    if (urls.length > 0) found.push(`${oldHome} has the open pull request ${listNames(urls)}`);
  }
  if (found.length > 0) throw new IssueHomeRefusedError(`${id} cannot have the home project ${key}: ${found.join('; ')}.`);
}

/**
 * Store `key` as the home of a ticket that has no stored one. For a prefix that a second project is
 * about to join: its tickets keep the project that had the prefix alone. True when it was stored.
 */
export async function keepIssueHome(issueId: string, key: string): Promise<boolean> {
  const id = issueId.toUpperCase();
  return withIssueRecordLock(id, async () => {
    forgetStoredHome(id);
    const stored = readStoredHome(id);
    if (stored.kind === 'unreadable') throw new IssueHomeRefusedError(`The record ${stored.path} of ${id} cannot be read. An operator must repair that file.`);
    if (stored.kind === 'home') return false;
    await writeIssueRecord(id, { version: 1, issue: id, home: key, members: [] });
    return true;
  });
}

/**
 * Keep the project that a workspace is about to be created in as the ticket's home, so that the home
 * outlives the workspace. Only for a prefix that several projects share. Never moves a stored home.
 */
export async function storeWorkspaceHome(issueId: string, projectPath: string): Promise<void> {
  const prefix = extractPrefix(issueId);
  if (!prefix || projectsForPrefix(prefix).length < 2) return;
  const key = listProjectsSync().find(({ config }) => config.path === projectPath)?.key;
  if (!key) return;
  const stored = readStoredHome(issueId);
  if (stored.kind === 'home' && stored.home !== key) {
    throw new IssueHomeRefusedError(`${issueId.toUpperCase()} has the home project ${stored.home}, so its workspace cannot be created in ${key}.`);
  }
  await setIssueHome(issueId, key);
}

/** The one sharer for which `evidence` holds, with its reason; null when none or several do, or a read failed. */
async function onlySharer(
  sharers: readonly Claimant[],
  evidence: (sharer: Claimant) => Promise<string | null>,
): Promise<{ key: string; reason: string } | null> {
  const found: Array<{ key: string; reason: string }> = [];
  try {
    for (const sharer of sharers) {
      const reason = await evidence(sharer);
      if (reason) found.push({ key: sharer.key, reason });
    }
  } catch {
    return null; // A suggestion on half the evidence could name the wrong project.
  }
  return found.length === 1 ? found[0]! : null;
}

/**
 * The likely home of a ticket that has none: the only sharer with a workspace or branch of it, else
 * the only one with a draft or spec, else the only one that a label names. Never stored here.
 */
export async function suggestIssueHome(id: string, labels: string[]): Promise<{ key: string; reason: string } | null> {
  const status = issueHomeStatus(id);
  if (status.kind !== 'missing') return null;
  const sharers = projectsForPrefix(status.prefix);
  return await onlySharer(sharers, async (sharer) => {
    const [work] = await workIn(sharer, id);
    return work ? `${sharer.key} has the ${work.kind} ${work.name}` : null;
  }) ?? await onlySharer(sharers, async ({ key, config }) => (
    existsSync(getIssueDraftPath(config.path, id)) || await Effect.runPromise(findSpecByIssue(config.path, id))
      ? `${key} has a draft or a spec for it` : null
  )) ?? await onlySharer(sharers, async ({ key, config }) => {
    const label = labels.find((name) => [key, config.name].some((known) => known.toLowerCase() === name.toLowerCase()));
    return label ? `the ticket has the label ${label}` : null;
  });
}
