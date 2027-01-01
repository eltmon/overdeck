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
 * - `GET /api/agent-directory/log?windowHours=&from=&before=&projectKey=&callerId=&workerId=&playbookRun=&state=queued&limit=&cursor=` (`read:costs`): one page, newest first.
 * - `GET /api/agent-directory/log/summary` (`read:costs`): the numbers for the same filter.
 * - `GET /api/agent-directory/log/export.jsonl` (`read:costs`): the same filter, one JSON line for each delegation.
 * - `GET /api/agent-directory/log/:id` (`read:costs`): one delegation, with its text when that is kept, the exception that the operator can allow, and the review route behind the caller.
 * - `POST /api/agent-directory/log/:id/allow` `{ reason }` (PAN-8208, `lib/fleet/match-guard.ts`): the operator allows one job that was refused
 *   because the named agent lacks a capability. It needs admin and the operator's own sign-in, as an edit of the tags does.
 * - `POST /api/agent-directory/log/:id/cancel` `{ revision }` (`operate`): cancel it while it waits, and take it out of the line (PAN-8212);
 *   409 with how it is now otherwise.
 *
 * Who is good for what (PAN-8207, `services/agent-directory-targets.ts`):
 *
 * - `GET /api/agent-directory/targets?capability=&host=&available=1` (`read:state`, also a teammate): the targets this caller may see, with
 *   every `capability` that is given. It never says that others exist.
 * - `GET /api/agent-directory/match?capability=&taskType=&projectKey=` (PAN-8208, `read:state`): who of them would get work that needs these
 *   capabilities now, and why. It starts nothing. A refusal answers 200 with `ok: false`. It uses the fleet policy (PAN-8209): that of
 *   the agent's own issue, or of `projectKey`, or the operator's. An error in it that concerns the work answers 409 `policy-invalid`.
 * - `GET /api/agent-directory/policy?projectKey=` (PAN-8209, `read:state`): who gets which kind of work by the fleet policy, and the house
 *   rules (`lib/fleet/policy-table.ts`). An agent that the caller may not see is a restricted entry. The paths and the details of the
 *   problems are for the operator.
 * - `POST /api/agent-directory/targets/edit` `{ id, revision, tags?, description? }`: the operator's own tags; 409 with the
 *   revision it has now when somebody was faster.
 * - `GET /api/agent-directory/targets/history?id=`: who changed what. Like the edit, it needs admin and the operator's own sign-in.
 * - `POST /api/agent-directory/targets/limit` `{ id, revision, limit, waitMinutes }` (PAN-8212, `lib/fleet/queue-admit.ts`): how many jobs the
 *   target does at once, null for the standard, and how long a job waits. 409 as for the tags. Only the operator's own sign-in.
 * - `GET /api/agent-directory/targets/limit/history?id=`: who changed the limit. The same access.
 *
 * The capability tags of an approved registry (PAN-8207, `lib/fleet/tags-import.ts`). These paths have no row in `route-scopes.ts`, so they
 * need admin, and the service takes only the operator's own sign-in:
 *
 * - `GET /api/agent-directory/registry`: `{ registry }`, the approved one and how its last look went, or null.
 * - `POST /api/agent-directory/registry/preview` `{ url }`: what an import would change. Writes nothing.
 * - `POST /api/agent-directory/registry/import` `{ url, digest, version }` of a preview: approve the address and import.
 * - `POST /api/agent-directory/registry/refresh`: look at the approved one now.
 * - `DELETE /api/agent-directory/registry`: end the import and take its tags away.
 *
 * Who writes at a vendor (PAN-8213, `lib/fleet/owner-assign.ts`). No row in `route-scopes.ts` either, and only the operator's own sign-in:
 *
 * - `GET /api/agent-directory/vendors`: the accounts with their owners, the connected servers, and the bots that can own one. Never a key.
 * - `POST /api/agent-directory/vendors/assign` `{ vendor, account, revision, owner, connections?: [{ projectKey, name, access }] }`: the one
 *   writer of an account that has none, or other keys for it. 409 when somebody else has it, whatever the project.
 * - `POST /api/agent-directory/vendors/transfer` `{ vendor, account, revision, owner }`: the old one stops at once, the next starts when nothing runs any more.
 * - `POST /api/agent-directory/vendors/release` `{ vendor, account, revision }`: ends the rule.
 *
 * `delegationAccessOf` decides whose delegations a credential reaches. Another person's answer 404, like an unknown id.
 */
