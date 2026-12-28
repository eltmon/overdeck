/**
 * PAN-6923: build the `OrderIssueSources` the order routes pass into
 * `validateBookForStart` and the issue-sources text functions, so a
 * validation can name the tracker problem behind an unresolved issue
 * instead of guessing from the issue store alone.
 */

import { issueHomeStatus } from '../../../lib/issue-home.js';
import { extractPrefix } from '../../../lib/issue-id.js';
import type { OrderIssueSources, OrderIssueTracker, OrderProjectRef } from '../../../lib/orders/issue-sources.js';
import { getProjectPanPaths } from '../../../lib/pan-dir/paths.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import { prefixFactsForIssue, projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { resolveGitHubIssue as liveResolveGitHubIssue } from '../../../lib/tracker-utils.js';
import { missingIssueFailureKind as liveMissingIssueFailureKind } from './issue-title-fallback.js';
import { projectTrackerType as liveProjectTrackerType, resolveProjectTracker as liveResolveProjectTracker } from './project-tracker.js';

export interface OrderIssueSourcesDeps {
  resolveProjectFromIssueSync: typeof resolveProjectFromIssueSync;
  getProjectSync: typeof getProjectSync;
  resolveProjectTracker: typeof liveResolveProjectTracker;
  resolveGitHubIssue: typeof liveResolveGitHubIssue;
  missingIssueFailureKind: typeof liveMissingIssueFailureKind;
  /** The tracker a project's new issues would go to — used only for the M-1 label on a `tracker-auth` failure. */
  projectTrackerType: typeof liveProjectTrackerType;
  /** The project's `.pan/` directory (PAN-6943), used by `workPlanDirOf`. */
  projectPanDir: (config: ProjectConfig) => string;
  homeStatus: typeof issueHomeStatus;
}

const liveDeps: OrderIssueSourcesDeps = {
  resolveProjectFromIssueSync,
  getProjectSync,
  resolveProjectTracker: liveResolveProjectTracker,
  resolveGitHubIssue: liveResolveGitHubIssue,
  missingIssueFailureKind: liveMissingIssueFailureKind,
  projectTrackerType: liveProjectTrackerType,
  projectPanDir: (config) => getProjectPanPaths(config.path).panDir,
  homeStatus: issueHomeStatus,
};

function projectRef(key: string, config: ProjectConfig): OrderProjectRef {
  return { key, name: config.name };
}

/**
 * One `OrderIssueSources` for one request. Create a fresh one per request —
 * its `trackerOf` memo (one tracker build per issue prefix, NFR-1) lives only
 * as long as this object.
 */
export function createOrderIssueSources(
  book: { key: string; config: ProjectConfig } | null,
  deps: Partial<OrderIssueSourcesDeps> = {},
): OrderIssueSources {
  const d: OrderIssueSourcesDeps = { ...liveDeps, ...deps };
  // PAN-6923: one `resolveProjectTracker` call per owner for the life of this
  // object (NFR-1) — `bookTracker()` shares this memo with `trackerOf`.
  const trackerByOwner = new Map<string, OrderIssueTracker>();
  const trackerByPrefix = new Map<string, OrderIssueTracker>();

  function configFor(owner: OrderProjectRef): ProjectConfig | null {
    return book && owner.key === book.key ? book.config : d.getProjectSync(owner.key);
  }

  /** `resolveProjectTracker`'s reasons, folded into the shape order books talk about. */
  function resolveTrackerForOwner(owner: OrderProjectRef): OrderIssueTracker {
    const config = configFor(owner);
    if (!config) return { status: 'unregistered', prefix: null };
    const resolution = d.resolveProjectTracker(owner.key, config);
    if (resolution.ok) return { status: 'connected', tracker: resolution.type, project: owner };
    switch (resolution.reason) {
      case 'unsupported-tracker':
        return { status: 'unsupported', project: owner };
      case 'tracker-auth': {
        const type = d.projectTrackerType(owner.key, config);
        return type ? { status: 'no-credentials', tracker: type, project: owner } : { status: 'no-tracker', project: owner };
      }
      case 'no-tracker':
      case 'no-team':
        return { status: 'no-tracker', project: owner };
    }
  }

  function trackerForOwner(owner: OrderProjectRef): OrderIssueTracker {
    const memoized = trackerByOwner.get(owner.key);
    if (memoized) return memoized;
    const result = resolveTrackerForOwner(owner);
    trackerByOwner.set(owner.key, result);
    return result;
  }

  function workProjectOf(issueId: string): OrderProjectRef | null {
    const resolved = d.resolveProjectFromIssueSync(issueId);
    return resolved ? { key: resolved.projectKey, name: resolved.projectName } : null;
  }

  const planDirByProject = new Map<string, string | null>();

  function workPlanDirOf(issueId: string): string | null {
    const project = workProjectOf(issueId);
    if (!project) return null;
    if (planDirByProject.has(project.key)) return planDirByProject.get(project.key) ?? null;
    const config = configFor(project);
    let dir: string | null = null;
    try {
      dir = config ? d.projectPanDir(config) : null;
    } catch {
      // PAN-6943: a broken pan_records.repo in another project (resolveInfraRepo throws)
      // must not fail this book's read; the search falls back to the book's own directory.
      dir = null;
    }
    planDirByProject.set(project.key, dir);
    return dir;
  }

  function ownerOf(issueId: string): OrderProjectRef | null {
    const prefix = extractPrefix(issueId);
    if (book && prefix && projectIssuePrefixes(book.key, book.config).includes(prefix)) {
      return projectRef(book.key, book.config);
    }
    const work = workProjectOf(issueId);
    if (work) return work;
    // PAN-7807: every project of a shared prefix has the same tracker, so a ticket without a home still has one.
    const facts = d.homeStatus(issueId).kind === 'missing' ? prefixFactsForIssue(issueId) : null;
    return facts ? projectRef(facts.key, facts.project) : null;
  }

  function trackerOf(issueId: string): OrderIssueTracker {
    const prefix = extractPrefix(issueId);
    if (prefix === null) return { status: 'unregistered', prefix: null };

    const owner = ownerOf(issueId);
    if (owner) return trackerForOwner(owner);

    const memoized = trackerByPrefix.get(prefix);
    if (memoized) return memoized;
    const result = d.resolveGitHubIssue(issueId).isGitHub
      ? { status: 'connected' as const, tracker: 'github' as const, project: null }
      : { status: 'unregistered' as const, prefix };
    trackerByPrefix.set(prefix, result);
    return result;
  }

  return {
    bookProject: book ? projectRef(book.key, book.config) : null,
    bookTracker: () => (book ? trackerForOwner(projectRef(book.key, book.config)) : null),
    ownerOf,
    workProjectOf,
    workPlanDirOf,
    homeStatusOf: d.homeStatus,
    trackerOf,
    lookupFailure: (issueId) => d.missingIssueFailureKind(issueId),
  };
}
