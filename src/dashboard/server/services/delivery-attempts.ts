/**
 * PAN-6519: build the delivery attempts of one project for Work → Analytics.
 *
 * An attempt is one issue of the project with delivery activity inside the
 * reporting window (D-5): a cost event, a review dispatch or verdict row, a
 * merge commit on the base branch or a delivery fact timestamped in
 * `[startMs, endMs]`. Each source is a dependency, so tests inject fixtures:
 *
 * - cost: `cost_events` grouped by issue and account key, read on the database
 *   worker (`delivery-cost-rows-job.ts`) from the day rollup, split into cash (`api`), plan
 *   (`isPlanAccountKey`) and unknown (anything else, NULL included) (D-6);
 * - review rows: `review_run_records` (`review-run-records.ts`), and the
 *   verdict facts (`review-approved`, `review-changes-requested`) the
 *   dashboard records for every layout; single-repository reviews write only
 *   the facts;
 * - merges: `mergeCommitsSince` on `origin/<base>` and the local `<base>`,
 *   unioned by sha (D-3); a git failure leaves the merge unknown, never a 500.
 *   The log is read only for a new branch tip (`delivery-source-reuse.ts`);
 * - delivery facts: `delivery_facts` (`src/lib/cloister/delivery-facts.ts`);
 * - timelines: `delivery_timelines` (`src/lib/cloister/delivery-timelines.ts`,
 *   PAN-7338), the merged pull requests of an issue; a failed read gives none,
 *   and a timeline alone does not make an issue an attempt;
 * - tracker rows: the shared issue cache (request time and closed state);
 * - release records (PAN-6518, only with `verification.release.enabled`):
 *   environment, and the seven-day regressions and rollbacks (D-10);
 * - workflow: one read of the project's `.pan/specs` directory, then only the
 *   matched specs are parsed (D-18), each only when its file changed.
 *
 * Attempts are sorted newest last activity first and capped at 500 before any
 * per-issue enrichment, so specs and review records are read for at most 500
 * issues. A polyrepo project, or one without a path, answers `unavailable`
 * (D-17). Every issue id from a source is post-filtered with
 * `resolveProjectFromIssueSync`, so one project's rows never come from another.
 * PAN-6944: an issue that spans registered projects (`requiresMergeSet`) gets
 * no merge time from this project's merge commits: one member's merge is not
 * the issue's. A failed membership read counts as spanning.
 */
import { Data, Effect, FileSystem } from 'effect';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import type {
  DeliveryAttempt,
  DeliveryCost,
  DeliveryMetricsResponse,
  DeliveryOutcome,
  DeliverySourceName,
  DeliveryTimeline,
  DeliveryWindowDays,
} from '@overdeck/contracts';

