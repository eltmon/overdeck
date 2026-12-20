/**
 * PAN-6887: the tracker new issues of a project go to, for every surface that
 * creates one (customer feedback proposals, the Start an issue dialog).
 *
 * Role: resolve the tracker of a registered project and create one issue in it.
 *
 * One rule set (PAN-6522 D-11): the tracker type comes from
 * `resolveTrackerType` for the probe `<prefix>-1`, the same resolver every
 * other Overdeck surface uses, so an issue created here resolves back to this
 * tracker everywhere else. A `tracker: linear` project that also sets
 * `github_repo` therefore gets its issues on GitHub, as its issue IDs already
 * resolve there. GitLab cannot create issues (`NotImplementedError`), so it is
 * unsupported, whether it is named by `tracker` or by `gitlab_repo` alone.
 *
 * Tracker calls run as Effects under a 30-second deadline, and errors are
 * classified inside the pipeline (`Effect.catch`) before `Effect.runPromise`,
 * where the typed error's `_tag` and `status` are still reliable (PAN-6522
 * D-24a). A rejection of `runPromise` itself (a defect) is never classified: it
 * is reported as not definitive, so a person decides.
 */

import { Effect } from 'effect';
import { tryResolveProjectTrackerType } from '../../../lib/project-tracker-type.js';
import { getIssuePrefix, type ProjectConfig } from '../../../lib/projects.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import {
  createJiraTrackerForProject as liveCreateJiraTrackerForProject,
  createTracker as liveCreateTracker,
} from '../../../lib/tracker/factory.js';
import type { Issue, IssueTracker, NewIssue, TrackerType } from '../../../lib/tracker/interface.js';
import {
  resolveGitHubIssue as liveResolveGitHubIssue,
  resolveTrackerType as liveResolveTrackerType,
} from '../../../lib/tracker-utils.js';

/** Deadline of every tracker call made for a project. */
export const TRACKER_TIMEOUT = '30 seconds';
const MAX_ERROR_CHARS = 300;
/** `LinearApiError.operation` of every failure raised before Linear gets a create request. */
const LINEAR_TEAM_LOOKUP = 'createIssue:lookupTeam';

export type ProjectTrackerResolution =
  | { ok: true; tracker: IssueTracker; type: TrackerType; prefix: string; team: string | null }
  | { ok: false; reason: 'unsupported-tracker' | 'no-tracker' | 'no-team' | 'tracker-auth' };

export interface ProjectTrackerDeps {
  resolveTrackerType: typeof liveResolveTrackerType;
  resolveGitHubIssue: typeof liveResolveGitHubIssue;
  createTracker: typeof liveCreateTracker;
  createJiraTrackerForProject: typeof liveCreateJiraTrackerForProject;
}