import { Effect, Layer, Option, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { type DelegationLogDetail, type DirectoryScope, type FleetPolicyView, matchesTarget, type TargetFilter, type VendorConnection, type VendorOwnersResponse } from '@overdeck/contracts';

import { fleetPolicyFile } from '../../../lib/context-layers/layers.js';
import { describeReviewRouteRef } from '../../../lib/cloister/review-route-records.js';
import { type DelegationAccess, queryLog } from '../../../lib/fleet/log-query.js';
import { type DelegationFilter, LIST_MAX } from '../../../lib/fleet/log-ledger.js';
import { allowException, ExceptionError, exceptionOf, refusesAtWorkerDoor } from '../../../lib/fleet/match-guard.js';
import { requiredTags } from '../../../lib/fleet/match-resolve.js';
import { type AccountCredential, accountOfServer, assignOwner, listOwnerships, OwnerError, releaseOwner, transferOwner } from '../../../lib/fleet/owner-assign.js';
import { canonicalVendor, credentialsOfServer, vendorsOfServer } from '../../../lib/fleet/owner-vendors.js';
import { type ConnectedServer, connectedServers } from '../../../lib/mcp/connected-servers.js';
import { queueLimitHistory, QueueLimitError, setQueueLimit } from '../../../lib/fleet/queue-admit.js';
import { applyPolicy, policyRefusalResponse } from '../../../lib/fleet/policy-apply.js';
import { OPERATOR_SCOPE, type PolicyScope, scopeOfIssue, scopeOfProject } from '../../../lib/fleet/policy-load.js';
import { readPolicyTable, writePolicyTables } from '../../../lib/fleet/policy-table.js';
import { catalogTags, normalizeTag, requireEditor, type TagEditor, TagError, type TargetCandidate } from '../../../lib/fleet/tags-catalog.js';
import { type ImportDeps, importTags, RegistryError, startRegistryRefresh } from '../../../lib/fleet/tags-import.js';

import { listProjectsSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import {
  DIRECTORY_DEFAULT_WINDOW_HOURS,
  DIRECTORY_MAX_WINDOW_HOURS,
  getAgentDirectory,
  getLiveAgentDirectory,
} from '../services/agent-directory.js';
import { buildTargetDirectory, type TargetDirectory } from '../services/agent-directory-targets.js';
import { ownerWrites, type OwnerWrites } from '../services/managed-bots/write-route.js';
import { credentialScopes, type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { selfCallerFromCredential } from '../self-caller.js';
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

/** Whose fleet policy a preview uses. An agent cannot choose another one than that of its issue. */
function policyScopeOf(credential: DashboardCredential | null, query: URLSearchParams): PolicyScope {
  const self = selfCallerFromCredential(credential);
  if (self.ok && self.caller.issueId !== null) return scopeOfIssue(self.caller.issueId);
  return scopeOfProject(query.get('projectKey'));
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
  const workerId = query.get('workerId');
  const playbookRun = query.get('playbookRun');
  const state = query.get('state');
  if (state !== null && state !== 'queued') return { error: 'state must be queued when given' };
  return { ...filter, ...(state ? { isQueued: true } : {}), ...(projectKey ? { projectKey } : {}), ...(callerId ? { callerId } : {}), ...(workerId ? { workerId } : {}), ...(playbookRun ? { playbookRun } : {}) };
}

const queryOf = (request: HttpServerRequest.HttpServerRequest): URLSearchParams => new URL(request.url, 'http://localhost').searchParams;

type LogRead = (access: DelegationAccess, query: URLSearchParams, id: string, credential: DashboardCredential | null) => Promise<HttpServerResponse.HttpServerResponse>;

const readLog = (run: LogRead) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) return answer({ error: originCheck.error }, 403);
  const authError = rejectUnauthorizedDashboardRequest(request);
  if (authError) return noStore(authError);
  const credential = resolveRequestCredential(request);
  const access = delegationAccessOf(credential);
  if (access === null) return answer(NO_ACCESS, 403);
  const url = HttpServerRequest.toURL(request);
  const id = (yield* HttpRouter.params)['id'] ?? '';
  return yield* Effect.promise(() => run(access, Option.isSome(url) ? url.value.searchParams : new URLSearchParams(), id, credential));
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
  HttpRouter.add('GET', '/api/agent-directory/log/:id', readLog(async (access, _query, id, credential) => {
    const found = await queryLog.detail(access, id);
    if (found === null) return answer(UNKNOWN_DELEGATION, 404);
    const { issueId, selection: { routeRef } } = found.record;
    return answer({
      ...found,
      exception: exceptionOf(id),
      mayAllow: (await buildTargetDirectory().editor(credential)) !== null,
      reviewRoute: issueId === null || routeRef === null ? null : describeReviewRouteRef(issueId, routeRef),
    } satisfies DelegationLogDetail);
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
    const canceled = yield* Effect.promise(() => queryLog.cancel(access, id, revision));
    if (canceled === null) return answer(UNKNOWN_DELEGATION, 404);
    return answer(canceled, canceled.code === 'canceled' ? 200 : 409);
  }))),
);

