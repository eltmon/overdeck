import type { IssuePipelineMembership, MembershipUnavailableReason } from '@overdeck/contracts';
import { createPromiseConcurrencyLimiter, createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import {
  gatherProjectLensSignals,
  mapPipelineProjects,
  PipelineMembershipUnavailableError,
  PIPELINE_PROJECT_CONCURRENCY,
  tryResolveProjectTrackerType,
} from '../../../lib/pipeline-membership-gather.js';
import { recordMembershipTrackerSkip } from '../../../lib/github-quota/skipped-projects.js';
import { askOnceMore, limitRefusedUntil } from '../../../lib/github-quota/second-try.js';
import { isRepositoryResting } from '../../../lib/projects/resting.js';
import { isDeliberate } from '../../../lib/network/network-call.js';
import { membershipIssuePrefixes } from '../../../lib/project-tracker-type.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { repositoryNamesOf } from '../../../lib/projects/issues-repo.js';
import { resolvePipelineMembership, type IssueLensSignals, type PipelineMembership } from '../../../lib/pipeline-membership.js';
import { detailsPlan } from './current-details-plan.js';
import { bestFirst } from './room-for-rest.js';

export const PIPELINE_MEMBERSHIP_TTL_MS = 30_000;
export const PIPELINE_MEMBERSHIP_SNAPSHOT_TTL_MS = 5 * 60_000;

interface PipelineMembershipServiceDeps {
  gather(project: ProjectConfig): Promise<IssueLensSignals[]>;
  now(): number;
}

export interface PipelineMembershipService {
  (project: ProjectConfig): Promise<PipelineMembership[]>;
  /** Drop the settled per-project TTL entry so the next call re-gathers (PAN-2893 event-driven refresh). */
  invalidate(projectPath?: string): void;
}

export function createPipelineMembershipService(
  deps: PipelineMembershipServiceDeps = { gather: gatherProjectLensSignals, now: () => Date.now() },
): PipelineMembershipService {
  const cachedGather = createSettledTtlPromiseCache<string, PipelineMembership[]>(PIPELINE_MEMBERSHIP_TTL_MS, deps.now);
  const service = async (project: ProjectConfig): Promise<PipelineMembership[]> =>
    cachedGather(project.path, () =>
      deps.gather(project).then((signals) => signals.map(resolvePipelineMembership)));
  service.invalidate = (projectPath?: string): void => cachedGather.invalidate(projectPath);
  return service;
}

export const getProjectPipelineMembership = createPipelineMembershipService();

export async function getPipelineMembershipForProjects(
  projects: ProjectConfig[],
  getMembership = getProjectPipelineMembership,
): Promise<PipelineMembership[]> {
  const results = await getPipelineMembershipResultsForProjects(projects, getMembership);
  const failed = results.find((result) => result.error);
  if (failed) throw failed.error;
  return results.flatMap((result) => result.memberships ?? []);
}

export interface ProjectPipelineMembershipResult {
  project: ProjectConfig;
  memberships?: PipelineMembership[];
  error?: unknown;
  unavailableReason?: MembershipUnavailableReason;
}

export async function getPipelineMembershipResultsForProjects(
  projects: ProjectConfig[],
  getMembership = getProjectPipelineMembership,
): Promise<ProjectPipelineMembershipResult[]> {
  const gathered = await mapPipelineProjects(projects, getMembership);
  return gathered.map(({ project, value, error }) => {
    if (error) return { project, error };
    return { project, memberships: value ?? [] };
  });
}

type MembershipLookup = (project: ProjectConfig) => Promise<PipelineMembership[]>;

interface MembershipSnapshot {
  value: PipelineMembership[];
  refreshedAt: number;
  refresh?: Promise<void>;
  lastError?: string;
  lastErrorReason?: MembershipUnavailableReason;
  lastErrorAt?: number;
  /** The limit for looks refused it until then. Until then only a person's page asks again (PAN-7668). */
  notBefore?: number | null;
}

const membershipSnapshots = new Map<string, MembershipSnapshot>();
/** Those that the limit refused, for one second try of them all. */
const refused = new Map<string, { repository: string | undefined; refresh: () => Promise<void> }>();
/** Told when a project has its first lists after the limit had refused them (PAN-7499). */
let onFirstLists: ((projectPath: string) => void) | null = null;
export function setFirstListsListener(listener: ((projectPath: string) => void) | null): void { onFirstLists = listener; }

/** When a project that has no lists yet is asked about again (ms); null when it has them, or when it was not the limit that refused. */
export function firstListsTryAt(projectPath: string): number | null {
  const snapshot = membershipSnapshots.get(projectPath);
  return !snapshot || snapshot.refreshedAt ? null : snapshot.notBefore ?? null;
}
const scheduleMembershipRefresh = createPromiseConcurrencyLimiter(PIPELINE_PROJECT_CONCURRENCY);

async function refreshRefused(): Promise<void> {
  const all = bestFirst([...refused], ([path]) => detailsPlan()?.rankOfProject({ path }) ?? 'rest');
  refused.clear();
  await Promise.all(all.map(async ([path, { repository, refresh }]) => {
    // Put to sleep meanwhile: its next turn after it wakes asks (PAN-7684).
    if (!repository || !isRepositoryResting(repository)) return refresh();
    const snapshot = membershipSnapshots.get(path);
    if (snapshot) snapshot.notBefore = null;
  }));
}

const isHeld = (snapshot: MembershipSnapshot | undefined, now: number): boolean => now < (snapshot?.notBefore ?? 0) && !isDeliberate();

function refreshMembershipSnapshot(
  project: ProjectConfig,
  snapshot: MembershipSnapshot,
  getMembership: MembershipLookup,
  now: () => number,
): Promise<void> {
  if (snapshot.refresh) return snapshot.refresh;
  // PAN-4264: a project with no resolvable tracker is skipped, not refreshed:
  // no gather, no warning, no failure. Consumers still see the reason.
  const trackerUnresolvable = tryResolveProjectTrackerType(project) === null;
  recordMembershipTrackerSkip(project, trackerUnresolvable);
  if (trackerUnresolvable) {
    snapshot.lastError = `No tracker configured for ${project.name ?? project.path}: Overdeck could not detect a GitHub origin remote (set github_repo: owner/repo for a GitHub project, or tracker:, in projects.yaml)`;
    snapshot.lastErrorReason = 'tracker_unconfigured';
    snapshot.lastErrorAt = now();
    return Promise.resolve();
  }
  // PAN-7902: without a prefix no issue is in the pipeline, and a gather always failed. Its tracker is known, so it is not counted above.
  if (membershipIssuePrefixes(project).length === 0) {
    snapshot.lastError = `Missing issue_prefix for project ${project.name ?? project.path}`;
    snapshot.lastErrorReason = 'missing_issue_prefix';
    snapshot.lastErrorAt = now();
    return Promise.resolve();
  }
  snapshot.refresh = scheduleMembershipRefresh(() => getMembership(project)).then((value) => {
    const isFirst = !snapshot.refreshedAt && snapshot.notBefore != null;
    snapshot.value = value;
    snapshot.refreshedAt = now();
    snapshot.lastError = undefined;
    snapshot.lastErrorReason = undefined;
    snapshot.lastErrorAt = undefined;
    snapshot.notBefore = null;
    if (isFirst) onFirstLists?.(project.path);
  }).catch((error: unknown) => {
    // Keep the last successful snapshot; a cold caller remains unavailable.
    // Record and log the failure — a swallowed boot-warm failure previously
    // left a cold project with zero diagnostic trace (PAN-2972).
    snapshot.lastError = error instanceof Error ? error.message : String(error);
    snapshot.lastErrorReason = error instanceof PipelineMembershipUnavailableError
      ? error.reason
      : 'gather_failed';
    snapshot.lastErrorAt = now();
    const again = askOnceMore('the pipeline lists', error, refreshRefused, { untilThere: !snapshot.refreshedAt });
    if (again !== null) refused.set(project.path, { repository: repositoryNamesOf(project)[0], refresh: () => refreshMembershipSnapshot(project, snapshot, getMembership, now) });
    snapshot.notBefore = again ?? limitRefusedUntil(error);
    console.warn(
      `[pipeline-membership] refresh failed for ${project.name ?? project.path}; keeping last-good snapshot:`,
      snapshot.lastError,
    );
  }).finally(() => {
    snapshot.refresh = undefined;
  });
  return snapshot.refresh;
}

/** Read the latest successful snapshots without scheduling tracker or git work. */
export function readPipelineMembershipSnapshotsForProjects(
  projects: ProjectConfig[],
): ProjectPipelineMembershipResult[] {
  return projects.map((project) => {
    const snapshot = membershipSnapshots.get(project.path);
    if (snapshot?.refreshedAt) return { project, memberships: snapshot.value };
    // Cold cache: surface the recorded failure when one exists so the operator
    // sees the real cause instead of a permanent "loading" (PAN-2972).
    return {
      project,
      error: new Error(snapshot?.lastError
        ? `Pipeline membership refresh failed: ${snapshot.lastError}`
        : 'Pipeline membership snapshot is loading'),
      unavailableReason: snapshot?.lastErrorReason,
    };
  });
}

/** Return the latest successful snapshot immediately and refresh stale/missing projects in the background. */
export function getPipelineMembershipSnapshotsForProjects(
  projects: ProjectConfig[],
  getMembership: MembershipLookup = getProjectPipelineMembership,
  now = () => Date.now(),
): ProjectPipelineMembershipResult[] {
  const results = readPipelineMembershipSnapshotsForProjects(projects);
  for (const project of projects) {
    const snapshot = membershipSnapshots.get(project.path);
    if (!snapshot?.refresh && !isHeld(snapshot, now()) && (!snapshot || now() - snapshot.refreshedAt >= PIPELINE_MEMBERSHIP_SNAPSHOT_TTL_MS)) {
      const current = snapshot ?? { value: [], refreshedAt: 0 };
      membershipSnapshots.set(project.path, current);
      void refreshMembershipSnapshot(project, current, getMembership, now);
    }
  }
  return results;
}

/** Await only the first snapshot; later resource refreshes consume stale data while revalidating. */
export async function getPipelineMembershipSnapshotsForResourceDiscovery(
  projects: ProjectConfig[],
  getMembership: MembershipLookup = getProjectPipelineMembership,
  now = () => Date.now(),
): Promise<ProjectPipelineMembershipResult[]> {
  return Promise.all(projects.map(async (project) => {
    const existing = membershipSnapshots.get(project.path);
    if (existing?.refreshedAt) {
      if (now() - existing.refreshedAt >= PIPELINE_MEMBERSHIP_SNAPSHOT_TTL_MS && !isHeld(existing, now())) {
        void refreshMembershipSnapshot(project, existing, getMembership, now);
      }
      return { project, memberships: existing.value };
    }
    const snapshot = existing ?? { value: [], refreshedAt: 0 };
    membershipSnapshots.set(project.path, snapshot);
    if (!isHeld(snapshot, now())) await refreshMembershipSnapshot(project, snapshot, getMembership, now);
    return snapshot.refreshedAt
      ? { project, memberships: snapshot.value }
      : {
          project,
          error: new Error('Pipeline membership snapshot failed to load'),
          unavailableReason: snapshot.lastErrorReason,
        };
  }));
}

/**
 * PAN-2893 — event-driven refresh. Invalidate the per-project TTL cache and
 * force a snapshot re-gather NOW for the given projects, so agent lifecycle
 * changes reach membership consumers without waiting out the 5-minute TTL.
 * Refresh failures keep the last good snapshot (same policy as TTL refreshes).
 */
export async function refreshMembershipSnapshotsForProjects(
  projects: ProjectConfig[],
  getMembership = getProjectPipelineMembership,
  now = () => Date.now(),
): Promise<void> {
  await Promise.all(projects.map(async (project) => {
    getMembership.invalidate(project.path);
    const snapshot = membershipSnapshots.get(project.path) ?? { value: [], refreshedAt: 0 };
    membershipSnapshots.set(project.path, snapshot);
    // A refresh that started BEFORE the triggering event may resolve with
    // pre-event data; chain a fresh gather behind it instead of reusing it.
    const inFlight = snapshot.refresh;
    if (inFlight) {
      await inFlight;
      getMembership.invalidate(project.path);
    }
    await refreshMembershipSnapshot(project, snapshot, getMembership, now);
  }));
}

/**
 * PAN-2893 — last successful membership result for a project, or null when no
 * gather has ever succeeded. Lets the membership route serve stale data through
 * a transient tracker failure (e.g. a Linear 503) instead of erroring the pane.
 */
export function getLastGoodMembershipSnapshot(projectPath: string): PipelineMembership[] | null {
  const snapshot = membershipSnapshots.get(projectPath);
  return snapshot?.refreshedAt ? snapshot.value : null;
}

/** PAN-5224: how old the project's last successful membership snapshot is, or `null` when none exists. */
export function membershipSnapshotAgeMs(projectPath: string, now = Date.now()): number | null {
  const refreshedAt = membershipSnapshots.get(projectPath)?.refreshedAt;
  return refreshedAt ? now - refreshedAt : null;
}

export function summarizePipelineMembership(membership: PipelineMembership): IssuePipelineMembership {
  return {
    available: true,
    inPipeline: membership.inPipeline,
    bucket: membership.bucket,
    labelDrift: membership.labelDrift,
  };
}

export function unavailablePipelineMembership(): IssuePipelineMembership {
  return { available: false, inPipeline: false, bucket: 'clean_terminal', labelDrift: null };
}