import { deliveryCaptureStartedAt, listDeliveryFacts, type DeliveryFact } from '../../../lib/cloister/delivery-facts.js';
import { listDeliveryTimelines, type DeliveryTimelineRow } from '../../../lib/cloister/delivery-timelines.js';
import { resolveReleaseVerificationConfig } from '../../../lib/cloister/factory-release-checks.js';
import type { MergeCommit } from '../../../lib/cloister/factory-release-git.js';
import { listReleaseRecords, type ReleaseRecord } from '../../../lib/cloister/factory-release-store.js';
import {
  listReviewRunRecordsForIssues,
  reviewActivityBetween,
  type ReviewRunRecord,
} from '../../../lib/cloister/review-run-records.js';
import { isPlanAccountKey } from '../../../lib/costs/account-key.js';
import { getProjectPanPaths, readSpec } from '../../../lib/pan-dir/specs.js';
import { requiresMergeSet } from '../../../lib/merge-set.js';
import { defaultBranchForRepo } from '../../../lib/project-repos.js';
import { getIssuePrefix, getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import { readWorkflowPin } from '../../../lib/xbrief/factory-recipes.js';
import { parseXBriefFilename, XBRIEF_FILENAME_SUFFIX } from '../../../lib/xbrief/lifecycle.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';
import { runDashboardDbJob } from './dashboard-db-task.js';
import type { DeliveryCostRow, DeliveryCostRowsQuery } from './delivery-cost-rows-job.js';
import { createMergeCommitReader, specStamp } from './delivery-source-reuse.js';
import { getSharedIssueService } from './issue-service-singleton.js';

export const DAY_MS = 86_400_000;
/** At most this many attempts per response (D-18). */
export const MAX_DELIVERY_ATTEMPTS = 500;
/** Merges are read from this long before the window start (D-3). */
export const MERGE_LOOKBACK_MS = 90 * DAY_MS;
/** An attempt with no activity for this long before the read is abandoned (D-4). */
export const ABANDONED_AFTER_MS = 14 * DAY_MS;
/** The observation window after a merge (D-10). */
export const OBSERVATION_MS = 7 * DAY_MS;

export class DeliveryAttemptsError extends Data.TaggedError('DeliveryAttemptsError')<{
  readonly source: string;
}> {}

/** The tracker fields the builder reads from one cached issue row. */
export interface DeliveryTrackerRow {
  issueId: string;
  createdAt: string | null;
  completedAt: string | null;
  canonicalStatus: string | null;
}

export interface DeliveryAttemptsDeps {
  now(): number;
  getProject(projectKey: string): ProjectConfig | null;
  /** The project an issue id resolves to, or null. */
  projectOfIssue(issueId: string): string | null;
  listMergeCommits(repoRoot: string, ref: string, sinceMs: number): Promise<MergeCommit[]>;
  listCostRows(query: DeliveryCostRowsQuery): Promise<DeliveryCostRow[]>;
  /** Per issue, the oldest and newest non-legacy review row recorded in the range. */
  listReviewActivity(startMs: number, endMs: number): Promise<Array<{ issueId: string; firstAt: number; lastAt: number }>>;
  listReviewRecords(issueIds: readonly string[]): Promise<ReviewRunRecord[]>;
  /** Facts at or after `sinceMs`, only for `issueIds` when given. */
  listFacts(query: { issueIds?: readonly string[]; sinceMs: number }): Promise<DeliveryFact[]>;
  captureStartedAt(): Promise<number | null>;
  /** Timelines of the project's pull requests merged in the range, oldest first. */
  listTimelines(query: { projectKey: string; startMs: number; endMs: number }): Promise<DeliveryTimelineRow[]>;
  listReleaseRecords(projectKey: string, sinceIso: string): Promise<ReleaseRecord[]>;
  releaseEnabled(project: ProjectConfig): boolean;
  /** PAN-6944: the issue merges through a merge set (it spans registered projects); throws on a bad record. */
  mergesAsSet(issueId: string, project: ProjectConfig): boolean;
  trackerRows(): Promise<DeliveryTrackerRow[]>;
  /** The file names in a spec directory; read once per call (D-18). */
  listSpecFiles(specsDir: string): Promise<string[]>;
  /** Changes when the spec file does; null when unknown, and then the spec is read. */
  specStamp(path: string): Promise<string | null>;
  readSpecDocument(path: string): Promise<XBriefDocument>;
}

function trackerRowsFromCache(): DeliveryTrackerRow[] {
  // cycle 'all': the default 'current' cycle drops cancelled rows, which D-4 needs.
  const rows = getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true }) as Array<Record<string, unknown>>;
  const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);
  return rows.flatMap((row) => {
    const issueId = text(row['identifier']);
    if (!issueId) return [];
    return [{
      issueId: issueId.toUpperCase(),
      createdAt: text(row['createdAt']),
      completedAt: text(row['completedAt']),
      canonicalStatus: text(row['canonicalStatus']),
    }];
  });
}

/**
 * The cost read on the database worker. PAN-7371: the first read of the process
 * waits until the day rollup is filled (`cost-issue-day-rollup.ts`). When the
 * fill fails, the read goes on without it and the next read tries it again.
 */
export function createDeliveryCostReader(runJob: typeof runDashboardDbJob = runDashboardDbJob): DeliveryAttemptsDeps['listCostRows'] {
  let filled = false;
  return async (query) => {
    if (!filled) filled = await runJob<boolean>('ensureCostIssueDayRollup').catch(() => false);
    return runJob<DeliveryCostRow[]>('listDeliveryCostRows', query);
  };
}