const UNKNOWN_TARGET = { code: 'unknown-target', error: 'There is no such agent any more.' } as const;

const statusOfTagError = ({ code }: TagError): number => (code === 'not-allowed' ? 403 : code === 'stale-revision' ? 409 : 400);
const statusOfOwnerError = ({ code }: OwnerError): number => (code === 'not-allowed' ? 403 : code.startsWith('invalid-') || code === 'not-an-owner' ? 400 : code === 'no-owner' ? 404 : 409);
const statusOfLimitError = ({ code }: QueueLimitError): number => (code === 'not-allowed' ? 403 : code === 'stale-revision' ? 409 : 400);
const statusOfRegistryError = ({ code }: RegistryError): number => (code === 'bad-address' ? 400 : code === 'no-registry' ? 404 : code === 'stale-revision' || code === 'registry-changed' ? 409 : 502);

/** What only the operator may do with tags, in person. `run` gets null for everybody else, and refuses. It answers null for an unknown target. */
function curate(directory: TargetDirectory, method: 'GET' | 'POST' | 'DELETE', path: `/${string}`, run: (editor: TagEditor | null, body: Record<string, unknown>, query: URLSearchParams, id: string) => unknown, unknown: { code: string; error: string } = UNKNOWN_TARGET) {
  return HttpRouter.add(method, path, httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = method === 'GET' ? rejectUnauthorizedDashboardRequest(request) : rejectUnsafeDashboardMutationRequest(request);
    if (authError) return noStore(authError);
    const body = method === 'POST' ? yield* request.json.pipe(Effect.orElseSucceed(() => null)) : null;
    const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const id = (yield* HttpRouter.params)['id'] ?? '';
    return yield* Effect.promise(async () => {
      try {
        const done = await run(await directory.editor(resolveRequestCredential(request)), fields, queryOf(request), id);
        return done === null ? answer(unknown, 404) : answer(done);
      } catch (error) {
        if (error instanceof TagError) return answer({ code: error.code, error: error.message, ...(error.revision === undefined ? {} : { revision: error.revision }) }, statusOfTagError(error));
        if (error instanceof QueueLimitError) return answer({ code: error.code, error: error.message, ...(error.revision === undefined ? {} : { revision: error.revision }) }, statusOfLimitError(error));
        if (error instanceof OwnerError) return answer({ code: error.code, error: error.message, ...(error.revision === undefined ? {} : { revision: error.revision }) }, statusOfOwnerError(error));
        if (error instanceof ExceptionError) return answer({ code: error.code, error: error.message }, error.code === 'reason-needed' ? 400 : 409);
        if (error instanceof RegistryError) return answer({ code: error.code, error: error.message }, statusOfRegistryError(error));
        throw error;
      }
    });
  })));
}

