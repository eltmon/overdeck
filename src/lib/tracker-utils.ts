/**
 * Shared tracker utilities for resolving issue IDs to their tracker type
 * (GitHub or Linear) based on GITHUB_REPOS configuration.
 *
 * Eliminates hardcoded prefix checks like `issueId.startsWith('PAN-')`.
 */

import { existsSync } from 'fs';
import { readOverdeckEnvText } from './env-loader.js';
import { loadProjectsConfigSync, getIssuePrefix, resolveProjectFromIssueSync } from './projects.js';
import { extractPrefix, extractNumber } from './issue-id.js';
import { namedWorkflowTracker, prefixFacts, prefixFactsForIssue, projectIssuePrefixes, ticketTrackerOutsideGitHub } from './project-tracker-type.js';
import { codeRepositoryOf, hasOwnTicketsRepository, issueTicketsProblem, prefixTicketsProblem, ticketsRepositoryOf } from './projects/issues-repo.js';
import { issueStaysLocal } from './projects/stays-local.js';
import { userAccess } from './user-access.js';

export interface GitHubRepoConfig {
  owner: string;
  repo: string;
  prefix: string;
}

export interface GitHubIssueResolution {
  isGitHub: true;
  owner: string;
  repo: string;
  prefix: string;
  number: number;
}

export interface NonGitHubResolution {
  isGitHub: false;
}

export type IssueResolution = GitHubIssueResolution | NonGitHubResolution;

/**
 * Parse GitHub repos from GITHUB_REPOS env var and projects.yaml.
 * Priority: GITHUB_REPOS env var first, then auto-derive from projects.yaml.
 * Format for env var: "owner/repo:PREFIX,owner2/repo2:PREFIX2"
 */
export function parseGitHubRepos(): GitHubRepoConfig[] {
  const repos: GitHubRepoConfig[] = [];

  // 1. Check GITHUB_REPOS env var
  if (existsSync(userAccess().envFile)) {
    // PAN-7023: an isolated agent's sandbox denies the file; Overdeck passes this value by name instead.
    const content = readOverdeckEnvText() ?? `GITHUB_REPOS=${process.env.GITHUB_REPOS ?? ''}`;
    const reposMatch = content.match(/GITHUB_REPOS=(.+)/);
    if (reposMatch) {
      repos.push(...reposMatch[1].trim().split(',').map(r => {
        const [repoPath, prefix] = r.trim().split(':');
        const [owner, repo] = (repoPath || '').split('/');
        return { owner: owner || '', repo: repo || '', prefix: (prefix || '').toUpperCase() };
      }).filter(r => r.owner && r.repo && r.prefix));
    }
  }

  // 2. Auto-derive from projects.yaml — ALWAYS merged, env wins per-prefix.
  // PAN-2449: the old behavior skipped projects.yaml entirely whenever
  // GITHUB_REPOS yielded any entry, silently hiding correctly-registered
  // GitHub projects (LEX-1 resolved against the wrong tracker entirely).
  try {
    const { projects } = loadProjectsConfigSync();
    // PAN-7293: `status_owner: tracker` says where the tickets are, so an env entry for the same prefix does not
    // turn them into GitHub issues. The pull requests are found through `github_repo`, so it must be there.
    // PAN-8020: `issues_repo` says it too, and an old env entry must not cancel it without a word.
    const kept = new Set(Object.entries(projects).flatMap(([key, project]) =>
      hasOwnTicketsRepository(project)
      || (project.status_owner === 'tracker' && project.github_repo && ticketTrackerOutsideGitHub(project)) ? projectIssuePrefixes(key, project) : []));
    for (let i = repos.length - 1; i >= 0; i -= 1) if (kept.has(repos[i]!.prefix)) repos.splice(i, 1);
    const envPrefixes = new Set(repos.map(r => r.prefix));
    for (const [key, project] of Object.entries(projects)) {
      // PAN-5152, PAN-7293: the code is on GitHub but the tickets are in the project's own tracker.
      const tickets = ticketsRepositoryOf(project);
      if (tickets) {
        // Derive prefix: linear_team if set, otherwise uppercase project key
        const prefix = (getIssuePrefix(project) || key.toUpperCase().replace(/-/g, '')).toUpperCase();
        // PAN-7807: another project of a shared prefix says that its tickets are in Linear, Jira or Rally.
        const facts = prefixFacts(projects, prefix);
        if (facts && facts.project !== project && namedWorkflowTracker(facts.project)) continue;
        if (prefix && !envPrefixes.has(prefix) && !prefixTicketsProblem(projects, prefix)) {
          repos.push({ ...tickets, prefix });
        }
      }
    }
  } catch { /* ignore */ }

  return repos;
}

/**
 * Extract the prefix from an issue ID (e.g., "CLI" from "CLI-1", "PAN" from "PAN-42", "F" from "F29698").
 * Uses unified parser to support standard, Rally, and custom formats.
 * @deprecated Use extractPrefix from issue-id.ts for unified parsing
 */
