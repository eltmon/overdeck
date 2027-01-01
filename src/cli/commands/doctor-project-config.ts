/**
 * Project tracker-config doctor check (PAN-4264).
 *
 * A project whose projects.yaml entry gives no way to resolve its tracker (no
 * `tracker`, `rally_project`, `github_repo`, `issue_prefix` or `gitlab_repo`)
 * is skipped by every pipeline-membership refresh. Doctor names those
 * projects so the operator can fix the entry. It computes the predicate from
 * projects.yaml directly, so it does not depend on a running dashboard.
 *
 * Also hosts checkStaleProjectTargets (PAN-6697), which reports project
 * target rows whose directory no longer exists.
 */
import { tryResolveProjectTrackerType } from '../../lib/pipeline-membership-gather.js';
import { trackerConflict, trackerConflictSentence } from '../../lib/project-tracker-type.js';
import { issuesRepoProblems, workspacesOlderThanIssuesRepo } from '../../lib/projects/issues-repo.js';
import { listProjectsSync, type ProjectConfig } from '../../lib/projects.js';
import { findStaleProjectTargets, formatRemoveTargetCommand } from '../../lib/workspaces/stale-targets.js';

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-inotify.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export function checkProjectTrackerConfig(
  listProjects: () => Array<{ key: string; config: ProjectConfig }> = listProjectsSync,
): CheckResult {
  const unresolved = listProjects()
    .filter(({ config }) => tryResolveProjectTrackerType(config) === null)
    .map(({ key, config }) => config.name ?? key);
  if (unresolved.length === 0) {
    return { name: 'Project Tracker Config', status: 'ok', message: 'Every project resolves a tracker' };
  }
  return {
    name: 'Project Tracker Config',
    status: 'warn',
    message: `No tracker configured for ${unresolved.join(', ')}; pipeline membership skips ${unresolved.length === 1 ? 'it' : 'them'}`,
    fix: 'Run `pan sync` to detect a GitHub origin remote; where Overdeck cannot detect one, set github_repo: owner/repo (GitHub), tracker: jira with issue_prefix: <JIRA PROJECT KEY> (Jira), or tracker: for each named project in ~/.overdeck/projects.yaml',
  };
}

/** PAN-7293: a project that names Linear or Rally while its issue ids are read as GitHub issues. */
export function checkProjectTrackerConflict(
  listProjects: () => Array<{ key: string; config: ProjectConfig }> = listProjectsSync,
): CheckResult {
  const sentences = listProjects().flatMap(({ key, config }) => {
    const conflict = trackerConflict(config);
    return conflict ? [trackerConflictSentence(key, conflict)] : [];
  });
  if (sentences.length === 0) return { name: 'Project Tracker', status: 'ok', message: 'Every project says where its issues are' };
  return {
    name: 'Project Tracker',
    status: 'warn',
    message: sentences.join(' '),
    fix: 'Edit ~/.overdeck/projects.yaml, or run `pan project status-owner <key> tracker` when the tickets are in Linear or Rally',
  };
}

/** PAN-8020: one line for each project whose `issues_repo` is wrong, ignored, shared, or newer than its workspaces. */
export function checkIssuesRepos(
  listProjects: () => Array<{ key: string; config: ProjectConfig }> = listProjectsSync,
): CheckResult[] {
  const projects = listProjects();
  const name = 'Tickets Repository';
  return [
    ...issuesRepoProblems(Object.fromEntries(projects.map(({ key, config }) => [key, config]))).map(({ problem, level }) => ({
      name, status: level, message: problem, fix: 'Correct issues_repo in ~/.overdeck/projects.yaml',
    })),
    ...projects.flatMap(({ key, config }): CheckResult[] => {
      const old = workspacesOlderThanIssuesRepo(key, config);
      return old.length === 0 ? [] : [{
        name,
        status: 'error',
        message: `${key}: ${old.join(', ')} ${old.length === 1 ? 'has a workspace that is' : 'have workspaces that are'} older than issues_repo, so Overdeck does not act on ${old.length === 1 ? 'it' : 'them'}`,
        fix: `Remove ${old.length === 1 ? 'that workspace' : 'those workspaces'} when the work is finished, or set a new issue_prefix for ${key} together with issues_repo`,
      }];
    }),
  ];
}

export function checkStaleProjectTargets(
  listProjects: () => Array<{ key: string; config: ProjectConfig }> = listProjectsSync,
  findStale: typeof findStaleProjectTargets = findStaleProjectTargets,
): CheckResult {
  const projectKeys = listProjects().map(({ key }) => key);
  let stale;
  try {
    stale = findStale(projectKeys);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: 'Project Targets', status: 'warn', message: `Could not read project targets: ${message}` };
  }
  if (stale.length === 0) {
    return { name: 'Project Targets', status: 'ok', message: 'No stale project targets' };
  }
  const n = stale.length;
  const message =
    `${n} target director${n === 1 ? 'y' : 'ies'} no longer exist: ` +
    stale.map((t) => `${t.projectKey}: ${t.path}`).join(', ');
  const fix =
    'Drop each with:\n  ' +
    stale.map((t) => formatRemoveTargetCommand(t.projectKey, t.path, t.isPrimary)).join('\n  ');
  return { name: 'Project Targets', status: 'warn', message, fix };
}