/** One look at the files and the directory, for one reader. Only the operator can choose a project (`asked`); an agent has that of its issue. */
export async function policyView(directory: TargetDirectory, credential: DashboardCredential | null, asked: PolicyScope): Promise<FleetPolicyView> {
  const [seen, editor] = await Promise.all([directory.list(credential), directory.editor(credential)]);
  const self = selfCallerFromCredential(credential);
  const scope = editor || (self.ok && self.caller.issueId !== null) ? asked : OPERATOR_SCOPE;
  const visible = new Set(seen.map(({ id }) => id));
  const { loaded, table } = await readPolicyTable(scope, directory.policyTargets, ({ id }) => visible.has(id));
  return {
    ...table,
    projectKey: scope.projectKey,
    projects: editor ? listProjectsSync().map(({ key, config }) => ({ key, name: config.name })) : [],
    problems: editor && loaded.problems,
    files: editor && { operator: fleetPolicyFile(null), project: scope.projectPath && fleetPolicyFile(scope.projectPath) },
  };
}

/** The text for the harnesses follows a change of the tags. The change stands when that fails: the next `pan sync` writes the text. */
async function refreshPolicyText(directory: TargetDirectory): Promise<void> {
  await writePolicyTables(directory.policyTargets)
    .catch((error: unknown) => console.warn(`[fleet-policy] the ownership table could not be written: ${error instanceof Error ? error.message : String(error)}`));
}

/** The filter of a request; null when a capability in it can be no tag. */
export function parseTargetFilter(query: URLSearchParams): TargetFilter | null {
  const capabilities = query.getAll('capability').map(normalizeTag);
  return capabilities.includes(null) ? null : { capabilities: capabilities as string[], host: query.get('host') ?? '', available: query.get('available') === '1' };
}

export function makeTargetRouteLayer(directory: TargetDirectory) {
  const path = '/api/agent-directory/targets';
  const targetOf = async (id: unknown) => (await directory.candidates()).find((candidate) => candidate.id === id) ?? null;
  return Layer.mergeAll(
    HttpRouter.add('GET', path, httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const filter = parseTargetFilter(queryOf(request));
      if (filter === null) return answer({ code: 'invalid-tag', error: 'A capability is a tag, for example mobile-qa or lang:c++.' }, 400);
      const credential = resolveRequestCredential(request);
      return yield* Effect.promise(async () => {
        const [targets, editor] = await Promise.all([directory.list(credential), directory.editor(credential)]);
        return answer({ targets: targets.filter((target) => matchesTarget(target, filter)), mayEdit: editor !== null });
      });
    }))),
    HttpRouter.add('GET', '/api/agent-directory/match', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const query = queryOf(request);
      const rawType = query.get('taskType');
      const taskType = rawType === null ? null : normalizeTag(rawType);
      if (rawType !== null && taskType === null) return answer({ code: 'invalid-task-type', error: 'The kind of work is one or two words, for example review. Do not send the brief.' }, 400);
      const credential = resolveRequestCredential(request);
      return yield* Effect.promise(async () => {
        try {
          const tags = requiredTags(query.getAll('capability'));
          const policy = await applyPolicy({ issueId: null, scope: policyScopeOf(credential, query), task: taskType }, { directory: directory.policyTargets });
          const { target, ...match } = await directory.match(credential, { tags: [...new Set([...tags, ...policy.requires])].sort(), taskType, refuses: refusesAtWorkerDoor() }, policy.match);
          return answer({ ...match, target: target && { id: target.id, kind: target.kind, name: target.name, hostLabel: target.hostLabel } });
        } catch (error) {
          if (error instanceof TagError) return answer({ code: error.code, error: error.message }, 400);
          const refusal = policyRefusalResponse(error);
          if (refusal) return answer(refusal.body, refusal.status);
          throw error;
        }
      });
    }))),
    HttpRouter.add('GET', '/api/agent-directory/policy', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const query = queryOf(request);
      const credential = resolveRequestCredential(request);
      return yield* Effect.promise(async () => answer(await policyView(directory, credential, policyScopeOf(credential, query))));
    }))),
    curate(directory, 'POST', '/api/agent-directory/log/:id/allow', (editor, { reason }, _query, id) => {
      const exception = allowException(editor, id, reason);
      return exception && { exception };
    }, UNKNOWN_DELEGATION),
    curate(directory, 'POST', `${path}/edit`, async (editor, { id, revision, tags, description }) => {
      requireEditor(editor);
      if (tags !== undefined && !Array.isArray(tags)) throw new TagError('invalid-tag', 'The tags must be a list.');
      const target = await targetOf(id);
      if (target === null) return null;
      const edited = catalogTags.edit(editor, target, Number(revision), { tags, description });
      await refreshPolicyText(directory);
      return { revision: edited };
    }),
    curate(directory, 'GET', `${path}/history`, (editor, _body, query) => {
      requireEditor(editor);
      return { changes: catalogTags.history(query.get('id') ?? '') };
    }),
    curate(directory, 'POST', `${path}/limit`, async (editor, { id, revision, limit, waitMinutes }) => {
      requireEditor(editor);
      const target = await targetOf(id);
      return target && setQueueLimit(editor, target.queue ?? null, { limit, waitMinutes, revision });
    }),
    curate(directory, 'GET', `${path}/limit/history`, async (editor, _body, query) => {
      requireEditor(editor);
      const target = await targetOf(query.get('id'));
      return target && { changes: queueLimitHistory(editor, target.queue ?? null) };
    }),
  );
}

