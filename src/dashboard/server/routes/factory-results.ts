/**
 * PAN-6515: the acceptance results routes the Work UI reads.
 *
 * `GET /api/projects/:projectKey/acceptance?issues=A,B` (scope `read:state`,
 * PRD D-1) answers one project-scoped read for every surface: the issue drawer
 * asks for one issue, Loop asks for up to 25 PR-row issues of one project in one
 * request, and ProjectHome and the conversation menu ask with no `issues` to
 * learn `enabled`. The view itself is built by
 * `src/lib/cloister/factory-results.ts` (the D-2 join and D-3 head); a disabled
 * project is answered before any plan, git or receipt-store read (D-9).
 *
 * `POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay`
 * (scope `approve`, D-6, D-7) starts a replay of a stored receipt in the
 * background and answers `202` at once: a replay waits in the quality-gate
 * queue and then runs for up to the project's acceptance timeout. An in-memory
 * job registry refuses a second replay of the same receipt key while one runs
 * (zero `replayEvaluation` calls), keeps finished jobs for
 * {@link REPLAY_RESULT_TTL_MS} and holds at most {@link MAX_REPLAY_JOBS}. A
 * dashboard restart forgets running jobs; the replay keeps no state outside its
 * receipt, so the receipt still appears when it is written. `approve` keeps
 * work and review agents from replaying their own failing result from here.
 *
 * Each handler calls the per-route dashboard guard before any read (D-7),
 * because the remote request gate lets loopback peers through without a
 * credential and the route-scope table alone would not stop them.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import {
  readReceipt,
  receiptKey,
  type AcceptanceOutcome,
  type AcceptanceReceipt,
} from '../../../lib/cloister/factory-receipts.js';
import {
  MAX_ACCEPTANCE_ISSUES,
  buildProjectAcceptanceView,
  type AcceptanceIssueView,
  type AcceptanceViewDeps,
} from '../../../lib/cloister/factory-results.js';
import { replayEvaluation, type ReplayResult } from '../../../lib/cloister/factory-runner.js';
import { resolveAcceptanceConfig } from '../../../lib/cloister/factory-verification.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const ISSUE_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;
const EVALUATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const JOB_DETAIL_MAX = 500;

/** A finished replay job stays visible this long after it finished (FR-4). */
export const REPLAY_RESULT_TTL_MS = 15 * 60 * 1000;
/** The registry holds at most this many jobs; the oldest finished job is dropped first. */
export const MAX_REPLAY_JOBS = 200;

/** One replay started from the UI (D-6). */
export interface AcceptanceReplayJob {
  replayOf: string;
  issueId: string;
  criterion: { itemId: string; subItemId: string };
  /** `receiptKey` of the replayed receipt. */
  key: string;
  status: 'running' | 'recorded' | 'refused' | 'error';
  startedAt: string;
  finishedAt: string | null;
  evaluationId: string | null;
  outcome: AcceptanceOutcome | null;
  reason: string | null;
  detail: string | null;
}

/** A `ready` issue view as the route serves it: the model's view plus its replay jobs. */
export type AcceptanceRouteIssueView =
  | (Extract<AcceptanceIssueView, { status: 'ready' }> & { replays: AcceptanceReplayJob[] })
  | Extract<AcceptanceIssueView, { status: 'unavailable' }>;

/** The in-memory replay job registry (D-6). Injectable so tests own their state. */
export interface ReplayJobRegistry {
  entries: Array<{ projectKey: string; job: AcceptanceReplayJob }>;
}

const defaultRegistry: ReplayJobRegistry = { entries: [] };

export interface FactoryResultsRouteDeps extends AcceptanceViewDeps {
  readReceipt(projectKey: string, issueId: string, evaluationId: string): Promise<AcceptanceReceipt | null>;
  replay: typeof replayEvaluation;
  now(): number;
  registry: ReplayJobRegistry;
  /** The per-route dashboard guard, run before any read; the route passes the real one. */
  authorize(): HttpServerResponse.HttpServerResponse | null;
}

