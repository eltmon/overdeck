/**
 * The team-social routes (PRD PAN-6521 D-12..D-14, R1-R7): team notes on a shared project's tasks, follows, pins,
 * snoozes, the Team inbox and opt-in team presence. The judgment lives in `services/factory-social.ts`; these routes
 * authenticate, authorize, parse the body and call the door. Every answer carries `Cache-Control: no-store`.
 *
 * - R1 `GET /api/team/inbox?project=<key>` (principal): `readInbox`; the query is optional.
 * - R2 `POST /api/team/inbox/read` (principal): `{ ids: string[] }` (1-200) or `{ all: true, projectKey?: string }`.
 * - R3 `POST /api/team/preferences` (principal): `{ presenceOptIn: boolean }`.
 * - R4 `GET /api/team/projects/:projectKey/issues/:issueId/notes` (`read`): `projectActivity`.
 * - R5 `POST …/issues/:issueId/notes` (`act`): `{ clientNoteId: <uuid>, body }`, body 1-4000 characters after trim.
 * - R6 `POST …/issues/:issueId/subscription` (`read`): `{ follow?, pin?, snoozeUntil? }`, at least one key.
 * - R7 `POST /api/team/projects/:projectKey/presence` (`read`, resource project): `{ state: 'here' | 'gone', issueId }`.
 *
 * R4-R7 authorize the resource through `authorizeRequest` from `team-member.ts`; a refusal answers 403
 * `{ error: 'team-forbidden', reason }` or 503 `{ error: 'team-unavailable' }` and, for a member, appends one `denied`
 * team audit line. R1-R3 need only a live principal; a member's org snapshot must be fresh, else 503
 * `{ error: 'team-unavailable' }` (as `GET /api/team/me`). In a peer dashboard process each route answers 503
 * `team-primary-only` before any other work (NFR-4). Mutations pass the dashboard mutation guard. A malformed body
 * answers 400 and writes nothing. The host operator reaches these routes through the ordinary admin check; a member
 * passes the gate only because they are member routes (`team-member-fence.ts`). Nothing here takes the principal from
 * a header, query or body. Notes are for people: nothing here reaches an agent. Doors are injectable
 * (`_setTeamSocialRouteDepsForTests`).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { NOTE_MAX_CHARS } from '../../../lib/teams/team-social.js';
import { jsonResponse } from '../http-helpers.js';
import { gatePathnameCased } from '../route-scopes.js';
import {
  liveFactorySocialDeps,
  markNotificationsRead,
  MAX_SNOOZE_MS,
  postNote,
  projectActivity,
  publishPresence,
  readInbox,
  setPresenceOptIn,
  SNOOZE_SKEW_MS,
  TEAM_SOCIAL_PRIMARY_ONLY_BODY,
  updateSubscription,
  type FactorySocialDeps,
} from '../services/factory-social.js';
import type { Principal } from '../team-access.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { auditMemberRefusal, authorizeRequest, principalOf, refusalResponse, teamMemberRouteDeps } from './team-member.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MARK_IDS = 200;

export interface TeamSocialRouteDeps {
  socialDeps(): FactorySocialDeps;
  projectActivity: typeof projectActivity;
  postNote: typeof postNote;
  updateSubscription: typeof updateSubscription;
  readInbox: typeof readInbox;
  markNotificationsRead: typeof markNotificationsRead;
  setPresenceOptIn: typeof setPresenceOptIn;
  publishPresence: typeof publishPresence;
}

function liveDeps(): TeamSocialRouteDeps {
  return { socialDeps: liveFactorySocialDeps, projectActivity, postNote, updateSubscription, readInbox, markNotificationsRead, setPresenceOptIn, publishPresence };
}

let deps: TeamSocialRouteDeps = liveDeps();

/** Test-only: replace some doors; call with no argument to restore the live ones. */
export function _setTeamSocialRouteDepsForTests(overrides?: Partial<TeamSocialRouteDeps>): void {
  deps = { ...liveDeps(), ...(overrides ?? {}) };
}