export function makeRegistryRouteLayer(directory: TargetDirectory, deps: ImportDeps = { candidates: directory.candidates }) {
  const path = '/api/agent-directory/registry';
  return Layer.mergeAll(
    curate(directory, 'GET', path, (editor) => {
      requireEditor(editor);
      return { registry: importTags.view() };
    }),
    curate(directory, 'POST', `${path}/preview`, (editor, { url }) => importTags.preview(editor, url, deps)),
    curate(directory, 'POST', `${path}/import`, async (editor, { url, digest, version }) => {
      const registry = await importTags.approve(editor, { url, digest, version }, deps);
      await refreshPolicyText(directory);
      return { registry };
    }),
    curate(directory, 'POST', `${path}/refresh`, async (editor) => {
      const registry = await importTags.refresh(editor, deps);
      await refreshPolicyText(directory);
      return { registry };
    }),
    curate(directory, 'DELETE', path, async (editor) => {
      importTags.remove(editor);
      await refreshPolicyText(directory);
      return { registry: null };
    }),
  );
}

export interface VendorRouteDeps {
  /** Every project with its connected servers, as they are now. The answer never holds a key or a header. */
  readonly connections: () => Promise<ReadonlyArray<{ readonly projectKey: string } & ConnectedServer>>;
  /** The changes that wait for their owner. */
  readonly writes?: Pick<OwnerWrites, 'blocked' | 'decide'>;
}

async function everyConnection(): ReturnType<VendorRouteDeps['connections']> {
  const found = await Promise.all(listProjectsSync().map(async ({ key }) => (await connectedServers(key)).servers.map((server) => ({ projectKey: key, ...server }))));
  return found.flat();
}

