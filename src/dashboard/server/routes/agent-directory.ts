/**
 * `GET /api/agent-directory?windowHours=<1..168>` (PAN-3920 W4) and
 * `GET /api/agent-directory?scope=live` (PAN-4197).
 *
 * Serves the Agents Directory read model: every agent, conversation and
 * subagent the dashboard can show, recomputed on read (memoized 3 s) and never
 * stored. With no `scope` it answers the time window; `scope=live` answers
 * what is running or waiting now and ignores `windowHours`; any other `scope`
 * is a 400. See services/agent-directory.ts.
 *
 * The delegation log (PAN-8211, `lib/fleet/log-query.ts`), never cached by a browser:
 *
 * - `GET /api/agent-directory/log?windowHours=&from=&before=&projectKey=&callerId=&limit=&cursor=` (`read:costs`): one page, newest first.
 * - `GET /api/agent-directory/log/summary` (`read:costs`): the numbers for the same filter.
 * - `GET /api/agent-directory/log/export.jsonl` (`read:costs`): the same filter, one JSON line for each delegation.
 * - `GET /api/agent-directory/log/:id` (`read:costs`): one delegation, with its text when that is kept.
 * - `POST /api/agent-directory/log/:id/cancel` `{ revision }` (`operate`): cancel it while it waits; 409 with how it is now otherwise.
 *
 * `delegationAccessOf` decides whose delegations a credential reaches. Another person's answer 404, like an unknown id.
 */
import { Effect, Layer, Option, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import type { DirectoryScope } from '@overdeck/contracts';

import { type DelegationAccess, queryLog } from '../../../lib/fleet/log-query.js';
import { type DelegationFilter, LIST_MAX } from '../../../lib/fleet/log-ledger.js';

import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import {
  DIRECTORY_DEFAULT_WINDOW_HOURS,
  DIRECTORY_MAX_WINDOW_HOURS,
  getAgentDirectory,
  getLiveAgentDirectory,
} from '../services/agent-directory.js';
import { credentialScopes, type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';
import { tokenActor } from './workers.js';

export const WINDOW_HOURS_ERROR = `windowHours must be an integer from 1 to ${DIRECTORY_MAX_WINDOW_HOURS}`;

export const SCOPE_ERROR = 'scope must be "live" when given';

/** `null` param → the window answer; `live` → the live scope; anything else → null (400). */
export function parseDirectoryScope(raw: string | null): DirectoryScope | null {
  if (raw === null) return 'window';
  return raw === 'live' ? 'live' : null;
}

/** `null` param → the default window; anything but an integer 1–168 → null (400). */
export function parseWindowHours(raw: string | null): number | null {
  if (raw === null) return DIRECTORY_DEFAULT_WINDOW_HOURS;
  if (!/^\d+$/.test(raw)) return null;
  const hours = Number.parseInt(raw, 10);
  return hours >= 1 && hours <= DIRECTORY_MAX_WINDOW_HOURS ? hours : null;
}

const getAgentDirectoryRoute = HttpRouter.add(
  'GET',
  '/api/agent-directory',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 });
    }
    const url = new URL(request.url, 'http://localhost');
    const scope = parseDirectoryScope(url.searchParams.get('scope'));
    if (scope === null) {
      return jsonResponse({ error: SCOPE_ERROR }, { status: 400 });
    }
    const windowHours = scope === 'live' ? 0 : parseWindowHours(url.searchParams.get('windowHours'));
    if (windowHours === null) {
      return jsonResponse({ error: WINDOW_HOURS_ERROR }, { status: 400 });
    }
    return yield* Effect.promise(async () => {
      try {
        return jsonResponse(await (scope === 'live' ? getLiveAgentDirectory() : getAgentDirectory(windowHours)));
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error('[agent-directory] build failed:', msg);
        return jsonResponse({ error: 'Internal server error' }, { status: 500 });
      }
    });
  }),
);

/**
 * Whose delegations a credential reaches: the operator's own sign-ins, the CLI and an admin token all of
 * them; an agent, a conversation and the operator of a linked machine what they asked for themselves;
 * everybody else, an agent on a linked machine included, none (null).
 */
export function delegationAccessOf(credential: DashboardCredential | null): DelegationAccess | null {
  if (credential === null) return null;
  if (credential.kind === 'internal-token' || isPersonCredential(credential)) return 'all';
  if (credential.kind === 'machine') return credential.actor === 'operator' ? { callerId: credential.environmentId } : null;
  const callerId = tokenActor(credential);
  if (callerId !== null) return { callerId };
  return credentialScopes(credential).includes('admin') ? 'all' : null;
}

