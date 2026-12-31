/**
 * Tracker Configuration Readers
 *
 * Extracted from server/index.ts for reuse by IssueDataService.
 * Priority: config.yaml (Settings page) > .overdeck.env > environment variables
 * The file is the one this home reads (`userAccess().envFile`, PAN-7850).
 *
 * NOTE: .overdeck.env content is cached at startup to avoid blocking FS reads
 * during request handling (PAN-70 type issue). See initTrackerConfigCache().
 * The repositories of projects.yaml are not copied at startup: they are read at
 * the time of use, so a project another process registers counts (PAN-7792).
 */

import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { loadConfigSync as loadYamlConfig } from '../../../lib/config-yaml.js';
import { projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { loadProjectsConfigSync, getIssuePrefix } from '../../../lib/projects.js';
import { hasOwnTicketsRepository, prefixTicketsProblem, ticketsRepositoryOf } from '../../../lib/projects/issues-repo.js';
import { userAccess } from '../../../lib/user-access.js';

interface GitHubRepoEntry { owner: string; repo: string; prefix?: string }

// ─── In-memory cache (populated at startup) ───────────────────────────────────
let cachedEnvContent: string | null = null;
let initialized = false;

export async function initTrackerConfigCache(): Promise<void> {
  try {
    const { envFile } = userAccess();
    if (existsSync(envFile)) {
      cachedEnvContent = await readFile(envFile, 'utf-8');
    }
  } catch {
    // If read fails, leave cache as null; functions will fallback to env vars
  }
  initialized = true;
}

// ─── Repositories of projects.yaml (read at the time of use) ──────────────────

interface RegisteredRepos {
  /** The tickets repository of every project: `github_repo`, or `issues_repo` (PAN-8020). */
  tracked: GitHubRepoEntry[];
  /** PAN-6887: the ones polled beside GITHUB_REPOS; see `mergePrefixedRepos`. */
  prefixed: GitHubRepoEntry[];
  /** PAN-8020: every `github_repo`, and those of them that hold the tickets too, or the tickets only. Lower case. */
  code: ReadonlySet<string>;
  tickets: ReadonlySet<string>;
  /** The prefixes whose project sets `issues_repo`: an entry of GITHUB_REPOS does not count for them. */
  ownTickets: ReadonlySet<string>;
}

const slugOf = ({ owner, repo }: GitHubRepoEntry): string => `${owner}/${repo}`.toLowerCase();

/** The `projects` object the lists were derived from; a reloaded config is another one. */
let derivedFrom: object | null = null;
let registered: RegisteredRepos = { tracked: [], prefixed: [], code: new Set(), tickets: new Set(), ownTickets: new Set() };

/**
 * PAN-7792: `pan project add` writes projects.yaml in the CLI process, so no event
 * reaches the dashboard; the loader's mtime check sees the write. Empty until
 * initTrackerConfigCache() ran (CLI processes import this module too). While the
 * file cannot be read or parsed, the last good lists stay: an empty one would
 * refuse every webhook and drop the polled issues.
 */
function registeredRepos(): RegisteredRepos {
  if (!initialized) return registered;
  try {
    const { projects } = loadProjectsConfigSync();
    if (projects === derivedFrom) return registered;
    const code = new Set<string>();
    const ownTickets = new Set<string>();
    const tracked = Object.entries(projects)
      .flatMap(([key, project]) => {
        const [owner, repo] = project.github_repo?.split('/') ?? [];
        const github = owner && repo ? { owner, repo } : null;
        if (github) code.add(slugOf(github));
        const isApart = hasOwnTicketsRepository(project);
        if (isApart) for (const prefix of projectIssuePrefixes(key, project)) ownTickets.add(prefix);
        const tickets = isApart ? ticketsRepositoryOf(project) : github;
        const prefix = getIssuePrefix(project) || undefined;
        if (!tickets || (prefix && prefixTicketsProblem(projects, prefix))) return [];
        return [{ entry: { ...tickets, prefix }, jira: project.tracker === 'jira' }];
      });
    registered = {
      tracked: tracked.map(({ entry }) => entry),
      prefixed: tracked.filter(({ entry, jira }) => entry.prefix && !jira).map(({ entry }) => entry),
      code,
      tickets: new Set(tracked.map(({ entry }) => slugOf(entry))),
      ownTickets,
    };
    derivedFrom = projects;
  } catch {
    // Keep the last good lists.
  }
  return registered;
}

/** The `GITHUB_REPOS` entries of the env file (`owner/repo[:PREFIX]`, comma-separated). */
function envGitHubRepos(): GitHubRepoEntry[] {
  const reposMatch = cachedEnvContent?.match(/GITHUB_REPOS=(.+)/);
  if (!reposMatch) return [];
  return reposMatch[1].trim().split(',').map(r => {
    const [repoPath, prefix] = r.trim().split(':');
    const [owner, repo] = repoPath.split('/');
    return { owner, repo, prefix };
  }).filter(r => r.owner && r.repo);
}

/**
 * PAN-7792: what a repository is to the dashboard, which decides the GitHub
 * webhooks it takes from it. Known are every GITHUB_REPOS entry and every
 * repository in projects.yaml, with or without a prefix, Jira or not, no token
 * needed. The poller's list in getGitHubConfig() is narrower because it reads
 * every page.
 *
 * PAN-8020: `code` has the pull requests and checks, `tickets` the issues. Both
 * are true unless `issues_repo` keeps the tickets apart; both are false for a
 * repository that nothing names.
 */
export function webhookRepositoryRole(fullName: string | undefined): { code: boolean; tickets: boolean } {
  const name = fullName?.toLowerCase() ?? '';
  const { code, tickets, ownTickets } = registeredRepos();
  const isListed = envEntriesThatCount(ownTickets).some((entry) => slugOf(entry) === name);
  return { code: isListed || code.has(name), tickets: isListed || tickets.has(name) };
}

/** PAN-8020: an old entry must not cancel `issues_repo` without a word. `parseGitHubRepos` has the same rule. */
function envEntriesThatCount(ownTickets: ReadonlySet<string>): GitHubRepoEntry[] {
  return envGitHubRepos().filter(({ prefix }) => !prefix || !ownTickets.has(prefix.toUpperCase()));
}

// GitHub configuration
export interface GitHubConfig {
  token: string;
  repos: GitHubRepoEntry[];
}

// Rally configuration
export interface RallyConfig {
  apiKey: string;
  server?: string;
  workspace?: string;
  project?: string;
}

/**
 * Load Linear API key.
 * Priority: config.yaml > env file > env var
 */
export function getLinearApiKey(): string | null {
  // 1. Check config.yaml (Settings page)
  try {
    const yamlConfig = loadYamlConfig();
    if (yamlConfig.config.trackerKeys.linear) return yamlConfig.config.trackerKeys.linear;
  } catch { /* ignore */ }

  // 2. Check cached env file (populated at startup to avoid blocking FS read)
  if (cachedEnvContent) {
    const match = cachedEnvContent.match(/LINEAR_API_KEY=(.+)/);
    if (match) return match[1].trim();
  }

  // 3. Check environment variable
  return process.env.LINEAR_API_KEY || null;
}

/**
 * Load Rally configuration.
 * Priority: config.yaml > env file > env var
 */
export function getRallyConfig(): RallyConfig | null {
  let apiKey: string | undefined;
  let server: string | undefined;
  let workspace: string | undefined;
  let project: string | undefined;

  // 1. Check config.yaml (Settings page)
  try {
    const yamlConfig = loadYamlConfig();
    if (yamlConfig.config.trackerKeys.rally) apiKey = yamlConfig.config.trackerKeys.rally;
  } catch { /* ignore */ }

  // 2. Check cached env file (also get server/workspace/project from here)
  if (cachedEnvContent) {
    if (!apiKey) {
      const apiKeyMatch = cachedEnvContent.match(/RALLY_API_KEY=(.+)/);
      if (apiKeyMatch) apiKey = apiKeyMatch[1].trim();
    }
    const serverMatch = cachedEnvContent.match(/RALLY_SERVER=(.+)/);
    server = serverMatch?.[1].trim();
    const workspaceMatch = cachedEnvContent.match(/RALLY_WORKSPACE=(.+)/);
    workspace = workspaceMatch?.[1].trim();
    const projectMatch = cachedEnvContent.match(/RALLY_PROJECT=(.+)/);
    project = projectMatch?.[1].trim();
  }

  // 3. Check environment variable
  if (!apiKey) apiKey = process.env.RALLY_API_KEY;

  if (!apiKey) return null;
  return { apiKey, server, workspace, project };
}

/**
 * Validate Rally configuration and return warnings/errors.
 * Does not block functionality — only provides diagnostic info.
 */
export function validateRallyConfig(config: RallyConfig): {
  valid: boolean;
  warnings: string[];
  errors: string[];
} {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!config.apiKey) {
    errors.push('RALLY_API_KEY is required');
  }

  if (!config.workspace) {
    warnings.push('RALLY_WORKSPACE not configured - queries may return unexpected results');
  }

  if (!config.project) {
    warnings.push('RALLY_PROJECT not configured - queries will search all projects');
  }

  return { valid: errors.length === 0, warnings, errors };
}