export const defaultDeliveryAttemptsDeps: DeliveryAttemptsDeps = {
  now: () => Date.now(),
  getProject: (projectKey) => getProjectSync(projectKey),
  projectOfIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  listMergeCommits: createMergeCommitReader(),
  listCostRows: createDeliveryCostReader(),
  listReviewActivity: async (startMs, endMs) => reviewActivityBetween(startMs, endMs),
  listReviewRecords: async (issueIds) => listReviewRunRecordsForIssues(issueIds),
  listFacts: async (query) => listDeliveryFacts(query),
  captureStartedAt: async () => deliveryCaptureStartedAt(),
  listTimelines: async (query) => listDeliveryTimelines(query),
  listReleaseRecords: (projectKey, sinceIso) => listReleaseRecords(projectKey, { since: sinceIso }),
  releaseEnabled: (project) => resolveReleaseVerificationConfig(project).enabled,
  mergesAsSet: (issueId, project) => requiresMergeSet(issueId, project),
  trackerRows: async () => trackerRowsFromCache(),
  listSpecFiles: (specsDir) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.readDirectory(specsDir);
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    ),
  specStamp,
  readSpecDocument: (path) => Effect.runPromise(readSpec(path)),
};

/** The project's issue prefixes, upper-case: `issue_prefix` and every `issue_prefixes` entry. */
export function projectPrefixes(project: ProjectConfig): string[] {
  const prefixes = [getIssuePrefix(project), ...(project.issue_prefixes ?? [])]
    .filter((prefix): prefix is string => typeof prefix === 'string' && prefix.length > 0)
    .map((prefix) => prefix.toUpperCase());
  return [...new Set(prefixes)];
}

/** PAN-7371: the workflow of each spec read so far, by path, valid while the stamp is the same. */
const keptWorkflows = new Map<string, { stamp: string; workflow: string }>();

/** The workflow a spec names; the file is opened only for a new stamp. Throws when it cannot be read. */
async function workflowOfSpec(path: string, deps: Pick<DeliveryAttemptsDeps, 'specStamp' | 'readSpecDocument'>): Promise<string> {
  const stamp = await deps.specStamp(path); // before the read, so a later write gives another stamp
  const kept = keptWorkflows.get(path);
  if (stamp !== null && kept?.stamp === stamp) return kept.workflow;
  const pin = readWorkflowPin(await deps.readSpecDocument(path));
  const workflow = pin.status === 'pinned' ? pin.pin.id : pin.status === 'none' ? 'unpinned' : 'unknown';
  if (stamp !== null) keptWorkflows.set(path, { stamp, workflow });
  return workflow;
}

/**
 * The workflow of each issue from its canonical spec: the pin id, `unpinned`
 * when the spec has no pin, `unknown` when there is no spec or the pin is
 * invalid. The spec directory is listed once; only matched files are parsed,
 * and only when they changed.
 */
export async function readWorkflows(
  specsDir: string,
  issueIds: readonly string[],
  deps: Pick<DeliveryAttemptsDeps, 'listSpecFiles' | 'specStamp' | 'readSpecDocument'>,
): Promise<Map<string, string>> {
  const workflows = new Map<string, string>();
  let filenames: string[];
  try {
    filenames = await deps.listSpecFiles(specsDir);
  } catch {
    filenames = [];
  }
  const byIssue = new Map<string, string[]>();
  for (const filename of filenames) {
    const issueId = parseXBriefFilename(filename)?.issueId.toUpperCase();
    if (!issueId) continue;
    byIssue.set(issueId, [...(byIssue.get(issueId) ?? []), filename]);
  }
  for (const issueId of issueIds) {
    // Same choice as findSpecByIssue: the canonical extension first, then by name.
    const candidates = (byIssue.get(issueId) ?? []).sort((a, b) => {
      const extensionOrder = Number(!a.endsWith(XBRIEF_FILENAME_SUFFIX)) - Number(!b.endsWith(XBRIEF_FILENAME_SUFFIX));
      return extensionOrder || a.localeCompare(b);
    });
    let workflow = 'unknown';
    for (const filename of candidates) {
      try {
        workflow = await workflowOfSpec(`${specsDir}/${filename}`, deps);
        break;
      } catch {
        // An unreadable spec: try the next candidate, else the workflow stays unknown.
      }
    }
    workflows.set(issueId, workflow);
  }
  return workflows;
}

/** Everything the builder collected about one issue before enrichment. */
interface IssueActivity {
  issueId: string;
  inWindow: number[];
  /** Oldest activity seen in any source read, inside the window or not. */
  firstSeenAt: number;
  lastActivityAt: number;
  cost: DeliveryCost;
}

