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
import { loadProjectsConfigSync, getIssuePrefix } from '../../../lib/projects.js';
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
  /** Every project with a `github_repo`. */
  tracked: GitHubRepoEntry[];
  /** PAN-6887: the ones polled beside GITHUB_REPOS; see `mergePrefixedRepos`. */
  prefixed: GitHubRepoEntry[];
}

/** The `projects` object the lists were derived from; a reloaded config is another one. */
let derivedFrom: object | null = null;
let registered: RegisteredRepos = { tracked: [], prefixed: [] };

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
    const tracked = Object.values(projects)
      .flatMap((project) => {
        if (!project.github_repo) return [];
        const [owner, repo] = project.github_repo.split('/');
        if (!owner || !repo) return [];
        const entry: GitHubRepoEntry = { owner, repo, prefix: getIssuePrefix(project) ? getIssuePrefix(project) : undefined };
        return [{ entry, jira: project.tracker === 'jira' }];
      });
    registered = {
      tracked: tracked.map(({ entry }) => entry),
      prefixed: tracked.filter(({ entry, jira }) => entry.prefix && !jira).map(({ entry }) => entry),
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
 * PAN-7792: the repositories whose GitHub webhooks the dashboard accepts, as
 * lower-case `owner/repo`: every GITHUB_REPOS entry and every `github_repo` in
 * projects.yaml, with or without a prefix, Jira or not, no token needed. The
 * poller's list in getGitHubConfig() is narrower because it reads every page.
 */
export function webhookRepositories(): ReadonlySet<string> {
  return new Set(
    [...envGitHubRepos(), ...registeredRepos().tracked].map(({ owner, repo }) => `${owner}/${repo}`.toLowerCase()),
  );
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
  const env = envGitHubRepos();
  const { tracked, prefixed } = registeredRepos();
  const repos = env.length === 0 ? [...tracked] : mergePrefixedRepos(env, prefixed);

  if (!token || repos.length === 0) return null;
  return { token, repos };
}
