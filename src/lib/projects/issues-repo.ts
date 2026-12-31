/**
 * Tickets in one GitHub repository, code in another one (PAN-8020).
 *
 * `issues_repo` names the tickets repository of a project and `github_repo` its code repository. Without
 * `issues_repo`, or with the same value in both, everything is in `github_repo`, as before. Callers that have an
 * issue id ask `resolveGitHubIssue` (the ticket) or `resolveGitHubPullRequestRepo` (the code) in `tracker-utils.ts`;
 * this module is for callers that have a project.
 *
 * A wrong value fails closed: its tickets are no issues of any repository, and nothing is read or written for them.
 * It never falls back to `github_repo`, where the same number is an unrelated issue.
 */
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { extractPrefix, parseIssueId } from '../issue-id.js';
import { homeWorkspacePath, listNames } from '../issue-home-record.js';
import { prefixFacts, prefixFactsForIssue, projectIssuePrefixes, ticketTrackerOutsideGitHub, type PrefixFacts } from '../project-tracker-type.js';
import { getIssuePrefix, loadProjectsConfigSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { holdsWork, isFromBeforeIssuesRepo, writeTicketsMark } from './tickets-mark.js';

export interface GitHubRepository { owner: string; repo: string }

const same = (a: string | undefined, b: string | undefined): boolean => a?.toLowerCase() === b?.toLowerCase();
const slugOf = (repository: GitHubRepository | null): string | undefined => (repository ? `${repository.owner}/${repository.repo}` : undefined);

/** `issues_repo` as a repository, or null when it is not `owner/repo`. */
export function parseIssuesRepo(value: unknown): GitHubRepository | null {
  const [, owner, repo] = /^([\w.-]+)\/([\w.-]+)$/.exec(typeof value === 'string' ? value.trim() : '') ?? [];
  return owner && repo ? { owner, repo } : null;
}

/** The repository of the branches, pull requests, checks and merges. */
export function codeRepositoryOf(project: ProjectConfig): GitHubRepository | null {
  const [owner, repo] = project.github_repo?.split('/') ?? [];
  return owner && repo ? { owner, repo } : null;
}

/**
 * Whether `issues_repo` moves the tickets out of `github_repo`. False when the tickets are in Jira, Linear or Rally:
 * then the setting is ignored. True for a value that is not `owner/repo`.
 */
export function hasOwnTicketsRepository(project: ProjectConfig): boolean {
  if (!project.issues_repo || ticketTrackerOutsideGitHub(project) !== null) return false;
  const tickets = parseIssuesRepo(project.issues_repo);
  return tickets === null || !same(slugOf(tickets), slugOf(codeRepositoryOf(project)));
}

/** The repository of the tickets. Null when it has none on GitHub, and for a value that is not `owner/repo`. */
export function ticketsRepositoryOf(project: ProjectConfig): GitHubRepository | null {
  if (hasOwnTicketsRepository(project)) return parseIssuesRepo(project.issues_repo);
  return ticketTrackerOutsideGitHub(project) === null ? codeRepositoryOf(project) : null;
}

/** `owner/repo` of the tickets. Null as in `ticketsRepositoryOf`: a caller then reads nothing. */
export const ticketsNameOf = (project: ProjectConfig): string | null => slugOf(ticketsRepositoryOf(project)) ?? null;

/** `owner/repo` of the code and of the tickets, each once: what is read from GitHub for this project. */
export function repositoryNamesOf(project: ProjectConfig): string[] {
  const names = [slugOf(codeRepositoryOf(project)), hasOwnTicketsRepository(project) ? slugOf(ticketsRepositoryOf(project)) : undefined];
  return names.filter((name) => name !== undefined);
}

/** Both repositories, for a read that must not go on with a wrong one: it throws with what is wrong. */
export function requireProjectRepositories(project: ProjectConfig): { code: GitHubRepository | null; tickets: GitHubRepository | null } {
  const code = codeRepositoryOf(project);
  const tickets = ticketsRepositoryOf(project);
  if (project.github_repo && !code) throw new Error(`Invalid github_repo for ${project.name}: ${project.github_repo}`);
  if (hasOwnTicketsRepository(project) && !tickets) throw new Error(`Invalid issues_repo for ${project.name}: ${String(project.issues_repo)}`);
  const prefix = getIssuePrefix(project);
  const problem = prefix ? prefixTicketsProblem(loadProjectsConfigSync().projects, prefix) : null;
  if (problem) throw new Error(`The tickets of ${project.name} are not read: ${problem}`);
  return { code, tickets };
}

/** Whether the tickets are kept apart from the code. A wrong `issues_repo` counts as split. */
export function isSplitProject(project: ProjectConfig): boolean {
  return hasOwnTicketsRepository(project) && (parseIssuesRepo(project.issues_repo) === null || Boolean(project.github_repo));
}

/** The split project of a ticket: its home, or without a home the first split project that claims its prefix. */
export function splitProjectOf(issueId: string): { key: string; project: ProjectConfig } | null {
  const claimants = prefixFactsForIssue(issueId)?.claimants ?? [];
  const split = claimants.filter(({ project }) => isSplitProject(project));
  if (split.length === 0 || claimants.length === 1) return split[0] ?? null;
  const home = resolveProjectFromIssueSync(issueId)?.projectKey;
  return (home ? split.find(({ key }) => key === home) : split[0]) ?? null;
}

/**
 * `owner/repo` of the code of a prefix whose tickets are apart from it, for a reader that has no ticket. Null when they
 * are not, and when several projects share the prefix but not the code.
 */
export function codeRepositoryOfPrefix(prefix: string): string | null {
  let claimants: PrefixFacts['claimants'];
  try {
    claimants = prefixFacts(loadProjectsConfigSync().projects, prefix)?.claimants ?? [];
  } catch {
    return null; // A registry that cannot be read names no split project.
  }
  const first = claimants[0] && slugOf(codeRepositoryOf(claimants[0].project));
  return first && claimants.every(({ project }) => isSplitProject(project) && same(slugOf(codeRepositoryOf(project)), first)) ? first : null;
}

/** Why the tickets of a prefix are in no repository, or null. Only `issues_repo` can cause it. */
function claimProblem(claimants: PrefixFacts['claimants']): string | null {
  const own = claimants.filter(({ project }) => hasOwnTicketsRepository(project));
  if (own.length === 0) return null;
  const wrong = own.find(({ project }) => parseIssuesRepo(project.issues_repo) === null);
  if (wrong) return `issues_repo of ${wrong.key} in projects.yaml is not owner/repo`;
  const first = slugOf(ticketsRepositoryOf(own[0]!.project));
  return claimants.every(({ project }) => same(slugOf(ticketsRepositoryOf(project)), first)) ? null
    : `${listNames(claimants.map(({ key }) => key))} share its prefix, but do not have the same issues_repo in projects.yaml`;
}

export function prefixTicketsProblem(projects: Record<string, ProjectConfig>, prefix: string): string | null {
  return claimProblem(prefixFacts(projects, prefix)?.claimants ?? []);
}

/** Why Overdeck reads and writes nothing for this ticket, or null. It names no repository, because it can be shown outside. */
export function issueTicketsProblem(issueId: string): string | null {
  const problem = claimProblem(prefixFactsForIssue(issueId)?.claimants ?? []);
  return problem && `Overdeck does not know the tickets repository of ${issueId.toUpperCase()}: ${problem}.`;
}

/**
 * Why no dashboard may act on this ticket, or null: its tickets repository is not known, or its id is from before
 * `issues_repo`. A workspace without the mark of this tickets repository is older than the setting, and its number means
 * an issue of the code repository.
 */
export function issuesRepoStop(issueId: string): string | null {
  const problem = issueTicketsProblem(issueId);
  if (problem) return problem;
  const split = splitProjectOf(issueId);
  if (!split) return null;
  const old = [homeWorkspacePath(split.project, issueId), join(split.project.path, 'workspaces', `feature-${issueId.toLowerCase()}-strike`)];
  return old.some((path) => isFromBeforeIssuesRepo(path, ticketsNameOf(split.project)))
    ? `Overdeck does not act on ${issueId.toUpperCase()}: its workspace is older than issues_repo of ${split.key}, so the number means another issue now. Remove that workspace, then start the ticket again.`
    : null;
}

/** Marks a new workspace of a private ticket with the tickets repository. False when the ticket is not private. */
export function markTicketsWorkspace(workspacePath: string, issueId: string): boolean {
  const split = splitProjectOf(issueId);
  const repository = split && ticketsNameOf(split.project);
  if (!repository) return false;
  writeTicketsMark(workspacePath, repository);
  return true;
}

export interface IssuesRepoProblem { key: string; problem: string; level: 'warn' | 'error' }

/** What is wrong with `issues_repo` in the registry, for `pan doctor`. Reads no folder. */
export function issuesRepoProblems(projects: Record<string, ProjectConfig>): IssuesRepoProblem[] {
  return Object.entries(projects).flatMap(([key, project]): IssuesRepoProblem[] => {
    if (!project.issues_repo) return [];
    const outside = ticketTrackerOutsideGitHub(project);
    if (outside) return [{ key, level: 'warn', problem: `${key}: issues_repo is ignored, because the tickets are in ${outside[0]!.toUpperCase()}${outside.slice(1)}.` }];
    const claim = projectIssuePrefixes(key, project).map((prefix) => prefixTicketsProblem(projects, prefix)).find(Boolean);
    if (claim) return [{ key, level: 'error', problem: `${key}: ${claim}, so Overdeck reads and writes none of these tickets.` }];
    const slug = slugOf(ticketsRepositoryOf(project));
    const others = Object.entries(projects).filter(([other, config]) => other !== key && same(slugOf(ticketsRepositoryOf(config)), slug)).map(([other]) => other);
    return others.length === 0 ? []
      : [{ key, level: 'error', problem: `${key}: the tickets repository ${slug} belongs to ${listNames(others)} too, so each ticket appears once per project.` }];
  });
}

/** The tickets of a project whose workspace folder passes `counts`. */
function workspaceTickets(key: string, project: ProjectConfig, counts: (folder: string) => boolean): string[] {
  const prefixes = projectIssuePrefixes(key, project);
  const folders = new Set([dirname(homeWorkspacePath(project, 'x')), join(project.path, 'workspaces')]);
  const ids = [...folders].flatMap((folder) => {
    try {
      return readdirSync(folder).filter((name) => name.startsWith('feature-') && counts(join(folder, name)));
    } catch {
      return []; // No workspace was ever made there.
    }
  }).map((name) => name.slice('feature-'.length).replace(/-strike$/, '').toUpperCase());
  return [...new Set(ids)].filter((id) => parseIssueId(id) !== null && prefixes.includes(extractPrefix(id) ?? '')).sort();
}

/** The tickets of a split project whose workspace is older than the setting. */
export function workspacesOlderThanIssuesRepo(key: string, project: ProjectConfig): string[] {
  return isSplitProject(project) ? workspaceTickets(key, project, (folder) => isFromBeforeIssuesRepo(folder, ticketsNameOf(project))) : [];
}

/** The tickets of a project whose workspace holds work: while there is one, `issues_repo` stays as it is (PAN-8091). */
export function openWorkspacesOf(key: string, project: ProjectConfig): string[] {
  return workspaceTickets(key, project, (folder) => {
    try {
      return holdsWork(folder);
    } catch {
      return true; // A folder that cannot be read may hold work.
    }
  });
}