function answer(body: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return jsonResponse(body, { status, headers: NO_STORE });
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const readBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.text.pipe(Effect.orElseSucceed(() => ''), Effect.map(parseJson));

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

// ---------------------------------------------------------------------------------------------------------------
// Body parsers: null means 400
// ---------------------------------------------------------------------------------------------------------------

function parseNoteBody(body: Record<string, unknown> | null): { clientNoteId: string; body: string } | null {
  if (body === null) return null;
  const { clientNoteId, body: text } = body;
  if (typeof clientNoteId !== 'string' || !UUID_PATTERN.test(clientNoteId) || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > NOTE_MAX_CHARS) return null;
  return { clientNoteId, body: text };
}

function parseSubscriptionBody(body: Record<string, unknown> | null, nowMs: number): { follow?: boolean; pin?: boolean; snoozeUntil?: string | null } | null {
  if (body === null) return null;
  const { follow, pin, snoozeUntil } = body;
  if (follow === undefined && pin === undefined && snoozeUntil === undefined) return null;
  if (follow !== undefined && typeof follow !== 'boolean') return null;
  if (pin !== undefined && typeof pin !== 'boolean') return null;
  if (snoozeUntil !== undefined && snoozeUntil !== null) {
    if (typeof snoozeUntil !== 'string') return null;
    const untilMs = Date.parse(snoozeUntil);
    if (Number.isNaN(untilMs) || untilMs <= nowMs || untilMs > nowMs + MAX_SNOOZE_MS + SNOOZE_SKEW_MS) return null;
  }
  return {
    ...(follow !== undefined ? { follow } : {}),
    ...(pin !== undefined ? { pin } : {}),
    ...(snoozeUntil !== undefined ? { snoozeUntil: snoozeUntil as string | null } : {}),
  };
}

function parseMarkBody(body: Record<string, unknown> | null): { ids: string[] } | { all: true; projectKey: string | null } | null {
  if (body === null) return null;
  if (body.all === true) {
    if (body.projectKey !== undefined && !nonEmptyString(body.projectKey)) return null;
    return { all: true, projectKey: body.projectKey ?? null };
  }
  const { ids } = body;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_MARK_IDS || !ids.every(nonEmptyString)) return null;
  return { ids: ids as string[] };
}

function parsePresenceBody(body: Record<string, unknown> | null): { state: 'here' | 'gone'; issueId: string | null } | null {
  if (body === null) return null;
  const { state, issueId } = body;
  if (state !== 'here' && state !== 'gone') return null;
  if (issueId !== null && !nonEmptyString(issueId)) return null;
  return { state, issueId };
}

// ---------------------------------------------------------------------------------------------------------------
// Principal routes (R1-R3)
// ---------------------------------------------------------------------------------------------------------------

/** Authenticate and build the principal; a member's org snapshot must be fresh (PAN-630 D-30). */
function principalRequest(request: HttpServerRequest.HttpServerRequest, socialDeps: FactorySocialDeps): { refused: HttpServerResponse.HttpServerResponse } | { principal: Principal } {
  const unauthorized = rejectUnauthorizedDashboardRequest(request);
  if (unauthorized) return { refused: unauthorized };
  const principal = principalOf(teamMemberRouteDeps().credential(request));
  if (principal.kind === 'member' && !socialDeps.membership().isFresh(principal.orgId)) return { refused: answer({ error: 'team-unavailable' }, 503) };
  return { principal };
}

const inboxRoute = HttpRouter.add(
  'GET',
  '/api/team/inbox',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const who = principalRequest(request, socialDeps);
      if ('refused' in who) return who.refused;
      const project = new URL(request.url, 'http://localhost').searchParams.get('project');
      const result = yield* Effect.promise(() => deps.readInbox(who.principal, { projectKey: project || null }, socialDeps));
      return answer(result.body, result.status);
    }),
  ),
);

const markReadRoute = HttpRouter.add(
  'POST',
  '/api/team/inbox/read',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const body = parseMarkBody(yield* readBody(request));
      if (body === null) return answer({ error: `body must be { ids: 1-${MAX_MARK_IDS} non-empty strings } or { all: true, projectKey?: string }` }, 400);
      const who = principalRequest(request, socialDeps);
      if ('refused' in who) return who.refused;
      const result = yield* Effect.promise(() => deps.markNotificationsRead(who.principal, body, socialDeps));
      return answer(result.body, result.status);
    }),
  ),
);

const preferencesRoute = HttpRouter.add(
  'POST',
  '/api/team/preferences',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const body = yield* readBody(request);
      if (body === null || typeof body.presenceOptIn !== 'boolean') return answer({ error: 'body must be { presenceOptIn: boolean }' }, 400);
      const optIn = body.presenceOptIn;
      const who = principalRequest(request, socialDeps);
      if ('refused' in who) return who.refused;
      const result = yield* Effect.promise(() => deps.setPresenceOptIn(who.principal, optIn, socialDeps));
      return answer(result.body, result.status);
    }),
  ),
);

