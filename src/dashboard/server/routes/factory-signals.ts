/**
 * PAN-6522: the customer feedback routes the Work view Feedback uses (PRD D-18).
 *
 * - `GET /api/projects/feedback-enabled` (scope `read:state`): the keys and
 *   names of projects with `feedback.enabled: true`, sorted by key. Nothing
 *   else: it decides whether the Feedback tab shows.
 * - `GET /api/projects/:projectKey/feedback` and
 *   `GET …/feedback/sources/:sourceId/preview` (scope `approve`): excerpts
 *   are private customer text, and every pipeline agent token holds
 *   `read:conversations`, so the reads need `approve`. The agent of a
 *   conversation holds that too, so it can read them.
 * - Six POSTs (scope `approve`): import, manual, purge, split, dismiss and
 *   approve. They answer only a person (403 `person-only`): an issue from
 *   customer feedback is a person's choice, and the agent of a conversation
 *   holds `approve` as well.
 *
 * Each handler runs the per-route dashboard guard before any read
 * (`rejectUnauthorizedDashboardRequest` for GETs,
 * `rejectUnsafeDashboardMutationRequest` for POSTs), because the route-scope
 * table does not stop loopback peers. The principal comes from the request
 * credential (`principalOf(resolveRequestCredential(request))`), and the
 * service checks it with `authorizeWorkspace(…, 'own')`, so the check holds
 * when member routes are added later.
 *
 * Order in each handler: guard, unknown project (404), parameter and body
 * validation (400), then the service, whose results map to the PRD's
 * response table. Error messages and customer text are never logged.
 */

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { FEEDBACK_TEXT_MAX, resolveFeedbackConfig } from '../../../lib/cloister/factory-signals-model.js';
import { getProjectSync, loadProjectsConfigSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import {
  dismissProposal,
  importFeedback,
  previewSource,
  proposeIssue,
  purgeSource,
  readFeedbackView,
  splitProposal,
  submitManualFeedback,
} from '../services/factory-signals.js';
import type { Principal } from '../team-access.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { principalOf } from './team-member.js';

const PROPOSAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_IMPORT_IDS = 100;
const MAX_EXTERNAL_ID_CHARS = 128;
const MAX_SPLIT_IDS = 2000;
const MAX_REFERENCE_CHARS = 500;
const MAX_TITLE_CHARS = 200;
/** A manual body holds at most 20,000 characters of text; JSON escaping can grow it, so allow room. */
export const MAX_FEEDBACK_BODY_BYTES = 512 * 1024;
const SOURCE_READ_FAILURES = new Set(['source-missing', 'source-too-large', 'source-unreadable', 'tracker-auth', 'tracker-unavailable']);

type Response = HttpServerResponse.HttpServerResponse;

/** A request body: parsed JSON, `undefined` when empty, or `invalid` when it does not parse or is too large. */
export type FeedbackBody = { kind: 'json'; value: unknown } | { kind: 'empty' } | { kind: 'invalid' };

export interface FactorySignalsRouteDeps {
  /** The per-route dashboard guard, run before any read; the route passes the real one. */
  authorize(): Response | null;
  principal(): Principal;
  projectExists(projectKey: string): boolean;
  enabledProjects(): Array<{ projectKey: string; name: string }>;
  readView: typeof readFeedbackView;
  preview: typeof previewSource;
  importFeedback: typeof importFeedback;
  submitManual: typeof submitManualFeedback;
  purge: typeof purgeSource;
  split: typeof splitProposal;
  dismiss: typeof dismissProposal;
  propose: typeof proposeIssue;
}

function liveEnabledProjects(): Array<{ projectKey: string; name: string }> {
  const { projects } = loadProjectsConfigSync();
  return Object.entries(projects)
    .filter(([, project]) => resolveFeedbackConfig(project).enabled)
    .map(([projectKey, project]) => ({ projectKey, name: project.name || projectKey }))
    .sort((a, b) => (a.projectKey < b.projectKey ? -1 : a.projectKey > b.projectKey ? 1 : 0));
}

const defaultDeps: FactorySignalsRouteDeps = {
  authorize: () => null,
  principal: () => ({ kind: 'operator' }),
  projectExists: (projectKey) => {
    try {
      return getProjectSync(projectKey) !== null;
    } catch {
      return false;
    }
  },
  enabledProjects: liveEnabledProjects,
  readView: readFeedbackView,
  preview: previewSource,
  importFeedback,
  submitManual: submitManualFeedback,
  purge: purgeSource,
  split: splitProposal,
  dismiss: dismissProposal,
  propose: proposeIssue,
};

// ─── Result mapping (the PRD response table) ────────────────────────────────

type ServiceResult = { status: string; [key: string]: unknown };

function error(status: number, code: string): Response {
  return jsonResponse({ error: code }, { status });
}

/** Map a service result to its response. `sourceRead` marks preview and import, whose read failures answer 502. */
function respond(result: ServiceResult, sourceRead = false): Response {
  const { status, ...rest } = result;
  switch (status) {
    case 'denied':
      return result.httpStatus === 503
        ? jsonResponse({ error: 'team-unavailable' }, { status: 503 })
        : jsonResponse({ error: 'forbidden', reason: result.reason }, { status: 403 });
    case 'disabled':
      return jsonResponse({ status: 'refused', reason: 'disabled' }, { status: 409 });
    case 'not-found':
      return jsonResponse({ status: 'not-found' }, { status: 404 });
    case 'unavailable':
      return jsonResponse(
        { status: 'unavailable', reason: result.reason },
        { status: sourceRead && SOURCE_READ_FAILURES.has(String(result.reason)) ? 502 : 503 },
      );
    case 'refused':
      if (result.reason === 'invalid-split' || result.reason === 'consent-required' || result.reason === 'empty-text' || result.reason === 'too-long') {
        return error(400, String(result.reason));
      }
      return jsonResponse({ status: 'refused', reason: result.reason }, { status: 409 });
    case 'converted':
      return jsonResponse({ status, ...rest });
    case 'error':
      return jsonResponse({ status, ...rest }, { status: 502 });
    default:
      return jsonResponse({ status, ...rest });
  }
}

async function run(action: string, projectKey: string, call: () => Promise<Response>): Promise<Response> {
  try {
    return await call();
  } catch {
    // Never log the error: it may carry customer text or a token (NFR-4).
    console.error(`[feedback] ${action} ${projectKey} failed`);
    return error(500, 'feedback-failed');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The object a POST body holds; an empty body is `{}`; null when it is not an object. */
function bodyObject(body: FeedbackBody): Record<string, unknown> | null {
  if (body.kind === 'empty') return {};
  if (body.kind === 'invalid') return null;
  return isRecord(body.value) ? body.value : null;
}

function httpReference(value: string): boolean {
  if (value.length > MAX_REFERENCE_CHARS) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Guard, then the project; null when the request may continue. */
function precheck(d: FactorySignalsRouteDeps, projectKey: string): Response | null {
  const guard = d.authorize();
  if (guard) return guard;
  if (!d.projectExists(projectKey)) return error(404, 'unknown-project');
  return null;
}

// ─── Handlers ───────────────────────────────────────────────────────────────

export async function handleFeedbackEnabled(deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const guard = d.authorize();
  if (guard) return guard;
  return run('feedback-enabled', '-', async () => jsonResponse({ projects: d.enabledProjects() }));
}

export async function handleFeedbackRead(projectKey: string, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  return run('read', projectKey, async () => {
    const result = await d.readView(projectKey, d.principal());
    return result.status === 'ok' ? jsonResponse(result.view) : respond(result);
  });
}

export async function handleFeedbackPreview(projectKey: string, sourceId: string, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  if (!SOURCE_ID_PATTERN.test(sourceId) || sourceId === 'manual') return error(400, 'invalid-source-id');
  return run('preview', projectKey, async () => respond(await d.preview(projectKey, sourceId, d.principal()), true));
}

export async function handleFeedbackImport(projectKey: string, body: FeedbackBody, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  const input = bodyObject(body);
  if (!input || typeof input.sourceId !== 'string') return error(400, 'invalid-body');
  if (!SOURCE_ID_PATTERN.test(input.sourceId) || input.sourceId === 'manual') return error(400, 'invalid-source-id');
  const ids = input.externalIds;
  if (
    !Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IMPORT_IDS
    || !ids.every((id) => typeof id === 'string' && id.length >= 1 && id.length <= MAX_EXTERNAL_ID_CHARS)
  ) {
    return error(400, 'invalid-body');
  }
  const sourceId = input.sourceId;
  return run('import', projectKey, async () => respond(await d.importFeedback(projectKey, sourceId, ids as string[], d.principal()), true));
}

export async function handleFeedbackManual(projectKey: string, body: FeedbackBody, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  const input = bodyObject(body);
  if (!input || typeof input.text !== 'string' || typeof input.consent !== 'boolean') return error(400, 'invalid-body');
  const { text, consent, reference, receivedAt } = input;
  if (consent !== true) return error(400, 'consent-required');
  if (reference !== undefined && reference !== null && (typeof reference !== 'string' || !httpReference(reference))) {
    return error(400, 'invalid-reference');
  }
  if (receivedAt !== undefined && receivedAt !== null && (typeof receivedAt !== 'string' || Number.isNaN(Date.parse(receivedAt)))) {
    return error(400, 'invalid-body');
  }
  if (text.trim().length === 0) return error(400, 'empty-text');
  if (text.length > FEEDBACK_TEXT_MAX) return error(400, 'too-long');
  return run('manual', projectKey, async () => respond(await d.submitManual(projectKey, {
    text,
    consent,
    reference: typeof reference === 'string' ? reference : null,
    receivedAt: typeof receivedAt === 'string' ? receivedAt : null,
  }, d.principal())));
}

export async function handleFeedbackPurge(projectKey: string, sourceId: string, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  if (!SOURCE_ID_PATTERN.test(sourceId)) return error(400, 'invalid-source-id');
  return run('purge-source', projectKey, async () => respond(await d.purge(projectKey, sourceId, d.principal())));
}

export async function handleFeedbackSplit(projectKey: string, proposalId: string, body: FeedbackBody, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  if (!PROPOSAL_ID_PATTERN.test(proposalId)) return error(400, 'invalid-proposal-id');
  const input = bodyObject(body);
  if (!input) return error(400, 'invalid-body');
  const ids = input.itemIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_SPLIT_IDS || !ids.every((id) => typeof id === 'string' && PROPOSAL_ID_PATTERN.test(id))) {
    return error(400, 'invalid-split');
  }
  return run('split', projectKey, async () => respond(await d.split(projectKey, proposalId, ids as string[], d.principal())));
}

export async function handleFeedbackDismiss(projectKey: string, proposalId: string, body: FeedbackBody, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  if (!PROPOSAL_ID_PATTERN.test(proposalId)) return error(400, 'invalid-proposal-id');
  const input = bodyObject(body);
  if (!input || (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string')) return error(400, 'invalid-body');
  const reason = typeof input.reason === 'string' ? input.reason : null;
  return run('dismiss', projectKey, async () => respond(await d.dismiss(projectKey, proposalId, reason, d.principal())));
}

export async function handleFeedbackApprove(projectKey: string, proposalId: string, body: FeedbackBody, deps: Partial<FactorySignalsRouteDeps> = {}): Promise<Response> {
  const d = { ...defaultDeps, ...deps };
  const stop = precheck(d, projectKey);
  if (stop) return stop;
  if (!PROPOSAL_ID_PATTERN.test(proposalId)) return error(400, 'invalid-proposal-id');
  const input = bodyObject(body);
  if (!input || (input.confirmRetry !== undefined && typeof input.confirmRetry !== 'boolean')) return error(400, 'invalid-body');
  if (input.title !== undefined) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (title.length < 1 || title.length > MAX_TITLE_CHARS) return error(400, 'invalid-title');
  }
  const title = typeof input.title === 'string' ? input.title.trim() : undefined;
  const confirmRetry = input.confirmRetry === true;
  return run('approve', projectKey, async () => respond(await d.propose(projectKey, proposalId, d.principal(), { title, confirmRetry })));
}

// ─── Router wiring ──────────────────────────────────────────────────────────

const readBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const declared = Number(request.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_FEEDBACK_BODY_BYTES) return { kind: 'invalid' } as FeedbackBody;
  const text = yield* request.text;
  if (Buffer.byteLength(text, 'utf8') > MAX_FEEDBACK_BODY_BYTES) return { kind: 'invalid' } as FeedbackBody;
  if (text.trim().length === 0) return { kind: 'empty' } as FeedbackBody;
  try {
    return { kind: 'json', value: JSON.parse(text) as unknown } as FeedbackBody;
  } catch {
    return { kind: 'invalid' } as FeedbackBody;
  }
});

function getRoute(path: HttpRouter.PathInput, handle: (params: Readonly<Record<string, string | undefined>>, deps: Partial<FactorySignalsRouteDeps>) => Promise<Response>) {
  return HttpRouter.add('GET', path, httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    return yield* Effect.promise(() => handle(params, {
      authorize: () => rejectUnauthorizedDashboardRequest(request),
      principal: () => principalOf(resolveRequestCredential(request)),
    }));
  })));
}

