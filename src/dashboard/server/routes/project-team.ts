/**
 * A project's Team routes (PRD PAN-2608 "Routes", D-10). They act as this machine's overdeck.ai account, so:
 *
 * - every route refuses a secure-channel request (a linked machine) with 403, as `routes/account.ts` does;
 * - reads take any admin credential (`rejectUnauthorizedDashboardRequest`); they have no ROUTE_SCOPES row,
 *   and an unlisted route needs `admin` (fail closed);
 * - mutations pass the dashboard mutation guard and then need a `root-session` credential (the operator's
 *   browser). The internal token and every registry token answer 403 `operator-session-required`, because
 *   local agents hold the internal token and must never invite or remove people;
 * - an unknown project key answers 404 `Project not found`; every answer carries `Cache-Control: no-store`.
 *
 * A refused account-service call passes its status and error through; unreachable is 502, an older service 501
 * `unsupported`, signed out 409 `signed-out`. No answer carries the device token. The invitation code appears
 * only in the invite answer. Membership is read live on every request (FR-4); nothing is cached.
 *
 * PAN-630: `GET …/team/audit` reads this host's team audit log (`src/lib/teams/team-audit.ts`) for the project,
 * newest first, `limit` 1..500 (default 100). It is a read, so any admin credential may use it; a member
 * credential carries no scopes and is refused.
 *
 * PAN-630 D-14, D-15: dashboard access for teammates.
 * - `GET …/team/dashboard-access` (read) lists the live member credentials of the project's org.
 * - `POST …/team/dashboard-access` `{ userId }` (mutate, root session only) reads A3 live, answers 404
 *   `member_not_found` or 409 `no-access`, awaits an `access.granted` audit line (503 `audit-unavailable` mints
 *   nothing), then mints a 10-minute single-use member pairing code and answers exactly `{ code, expiresAt }`.
 * - `DELETE …/team/dashboard-access/:tokenId` (mutate) revokes one member credential of the org, closes its
 *   connections and appends `access.revoked` (actor operator); 404 for any other record.
 * After a successful member change, member removal or unlink, the org's membership snapshot is invalidated before
 * the route replies (D-27), so every member request of that org answers 503 until A3 is read again.
 */
import { Data, Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { listAccessTokens, revokeAccessToken } from '../../../lib/access-tokens.js';
import { listAgentStatesSync } from '../../../lib/agents/agent-state-read.js';
import { memberStartedBy } from '../../../lib/agents/provenance.js';
import { getProjectSync } from '../../../lib/projects.js';
import { appendTeamAudit, readTeamAudit, type TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import { closeDeviceConnections } from '../device-connections.js';
import { issuePairingCredential } from '../pairing-credentials.js';
import { teamMembership } from '../services/team-membership.js';
import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { projectTeamService, type InviteInput, type LinkTarget, type MemberUpdate, type TeamActionResult } from '../services/project-team.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const ORG_ROLES = ['owner', 'admin', 'member'] as const;
const ACCESS_ROLES = ['owner', 'editor', 'viewer'] as const;
const ACCESS_SCOPES = ['instance', 'project'] as const;

function answer(body: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return jsonResponse(body, { status, headers: NO_STORE });
}

function invalid(field: string): HttpServerResponse.HttpServerResponse {
  return answer({ error: 'invalid_request', field }, 400);
}

function fromResult<T>(result: TeamActionResult<T>): HttpServerResponse.HttpServerResponse {
  if (result.ok) return answer(result.value ?? { ok: true });
  return answer({ error: result.error, ...(result.field ? { field: result.field } : {}) }, result.status);
}

const readJsonObject = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
});

/** A service call that threw, for example on a corrupt team-links.json. */
class TeamServiceError extends Data.TaggedError('TeamServiceError')<{ readonly message: string }> {}

/** Runs a service call; a thrown error answers 500 with its message. */
function call<T>(run: () => Promise<T>) {
  return Effect.tryPromise({ try: run, catch: (error) => new TeamServiceError({ message: error instanceof Error ? error.message : String(error) }) }).pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catchTag('TeamServiceError', (error) => Effect.succeed({ ok: false as const, response: answer({ error: error.message }, 500) })),
  );
}

interface TeamContext {
  projectKey: string;
  projectName: string;
  params: Readonly<Record<string, string | undefined>>;
  url: URL;
}