// ---------------------------------------------------------------------------------------------------------------
// Task and project routes (R4-R7)
// ---------------------------------------------------------------------------------------------------------------

const notesRoute = HttpRouter.add(
  'GET',
  '/api/team/projects/:projectKey/issues/:issueId/notes',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const projectKey = params['projectKey'] ?? '';
      const issueId = params['issueId'] ?? '';
      const authorized = authorizeRequest(request, { kind: 'issue', projectKey, issueId }, 'read');
      if ('refused' in authorized) return authorized.refused;
      if (!authorized.decision.ok) {
        auditMemberRefusal(authorized.principal, request, projectKey, authorized.decision, { issueId });
        return refusalResponse(authorized.decision);
      }
      const result = yield* Effect.promise(() => deps.projectActivity(authorized.principal, { projectKey, issueId }, socialDeps));
      return answer(result.body, result.status);
    }),
  ),
);

const postNoteRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/issues/:issueId/notes',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const params = yield* HttpRouter.params;
      const projectKey = params['projectKey'] ?? '';
      const issueId = params['issueId'] ?? '';
      const body = parseNoteBody(yield* readBody(request));
      if (body === null) return answer({ error: `body must be { clientNoteId: uuid, body: 1-${NOTE_MAX_CHARS} characters }` }, 400);
      const authorized = authorizeRequest(request, { kind: 'issue', projectKey, issueId }, 'act');
      if ('refused' in authorized) return authorized.refused;
      if (!authorized.decision.ok) {
        auditMemberRefusal(authorized.principal, request, projectKey, authorized.decision, { issueId });
        return refusalResponse(authorized.decision);
      }
      const result = yield* Effect.promise(() => deps.postNote(
        authorized.principal,
        { projectKey, issueId },
        { clientNoteId: body.clientNoteId, body: body.body, method: request.method, requestPath: gatePathnameCased(request.url) ?? '' },
        socialDeps,
      ));
      return answer(result.body, result.status);
    }),
  ),
);

const subscriptionRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/issues/:issueId/subscription',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const params = yield* HttpRouter.params;
      const projectKey = params['projectKey'] ?? '';
      const issueId = params['issueId'] ?? '';
      const body = parseSubscriptionBody(yield* readBody(request), socialDeps.now());
      if (body === null) return answer({ error: 'body must set follow (boolean), pin (boolean) or snoozeUntil (a time in the next 7 days, or null)' }, 400);
      const authorized = authorizeRequest(request, { kind: 'issue', projectKey, issueId }, 'read');
      if ('refused' in authorized) return authorized.refused;
      if (!authorized.decision.ok) {
        auditMemberRefusal(authorized.principal, request, projectKey, authorized.decision, { issueId });
        return refusalResponse(authorized.decision);
      }
      const result = yield* Effect.promise(() => deps.updateSubscription(authorized.principal, { projectKey, issueId }, body, socialDeps));
      return answer(result.body, result.status);
    }),
  ),
);

const presenceRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/presence',
  httpHandler(
    Effect.gen(function* () {
      const socialDeps = deps.socialDeps();
      if (socialDeps.isPeer()) return answer(TEAM_SOCIAL_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const projectKey = (yield* HttpRouter.params)['projectKey'] ?? '';
      const body = parsePresenceBody(yield* readBody(request));
      if (body === null) return answer({ error: "body must be { state: 'here' | 'gone', issueId: string | null }" }, 400);
      const authorized = authorizeRequest(request, { kind: 'project', projectKey }, 'read');
      if ('refused' in authorized) return authorized.refused;
      if (!authorized.decision.ok) {
        auditMemberRefusal(authorized.principal, request, projectKey, authorized.decision);
        return refusalResponse(authorized.decision);
      }
      const result = yield* Effect.promise(() => deps.publishPresence(authorized.principal, projectKey, body, socialDeps));
      return answer(result.body, result.status);
    }),
  ),
);

export const teamSocialRouteLayer = Layer.mergeAll(inboxRoute, markReadRoute, preferencesRoute, notesRoute, postNoteRoute, subscriptionRoute, presenceRoute);