const liveDeps: ProjectTrackerDeps = {
  resolveTrackerType: liveResolveTrackerType,
  resolveGitHubIssue: liveResolveGitHubIssue,
  createTracker: liveCreateTracker,
  createJiraTrackerForProject: liveCreateJiraTrackerForProject,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function tagOf(error: unknown): string | undefined {
  return isRecord(error) && typeof error._tag === 'string' ? error._tag : undefined;
}

/**
 * The issue prefix a project's new issues are created under: `issue_prefix`, else the
 * first of `issue_prefixes`, else the derived project key. `resolveTrackerType`
 * matches the derived key only when neither is set, so a project with
 * `issue_prefixes` must be probed with one of them.
 */
export function projectTrackerPrefix(projectKey: string, project: ProjectConfig): string {
  const listed = project.issue_prefixes?.find((prefix) => typeof prefix === 'string' && prefix.trim().length > 0);
  return (getIssuePrefix(project) || listed || projectKey.replace(/-/g, '')).toUpperCase();
}

/**
 * `resolveTrackerType`, corrected for a project whose only tracker field is
 * `gitlab_repo`: that resolver has no GitLab case and falls through to 'linear'.
 */
function typeForProbe(probe: string, project: ProjectConfig, resolveTrackerType: ProjectTrackerDeps['resolveTrackerType']): TrackerType {
  const type = resolveTrackerType(probe);
  return type === 'linear' && tryResolveProjectTrackerType(project) === 'gitlab' ? 'gitlab' : type;
}

/** The type of the tracker a project's new issues go to, without building a tracker; null when it cannot be resolved. */
export function projectTrackerType(
  projectKey: string,
  project: ProjectConfig,
  deps: Partial<Pick<ProjectTrackerDeps, 'resolveTrackerType'>> = {},
): TrackerType | null {
  try {
    return typeForProbe(`${projectTrackerPrefix(projectKey, project)}-1`, project, deps.resolveTrackerType ?? liveDeps.resolveTrackerType);
  } catch {
    return null;
  }
}

/** Resolve the tracker a project's new issues go to. Never throws. */
export function resolveProjectTracker(
  projectKey: string,
  project: ProjectConfig,
  deps: Partial<ProjectTrackerDeps> = {},
): ProjectTrackerResolution {
  const d: ProjectTrackerDeps = { ...liveDeps, ...deps };
  const prefix = projectTrackerPrefix(projectKey, project);
  const probe = `${prefix}-1`;
  try {
    const type = typeForProbe(probe, project, d.resolveTrackerType);
    switch (type) {
      case 'gitlab':
        return { ok: false, reason: 'unsupported-tracker' };
      case 'jira':
        return { ok: true, tracker: d.createJiraTrackerForProject(projectKey, project), type, prefix, team: null };
      case 'github': {
        const resolution = d.resolveGitHubIssue(probe);
        if (!resolution.isGitHub) return { ok: false, reason: 'no-tracker' };
        return { ok: true, tracker: d.createTracker({ type: 'github', owner: resolution.owner, repo: resolution.repo }), type, prefix, team: null };
      }
      case 'rally':
        return { ok: true, tracker: d.createTracker({ type: 'rally', project: project.rally_project }), type, prefix, team: null };
      case 'linear':
        if (!prefix) return { ok: false, reason: 'no-team' };
        return { ok: true, tracker: d.createTracker({ type: 'linear', team: prefix }), type, prefix, team: prefix };
      default:
        return { ok: false, reason: 'no-tracker' };
    }
  } catch (error) {
    return { ok: false, reason: tagOf(error) === 'TrackerAuthError' ? 'tracker-auth' : 'no-tracker' };
  }
}

/**
 * Whether a failed tracker call proves nothing was created.
 * Definitive: `TrackerAuthError`, `NotImplementedError`, a Linear failure of
 * the team lookup (it runs before the create is sent), or a 4xx status other
 * than 408 and 429. Everything else (timeouts, 5xx, network errors, no status)
 * is not definitive. The message is redacted and cut to 300 characters.
 */
export function classifyTrackerError(error: unknown): { definitive: boolean; message: string } {
  const tag = tagOf(error);
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  const definitive = tag === 'TrackerAuthError'
    || tag === 'NotImplementedError'
    || (isRecord(error) && error.operation === LINEAR_TEAM_LOOKUP)
    || (status !== undefined && status >= 400 && status <= 499 && status !== 408 && status !== 429);
  const rawMessage = isRecord(error) && typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : tag ?? String(error);
  return { definitive, message: redactSensitiveText(rawMessage).slice(0, MAX_ERROR_CHARS) };
}

type CreateResult = { ok: true; issue: Issue } | { ok: false; definitive: boolean; message: string };

/** Create one issue under a 30-second deadline. Never rejects. */
export async function createTrackerIssue(tracker: IssueTracker, issue: NewIssue): Promise<CreateResult> {
  return Effect.runPromise(
    Effect.suspend(() => tracker.createIssue(issue)).pipe(
      Effect.timeout(TRACKER_TIMEOUT),
      Effect.map((created): CreateResult => ({ ok: true, issue: created })),
      Effect.catch((error) => Effect.succeed<CreateResult>({ ok: false, ...classifyTrackerError(error) })),
    ),
  ).catch((): CreateResult => ({ ok: false, definitive: false, message: 'tracker call failed' }));
}
