/**
 * The project question for a Linear team with no Overdeck project (PAN-6147 WI-5, D-6, D-9, D-10,
 * D-12, D-13).
 *
 * Overdeck resolves an issue's project only by its prefix, so a delegated issue from an unmapped team
 * can run only after its team key becomes one of a project's prefixes. The Linear handler asks which
 * project to use and binds the team key to the answer in `projects.yaml`.
 *
 * - `hostsLinearIssues` (D-9): a project can take Linear issues when its tracker resolves to Linear
 *   and it has no `github_repo` (the pipeline would never find the run's pull request there).
 * - `rankProjects` (D-12): Linear's repository suggestions order the projects whose `gitlab_repo` it
 *   ranked; the other eligible projects follow by key. `projectOptions` keeps the first 10.
 * - `matchProjectAnswer` (D-13): an answer names a project by its key, name or option label, in any
 *   case. The answer text is never logged, stored or echoed.
 * - `bindIssuePrefixMutation` (D-10): adds the team key to the project's `issue_prefixes`. When the
 *   project had neither `issue_prefix` nor `issue_prefixes`, it also writes the derived key prefix as
 *   `issue_prefix`, so the project's existing issues keep routing to it.
 *
 * Pure functions except `bindIssuePrefix`, which runs the mutation through the locked async
 * `updateProjectsConfigAsync`.
 */
import {
  getIssuePrefix,
  updateProjectsConfigAsync,
  type ProjectConfig,
  type ProjectsConfig,
  type ProjectsConfigMutation,
} from '../../../lib/projects.js';
import { projectsPrefixIndex } from '../../../lib/projects-lookup-cache.js';
import type { RepositoryCandidate, RepositorySuggestion } from './linear-agent-api.js';

export const PROJECT_CHOICE_MAX_OPTIONS = 10;
const GITLAB_HOSTNAME = 'gitlab.com';

export interface ProjectEntry {
  readonly key: string;
  readonly config: ProjectConfig;
}

export type BindResult =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly reason: 'claimed' | 'not_linear' | 'unknown_project' };

/** D-9: the project tracks its issues in Linear and has no GitHub repository. */
export function hostsLinearIssues(project: ProjectConfig): boolean {
  const tracker = project.tracker ?? (project.rally_project ? 'rally' : 'linear');
  return tracker === 'linear' && !project.github_repo;
}

/** The projects that can take a Linear team, sorted by key. */
export function eligibleProjects(projects: readonly ProjectEntry[]): ProjectEntry[] {
  return projects.filter((entry) => hostsLinearIssues(entry.config)).sort((a, b) => compareKeys(a.key, b.key));
}

/** D-12: one candidate per project with a `gitlab_repo` (D-9 already excludes `github_repo`). */
export function repositoryCandidates(projects: readonly ProjectEntry[]): RepositoryCandidate[] {
  const out: RepositoryCandidate[] = [];
  for (const entry of projects) {
    if (entry.config.gitlab_repo) out.push({ hostname: GITLAB_HOSTNAME, repositoryFullName: entry.config.gitlab_repo });
  }
  return out;
}

/**
 * D-12: suggested projects first, by confidence descending (ties and a missing confidence keep
 * Linear's order, a missing confidence after any number), then the rest by key.
 */
export function rankProjects(projects: readonly ProjectEntry[], suggestions: readonly RepositorySuggestion[]): ProjectEntry[] {
  const ordered = suggestions
    .map((suggestion, index) => ({ suggestion, index }))
    .sort((a, b) => {
      const ca = a.suggestion.confidence;
      const cb = b.suggestion.confidence;
      if (ca !== cb) {
        if (ca === null) return 1;
        if (cb === null) return -1;
        return cb - ca;
      }
      return a.index - b.index;
    });
  const ranked: ProjectEntry[] = [];
  const taken = new Set<string>();
  for (const { suggestion } of ordered) {
    if (suggestion.hostname.toLowerCase() !== GITLAB_HOSTNAME) continue;
    const name = suggestion.repositoryFullName.toLowerCase();
    const match = projects.find((entry) => !taken.has(entry.key) && entry.config.gitlab_repo?.toLowerCase() === name);
    if (match === undefined) continue;
    taken.add(match.key);
    ranked.push(match);
  }
  const rest = projects.filter((entry) => !taken.has(entry.key)).sort((a, b) => compareKeys(a.key, b.key));
  return [...ranked, ...rest];
}

/** The first 10 ranked projects as `select` options: `value` = key, `label` = `<name> (<key>)`. */
export function projectOptions(ranked: readonly ProjectEntry[]): { label: string; value: string }[] {
  return ranked.slice(0, PROJECT_CHOICE_MAX_OPTIONS).map((entry) => ({ label: optionLabel(entry), value: entry.key }));
}

/** D-13: the project whose key, name or option label equals the trimmed answer, in any case. */
export function matchProjectAnswer(text: string, projects: readonly ProjectEntry[]): ProjectEntry | null {
  const answer = text.trim().toLowerCase();
  if (answer === '') return null;
  for (const entry of projects) {
    const names = [entry.key, entry.config.name, optionLabel(entry)];
    if (names.some((name) => typeof name === 'string' && name.toLowerCase() === answer)) return entry;
  }
  return null;
}

/** D-10: adds `prefix` to the project's `issue_prefixes`; see the module header for the refusals. */
export function bindIssuePrefixMutation(config: ProjectsConfig, projectKey: string, prefix: string): ProjectsConfigMutation<BindResult> {
  const unchanged = (result: BindResult): ProjectsConfigMutation<BindResult> => ({ config, result, changed: false });
  const projects = config.projects ?? {};
  const project = Object.hasOwn(projects, projectKey) ? projects[projectKey] : undefined;
  if (project === undefined) return unchanged({ ok: false, reason: 'unknown_project' });
  const upper = prefix.toUpperCase();
  const holder = projectsPrefixIndex(projects, getIssuePrefix).get(upper);
  if (holder !== undefined) {
    return unchanged(holder.key === projectKey ? { ok: true, changed: false } : { ok: false, reason: 'claimed' });
  }
  if (!hostsLinearIssues(project)) return unchanged({ ok: false, reason: 'not_linear' });
  const next: ProjectConfig = { ...project, issue_prefixes: [...(project.issue_prefixes ?? []), upper] };
  if (!project.issue_prefix && !project.issue_prefixes) next.issue_prefix = projectKey.toUpperCase().replace(/-/g, '');
  return { config: { ...config, projects: { ...projects, [projectKey]: next } }, result: { ok: true, changed: true }, changed: true };
}

/** Binds `prefix` to the project in `projects.yaml` through the locked writer. */
export function bindIssuePrefix(projectKey: string, prefix: string): Promise<BindResult> {
  return updateProjectsConfigAsync((config) => bindIssuePrefixMutation(config, projectKey, prefix));
}

function optionLabel(entry: ProjectEntry): string {
  return `${entry.config.name} (${entry.key})`;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