function emptyCost(): DeliveryCost {
  return { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 };
}

function addCost(cost: DeliveryCost, row: DeliveryCostRow): void {
  if (row.accountKey === 'api') cost.cashUsd += row.cost;
  else if (isPlanAccountKey(row.accountKey)) cost.planUsd += row.cost;
  else cost.unknownUsd += row.cost;
  cost.unpricedEvents += row.unpriced;
}

/** Each source read for one request, already filtered to the project. */
interface DeliverySources {
  merges: MergeCommit[];
  costRows: DeliveryCostRow[];
  reviewActivity: Array<{ issueId: string; firstAt: number; lastAt: number }>;
  facts: DeliveryFact[];
}

function collectActivity(sources: DeliverySources, startMs: number, endMs: number): Map<string, IssueActivity> {
  const activity = new Map<string, IssueActivity>();
  const touch = (issueId: string, at: number, inWindow: boolean): IssueActivity => {
    const id = issueId.toUpperCase();
    let entry = activity.get(id);
    if (!entry) {
      entry = { issueId: id, inWindow: [], firstSeenAt: at, lastActivityAt: at, cost: emptyCost() };
      activity.set(id, entry);
    }
    entry.firstSeenAt = Math.min(entry.firstSeenAt, at);
    entry.lastActivityAt = Math.max(entry.lastActivityAt, at);
    if (inWindow && at >= startMs && at <= endMs) entry.inWindow.push(at);
    return entry;
  };
  for (const row of sources.costRows) {
    const entry = touch(row.issueId, row.firstTs, true);
    touch(row.issueId, row.lastTs, true);
    addCost(entry.cost, row);
  }
  for (const row of sources.reviewActivity) {
    touch(row.issueId, row.firstAt, true);
    touch(row.issueId, row.lastAt, true);
  }
  for (const merge of sources.merges) touch(merge.issueId, merge.committedAt, true);
  for (const fact of sources.facts) touch(fact.issueId, fact.at, true);
  for (const [id, entry] of activity) if (entry.inWindow.length === 0) activity.delete(id);
  return activity;
}

/** Merges from `origin/<base>` and the local `<base>`, unioned by sha; one failing read never hides the other (D-3). */
async function readMerges(
  deps: DeliveryAttemptsDeps,
  repoRoot: string,
  baseBranch: string,
  sinceMs: number,
): Promise<{ merges: MergeCommit[]; available: boolean }> {
  const reads = await Promise.allSettled([
    deps.listMergeCommits(repoRoot, baseBranch, sinceMs),
    // `origin/refs/heads/<base>` is never a ref, so this read falls back to the local branch.
    deps.listMergeCommits(repoRoot, `refs/heads/${baseBranch}`, sinceMs),
  ]);
  const bySha = new Map<string, MergeCommit>();
  for (const read of reads) {
    if (read.status === 'rejected') continue;
    for (const merge of read.value) if (!bySha.has(merge.sha)) bySha.set(merge.sha, merge);
  }
  const available = reads.some((read) => read.status === 'fulfilled');
  if (!available) console.warn('[delivery-metrics] merge commits unavailable');
  return { merges: [...bySha.values()], available };
}

/** The oldest merge commit of each issue (D-3). */
function mergedAtByIssue(merges: readonly MergeCommit[]): Map<string, number> {
  const mergedAt = new Map<string, number>();
  for (const merge of merges) {
    const id = merge.issueId.toUpperCase();
    const previous = mergedAt.get(id);
    if (previous === undefined || merge.committedAt < previous) mergedAt.set(id, merge.committedAt);
  }
  return mergedAt;
}

/** One review verdict, from a `review_run_records` verdict row or a delivery fact. */
export interface VerdictEvidence {
  verdict: 'APPROVED' | 'CHANGES_REQUESTED';
  at: number;
  /** A legacy-import row: stamped with the import time, after the merge it approved. */
  legacy: boolean;
}

/**
 * Every verdict of one issue, oldest first: polyrepo and legacy-import rows
 * from `review_run_records`, and the verdict facts the dashboard records for
 * every layout (`review-approved`, `review-changes-requested`).
 */
