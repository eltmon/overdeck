/**
 * Whether a pan verb may commit and push project-level planning files in a
 * plan home (PAN-6945). The order-book verbs, `pan backlog write-sequence`,
 * a `pan scope` transition on the primary checkout and issue skill-override
 * writes ask this first. A project that keeps its tickets in a repository of
 * their own never commits them (PAN-8090): they name and quote tickets.
 * Otherwise `commit_project_artifacts` in projects.yaml decides
 * when it is a boolean; unset, the plan home's upstream decides: a repo whose
 * upstream already tracks a project-level path accepts such commits, any other
 * repo keeps the files local. Per-issue commits on feature branches never ask.
 * Async git only — this is server-reachable through the skill-override store.
 */

import { hostGitEnv } from '../git/folder-git.js';
import { PROJECT_LEVEL_PAN_PATHS } from '../pan-dir/types.js';
import { findProjectByPath, listProjectsSync, type ProjectConfig } from '../projects.js';
import { isSplitProject } from '../projects/issues-repo.js';
import { execFileRead } from '../spawn-helper/client.js';

export type ProjectArtifactCommitDecision =
  | { readonly commit: true; readonly basis: 'config' | 'upstream'; readonly branch: string; readonly upstream?: string }
  | { readonly commit: false; readonly basis: 'config' | 'upstream'; readonly reason: string; readonly projectKey?: string };

export interface ProjectArtifactCommitOptions {
  /**
   * The project the caller resolved; its setting decides. Pass it whenever it
   * is known: a plan home can be registered as a project of its own
   * (PAN-6961). Omit to look it up by path; `null` means no registered
   * project.
   */
  readonly project?: ProjectConfig | null;
}

export async function decideProjectArtifactCommit(
  planHome: string,
  options: ProjectArtifactCommitOptions = {},
): Promise<ProjectArtifactCommitDecision> {
  const project = options.project !== undefined ? options.project : findProjectByPath(planHome);
  const projectKey = project ? listProjectsSync().find((entry) => entry.config.path === project.path)?.key : undefined;
  const setting = project?.commit_project_artifacts;
  const split = project ? isSplitProject(project) : false;
  if (split || setting === false) {
    return {
      commit: false,
      basis: 'config',
      reason: split
        ? `project ${projectKey ?? project!.name} sets issues_repo, so its planning files stay on this computer`
        : `commit_project_artifacts is false for project ${projectKey ?? project!.name}`,
      ...(projectKey ? { projectKey } : {}),
    };
  }
  let env: NodeJS.ProcessEnv | undefined;
  try {
    env = await hostGitEnv(planHome);
  } catch (cause) {
    return { commit: false, basis: 'upstream', reason: (cause as Error).message, ...(projectKey ? { projectKey } : {}) };
  }
  const git = async (args: readonly string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileRead('git', args, { cwd: planHome, ...(env ? { env } : {}) });
      return stdout.trim();
    } catch {
      return null;
    }
  };
  const branch = await git(['symbolic-ref', '--short', 'HEAD']);
  const upstream = branch ? await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']) : null;
  if (setting === true) {
    return { commit: true, basis: 'config', branch: branch ?? 'detached HEAD', ...(upstream ? { upstream } : {}) };
  }
  const keep = (reason: string): ProjectArtifactCommitDecision =>
    ({ commit: false, basis: 'upstream', reason, ...(projectKey ? { projectKey } : {}) });
  if (!branch) return keep('HEAD is detached');
  if (!upstream) return keep(`${branch} has no upstream`);
  const paths = PROJECT_LEVEL_PAN_PATHS.map((path) => path.replace(/\/$/, ''));
  const tracked = await git(['ls-tree', '-r', '--name-only', upstream, '--', ...paths]);
  if (!tracked) return keep(`${upstream} has no committed Overdeck project files`);
  return { commit: true, basis: 'upstream', branch, upstream };
}

/** One line for a write (or, with `change: 'deleted'`, a file deletion) that was kept local. */
export function keptLocalMessage(
  what: string,
  path: string,
  decision: Extract<ProjectArtifactCommitDecision, { commit: false }>,
  change: 'saved' | 'deleted' = 'saved',
): string {
  const hint = decision.basis === 'config'
    ? ''
    : ` To commit and push these files, set commit_project_artifacts: true for project ${decision.projectKey ?? '<key>'} in ~/.overdeck/projects.yaml.`;
  const outcome = change === 'deleted'
    ? `${what} cleared: ${path} deleted; deletion not committed`
    : `${what} saved in ${path}; not committed`;
  return `${outcome}: ${decision.reason}.${hint}`;
}

/** One line for a committed write; `pushedTo` only when the push landed. */
export function committedMessage(what: string, branch: string, sha: string, pushedTo?: string): string {
  return `${what} committed on ${branch} (${sha.slice(0, 7)})${pushedTo ? ` and pushed to ${pushedTo}` : ''}.`;
}
