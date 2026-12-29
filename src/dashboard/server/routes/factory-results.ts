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
 * `GET /api/projects/:projectKey/acceptance/:issueId/:evaluationId/evidence?name=<name>`
 * (scope `read:conversations`, D-8) serves one evidence file of a receipt as
 * plain text. The name must equal one of the receipt's listed evidence names
 * exactly (never a free path join); the resolved file must stay inside the
 * evidence directory after `realpath` (symlink guard) and is capped at 1 MiB.
 * The content is never logged.
 *
 * `GET` and `POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up`
 * (PAN-7865) preview and send the message that takes a failed result back to its
 * owner (`src/lib/cloister/acceptance-follow-up.ts`). The GET needs
 * `read:conversations`, because it shows message and answer text; the POST needs
 * `tell`, as any message to an agent. The sender comes from the credential, never
 * from the body, and the library decides whether that sender may write to that agent.
 *
 * Each handler calls the per-route dashboard guard before any read (D-7),
 * because the remote request gate lets loopback peers through without a
 * credential and the route-scope table alone would not stop them.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { previewFollowUp, sendFollowUp } from '../../../lib/cloister/acceptance-follow-up.js';
import {
  readReceipt,
  receiptKey,
  resolveEvidenceUri,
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
import { isOperatorSender } from '../../../lib/terminal-backends/prompt-guard.js';
import { jsonResponse } from '../http-helpers.js';
import { messageCallerForRequest } from '../message-caller.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const ISSUE_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;
const EVALUATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const JOB_DETAIL_MAX = 500;
/** An evidence file larger than this is refused with `413` (D-8). */
export const MAX_EVIDENCE_BYTES = 1_048_576;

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

export type EvidenceRead = { kind: 'ok'; body: Buffer } | { kind: 'missing' } | { kind: 'too-large' };

/** D-8: realpath both sides, refuse anything outside the evidence directory, stat before reading. */
export async function readEvidenceFile(dir: string, name: string): Promise<EvidenceRead> {
  try {
    const root = await realpath(dir);
    const file = await realpath(join(dir, name));
    if (!file.startsWith(root + sep)) return { kind: 'missing' };
    const info = await stat(file);
    if (!info.isFile()) return { kind: 'missing' };
    if (info.size > MAX_EVIDENCE_BYTES) return { kind: 'too-large' };
    return { kind: 'ok', body: await readFile(file) };
  } catch {
    return { kind: 'missing' };
  }
}

/** The in-memory replay job registry (D-6). Injectable so tests own their state. */
export interface ReplayJobRegistry {
  entries: Array<{ projectKey: string; job: AcceptanceReplayJob }>;
}

const defaultRegistry: ReplayJobRegistry = { entries: [] };

export interface FactoryResultsRouteDeps extends AcceptanceViewDeps {
  readReceipt(projectKey: string, issueId: string, evaluationId: string): Promise<AcceptanceReceipt | null>;
  replay: typeof replayEvaluation;
  /** Read `name` inside `dir`, refusing a path that leaves `dir` after `realpath`. */
  readEvidence(dir: string, name: string): Promise<EvidenceRead>;
  now(): number;
  registry: ReplayJobRegistry;
  /** The per-route dashboard guard, run before any read; the route passes the real one. */
  authorize(): HttpServerResponse.HttpServerResponse | null;
  /** Who the request speaks for; the route passes its credential's identity. */
  messageCaller(): ReturnType<typeof messageCallerForRequest>;
  previewFollowUp: typeof previewFollowUp;
  sendFollowUp: typeof sendFollowUp;
}

const defaultRouteDeps: Omit<FactoryResultsRouteDeps, 'readPlan' | 'git' | 'exists' | 'listReceipts' | 'listFollowUps'> = {
  project: (projectKey) => {
    const config = getProjectSync(projectKey);
    return config ? { path: config.path, config } : null;
  },
  projectOfIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  readReceipt,
  replay: replayEvaluation,
  readEvidence: readEvidenceFile,
  now: () => Date.now(),
  registry: defaultRegistry,
  authorize: () => null,
  // Only the routes know the credential; without one a follow-up has no sender.
  messageCaller: () => ({ ok: false, response: jsonResponse({ error: 'no-sender' }, { status: 401 }) }),
  previewFollowUp,
  sendFollowUp,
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

type ResolvedDeps = typeof defaultRouteDeps & Partial<FactoryResultsRouteDeps>;

/**
 * The checks the replay and evidence routes share, in the order of the PRD's
 * response table, each before anything later is read: guard, project, issue,
 * disabled, evaluation ID, receipt.
 */
async function loadRequestedReceipt(
  d: ResolvedDeps,
  projectKey: string,
  issueId: string,
  evaluationId: string,
): Promise<{ response: HttpServerResponse.HttpServerResponse } | { id: string; timeoutMs: number; receipt: AcceptanceReceipt }> {
  const authError = d.authorize();
  if (authError) return { response: authError };
  const project = d.project(projectKey);
  if (!project) return { response: jsonResponse({ error: 'unknown-project' }, { status: 404 }) };
  const id = issueId.toUpperCase();
  if (!ISSUE_ID_PATTERN.test(id) || d.projectOfIssue(id) !== projectKey) {
    return { response: jsonResponse({ error: 'not-in-project' }, { status: 404 }) };
  }
  const config = resolveAcceptanceConfig(project.config);
  if (!config.enabled) return { response: jsonResponse({ status: 'refused', reason: 'disabled' }, { status: 409 }) };
  if (!EVALUATION_ID_PATTERN.test(evaluationId)) {
    return { response: jsonResponse({ error: 'invalid-evaluation-id' }, { status: 400 }) };
  }
  const receipt = await d.readReceipt(projectKey, id, evaluationId);
  if (!receipt) return { response: jsonResponse({ status: 'refused', reason: 'not-found' }, { status: 404 }) };
  return { id, timeoutMs: config.timeoutMs, receipt };
}

/** Start a replay of one stored receipt (D-6). */
export async function handleAcceptanceReplay(
  projectKey: string,
  issueId: string,
  evaluationId: string,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const d = { ...defaultRouteDeps, ...deps };
  const loaded = await loadRequestedReceipt(d, projectKey, issueId, evaluationId);
  if ('response' in loaded) return loaded.response;
  const { id, receipt } = loaded;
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
    .then(() => d.replay({ projectKey, issueId: id, evaluationId, timeoutMs: loaded.timeoutMs }))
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

/** Serve one listed evidence file of a receipt as plain text (D-8). */
export async function handleAcceptanceEvidence(
  projectKey: string,
  issueId: string,
  evaluationId: string,
  name: string | null,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const d = { ...defaultRouteDeps, ...deps };
  const loaded = await loadRequestedReceipt(d, projectKey, issueId, evaluationId);
  if ('response' in loaded) return loaded.response;
  const { receipt } = loaded;
  if (name === null || !receipt.evidence.files.some((file) => file.name === name)) {
    return jsonResponse({ reason: 'not-in-receipt' }, { status: 404 });
  }
  const dir = resolveEvidenceUri(receipt.evidence.uri);
  if (dir === null) return jsonResponse({ reason: 'evidence-missing' }, { status: 404 });
  const result = await d.readEvidence(dir, name);
  if (result.kind === 'missing') return jsonResponse({ reason: 'evidence-missing' }, { status: 404 });
  if (result.kind === 'too-large') return jsonResponse({ reason: 'too-large' }, { status: 413 });
  return HttpServerResponse.uint8Array(new Uint8Array(result.body), {
    status: 200,
    contentType: 'text/plain; charset=utf-8',
    headers: { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Disposition': 'inline' },
  });
}

const acceptanceEvidenceRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/evidence',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const name = new URL(request.url, 'http://local').searchParams.get('name');
      return yield* Effect.promise(() =>
        handleAcceptanceEvidence(params['projectKey'] ?? '', params['issueId'] ?? '', params['evaluationId'] ?? '', name, {
          authorize: () => rejectUnauthorizedDashboardRequest(request),
        }),
      );
    }),
  ),
);