const defaultRouteDeps: Omit<FactoryResultsRouteDeps, 'readPlan' | 'git' | 'exists' | 'listReceipts'> = {
  project: (projectKey) => {
    const config = getProjectSync(projectKey);
    return config ? { path: config.path, config } : null;
  },
  projectOfIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  readReceipt,
  replay: replayEvaluation,
  now: () => Date.now(),
  registry: defaultRegistry,
  authorize: () => null,
};

/** Drop finished jobs older than the TTL, then the oldest finished jobs above the cap. */
function prune(registry: ReplayJobRegistry, now: number): void {
  registry.entries = registry.entries.filter(
    ({ job }) => job.finishedAt === null || now - Date.parse(job.finishedAt) <= REPLAY_RESULT_TTL_MS,
  );
  while (registry.entries.length > MAX_REPLAY_JOBS) {
    let oldest = -1;
    registry.entries.forEach(({ job }, index) => {
      if (job.finishedAt === null) return;
      if (oldest < 0 || Date.parse(job.finishedAt) < Date.parse(registry.entries[oldest].job.finishedAt ?? '')) oldest = index;
    });
    if (oldest < 0) break;
    registry.entries.splice(oldest, 1);
  }
}

/** The replay jobs of one issue still visible at `now`, oldest first. */
export function replayJobsForIssue(
  projectKey: string,
  issueId: string,
  now: number = Date.now(),
  registry: ReplayJobRegistry = defaultRegistry,
): AcceptanceReplayJob[] {
  prune(registry, now);
  const id = issueId.toUpperCase();
  return registry.entries.filter((entry) => entry.projectKey === projectKey && entry.job.issueId === id).map(({ job }) => ({ ...job }));
}

function jobDetail(text: string): string {
  return redactSensitiveText(text).slice(0, JOB_DETAIL_MAX);
}

function finishJob(job: AcceptanceReplayJob, now: number, result: ReplayResult): void {
  job.finishedAt = new Date(now).toISOString();
  if (result.status === 'recorded') {
    job.status = 'recorded';
    job.evaluationId = result.receipt.evaluationId;
    job.outcome = result.receipt.outcome;
    job.reason = result.receipt.reason ?? null;
    return;
  }
  job.status = 'refused';
  job.reason = result.reason;
  job.detail = jobDetail(result.detail);
}

/** Split, trim, upper-case and de-duplicate `issues`; null when an ID is invalid or there are too many. */
export function parseIssuesParam(issuesParam: string | null): string[] | null {
  const ids = [
    ...new Set(
      (issuesParam ?? '')
        .split(',')
        .map((id) => id.trim().toUpperCase())
        .filter((id) => id.length > 0),
    ),
  ];
  if (ids.length > MAX_ACCEPTANCE_ISSUES) return null;
  return ids.every((id) => ISSUE_ID_PATTERN.test(id)) ? ids : null;
}

export async function handleAcceptanceRead(
  projectKey: string,
  issuesParam: string | null,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const ids = parseIssuesParam(issuesParam);
  if (!ids) return jsonResponse({ error: 'invalid-issues' }, { status: 400 });
  const now = deps?.now?.() ?? Date.now();
  const registry = deps?.registry ?? defaultRegistry;
  try {
    const view = await buildProjectAcceptanceView(projectKey, ids, deps);
    if (!view) return jsonResponse({ error: 'unknown-project' }, { status: 404 });
    const issues: Record<string, AcceptanceRouteIssueView> = {};
    for (const [id, issue] of Object.entries(view.issues)) {
      issues[id] = issue.status === 'ready' ? { ...issue, replays: replayJobsForIssue(projectKey, id, now, registry) } : issue;
    }
    return jsonResponse({ projectKey: view.projectKey, enabled: view.enabled, issues });
  } catch {
    // Never log the error: it may carry plan or receipt content (NFR-4).
    console.error('[factory-results] acceptance read failed');
    return jsonResponse({ error: 'acceptance-read-failed' }, { status: 500 });
  }
}

const acceptanceReadRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/acceptance',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return authError;
      const params = yield* HttpRouter.params;
      const issues = new URL(request.url, 'http://local').searchParams.get('issues');
      return yield* Effect.promise(() => handleAcceptanceRead(params['projectKey'] ?? '', issues));
    }),
  ),
);

/**
 * Start a replay of one stored receipt (D-6). Refusals are checked in the order
 * of the PRD's response table, each before anything later is read.
 */
export async function handleAcceptanceReplay(
  projectKey: string,
  issueId: string,
  evaluationId: string,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const d = { ...defaultRouteDeps, ...deps };
  const authError = d.authorize();
  if (authError) return authError;

  const project = d.project(projectKey);
  if (!project) return jsonResponse({ error: 'unknown-project' }, { status: 404 });
  const id = issueId.toUpperCase();
  if (!ISSUE_ID_PATTERN.test(id) || d.projectOfIssue(id) !== projectKey) {
    return jsonResponse({ error: 'not-in-project' }, { status: 404 });
  }
  const config = resolveAcceptanceConfig(project.config);
  if (!config.enabled) return jsonResponse({ status: 'refused', reason: 'disabled' }, { status: 409 });
  if (!EVALUATION_ID_PATTERN.test(evaluationId)) return jsonResponse({ error: 'invalid-evaluation-id' }, { status: 400 });

  const receipt = await d.readReceipt(projectKey, id, evaluationId);
  if (!receipt) return jsonResponse({ status: 'refused', reason: 'not-found' }, { status: 404 });
  if (receipt.scenario === null || receipt.baseCommit === null || receipt.fixtures === null) {
    return jsonResponse({ status: 'refused', reason: 'not-replayable' }, { status: 409 });
  }

  const now = d.now();
  prune(d.registry, now);
  const key = receiptKey(receipt);
  const running = d.registry.entries.find(
    (entry) => entry.projectKey === projectKey && entry.job.key === key && entry.job.status === 'running',
  );
  if (running) return jsonResponse({ status: 'refused', reason: 'in-flight', job: running.job }, { status: 409 });

  const job: AcceptanceReplayJob = {
    replayOf: receipt.evaluationId,
    issueId: id,
    criterion: { itemId: receipt.criterion.itemId, subItemId: receipt.criterion.subItemId },
    key,
    status: 'running',
    startedAt: new Date(now).toISOString(),
    finishedAt: null,
    evaluationId: null,
    outcome: null,
    reason: null,
    detail: null,
  };
  d.registry.entries.push({ projectKey, job });
  prune(d.registry, now);

  // Runs in the background; the job records how it ended. Only the evaluation ID is ever logged (NFR-4).
  void Promise.resolve()
    .then(() => d.replay({ projectKey, issueId: id, evaluationId, timeoutMs: config.timeoutMs }))
    .then(
      (result) => finishJob(job, d.now(), result),
      (error: unknown) => {
        console.error(`[factory-results] replay of ${evaluationId} failed`);
        job.status = 'error';
        job.finishedAt = new Date(d.now()).toISOString();
        job.detail = jobDetail(error instanceof Error ? error.message : String(error));
      },
    );
  return jsonResponse({ status: 'started', job: { ...job } }, { status: 202 });
}

const acceptanceReplayRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleAcceptanceReplay(params['projectKey'] ?? '', params['issueId'] ?? '', params['evaluationId'] ?? '', {
          authorize: () => rejectUnsafeDashboardMutationRequest(request),
        }),
      );
    }),
  ),
);

export const factoryResultsRouteLayer = Layer.mergeAll(acceptanceReadRoute, acceptanceReplayRoute);