/**
 * PAN-6887: the GITHUB_REPOS entries, then every projects.yaml repo whose prefix
 * and `owner/repo` GITHUB_REPOS does not list (ignoring case). Only entries with
 * an explicit `issue_prefix` are offered here: a registered project without one
 * can point at a repository with thousands of open issues, and the poller reads
 * every page.
 */
export function mergePrefixedRepos(env: readonly GitHubRepoEntry[], prefixed: readonly GitHubRepoEntry[]): GitHubRepoEntry[] {
  const slug = (entry: GitHubRepoEntry) => `${entry.owner}/${entry.repo}`.toLowerCase();
  const slugs = new Set(env.map(slug));
  const prefixes = new Set(env.map((entry) => entry.prefix?.toUpperCase()));
  return [...env, ...prefixed.filter((entry) => !slugs.has(slug(entry)) && !prefixes.has(entry.prefix?.toUpperCase()))];
}

/**
 * Load GitHub configuration.
 * Priority: config.yaml > env file > env var
 */
export function getGitHubConfig(): GitHubConfig | null {
  let token: string | undefined;

  // 1. Check config.yaml (Settings page)
  try {
    const yamlConfig = loadYamlConfig();
    if (yamlConfig.config.trackerKeys.github) token = yamlConfig.config.trackerKeys.github;
  } catch { /* ignore */ }

  // 2. Check cached env file
  if (cachedEnvContent && !token) {
    const tokenMatch = cachedEnvContent.match(/GITHUB_TOKEN=(.+)/);
    if (tokenMatch) token = tokenMatch[1].trim();
  }

  // 3. Check environment variable
  if (!token) token = process.env.GITHUB_TOKEN;

  // 4. Auto-derive repos from projects.yaml if none explicitly configured,
  // else poll the connected ones beside GITHUB_REPOS (PAN-6887)
  const { tracked, prefixed, ownTickets } = registeredRepos();
  const repos = envGitHubRepos().length === 0 ? [...tracked] : mergePrefixedRepos(envEntriesThatCount(ownTickets), prefixed);

  if (!token || repos.length === 0) return null;
  return { token, repos };
}