/** The checks every team route shares, then the route's own work. */
function teamRoute<E, R>(kind: 'read' | 'mutate', run: (ctx: TeamContext) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) {
  return httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (channelOfRequest(request) !== null) return answer({ error: 'a linked machine cannot manage teams here' }, 403);
      if (kind === 'read') {
        const refused = rejectUnauthorizedDashboardRequest(request);
        if (refused) return refused;
      } else {
        const refused = rejectUnsafeDashboardMutationRequest(request);
        if (refused) return refused;
        if (resolveRequestCredential(request)?.kind !== 'root-session') return answer({ error: 'operator-session-required' }, 403);
      }
      const params = yield* HttpRouter.params;
      const projectKey = params['projectKey'] ?? '';
      const project = getProjectSync(projectKey);
      if (!project) return answer({ error: 'Project not found' }, 404);
      return yield* run({ projectKey, projectName: project.name, params, url: new URL(request.url, 'http://local') });
    }),
  );
}

function serviceRoute<T>(kind: 'read' | 'mutate', run: (ctx: TeamContext) => Promise<T>, toResponse: (value: T) => HttpServerResponse.HttpServerResponse) {
  return teamRoute(kind, (ctx) =>
    Effect.gen(function* () {
      const result = yield* call(() => run(ctx));
      return result.ok ? toResponse(result.value) : result.response;
    }),
  );
}

function stringField(body: Record<string, unknown>, field: string): string | null {
  const value = body[field];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

const viewRoute = HttpRouter.add('GET', '/api/projects/:projectKey/team', serviceRoute('read', (ctx) => projectTeamService().view(ctx.projectKey), (view) => answer(view)));

const shareRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/team/share',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const body = yield* readJsonObject;
      const teamName = body ? stringField(body, 'teamName') : null;
      if (teamName === null || teamName.length > 80) return invalid('teamName');
      const result = yield* call(() => projectTeamService().share(ctx.projectKey, { teamName, projectName: ctx.projectName }));
      return result.ok ? fromResult(result.value) : result.response;
    }),
  ),
);

const joinRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/team/join',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const body = yield* readJsonObject;
      const code = body ? stringField(body, 'code') : null;
      if (code === null) return invalid('code');
      const result = yield* call(() => projectTeamService().join(ctx.projectKey, code));
      return result.ok ? fromResult(result.value) : result.response;
    }),
  ),
);

const choicesRoute = HttpRouter.add('GET', '/api/projects/:projectKey/team/choices', serviceRoute('read', () => projectTeamService().choices(), fromResult));

const linkRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/team/link',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const body = yield* readJsonObject;
      const orgId = body ? stringField(body, 'orgId') : null;
      if (body === null || orgId === null) return invalid('orgId');
      const projectId = stringField(body, 'projectId');
      const newProjectName = stringField(body, 'newProjectName');
      let target: LinkTarget;
      if (projectId !== null) target = { orgId, projectId };
      else if (newProjectName !== null && newProjectName.length <= 80) target = { orgId, newProjectName };
      else return invalid('projectId');
      const result = yield* call(() => projectTeamService().link(ctx.projectKey, target));
      return result.ok ? fromResult(result.value) : result.response;
    }),
  ),
);

/**
 * PAN-630 D-27: run a Team mutation of a linked project, and when it succeeds mark the org's membership snapshot
 * stale and close its member connections before the route replies, then start a refresh without awaiting it.
 */
function invalidatingRoute<T>(run: (ctx: TeamContext) => Promise<TeamActionResult<T>>) {
  return teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const result = yield* call(async () => {
        const orgId = await projectTeamService().linkedOrgId(ctx.projectKey);
        const outcome = await run(ctx);
        if (outcome.ok && orgId !== null) {
          teamMembership().invalidate(orgId);
          void teamMembership().refreshNow(orgId);
        }
        return outcome;
      });
      return result.ok ? fromResult(result.value) : result.response;
    }),
  );
}

const unlinkRoute = HttpRouter.add('DELETE', '/api/projects/:projectKey/team/link', invalidatingRoute((ctx) => projectTeamService().unlink(ctx.projectKey)));

function parseAccess(value: unknown): { scope: (typeof ACCESS_SCOPES)[number]; role: (typeof ACCESS_ROLES)[number] | null } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { scope, role } = value as Record<string, unknown>;
  if (!ACCESS_SCOPES.includes(scope as never)) return undefined;
  if (role !== null && !ACCESS_ROLES.includes(role as never)) return undefined;
  return { scope: scope as (typeof ACCESS_SCOPES)[number], role: role as (typeof ACCESS_ROLES)[number] | null };
}

const inviteRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/team/invitations',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const body = yield* readJsonObject;
      if (body === null) return invalid('body');
      const githubLogin = stringField(body, 'githubLogin');
      if (githubLogin === null) return invalid('githubLogin');
      if (body.orgRole !== 'admin' && body.orgRole !== 'member') return invalid('orgRole');
      let access: InviteInput['access'] = null;
      if (body.access !== null && body.access !== undefined) {
        const parsed = parseAccess(body.access);
        if (!parsed || parsed.role === null) return invalid('access');
        access = { scope: parsed.scope, role: parsed.role };
      }
      const input: InviteInput = { githubLogin, orgRole: body.orgRole, access };
      const result = yield* call(() => projectTeamService().invite(ctx.projectKey, input));
      return result.ok ? fromResult(result.value) : result.response;
    }),
  ),
);

const revokeInvitationRoute = HttpRouter.add(
  'DELETE',
  '/api/projects/:projectKey/team/invitations/:invitationId',
  serviceRoute('mutate', (ctx) => projectTeamService().revokeInvitation(ctx.projectKey, ctx.params['invitationId'] ?? ''), fromResult),
);

const updateMemberRoute = HttpRouter.add(
  'PATCH',
  '/api/projects/:projectKey/team/members/:userId',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const body = yield* readJsonObject;
      if (body === null) return invalid('body');
      const update: MemberUpdate = {};
      if (body.orgRole !== undefined) {
        if (!ORG_ROLES.includes(body.orgRole as never)) return invalid('orgRole');
        update.orgRole = body.orgRole as MemberUpdate['orgRole'];
      }
      if (body.access !== undefined) {
        const access = parseAccess(body.access);
        if (!access) return invalid('access');
        update.access = access;
      }
      if (!update.orgRole && !update.access) return invalid('body');
      const result = yield* call(async () => {
        const orgId = await projectTeamService().linkedOrgId(ctx.projectKey);
        const outcome = await projectTeamService().updateMember(ctx.projectKey, ctx.params['userId'] ?? '', update);
        // PAN-630 D-27: a role change takes effect for member requests at once.
        if (outcome.ok && orgId !== null) {
          teamMembership().invalidate(orgId);
          void teamMembership().refreshNow(orgId);
        }
        return outcome;
      });
      return result.ok ? fromResult(result.value) : result.response;
    }),
  ),
);

const removeMemberRoute = HttpRouter.add(
  'DELETE',
  '/api/projects/:projectKey/team/members/:userId',
  invalidatingRoute((ctx) => projectTeamService().removeMember(ctx.projectKey, ctx.params['userId'] ?? '')),
);

const historyRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/team/history',
  teamRoute('read', (ctx) =>
    Effect.gen(function* () {
      const raw = ctx.url.searchParams.get('limit');
      const limit = raw === null ? null : /^[0-9]{1,3}$/.test(raw) ? Number(raw) : 0;
      if (limit !== null && (limit < 1 || limit > 200)) return invalid('limit');
      const result = yield* call(() => projectTeamService().history(ctx.projectKey, limit));
      return result.ok ? fromResult(result.value) : result.response;
    }),
  ),
);

/** The live member credentials of one org, as the dashboard-access list shows them (never the token hash). */
async function memberCredentialsOf(orgId: string) {
  return (await listAccessTokens()).filter((record) => record.kind === 'member' && !record.revokedAt && record.orgId === orgId);
}