function postRoute(path: HttpRouter.PathInput, handle: (params: Readonly<Record<string, string | undefined>>, body: FeedbackBody, deps: Partial<FactorySignalsRouteDeps>) => Promise<Response>) {
  return HttpRouter.add('POST', path, httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const guard = rejectUnsafeDashboardMutationRequest(request);
    if (guard) return guard;
    if (!isPersonCredential(resolveRequestCredential(request))) {
      return jsonResponse({ error: 'person-only', message: 'Only a person imports customer feedback or makes an issue from it, in the dashboard.' }, { status: 403 });
    }
    const params = yield* HttpRouter.params;
    const body = yield* readBody;
    return yield* Effect.promise(() => handle(params, body, {
      authorize: () => null,
      principal: () => principalOf(resolveRequestCredential(request)),
    }));
  })));
}

const enabledRoute = getRoute('/api/projects/feedback-enabled', (_params, deps) => handleFeedbackEnabled(deps));
const readRoute = getRoute('/api/projects/:projectKey/feedback', (params, deps) => handleFeedbackRead(params['projectKey'] ?? '', deps));
const previewRoute = getRoute(
  '/api/projects/:projectKey/feedback/sources/:sourceId/preview',
  (params, deps) => handleFeedbackPreview(params['projectKey'] ?? '', params['sourceId'] ?? '', deps),
);
const importRoute = postRoute('/api/projects/:projectKey/feedback/import', (params, body, deps) => handleFeedbackImport(params['projectKey'] ?? '', body, deps));
const manualRoute = postRoute('/api/projects/:projectKey/feedback/manual', (params, body, deps) => handleFeedbackManual(params['projectKey'] ?? '', body, deps));
const purgeRoute = postRoute(
  '/api/projects/:projectKey/feedback/sources/:sourceId/purge',
  (params, _body, deps) => handleFeedbackPurge(params['projectKey'] ?? '', params['sourceId'] ?? '', deps),
);
const splitRoute = postRoute(
  '/api/projects/:projectKey/feedback/proposals/:proposalId/split',
  (params, body, deps) => handleFeedbackSplit(params['projectKey'] ?? '', params['proposalId'] ?? '', body, deps),
);
const dismissRoute = postRoute(
  '/api/projects/:projectKey/feedback/proposals/:proposalId/dismiss',
  (params, body, deps) => handleFeedbackDismiss(params['projectKey'] ?? '', params['proposalId'] ?? '', body, deps),
);
const approveRoute = postRoute(
  '/api/projects/:projectKey/feedback/proposals/:proposalId/approve',
  (params, body, deps) => handleFeedbackApprove(params['projectKey'] ?? '', params['proposalId'] ?? '', body, deps),
);

export const factorySignalsRouteLayer = Layer.mergeAll(
  enabledRoute, readRoute, previewRoute, importRoute, manualRoute, purgeRoute, splitRoute, dismissRoute, approveRoute,
);