const NO_ACCESS = { code: 'not-allowed', error: 'The delegation log is private. Ask the person who runs this Overdeck.' } as const;
const UNKNOWN_DELEGATION = { code: 'unknown-delegation', error: 'There is no such delegation. It may be older than the log keeps.' } as const;

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answer = (body: unknown, status = 200) => noStore(jsonResponse(body, { status }));

/** The filter of a request, or what is wrong with it. */
export function parseDelegationFilter(query: URLSearchParams): DelegationFilter | { error: string } {
  const filter: DelegationFilter = {};
  for (const [name, field] of [['from', 'fromMs'], ['before', 'beforeMs']] as const) {
    const raw = query.get(name);
    if (raw === null) continue;
    const at = Date.parse(raw);
    if (Number.isNaN(at)) return { error: `${name} must be a date and time, such as 2026-12-31T00:00:00Z` };
    filter[field] = at;
  }
  const windowHours = query.get('windowHours');
  if (windowHours !== null) {
    if (filter.fromMs !== undefined) return { error: 'use windowHours or from, not both' };
    if (!/^[1-9]\d{0,3}$/.test(windowHours)) return { error: 'windowHours must be an integer from 1 to 9999' };
    filter.fromMs = Date.now() - Number(windowHours) * 3_600_000;
  }
  const projectKey = query.get('projectKey');
  const callerId = query.get('callerId');
  return { ...filter, ...(projectKey ? { projectKey } : {}), ...(callerId ? { callerId } : {}) };
}

type LogRead = (access: DelegationAccess, query: URLSearchParams, id: string) => Promise<HttpServerResponse.HttpServerResponse>;

const readLog = (run: LogRead) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) return answer({ error: originCheck.error }, 403);
  const authError = rejectUnauthorizedDashboardRequest(request);
  if (authError) return noStore(authError);
  const access = delegationAccessOf(resolveRequestCredential(request));
  if (access === null) return answer(NO_ACCESS, 403);
  const url = HttpServerRequest.toURL(request);
  const id = (yield* HttpRouter.params)['id'] ?? '';
  return yield* Effect.promise(() => run(access, Option.isSome(url) ? url.value.searchParams : new URLSearchParams(), id));
}));

const filtered = (run: (access: DelegationAccess, filter: DelegationFilter, query: URLSearchParams) => Promise<HttpServerResponse.HttpServerResponse>) =>
  readLog(async (access, query) => {
    const filter = parseDelegationFilter(query);
    return 'error' in filter ? answer(filter, 400) : run(access, filter, query);
  });

const logRoutes = Layer.mergeAll(
  HttpRouter.add('GET', '/api/agent-directory/log', filtered(async (access, filter, query) => {
    const limit = query.get('limit') ?? '50';
    if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > LIST_MAX) return answer({ error: `limit must be an integer from 1 to ${LIST_MAX}` }, 400);
    return answer(await queryLog.page(access, filter, { limit: Number(limit), cursor: query.get('cursor') ?? undefined }));
  })),
  HttpRouter.add('GET', '/api/agent-directory/log/summary', filtered(async (access, filter) => answer(await queryLog.summary(access, filter)))),
  HttpRouter.add('GET', '/api/agent-directory/log/export.jsonl', filtered(async (access, filter) => {
    const lines = Stream.fromAsyncIterable(queryLog.jsonl(access, filter), (error) => error).pipe(Stream.encodeText);
    return HttpServerResponse.stream(lines, {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': 'attachment; filename="delegations.jsonl"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  })),
  HttpRouter.add('GET', '/api/agent-directory/log/:id', readLog(async (access, _query, id) => {
    const found = await queryLog.detail(access, id);
    return found === null ? answer(UNKNOWN_DELEGATION, 404) : answer(found);
  })),
  HttpRouter.add('POST', '/api/agent-directory/log/:id/cancel', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return noStore(authError);
    const access = delegationAccessOf(resolveRequestCredential(request));
    if (access === null) return answer(NO_ACCESS, 403);
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
    const revision = (body as { revision?: unknown } | null)?.revision;
    if (typeof revision !== 'number' || !Number.isInteger(revision)) return answer({ error: 'revision must be the revision of the delegation you looked at' }, 400);
    const canceled = queryLog.cancel(access, id, revision);
    if (canceled === null) return answer(UNKNOWN_DELEGATION, 404);
    return answer(canceled, canceled.code === 'canceled' ? 200 : 409);
  }))),
);

export const agentDirectoryRouteLayer = Layer.mergeAll(getAgentDirectoryRoute, logRoutes);
