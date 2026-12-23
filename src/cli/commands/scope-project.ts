/**
 * Which project a `pan scope` command works on (PAN-7051): `--project` as a
 * registered key or a directory, else the project that claims the issue prefix.
 */
import { statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  extractTeamPrefix,
  findProjectByTeam,
  listProjectsSync,
  resolveProjectFromIssueSync,
  resolveProjectPath,
  type ProjectConfig,
} from '../../lib/projects.js';

export interface ScopeProject {
  /** Label for the PROJECT column: the registered key, or the directory name. */
  key: string;
  path: string;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A registered key wins; any other value must be an existing directory. */
export function resolveScopeProjectOption(
  value: string,
  projects: ReadonlyArray<{ key: string; config: ProjectConfig }> = listProjectsSync(),
  cwd: string = process.cwd(),
): ScopeProject {
  const registered = projects.find((project) => project.key === value);
  if (registered) return { key: registered.key, path: resolveProjectPath(registered.config) };
  const path = resolve(cwd, value);
  if (isDirectory(path)) return { key: basename(path) || path, path };
  const keys = projects.map((project) => project.key).join(', ') || '(none)';
  throw new Error(
    `--project "${value}" is not a registered project key, and ${path} is not a directory. Registered keys: ${keys}`,
  );
}

/** The project path for an issue verb. */
export function resolveScopeProjectPath(issueId: string, project?: string): string {
  if (project) return resolveScopeProjectOption(project).path;
  const resolved = resolveProjectFromIssueSync(issueId);
  if (resolved?.projectPath) return resolved.projectPath;
  const teamPrefix = extractTeamPrefix(issueId);
  const byTeam = teamPrefix ? findProjectByTeam(teamPrefix) : null;
  if (byTeam?.path) return byTeam.path;
  throw new Error(
    `No registered project matches issue ${issueId}. Pass --project <key|path>, or set issue_prefix for its project in projects.yaml.`,
  );
}