export function verdictEvidence(records: readonly ReviewRunRecord[], facts: readonly DeliveryFact[]): VerdictEvidence[] {
  const fromRows = [...records]
    .sort((a, b) => a.id - b.id)
    .flatMap((record): VerdictEvidence[] => (record.kind === 'verdict' && record.verdict !== null
      ? [{ verdict: record.verdict, at: record.recordedAt, legacy: record.source === 'legacy-import' }]
      : []));
  const fromFacts = facts.flatMap((fact): VerdictEvidence[] => {
    if (fact.kind === 'review-approved') return [{ verdict: 'APPROVED', at: fact.at, legacy: false }];
    if (fact.kind === 'review-changes-requested') return [{ verdict: 'CHANGES_REQUESTED', at: fact.at, legacy: false }];
    return [];
  });
  // A stable sort keeps the row order for rows recorded in the same millisecond.
  return [...fromRows, ...fromFacts].sort((a, b) => a.at - b.at);
}

/** D-7: the oldest verdict that is not a legacy import. */
export function firstVerdictOf(verdicts: readonly VerdictEvidence[]): DeliveryAttempt['firstVerdict'] {
  return verdicts.find((verdict) => !verdict.legacy)?.verdict ?? null;
}

/**
 * D-4, in order: verified (merged, with an APPROVED verdict recorded at or
 * before the merge, or any legacy-import approval); merged-unverified (merged
 * without one, when verdicts could have been recorded); merged-review-unknown
 * (merged, no verdict on record, and the issue started before fact capture);
 * cancelled; closed-merge-not-found; abandoned (no activity for 14 days);
 * in-flight.
 */
export function classifyOutcome(input: {
  mergedAt: number | null;
  verdicts: readonly VerdictEvidence[];
  /** True when every verdict of this issue could have been recorded (it started after capture). */
  verdictsKnown: boolean;
  tracker: DeliveryTrackerRow | undefined;
  lastActivityAt: number;
  nowMs: number;
}): DeliveryOutcome {
  const { mergedAt, verdicts, tracker } = input;
  if (mergedAt !== null) {
    const approved = verdicts.some((verdict) => verdict.verdict === 'APPROVED' && (verdict.legacy || verdict.at <= mergedAt));
    if (approved) return 'verified';
    return verdicts.length > 0 || input.verdictsKnown ? 'merged-unverified' : 'merged-review-unknown';
  }
  const status = tracker?.canonicalStatus?.toLowerCase() ?? null;
  if (status === 'canceled' || status === 'cancelled') return 'cancelled';
  if (tracker && (tracker.completedAt !== null || status === 'done')) return 'closed-merge-not-found';
  if (input.lastActivityAt < input.nowMs - ABANDONED_AFTER_MS) return 'abandoned';
  return 'in-flight';
}

function listsIssue(record: ReleaseRecord, issueId: string): boolean {
  return record.snapshot.correlation?.changes.some((change) => change.issueId?.toUpperCase() === issueId) ?? false;
}

const createdMs = (record: ReleaseRecord) => Date.parse(record.snapshot.createdAt);

/** The environment of the oldest deployment that lists the issue, or null. */
export function environmentOf(records: readonly ReleaseRecord[], issueId: string): string | null {
  const listing = records.filter((record) => listsIssue(record, issueId)).sort((a, b) => createdMs(a) - createdMs(b));
  return listing[0]?.snapshot.environment ?? null;
}

/**
 * D-10: failed deployments listing the issue within seven days after its
 * merge, and for each, later deployments in the same environment inside that
 * window that redeploy the failed deployment's previous revision.
 */
export function releaseCountsAfterMerge(
  records: readonly ReleaseRecord[],
  issueId: string,
  mergedAt: number,
): { regressions: number; rollbacks: number } {
  const end = mergedAt + OBSERVATION_MS;
  const inWindow = (record: ReleaseRecord) => createdMs(record) > mergedAt && createdMs(record) <= end;
  const failed = records.filter((record) => record.state === 'failed' && listsIssue(record, issueId) && inWindow(record));
  let rollbacks = 0;
  for (const deployment of failed) {
    const previousSha = deployment.snapshot.correlation?.previousSha ?? null;
    if (previousSha === null) continue;
    rollbacks += records.filter((record) =>
      inWindow(record)
      && createdMs(record) > createdMs(deployment)
      && record.snapshot.environment === deployment.snapshot.environment
      && record.snapshot.sha === previousSha).length;
  }
  return { regressions: failed.length, rollbacks };
}