function extractIssuePrefix(issueId: string): string {
  return extractPrefix(issueId) ?? issueId.split('-')[0].toUpperCase();
}

/**
 * Resolve an issue ID to the GitHub repo that holds its ticket, or determine it's not a GitHub issue.
 *
 * Checks the issue prefix against all prefixes configured in GITHUB_REPOS and projects.yaml.
 * PAN-8020: that is the project's `issues_repo` when it has one. For pull requests, branches, checks
 * and merges ask {@link resolveGitHubPullRequestRepo}.
 * Returns the matching repo config with parsed issue number, or { isGitHub: false }.
 */
export function resolveGitHubIssue(issueId: string): IssueResolution {
  const prefix = extractIssuePrefix(issueId);
  const repos = parseGitHubRepos();

  for (const repoConfig of repos) {
    if (repoConfig.prefix === prefix) {
      const number = extractNumber(issueId);
      if (number !== null) {
        return { isGitHub: true, ...repoConfig, number };
      }
    }
  }

  return { isGitHub: false };
}

/**
 * Resolve the GitHub repo that holds an issue's pull requests (PAN-5152, D-7).
 *
 * Returns {@link resolveGitHubIssue}'s repo when the issue lives on GitHub.
 * Otherwise, for a project whose tickets live elsewhere
 * ({@link ticketTrackerOutsideGitHub}) and that has a `github_repo`, returns that
 * repo: its pull requests live on GitHub.
 *
 * PAN-7807: for a prefix that several projects share it is the repo of the
 * ticket's home, and null when the ticket has none. PAN-8021: null too when the
 * issue stays on this computer. PAN-8020: the project's `github_repo` when its
 * tickets are in `issues_repo`, and null when it names no `github_repo`.
 */
export function resolveGitHubPullRequestRepo(issueId: string): { owner: string; repo: string } | null {
  if (issueStaysLocal(issueId)) return null;
  const facts = prefixFactsForIssue(issueId);
  let repository: string | undefined;
  if (facts && facts.claimants.length > 1) {
    const home = resolveProjectFromIssueSync(issueId)?.projectKey;
    repository = facts.claimants.find(({ key }) => key === home)?.project.github_repo;
  } else if (facts && hasOwnTicketsRepository(facts.project)) {
    return codeRepositoryOf(facts.project);
  } else {
    const resolved = resolveGitHubIssue(issueId);
    if (resolved.isGitHub) return { owner: resolved.owner, repo: resolved.repo };
    if (facts && ticketTrackerOutsideGitHub(facts.project)) repository = facts.project.github_repo;
  }
  const [owner, repo] = repository?.split('/') ?? [];
  return owner && repo ? { owner, repo } : null;
}

/**
 * Check if an issue ID belongs to a GitHub-tracked project.
 */
export function isGitHubIssue(issueId: string): boolean {
  return resolveGitHubIssue(issueId).isGitHub;
}

export type TrackerTypeResolution = 'github' | 'rally' | 'linear' | 'gitlab' | 'jira';

/**
 * Resolve the tracker type for an issue ID by checking projects.yaml configuration.
 *
 * Resolution order:
 * 0. Jira, or Linear/Rally with `status_owner: tracker` — outranks the project's github_repo
 * 1. GitHub — prefix matches a configured github_repo project
 * 2. Rally — prefix matches a project with rally_project or tracker: 'rally'
 * 3. Linear — fallback (matches linear_team or unknown prefix)
 */
export function resolveTrackerType(issueId: string): TrackerTypeResolution {
  // PAN-5152: an explicit `tracker: jira` outranks github_repo (code lives on GitHub,
  // issues live in Jira). Other trackers keep the GitHub-first order (PAN-2449).
  // PAN-7293: except when the project says that its tracker owns the ticket status.
  const facts = prefixFactsForIssue(issueId);
  // PAN-8020: the tickets are on GitHub, also when the repository is written wrongly. Never go on to another tracker.
  if (issueTicketsProblem(issueId) || (facts && hasOwnTicketsRepository(facts.project))) return 'github';
  const outside = facts ? ticketTrackerOutsideGitHub(facts.project) : null;
  if (outside) return outside;
  // Check GitHub first (existing logic)
  if (resolveGitHubIssue(issueId).isGitHub) return 'github';
  if (!facts) return 'linear'; // unknown prefixes and unparseable IDs
  const { key, project } = facts;
  if (project.tracker) return project.tracker;
  // An `issue_prefixes` entry never makes an issue a GitHub one: its ids are built from the first prefix.
  const firstPrefix = getIssuePrefix(project) ?? (project.issue_prefixes ? undefined : projectIssuePrefixes(key, project)[0]);
  if (project.github_repo && firstPrefix?.toUpperCase() === extractPrefix(issueId)) return 'github';
  return project.rally_project ? 'rally' : 'linear';
}