export function makeVendorRouteLayer(directory: TargetDirectory, deps: VendorRouteDeps = { connections: everyConnection }) {
  const path = '/api/agent-directory/vendors';
  const writes = deps.writes ?? ownerWrites;
  const view = async (operator: TagEditor): Promise<VendorOwnersResponse> => {
    const [candidates, connections] = await Promise.all([directory.candidates(), deps.connections()]);
    return {
      ownerships: listOwnerships(),
      connections: connections.filter(({ server }) => credentialsOfServer(server).length > 0).map(({ projectKey, vendor: name, server }): VendorConnection => ({
        projectKey, name, host: new URL(server.url).host, vendors: vendorsOfServer({ name, url: server.url }), account: accountOfServer(server),
      })),
      bots: candidates.filter(({ kind, hostId, closed }) => kind === 'bot' && hostId === operator.id && closed === null).map(({ id, name }) => ({ id, name })),
      requests: writes.blocked(),
    };
  };
  const ownerAt = async (id: unknown): Promise<TargetCandidate | null> => (await directory.candidates()).find((candidate) => candidate.id === id) ?? null;

  /** The chosen servers with their keys, each really one of the vendor. */
  async function credentialsOf(vendor: unknown, chosen: unknown): Promise<AccountCredential[] | undefined> {
    if (chosen === undefined) return undefined;
    const wrong = new OwnerError('invalid-credential', 'Choose connected servers of this vendor, each with read or write. Load the list again.');
    if (!Array.isArray(chosen)) throw wrong;
    const connections = await deps.connections();
    return chosen.map((entry: unknown): AccountCredential => {
      const { projectKey, name, access } = (entry ?? {}) as Record<string, unknown>;
      const found = connections.find((connection) => connection.projectKey === projectKey && connection.vendor === name);
      const id = canonicalVendor(vendor);
      if (!found || id === null || (access !== 'read' && access !== 'write') || !vendorsOfServer({ name: found.vendor, url: found.server.url }).includes(id)) throw wrong;
      return { ...found.server, access };
    });
  }

  const change = (action: 'assign' | 'transfer' | 'release', run: (operator: TagEditor, body: Record<string, unknown>) => Promise<object | null>) =>
    curate(directory, 'POST', `${path}/${action}`, async (operator, body) => {
      if (!operator) throw new OwnerError('not-allowed', 'Only the operator can say who writes at a vendor, from their own sign-in.');
      const ownership = await run(operator, body);
      if (ownership === null) return null;
      await refreshPolicyText(directory);
      return { ownership };
    });
  const requestOf = ({ vendor, account, revision }: Record<string, unknown>) => ({ vendor, account, revision });

  return Layer.mergeAll(
    curate(directory, 'GET', path, (operator) => {
      if (!operator) throw new OwnerError('not-allowed', 'Only the operator can see who writes at a vendor, from their own sign-in.');
      return view(operator);
    }),
    change('assign', async (operator, body) => {
      const [owner, credentials] = await Promise.all([ownerAt(body['owner']), credentialsOf(body['vendor'], body['connections'])]);
      return owner && assignOwner(operator, requestOf(body), owner, credentials);
    }),
    change('transfer', async (operator, body) => {
      const owner = await ownerAt(body['owner']);
      return owner && transferOwner(operator, requestOf(body), owner);
    }),
    change('release', async (operator, body) => releaseOwner(operator, requestOf(body))),
    // Who decides about one step is the broker's. This only says what becomes of a request whose owner cannot do it.
    curate(directory, 'POST', `${path}/requests/:id/decide`, async (operator, body, _query, id) => {
      const decided = await writes.decide(operator, id, body, directory.candidates);
      if (decided !== null && body['choice'] === 'reassign') await refreshPolicyText(directory);
      return decided;
    }, { code: 'unknown-request', error: 'There is no such request, or no such agent. Load the page again.' }),
  );
}

const targetDirectory = buildTargetDirectory();
let stopRefresh = (): void => {};
/** `main.ts` starts it on the one server that may write for this home. */
export const capabilityRegistryRefresh = {
  start: (): void => { stopRefresh = startRegistryRefresh({ candidates: targetDirectory.candidates }, () => refreshPolicyText(targetDirectory)); },
  stop: (): void => stopRefresh(),
};

export const agentDirectoryRouteLayer = Layer.mergeAll(getAgentDirectoryRoute, logRoutes, makeTargetRouteLayer(targetDirectory), makeRegistryRouteLayer(targetDirectory), makeVendorRouteLayer(targetDirectory));