/** Group by upper-case issue id, appending to request-local buckets. */
function groupByIssue<T extends { issueId: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = row.issueId.toUpperCase();
    const bucket = groups.get(id);
    if (bucket) bucket.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

/** A stored timeline without the columns that are not in the contract. */
function wireTimeline({ issueId: _issue, projectKey: _project, repository: _repository, journaledAt: _journaled, ...timeline }: DeliveryTimelineRow): DeliveryTimeline {
  return timeline;
}

function tryPromise<T>(source: string, run: () => Promise<T>): Effect.Effect<T, DeliveryAttemptsError> {
  return Effect.tryPromise({ try: run, catch: () => new DeliveryAttemptsError({ source }) });
}

/** A source whose failure degrades the affected fields instead of failing the read. */
function optional<T>(run: () => Promise<T>, fallback: T): Effect.Effect<T> {
  return Effect.promise(() => run().catch(() => fallback));
}

/**
 * The delivery attempts of `projectKey` over the last `days` days, or null
 * when the project is unknown.
 */
export function buildDeliveryAttempts(
  projectKey: string,
  days: DeliveryWindowDays,
  overrides: Partial<DeliveryAttemptsDeps> = {},
): Effect.Effect<DeliveryMetricsResponse | null, DeliveryAttemptsError> {
  const deps: DeliveryAttemptsDeps = { ...defaultDeliveryAttemptsDeps, ...overrides };
  return Effect.gen(function* () {
    const project = deps.getProject(projectKey);
    if (!project) return null;
    if (project.workspace?.type === 'polyrepo' || !project.path) {
      return { status: 'unavailable', projectKey, reason: 'unsupported-layout' } as const;
    }
    const nowMs = deps.now();
    const endMs = nowMs;
    const startMs = endMs - days * DAY_MS;
    const lookbackMs = startMs - MERGE_LOOKBACK_MS;
    const inProject = (issueId: string) => deps.projectOfIssue(issueId.toUpperCase()) === projectKey;
    const baseBranch = defaultBranchForRepo(project, project.path);

    const costRows = yield* tryPromise('cost', () => deps.listCostRows({ prefixes: projectPrefixes(project), startMs, endMs }));
    const reviewActivity = yield* tryPromise('review-activity', () => deps.listReviewActivity(startMs, endMs));
    const facts = yield* tryPromise('facts', () => deps.listFacts({ sinceMs: lookbackMs }));
    const captureStartedAt = yield* tryPromise('capture-start', () => deps.captureStartedAt());
    const mergeRead = yield* Effect.promise(() => readMerges(deps, project.path, baseBranch, lookbackMs));
    const merges = mergeRead.merges;
    const tracker = yield* optional<DeliveryTrackerRow[] | null>(() => deps.trackerRows(), null);
    const unavailableSources: DeliverySourceName[] = [];
    if (!mergeRead.available) unavailableSources.push('merges');
    if (tracker === null) unavailableSources.push('tracker');

    const sources: DeliverySources = {
      merges: merges.filter((merge) => inProject(merge.issueId)),
      costRows: costRows.filter((row) => inProject(row.issueId)),
      reviewActivity: reviewActivity.filter((row) => inProject(row.issueId)),
      facts: facts.filter((fact) => inProject(fact.issueId)),
    };
    const activity = [...collectActivity(sources, startMs, endMs).values()]
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.issueId.localeCompare(b.issueId));
    const kept = activity.slice(0, MAX_DELIVERY_ATTEMPTS);
    const ids = kept.map((entry) => entry.issueId);

    const trackerById = new Map((tracker ?? []).map((row) => [row.issueId.toUpperCase(), row]));
    const workflows = yield* Effect.promise(() => readWorkflows(getProjectPanPaths(project.path).specsDir, ids, deps));
    const recordsById = groupByIssue(yield* tryPromise('review-records', () => deps.listReviewRecords(ids)));
    const asSet = new Map<string, boolean>();
    const mergesAsSet = (issueId: string): boolean => {
      const id = issueId.toUpperCase();
      if (!asSet.has(id)) {
        try {
          asSet.set(id, deps.mergesAsSet(id, project));
        } catch {
          asSet.set(id, true);
        }
      }
      return asSet.get(id)!;
    };
    const mergedAtById = mergedAtByIssue(sources.merges.filter((merge) => !mergesAsSet(merge.issueId)));
    const releaseVerification = deps.releaseEnabled(project);
    const releaseRecords = releaseVerification
      ? yield* optional<ReleaseRecord[] | null>(() => deps.listReleaseRecords(projectKey, new Date(lookbackMs).toISOString()), null)
      : null;
    if (releaseVerification && releaseRecords === null) unavailableSources.push('release');
    // D-9: an issue's whole fact history, not only the facts inside the lookback.
    const factsById = groupByIssue(ids.length > 0 ? yield* tryPromise('facts', () => deps.listFacts({ issueIds: ids, sinceMs: 0 })) : []);

    const timelinesById = groupByIssue(yield* optional<DeliveryTimelineRow[]>(() => deps.listTimelines({ projectKey, startMs, endMs }), []));

    const attempts: DeliveryAttempt[] = kept.map((entry) => {
      const trackerRow = trackerById.get(entry.issueId);
      const requestedAt = trackerRow?.createdAt ? Date.parse(trackerRow.createdAt) : Number.NaN;
      const records = recordsById.get(entry.issueId) ?? [];
      const mergedAt = mergedAtById.get(entry.issueId) ?? null;
      const firstActivityAt = Math.min(...entry.inWindow);
      const issueFacts = factsById.get(entry.issueId) ?? [];
      const verdicts = verdictEvidence(records, issueFacts);
      // D-8: facts are unknown for work that started before capture began here. "Started" is the
      // oldest activity any source shows, never the window-clipped firstActivityAt.
      const firstKnownAt = Math.min(
        entry.firstSeenAt,
        ...issueFacts.map((fact) => fact.at),
        ...records.filter((record) => record.source !== 'legacy-import').map((record) => record.recordedAt),
      );
      const factsKnown = captureStartedAt !== null && firstKnownAt >= captureStartedAt;
      const outcome = classifyOutcome({
        mergedAt, verdicts, verdictsKnown: factsKnown, tracker: trackerRow, lastActivityAt: entry.lastActivityAt, nowMs,
      });
      // D-10: seven-day counts only for a verified merge whose observation window has closed.
      const observed = outcome === 'verified' && mergedAt !== null && mergedAt + OBSERVATION_MS <= nowMs;
      const release = observed && releaseRecords !== null ? releaseCountsAfterMerge(releaseRecords, entry.issueId, mergedAt) : null;
      const reviewMinutes = issueFacts.filter((fact) => fact.kind === 'review-minute').length;
      return {
        issueId: entry.issueId,
        projectKey,
        workflow: workflows.get(entry.issueId) ?? 'unknown',
        environment: releaseRecords === null ? null : environmentOf(releaseRecords, entry.issueId),
        requestedAt: Number.isFinite(requestedAt) ? requestedAt : null,
        firstActivityAt,
        lastActivityAt: entry.lastActivityAt,
        mergedAt,
        outcome,
        firstVerdict: firstVerdictOf(verdicts),
        reviewRuns: records.filter((record) => record.kind === 'dispatched').length,
        interventions: factsKnown
          ? issueFacts.filter((fact) => fact.kind === 'intervention' || fact.kind === 'decision-answered').length
          : null,
        // D-9: no review-minute fact is unknown effort, never zero.
        reviewMinutes: reviewMinutes > 0 ? reviewMinutes : null,
        reopensAfterMerge: factsKnown && observed && mergedAt !== null
          ? issueFacts.filter((fact) => fact.kind === 'reopened' && fact.at > mergedAt && fact.at <= mergedAt + OBSERVATION_MS).length
          : null,
        regressions: release?.regressions ?? null,
        rollbacks: release?.rollbacks ?? null,
        cost: entry.cost,
        timelines: (timelinesById.get(entry.issueId) ?? []).map(wireTimeline),
      };
    });

    return {
      status: 'ready',
      projectKey,
      days,
      startMs,
      endMs,
      nowMs,
      captureStartedAt,
      releaseVerification,
      truncated: activity.length > MAX_DELIVERY_ATTEMPTS,
      unavailableSources,
      attempts,
    } satisfies DeliveryMetricsResponse;
  });
}
