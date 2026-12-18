/**
 * PAN-6522: the project's tracker for customer feedback proposals (PRD D-11, D-13).
 *
 * Role: find the tracker a project's feedback issues go to, create one issue,
 * and scan recent issues for a proposal's marker line after an uncertain
 * attempt.
 *
 * D-11, one rule set: the tracker type comes from `resolveTrackerType` for the
 * probe `<prefix>-1`, the same resolver every other Overdeck surface uses, so
 * an issue created here resolves back to this tracker everywhere else. A
 * `tracker: linear` project that also sets `github_repo` therefore gets its
 * feedback issues on GitHub, as its issue IDs already resolve there. GitLab
 * cannot create issues (`NotImplementedError`), so it is unsupported.
 *
 * D-13 steps 9 and 11, D-24a: tracker calls run as Effects under a 30-second
 * deadline, and errors are classified inside the pipeline (`Effect.catch`)
 * before `Effect.runPromise`, where the typed error's `_tag` and `status` are
 * still reliable. A rejection of `runPromise` itself (a defect) is never
 * classified: it is reported as not definitive, so a person decides.
 */

import { Effect } from 'effect';
import { markerLine } from '../../../lib/cloister/factory-signals-model.js';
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

const TRACKER_TIMEOUT = '30 seconds';
const MAX_ERROR_CHARS = 300;
const MARKER_SCAN_LIMIT = 50;

export type FeedbackTrackerResolution =
  | { ok: true; tracker: IssueTracker; type: TrackerType; prefix: string; team: string | null }
  | { ok: false; reason: 'unsupported-tracker' | 'no-tracker' | 'no-team' | 'tracker-auth' };

export interface FeedbackTrackerDeps {
  resolveTrackerType: typeof liveResolveTrackerType;
  resolveGitHubIssue: typeof liveResolveGitHubIssue;
  createTracker: typeof liveCreateTracker;
  createJiraTrackerForProject: typeof liveCreateJiraTrackerForProject;
}

const liveDeps: FeedbackTrackerDeps = {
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
 * The issue prefix feedback issues are created under: `issue_prefix`, else the
 * first of `issue_prefixes`, else the derived project key. `resolveTrackerType`
 * matches the derived key only when neither is set, so a project with
 * `issue_prefixes` must be probed with one of them.
 */
function feedbackPrefix(projectKey: string, project: ProjectConfig): string {
  const listed = project.issue_prefixes?.find((prefix) => typeof prefix === 'string' && prefix.trim().length > 0);
  return (getIssuePrefix(project) || listed || projectKey.replace(/-/g, '')).toUpperCase();
}

/** Whether `description`'s last non-empty line is exactly the proposal's marker line (D-14). */
function endsWithMarker(description: string | undefined, marker: string): boolean {
  const lines = (description ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? '').trim();
    if (line.length > 0) return line === marker;
  }
  return false;
}

/** The tracker type feedback issues go to (D-11), without building a tracker; null when it cannot be resolved. */
export function feedbackTrackerType(
  projectKey: string,
  project: ProjectConfig,
  deps: Partial<Pick<FeedbackTrackerDeps, 'resolveTrackerType'>> = {},
): TrackerType | null {
  try {
    return (deps.resolveTrackerType ?? liveDeps.resolveTrackerType)(`${feedbackPrefix(projectKey, project)}-1`);
  } catch {
    return null;
  }
}

/** Resolve the tracker a project's feedback issues go to (D-11). Never throws. */
export function resolveFeedbackTracker(
  projectKey: string,
  project: ProjectConfig,
  deps: Partial<FeedbackTrackerDeps> = {},
): FeedbackTrackerResolution {
  const d: FeedbackTrackerDeps = { ...liveDeps, ...deps };
  const prefix = feedbackPrefix(projectKey, project);
  const probe = `${prefix}-1`;
  try {
    const type = d.resolveTrackerType(probe);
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
 * Whether a failed tracker call proves nothing was created (D-13 step 11).
 * Definitive: `TrackerAuthError`, `NotImplementedError`, or a 4xx status other
 * than 408 and 429. Everything else (timeouts, 5xx, network errors, no status)
 * is not definitive. The message is redacted and cut to 300 characters.
 */
export function classifyTrackerError(error: unknown): { definitive: boolean; message: string } {
  const tag = tagOf(error);
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  const definitive = tag === 'TrackerAuthError'
    || tag === 'NotImplementedError'
    || (status !== undefined && status >= 400 && status <= 499 && status !== 408 && status !== 429);
  const rawMessage = isRecord(error) && typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : tag ?? String(error);
  return { definitive, message: redactSensitiveText(rawMessage).slice(0, MAX_ERROR_CHARS) };
}

type CreateResult = { ok: true; issue: Issue } | { ok: false; definitive: boolean; message: string };

/** Create one issue under a 30-second deadline (D-13 step 9). Never rejects. */
export async function createTrackerIssue(tracker: IssueTracker, issue: NewIssue): Promise<CreateResult> {
  return Effect.runPromise(
    Effect.suspend(() => tracker.createIssue(issue)).pipe(
      Effect.timeout(TRACKER_TIMEOUT),
      Effect.map((created): CreateResult => ({ ok: true, issue: created })),
      Effect.catch((error) => Effect.succeed<CreateResult>({ ok: false, ...classifyTrackerError(error) })),
    ),
  ).catch((): CreateResult => ({ ok: false, definitive: false, message: 'tracker call failed' }));
}

type MarkerScan = { ok: true; issue: Issue | null } | { ok: false };

/**
 * Look for a proposal's marker line among the first 50 issues the tracker
 * lists, closed ones included (D-13 step 7). The marker must be the body's last
 * non-empty line, where `buildProposalIssueBody` writes it, so an issue that
 * quotes a marker in its text never matches. GitHub lists the newest first;
 * other trackers use their default order, so the scan is best effort.
 */
export async function findIssueByMarker(tracker: IssueTracker, proposalId: string): Promise<MarkerScan> {
  const marker = markerLine(proposalId);
  return Effect.runPromise(
    Effect.suspend(() => tracker.listIssues({ includeClosed: true, limit: MARKER_SCAN_LIMIT })).pipe(
      Effect.timeout(TRACKER_TIMEOUT),
      Effect.map((issues): MarkerScan => ({
        ok: true,
        issue: issues.slice(0, MARKER_SCAN_LIMIT).find((candidate) => endsWithMarker(candidate.description, marker)) ?? null,
      })),
      Effect.catch(() => Effect.succeed<MarkerScan>({ ok: false })),
    ),
  ).catch((): MarkerScan => ({ ok: false }));
}
