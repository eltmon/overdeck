/**
 * Shared tracker utilities for resolving issue IDs to their tracker type
 * (GitHub or Linear) based on GITHUB_REPOS configuration.
 *
 * Eliminates hardcoded prefix checks like `issueId.startsWith('PAN-')`.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { readOverdeckEnvText } from './env-loader.js';
import { loadProjectsConfigSync, getIssuePrefix, type ProjectConfig } from './projects.js';
import { extractPrefix, extractNumber, parseIssueId } from './issue-id.js';
import { projectIssuePrefixes, ticketTrackerOutsideGitHub } from './project-tracker-type.js';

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
  const envFile = join(homedir(), '.overdeck.env');
  if (existsSync(envFile)) {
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
    const kept = new Set(Object.entries(projects).flatMap(([key, project]) =>
      project.status_owner === 'tracker' && project.github_repo && ticketTrackerOutsideGitHub(project) ? projectIssuePrefixes(key, project) : []));
    for (let i = repos.length - 1; i >= 0; i -= 1) if (kept.has(repos[i]!.prefix)) repos.splice(i, 1);
    const envPrefixes = new Set(repos.map(r => r.prefix));
    for (const [key, project] of Object.entries(projects)) {
      // PAN-5152, PAN-7293: the code is on GitHub but the tickets are in the project's own tracker.
      if (project.github_repo && !ticketTrackerOutsideGitHub(project)) {
        const [owner, repo] = project.github_repo.split('/');
        // Derive prefix: linear_team if set, otherwise uppercase project key
        const prefix = (getIssuePrefix(project) || key.toUpperCase().replace(/-/g, '')).toUpperCase();
        if (owner && repo && prefix && !envPrefixes.has(prefix)) {
          repos.push({ owner, repo, prefix });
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
 * Resolve an issue ID to its GitHub repo config, or determine it's not a GitHub issue.
 *
 * Checks the issue prefix against all prefixes configured in GITHUB_REPOS.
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
 * Find the registered project that owns an issue ID's prefix, using the same
 * three prefix rules as {@link resolveTrackerType}: a single `issue_prefix`,
 * an `issue_prefixes` entry, or the derived project key.
 */
function findProjectForIssueId(issueId: string): ProjectConfig | undefined {
  const parsed = parseIssueId(issueId);
  if (!parsed) return undefined;
  try {
    const { projects } = loadProjectsConfigSync();
    for (const [key, project] of Object.entries(projects)) {
      const singlePrefix = getIssuePrefix(project);
      if (singlePrefix?.toUpperCase() === parsed.prefix) return project;
      if (project.issue_prefixes?.some(p => p.toUpperCase() === parsed.prefix)) return project;
      if (!singlePrefix && !project.issue_prefixes && key.toUpperCase().replace(/-/g, '') === parsed.prefix) return project;
    }
  } catch { /* ignore config errors */ }
  return undefined;
}

/**
 * Resolve the GitHub repo that holds an issue's pull requests (PAN-5152, D-7).
 *
 * Returns {@link resolveGitHubIssue}'s repo when the issue lives on GitHub.
 * Otherwise, for a project whose tickets live elsewhere
 * ({@link ticketTrackerOutsideGitHub}) and that has a `github_repo`, returns that
 * repo: its pull requests live on GitHub.
 */
export function resolveGitHubPullRequestRepo(issueId: string): { owner: string; repo: string } | null {
  const resolved = resolveGitHubIssue(issueId);
  if (resolved.isGitHub) return { owner: resolved.owner, repo: resolved.repo };
  const project = findProjectForIssueId(issueId);
  if (!project?.github_repo || !ticketTrackerOutsideGitHub(project)) return null;
  const [owner, repo] = project.github_repo.split('/');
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
  const project = findProjectForIssueId(issueId);
  const outside = project ? ticketTrackerOutsideGitHub(project) : null;
  if (outside) return outside;
  // Check GitHub first (existing logic)
  if (resolveGitHubIssue(issueId).isGitHub) {
    return 'github';
  }

  // Check if the issue prefix matches a project with explicit tracker type
  const parsed = parseIssueId(issueId);
  if (!parsed) {
    return 'linear'; // default for unparseable IDs
  }

  try {
    const { projects } = loadProjectsConfigSync();
    for (const [key, project] of Object.entries(projects)) {
      // Check single issue_prefix
      const singlePrefix = getIssuePrefix(project);
      if (singlePrefix?.toUpperCase() === parsed.prefix) {
        if (project.tracker) return project.tracker;
        if (project.github_repo) return 'github';
        if (project.rally_project) return 'rally';
        return 'linear';
      }

      // Check issue_prefixes array (multiple prefixes per project)
      if (project.issue_prefixes?.some(p => p.toUpperCase() === parsed.prefix)) {
        if (project.tracker) return project.tracker;
        if (project.rally_project) return 'rally';
        return 'linear';
      }

      // Derive prefix from project key for projects without explicit prefixes
      if (!singlePrefix && !project.issue_prefixes) {
        const derivedPrefix = key.toUpperCase().replace(/-/g, '');
        if (derivedPrefix === parsed.prefix) {
          if (project.tracker) return project.tracker;
          if (project.github_repo) return 'github';
          if (project.rally_project) return 'rally';
          return 'linear';
        }
      }
    }
  } catch { /* ignore config errors */ }

  // Default to Linear for unknown prefixes
  return 'linear';
}