/** Await one operator lifecycle audit line; false when it cannot be written (PAN-630 D-29). */
async function auditedOrFalse(entry: TeamAuditEntry): Promise<boolean> {
  try {
    await appendTeamAudit(entry);
    return true;
  } catch (error) {
    console.error(`[project-team] team audit write failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

const listDashboardAccessRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/team/dashboard-access',
  teamRoute('read', (ctx) =>
    Effect.gen(function* () {
      const result = yield* call(async () => {
        const orgId = await projectTeamService().linkedOrgId(ctx.projectKey);
        if (orgId === null) return [];
        const agents = listAgentStatesSync().filter((agent) => agent.status !== 'stopped');
        return (await memberCredentialsOf(orgId)).map((record) => ({
          tokenId: record.id,
          userId: record.memberUserId ?? '',
          login: record.memberLogin ?? '',
          createdAt: record.createdAt,
          lastUsedAt: record.lastUsedAt,
          // The live agents this teammate started (FR-6): their startedBy is operator:member:<userId>.
          activeWork: agents
            .filter((agent) => record.memberUserId !== undefined && agent.startedBy === memberStartedBy(record.memberUserId))
            .map((agent) => ({ issueId: agent.issueId, agentId: agent.id })),
        }));
      });
      return result.ok ? answer({ credentials: result.value }) : result.response;
    }),
  ),
);

const grantDashboardAccessRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/team/dashboard-access',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const body = yield* readJsonObject;
      const userId = body ? stringField(body, 'userId') : null;
      if (userId === null) return invalid('userId');
      const result = yield* call(async () => {
        const access = await projectTeamService().memberAccess(ctx.projectKey, userId);
        if (!access.ok) return answer({ error: access.error, ...(access.field ? { field: access.field } : {}) }, access.status);
        if (access.value.role === null) return answer({ error: 'no-access' }, 409);
        const login = access.value.login ?? access.value.userId;
        const audited = await auditedOrFalse({
          actor: { kind: 'operator' },
          action: 'access.granted',
          projectKey: ctx.projectKey,
          outcome: 'allowed',
          status: 200,
          reason: `dashboard access for ${login} (${access.value.role})`,
        });
        if (!audited) return answer({ error: 'audit-unavailable' }, 503);
        const issued = issuePairingCredential({ member: { userId, login, orgId: access.value.orgId, projectKey: ctx.projectKey } });
        return answer({ code: issued.credential, expiresAt: issued.expiresAt });
      });
      return result.ok ? result.value : result.response;
    }),
  ),
);

const revokeDashboardAccessRoute = HttpRouter.add(
  'DELETE',
  '/api/projects/:projectKey/team/dashboard-access/:tokenId',
  teamRoute('mutate', (ctx) =>
    Effect.gen(function* () {
      const tokenId = ctx.params['tokenId'] ?? '';
      const result = yield* call(async () => {
        const orgId = await projectTeamService().linkedOrgId(ctx.projectKey);
        const target = orgId === null ? undefined : (await memberCredentialsOf(orgId)).find((record) => record.id === tokenId);
        if (!target) return answer({ error: 'Dashboard access not found' }, 404);
        await revokeAccessToken(target.id);
        closeDeviceConnections(target.id);
        // D-29: a revoke never waits on the audit log.
        void appendTeamAudit({
          actor: { kind: 'operator' },
          action: 'access.revoked',
          projectKey: ctx.projectKey,
          tokenId: target.id,
          outcome: 'allowed',
          status: 200,
          reason: `dashboard access for ${target.memberLogin ?? 'a teammate'} revoked`,
        }).catch((error: unknown) => console.error(`[project-team] team audit write failed: ${error instanceof Error ? error.message : String(error)}`));
        return answer({ ok: true });
      });
      return result.ok ? result.value : result.response;
    }),
  ),
);

/** The default and largest `limit` of the audit route (PAN-630). */
const AUDIT_DEFAULT_LIMIT = 100;
const AUDIT_MAX_LIMIT = 500;

const auditRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/team/audit',
  teamRoute('read', (ctx) =>
    Effect.gen(function* () {
      const raw = ctx.url.searchParams.get('limit');
      const limit = raw === null ? AUDIT_DEFAULT_LIMIT : /^[0-9]{1,3}$/.test(raw) ? Number(raw) : 0;
      if (limit < 1 || limit > AUDIT_MAX_LIMIT) return invalid('limit');
      const result = yield* call(() => readTeamAudit({ projectKey: ctx.projectKey, limit }));
      return result.ok ? answer({ entries: result.value }) : result.response;
    }),
  ),
);

export const projectTeamRouteLayer = Layer.mergeAll(
  viewRoute,
  shareRoute,
  joinRoute,
  choicesRoute,
  linkRoute,
  unlinkRoute,
  inviteRoute,
  revokeInvitationRoute,
  updateMemberRoute,
  removeMemberRoute,
  historyRoute,
  auditRoute,
  listDashboardAccessRoute,
  grantDashboardAccessRoute,
  revokeDashboardAccessRoute,
);
