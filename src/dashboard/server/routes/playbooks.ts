/**
 * Playbooks (PAN-8214), from `services/playbooks-service.ts`. Nothing here is cached by a browser.
 *
 * - `GET /api/playbooks?issueId=&projectKey=` (`read:state`): the playbooks that count for an issue or a project, with their problems.
 * - `POST /api/playbooks/preview` `{ playbook | task | text, issueId?, projectKey? }` (`read:state`): who would get each step now. `text` is a
 *   playbook that is not saved, such as one from a template. It starts nothing.
 * - `POST /api/playbooks/runs` `{ playbook | task, issueId?, revision?, inputs? }` (`operate`): start one. Several for one kind of work answer 409
 *   `choose-playbook` with the choices.
 * - `GET /api/playbooks/runs?issueId=&limit=` (`read:state`): the newest runs first.
 * - `GET /api/playbooks/runs/:id` and `GET /api/playbooks/runs/:id/wait?timeoutMs=<1..50000>` (`read:state`): one run, the second when it does not go on by itself any more.
 * - `POST /api/playbooks/runs/:id/retry` and `/cancel` (`operate`): try the step that stopped again, or end the run.
 * - `POST /api/playbooks/runs/:id/decide` `{ digest, approve }`: answer the question of a run. It has no row in `route-scopes.ts`, so it
 *   needs admin, and the service takes only the operator's own sign-in.
 *
 * An agent sees and changes only the runs it asked for. Another one's answers 404, like an unknown id.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { PlaybookRunError, type PlaybookRunErrorCode } from '../../../lib/fleet/playbooks-run.js';
import { jsonResponse } from '../http-helpers.js';
import { playbookRuns, type PlaybooksService } from '../services/playbooks-service.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';
import { parseWaitTimeoutMs } from './self-jobs.js';

const RUNS_MAX = 100;

const STATUS: Record<PlaybookRunErrorCode, number> = {
  'nothing-asked': 400, 'invalid-inputs': 400, 'not-allowed': 403, 'unknown-playbook': 404, 'unknown-run': 404, 'too-many-runs': 429,
  'choose-playbook': 409, 'playbook-invalid': 409, 'stale-revision': 409, 'not-waiting': 409, 'not-stopped': 409, 'no-tries-left': 409, 'already-over': 409,
};

interface Asked {
  readonly credential: DashboardCredential | null;
  readonly id: string;
  readonly query: URLSearchParams;
  readonly body: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}

const bad = (error: string): PlaybookRunError => new PlaybookRunError('nothing-asked', error);

/** The fields that a request has, each with its type. Any other field is an error: whoever sends one expects something from it. */
function fields(body: Readonly<Record<string, unknown>>, texts: readonly string[], others: readonly string[] = []): Record<string, string | undefined> {
  const unknown = Object.keys(body).filter((name) => !texts.includes(name) && !others.includes(name));
  if (unknown.length > 0) throw bad(`${unknown.slice(0, 5).map((name) => JSON.stringify(name.slice(0, 40))).join(', ')} cannot be set here.`);
  return Object.fromEntries(texts.map((name) => {
    const value = body[name];
    if (value !== undefined && value !== null && typeof value !== 'string') throw bad(`${name} must be text.`);
    return [name, value || undefined];
  }));
}

export function makePlaybooksRouteLayer(service: PlaybooksService) {
  const route = (method: 'GET' | 'POST', path: `/${string}`, run: (asked: Asked) => unknown) => HttpRouter.add(method, path, httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const answer = (body: unknown, status = 200) => HttpServerResponse.setHeader(jsonResponse(body, { status }), 'Cache-Control', 'no-store');
    if (method === 'GET') {
      const origin = validateOrigin(request);
      if (!origin.ok) return answer({ error: origin.error }, 403);
    }
    const refused = method === 'GET' ? rejectUnauthorizedDashboardRequest(request) : rejectUnsafeDashboardMutationRequest(request);
    if (refused) return refused;
    const body = method === 'POST' ? yield* request.json.pipe(Effect.orElseSucceed(() => null)) : {};
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return answer({ error: 'the body must be a JSON object' }, 400);
    const id = (yield* HttpRouter.params)['id'] ?? '';
    return yield* Effect.promise(async (signal) => {
      try {
        return answer(await run({ credential: resolveRequestCredential(request), id, query: new URL(request.url, 'http://localhost').searchParams, body: body as Record<string, unknown>, signal }));
      } catch (error) {
        if (error instanceof PlaybookRunError) return answer({ code: error.code, error: error.message, ...error.detail }, STATUS[error.code]);
        throw error;
      }
    });
  })));
  const accessOf = (credential: DashboardCredential | null) => {
    const access = service.accessOf(credential);
    if (access === null) throw new PlaybookRunError('not-allowed', 'You have no access to the playbooks of this Overdeck.');
    return access;
  };
  const base = '/api/playbooks';

  return Layer.mergeAll(
    route('GET', base, ({ credential, query }) => service.available(credential, { issueId: query.get('issueId'), projectKey: query.get('projectKey') })),
    route('POST', `${base}/preview`, ({ credential, body }) => service.preview(credential, fields(body, ['playbook', 'task', 'text', 'issueId', 'projectKey']))),
    route('POST', `${base}/runs`, ({ credential, body }) => {
      const named = fields(body, ['playbook', 'task', 'issueId'], ['revision', 'inputs']);
      const { revision, inputs } = body;
      if (revision !== undefined && revision !== null && !Number.isInteger(revision)) throw bad('revision must be the version that you looked at.');
      if (inputs !== undefined && (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs))) throw bad('inputs must be an object with a value for each input.');
      return service.begin(credential, { ...named, revision: revision as number | null | undefined, inputs: inputs as Record<string, unknown> | undefined });
    }),
    route('GET', `${base}/runs`, ({ credential, query }) => {
      const limit = query.get('limit') ?? '20';
      if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > RUNS_MAX) throw bad(`limit must be an integer from 1 to ${RUNS_MAX}.`);
      const issueId = query.get('issueId');
      return { runs: service.list(accessOf(credential), { limit: Number(limit), ...(issueId ? { issueId: issueId.toUpperCase() } : {}) }) };
    }),
    route('GET', `${base}/runs/:id`, ({ credential, id }) => ({ run: service.get(accessOf(credential), id) })),
    route('GET', `${base}/runs/:id/wait`, async ({ credential, id, query, signal }) => {
      const timeout = parseWaitTimeoutMs(query.get('timeoutMs'));
      if (!timeout.ok) throw bad('timeoutMs must be an integer from 1 to 50000.');
      return { run: await service.wait(accessOf(credential), id, timeout.value, signal) };
    }),
    route('POST', `${base}/runs/:id/retry`, async ({ credential, id }) => ({ run: await service.retry(accessOf(credential), id) })),
    route('POST', `${base}/runs/:id/cancel`, async ({ credential, id }) => ({ run: await service.cancel(accessOf(credential), id) })),
    route('POST', `${base}/runs/:id/decide`, async ({ credential, id, body: { digest, approve } }) => ({ run: await service.answer(credential, id, { digest, approve }) })),
  );
}

export const playbooksRouteLayer = makePlaybooksRouteLayer(playbookRuns);