/** The shared checks, then who sends. Every follow-up answer starts here. */
async function loadFollowUpRequest(d: ResolvedDeps, projectKey: string, issueId: string, evaluationId: string) {
  const loaded = await loadRequestedReceipt(d, projectKey, issueId, evaluationId);
  if ('response' in loaded) return loaded;
  const from = d.messageCaller();
  if (!from.ok) return { response: from.response };
  const { sender } = from.caller;
  return { request: { projectKey, issueId: loaded.id, evaluationId, sender, operator: isOperatorSender(sender) } };
}

function followUpFailed(evaluationId: string): HttpServerResponse.HttpServerResponse {
  // Only the evaluation ID is logged (NFR-4).
  console.error(`[factory-results] follow-up for ${evaluationId} failed`);
  return jsonResponse({ error: 'follow-up-failed' }, { status: 500 });
}

/** Who owns the failed result and what would be sent. Sends and stores nothing. */
export async function handleFollowUpPreview(
  projectKey: string,
  issueId: string,
  evaluationId: string,
  target: string | null,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const d = { ...defaultRouteDeps, ...deps };
  const loaded = await loadFollowUpRequest(d, projectKey, issueId, evaluationId);
  if ('response' in loaded) return loaded.response;
  try {
    const preview = await d.previewFollowUp({ ...loaded.request, ...(target ? { target } : {}) });
    // With a message, only the chosen agent is out of reach for this sender; the preview itself is theirs to see.
    const denied = preview.refusal?.reason === 'sender-not-allowed' && preview.message === null;
    return jsonResponse(preview, { status: denied ? 403 : 200 });
  } catch {
    return followUpFailed(evaluationId);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseSendBody(body: unknown): { target: string; after: number } | null {
  const { target, after } = (body ?? {}) as { target?: unknown; after?: unknown };
  if (typeof target !== 'string' || target.length === 0) return null;
  return typeof after === 'number' && Number.isInteger(after) && after >= 0 ? { target, after } : null;
}

/** Send one follow-up; a repeated request gets the stored one back. */
export async function handleFollowUpSend(
  projectKey: string,
  issueId: string,
  evaluationId: string,
  body: unknown,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const d = { ...defaultRouteDeps, ...deps };
  const loaded = await loadFollowUpRequest(d, projectKey, issueId, evaluationId);
  if ('response' in loaded) return loaded.response;
  const parsed = parseSendBody(body);
  if (!parsed) return jsonResponse({ error: 'invalid-body' }, { status: 400 });
  try {
    const result = await d.sendFollowUp({ ...loaded.request, ...parsed });
    if (result.status !== 'refused') return jsonResponse(result);
    return jsonResponse(result, { status: result.reason === 'sender-not-allowed' ? 403 : 409 });
  } catch {
    return followUpFailed(evaluationId);
  }
}

const FOLLOW_UP_PATH = '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up';

const followUpPreviewRoute = HttpRouter.add(
  'GET',
  FOLLOW_UP_PATH,
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const target = new URL(request.url, 'http://local').searchParams.get('target');
      return yield* Effect.promise(() =>
        handleFollowUpPreview(params['projectKey'] ?? '', params['issueId'] ?? '', params['evaluationId'] ?? '', target, {
          authorize: () => rejectUnauthorizedDashboardRequest(request),
          messageCaller: () => messageCallerForRequest(request),
        }),
      );
    }),
  ),
);

const followUpSendRoute = HttpRouter.add(
  'POST',
  FOLLOW_UP_PATH,
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // Before the body is read; the handler checks again, as it does for the other routes.
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      const params = yield* HttpRouter.params;
      const text = yield* request.text;
      return yield* Effect.promise(() =>
        handleFollowUpSend(params['projectKey'] ?? '', params['issueId'] ?? '', params['evaluationId'] ?? '', parseJson(text), {
          authorize: () => rejectUnsafeDashboardMutationRequest(request),
          messageCaller: () => messageCallerForRequest(request),
        }),
      );
    }),
  ),
);

export const factoryResultsRouteLayer = Layer.mergeAll(
  acceptanceReadRoute, acceptanceReplayRoute, acceptanceEvidenceRoute, followUpPreviewRoute, followUpSendRoute,
);
