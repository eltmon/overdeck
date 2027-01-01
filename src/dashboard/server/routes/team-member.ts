/**
 * The teammate routes (PAN-630 D-6, D-7, D-30, FR-6): what a member credential may reach besides the
 * `/ws/terminal` upgrade. Each route resolves its resource and calls `authorizeWorkspace` with the live deps
 * (`team-access-live.ts`); a refusal answers 403 `{ error: 'team-forbidden', reason }` or 503
 * `{ error: 'team-unavailable' }`, and for a member it appends one `denied` team audit line. Every answer
 * carries `Cache-Control: no-store`.
 *
 * - `GET /api/team/me`: who the caller is and which shared projects it can reach. A member's org must have a
 *   fresh membership snapshot first (503 otherwise, D-30); it lists the org's linked projects where its
 *   effective access is not null. The host operator (any other admin credential) sees every linked project
 *   with role `operator`.
 * - `GET /api/team/projects/:projectKey/work` (`read`): the project's open issues and their agents, each with
 *   its owner: the teammate whose `startedBy` is `operator:member:<userId>`, else the host operator.
 * - `GET /api/team/projects/:projectKey/events` (`read`, SSE): the project's live events (`projectEventStream`
 *   in `events.ts`), authorized before any frame; it ends when the member credential is revoked or closed.
 * - `POST …/issues/:issueId/start` (`act`): starts the issue's work agent through the ordinary spawn door with a
 *   server-built body `{ issueId }` and `startedBy: operator:member:<userId>` (D-9); every request body field is
 *   ignored, so a teammate never picks the harness, model, machine or directory.
 * - `POST …/agents/:agentId/message` (`act`): plain text only. A message starting with `/` answers 403
 *   `composer-command`, and the delivery refuses every composer command (D-10, a UX guard, not a boundary: D-24).
 * - `POST …/agents/:agentId/stop` (`own`): the operator stop door (D-10).
 * A member's start and message wait in "To approve" (PAN-7885, `services/team-door.ts`): after the checks above the
 * route answers 202 `{ waiting: true, id, message }`, or 429 `{ error, code }` when too many wait, and the door acts in
 * the member's name once the owner approved. A peer dashboard has no gate and answers a member 503 `team-primary-only`.
 * Mutations pass the dashboard mutation guard (JSON content type; CSRF for a cookie, none for a Bearer). For a member,
 * each allowed mutation first awaits an intent audit line (`pending`, a fresh `requestId`); if it cannot be written the
 * route answers 503 `audit-unavailable` and acts on nothing. After the door it appends the outcome line (`allowed` or
 * `failed`, same `requestId`, final status), logging a failed write (D-29). The host operator is not audited (D-1).
 *
 * The host operator reaches these routes through the ordinary admin check; a member passes the gate only on the
 * member routes (`team-member-fence.ts`). Nothing here takes the principal from a header, query or body (FR-2).
 * Doors are injectable (`_setTeamMemberRouteDepsForTests`) so tests stub them.
 */
import { randomUUID } from 'node:crypto';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { listAgentStatesSync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { memberOfStartedBy } from '../../../lib/agents/provenance.js';
import { readAccount } from '../../../lib/account/store.js';
import { hostsMachineLinks } from '../../../lib/boot-gates.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { appendTeamAudit, type TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import { readTeamLinks, type TeamLink } from '../../../lib/teams/team-links.js';
import { jsonResponse } from '../http-helpers.js';
import { gatePathnameCased } from '../route-scopes.js';
import { TEAM_PRIMARY_ONLY_BODY } from '../services/factory-queue.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { admitTeamRequest, startText, teamAdmissionAnswer, type TeamRequest } from '../services/team-door.js';
import { teamMembership, type TeamMembership } from '../services/team-membership.js';
import { authorizeWorkspace, type Principal, type TeamAccessDeps, type TeamAction, type TeamDecision, type TeamResource } from '../team-access.js';
import { liveTeamAccessDeps } from '../team-access-live.js';
import { type MessageCaller, messageCallerFromCredential } from '../message-caller.js';
import { handleAgentMessage } from './agents/messaging.js';
import { operatorStopAgentProgram } from './agents/lifecycle-stop.js';
import { spawnIssueAgentForRoute } from './agents/spawn-issue.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { projectEventStreamResponse } from './events.js';
import { httpHandler } from './http-handler.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

export type TeamOwner = { kind: 'member'; login: string } | { kind: 'operator'; login: string | null };

export interface TeamMemberRouteDeps {
  credential(request: HttpServerRequest.HttpServerRequest): DashboardCredential | null;
  accessDeps(): TeamAccessDeps;
  membership(): TeamMembership;
  readTeamLinks(): Promise<Record<string, TeamLink>>;
  /** The host operator's GitHub login; null when signed out. */
  hostLogin(): Promise<string | null>;
  projectName(projectKey: string): string | null;
  /** Open issues as the tracker cache holds them. */
  openIssues(): Array<{ identifier?: string; title?: string; status?: string; state?: string; labels?: string[] }>;
  issueProject(issueId: string, labels?: string[]): string | null;
  listAgents(): AgentState[];
  /** The approval gate, for what a member asks. */
  admit: typeof admitTeamRequest;
  /** False in a peer dashboard, where no door of the gate is registered. */
  hasGate(): boolean;
  /** The spawn door (`spawnIssueAgentForRoute`), for the operator. */
  spawn(input: { body: { issueId: string }; internalRequest: false; startedBy: string }): ReturnType<typeof spawnIssueAgentForRoute>;
  /** The message door (`handleAgentMessage`) with every composer command refused, for the operator. */
  message(agentId: string, message: string, from: MessageCaller): Promise<HttpServerResponse.HttpServerResponse>;
  /** The operator stop door. */
  stop(agentId: string): ReturnType<typeof operatorStopAgentProgram>;
  appendTeamAudit(entry: TeamAuditEntry): Promise<void>;
}

function liveDeps(): TeamMemberRouteDeps {
  return {
    credential: resolveRequestCredential,
    accessDeps: liveTeamAccessDeps,
    membership: teamMembership,
    readTeamLinks,
    hostLogin: async () => {
      try {
        return (await readAccount())?.githubLogin ?? null;
      } catch {
        return null;
      }
    },
    projectName: (projectKey) => getProjectSync(projectKey)?.name ?? null,
    openIssues: () => getSharedIssueService().getIssues({ includeCompleted: false }) as ReturnType<TeamMemberRouteDeps['openIssues']>,
    issueProject: (issueId, labels) => resolveProjectFromIssueSync(issueId, labels ?? [])?.projectKey ?? null,
    listAgents: listAgentStatesSync,
    admit: admitTeamRequest,
    hasGate: () => hostsMachineLinks(),
    spawn: (input) => spawnIssueAgentForRoute(input),
    message: (agentId, message, from) => handleAgentMessage(agentId, message, undefined, { from, authorizeComposerCommand: () => false }),
    stop: (agentId) => operatorStopAgentProgram(agentId, { lifecycleEvent: 'agent.stop_requested', stopDocker: true }),
    appendTeamAudit,
  };
}

let deps: TeamMemberRouteDeps = liveDeps();

/** Test-only: replace some doors; call with no argument to restore the live ones. */
export function _setTeamMemberRouteDepsForTests(overrides?: Partial<TeamMemberRouteDeps>): void {
  deps = { ...liveDeps(), ...(overrides ?? {}) };
}

function answer(body: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return jsonResponse(body, { status, headers: NO_STORE });
}

/** The principal a credential acts as (FR-2: only the credential decides it). */
export function principalOf(credential: DashboardCredential | null): Principal {
  return credential?.kind === 'member'
    ? { kind: 'member', tokenId: credential.tokenId, userId: credential.userId, orgId: credential.orgId, login: credential.login }
    : { kind: 'operator' };
}

/** One `denied` line for a member request a member route refused (D-12). Fire-and-forget: a refusal changes nothing. */
export function auditMemberRefusal(principal: Principal, request: HttpServerRequest.HttpServerRequest, projectKey: string | null, decision: Extract<TeamDecision, { ok: false }>, ids: { issueId?: string; agentId?: string } = {}): void {
  if (principal.kind !== 'member') return;
  void deps.appendTeamAudit({
    actor: { kind: 'member', userId: principal.userId, login: principal.login },
    action: 'team.route',
    method: request.method,
    path: gatePathnameCased(request.url) ?? '',
    projectKey,
    ...ids,
    tokenId: principal.tokenId,
    outcome: 'denied',
    status: decision.status,
    reason: decision.reason,
  }).catch((error: unknown) => console.error(`[team-member] team audit write failed: ${error instanceof Error ? error.message : String(error)}`));
}

/** The HTTP answer for a refusal. */
export function refusalResponse(decision: Extract<TeamDecision, { ok: false }>): HttpServerResponse.HttpServerResponse {
  return decision.status === 503 ? answer({ error: 'team-unavailable' }, 503) : answer({ error: 'team-forbidden', reason: decision.reason }, 403);
}

interface Authorized {
  principal: Principal;
  decision: TeamDecision;
}

/** Authenticate (defense in depth behind the gate), build the principal and authorize the resource. */
export function authorizeRequest(request: HttpServerRequest.HttpServerRequest, resource: TeamResource, action: TeamAction): { refused: HttpServerResponse.HttpServerResponse } | Authorized {
  const unauthorized = rejectUnauthorizedDashboardRequest(request);
  if (unauthorized) return { refused: unauthorized };
  const principal = principalOf(deps.credential(request));
  return { principal, decision: authorizeWorkspace(principal, resource, action, deps.accessDeps()) };
}

/** The current route deps (the action and event routes of this module share them). */
export function teamMemberRouteDeps(): TeamMemberRouteDeps {
  return deps;
}

function ownerOf(agent: AgentState, orgId: string | null, hostLogin: string | null): TeamOwner {
  const userId = memberOfStartedBy(agent.startedBy);
  if (userId === null) return { kind: 'operator', login: hostLogin };
  return { kind: 'member', login: (orgId !== null ? deps.membership().loginOf(orgId, userId) : null) ?? userId };
}

const meRoute = HttpRouter.add(
  'GET',
  '/api/team/me',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const unauthorized = rejectUnauthorizedDashboardRequest(request);
      if (unauthorized) return unauthorized;
      const principal = principalOf(deps.credential(request));
      // D-30: a member's org must be fresh before any project list is built.
      if (principal.kind === 'member' && !deps.membership().isFresh(principal.orgId)) return answer({ error: 'team-unavailable' }, 503);
      const links = yield* Effect.promise(() => deps.readTeamLinks().catch(() => ({}) as Record<string, TeamLink>));
      const projects: Array<{ projectKey: string; name: string; role: string }> = [];
      for (const [projectKey, link] of Object.entries(links).sort(([a], [b]) => a.localeCompare(b))) {
        const name = deps.projectName(projectKey);
        if (name === null) continue;
        if (principal.kind === 'operator') {
          projects.push({ projectKey, name, role: 'operator' });
          continue;
        }
        if (link.orgId !== principal.orgId) continue;
        const access = deps.membership().effectiveRole(principal.orgId, principal.userId, projectKey);
        if (access.fresh && access.linked && access.role !== null) projects.push({ projectKey, name, role: access.role });
      }
      if (principal.kind === 'member') {
        return answer({ principal: { kind: 'member', login: principal.login, orgId: principal.orgId }, projects });
      }
      const login = yield* Effect.promise(() => deps.hostLogin());
      return answer({ principal: { kind: 'operator', login }, projects });
    }),
  ),
);

const workRoute = HttpRouter.add(
  'GET',
  '/api/team/projects/:projectKey/work',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const projectKey = (yield* HttpRouter.params)['projectKey'] ?? '';
      const authorized = authorizeRequest(request, { kind: 'project', projectKey }, 'read');
      if ('refused' in authorized) return authorized.refused;
      const { principal, decision } = authorized;
      if (!decision.ok) {
        auditMemberRefusal(principal, request, projectKey, decision);
        return refusalResponse(decision);
      }
      const links = yield* Effect.promise(() => deps.readTeamLinks().catch(() => ({}) as Record<string, TeamLink>));
      const orgId = links[projectKey]?.orgId ?? null;
      const hostLogin = yield* Effect.promise(() => deps.hostLogin());
      const agentsByIssue = new Map<string, AgentState[]>();
      for (const agent of deps.listAgents()) {
        if (!agent.issueId) continue;
        const key = agent.issueId.toUpperCase();
        agentsByIssue.set(key, [...(agentsByIssue.get(key) ?? []), agent]);
      }
      const issues = deps.openIssues().flatMap((issue) => {
        if (!issue.identifier || deps.issueProject(issue.identifier, issue.labels) !== projectKey) return [];
        const agents = (agentsByIssue.get(issue.identifier.toUpperCase()) ?? []).map((agent) => ({
          agentId: agent.id,
          role: agent.role,
          status: agent.status,
          owner: ownerOf(agent, orgId, hostLogin),
        }));
        // The issue's owner is whoever started its work agent, else its first agent; null when nothing runs.
        const lead = agents.find((agent) => agent.role === 'work') ?? agents[0];
        return [{ issueId: issue.identifier, title: issue.title ?? '', state: issue.status ?? issue.state ?? '', owner: lead?.owner ?? null, agents }];
      });
      return answer({ issues });
    }),
  ),
);

const eventsRoute = HttpRouter.add(
  'GET',
  '/api/team/projects/:projectKey/events',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const projectKey = (yield* HttpRouter.params)['projectKey'] ?? '';
      const authorized = authorizeRequest(request, { kind: 'project', projectKey }, 'read');
      if ('refused' in authorized) return authorized.refused;
      const { principal, decision } = authorized;
      if (!decision.ok) {
        auditMemberRefusal(principal, request, projectKey, decision);
        return refusalResponse(decision);
      }
      return projectEventStreamResponse({
        projectKey,
        credential: deps.credential(request),
        issueProject: (issueId) => deps.issueProject(issueId),
      });
    }),
  ),
);

function logAuditFailure(error: unknown): void {
  console.error(`[team-member] team audit write failed: ${error instanceof Error ? error.message : String(error)}`);
}

/**
 * One teammate mutation (D-29): the mutation guard, authorization (a refusal is one `denied` line), the awaited intent
 * line for a member (503 `audit-unavailable` acts on nothing), the door, then the outcome line.
 */
function memberMutation<R>(opts: {
  action: 'team.start' | 'team.message' | 'team.stop';
  resource: (params: Readonly<Record<string, string | undefined>>) => TeamResource;
  teamAction: TeamAction;
  /** Runs after authorization; answers a refusal itself (a `denied` reason) or performs the door. */
  run: (ctx: { request: HttpServerRequest.HttpServerRequest; params: Readonly<Record<string, string | undefined>>; refuse: (reason: string) => HttpServerResponse.HttpServerResponse; principal: Principal; act: <E, R2>(door: () => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R2>) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R2> }) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>;
}) {
  return httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const params = yield* HttpRouter.params;
      const resource = opts.resource(params);
      const projectKey = resource.kind === 'session' ? null : resource.projectKey;
      const ids = {
        ...(params['issueId'] ? { issueId: params['issueId'] } : {}),
        ...(params['agentId'] ? { agentId: params['agentId'] } : {}),
      };
      const principal = principalOf(deps.credential(request));
      const decision = authorizeWorkspace(principal, resource, opts.teamAction, deps.accessDeps());
      if (!decision.ok) {
        auditMemberRefusal(principal, request, projectKey, decision, ids);
        return refusalResponse(decision);
      }
      const path = gatePathnameCased(request.url) ?? '';
      const base = (requestId: string): TeamAuditEntry | null => principal.kind !== 'member' ? null : {
        requestId,
        actor: { kind: 'member', userId: principal.userId, login: principal.login },
        action: opts.action,
        method: request.method,
        path,
        projectKey,
        ...ids,
        tokenId: principal.tokenId,
        outcome: 'pending',
      };
      const refuse = (reason: string) => {
        const entry = base(randomUUID());
        if (entry) void deps.appendTeamAudit({ ...entry, outcome: 'denied', status: 403, reason }).catch(logAuditFailure);
        return answer({ error: 'team-forbidden', reason }, 403);
      };
      // The door is a thunk: nothing calls it until the intent line is on disk.
      const act = <E, R2>(door: () => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R2>) =>
        Effect.gen(function* () {
          const intent = base(randomUUID());
          if (intent) {
            const written = yield* Effect.promise(() => deps.appendTeamAudit(intent).then(() => true, (error: unknown) => {
              logAuditFailure(error);
              return false;
            }));
            if (!written) return answer({ error: 'audit-unavailable' }, 503);
          }
          const response = yield* Effect.suspend(door).pipe(
            Effect.catchCause((cause) => Effect.sync(() => {
              console.error(`[team-member] ${opts.action} failed:`, cause);
              return answer({ error: 'internal error' }, 500);
            })),
          );
          if (intent) {
            void deps.appendTeamAudit({ ...intent, outcome: response.status < 400 ? 'allowed' : 'failed', status: response.status }).catch(logAuditFailure);
          }
          return response;
        });
      return yield* opts.run({ request, params, refuse, principal, act });
    }),
  );
}

/** Inside `act`: the audit has the intent before anything is stored, and 202 as the outcome. */
const waitForOwner = (request: TeamRequest, text: string) =>
  Effect.promise(async () => {
    if (!deps.hasGate()) return answer(TEAM_PRIMARY_ONLY_BODY, 503);
    const owner = await deps.hostLogin();
    const { status, body } = teamAdmissionAnswer(await deps.admit(request, text, owner), owner);
    return answer(body, status);
  });

const startRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/issues/:issueId/start',
  memberMutation({
    action: 'team.start',
    teamAction: 'act',
    resource: (params) => ({ kind: 'issue', projectKey: params['projectKey'] ?? '', issueId: params['issueId'] ?? '' }),
    // D-9: the body is never read; the server builds it, and the start is stamped with the teammate as its owner.
    run: ({ request, params, principal, act }) => act(() => {
      const issueId = params['issueId'] ?? '';
      if (principal.kind === 'operator') return deps.spawn({ body: { issueId }, internalRequest: false, startedBy: 'operator:dashboard' });
      const { kind: _, ...member } = principal;
      return waitForOwner({ kind: 'start', member, projectKey: params['projectKey'] ?? '', issueId, agentId: null, requestPath: gatePathnameCased(request.url) ?? '' }, startText(issueId));
    }),
  }),
);

const messageRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/agents/:agentId/message',
  memberMutation({
    action: 'team.message',
    teamAction: 'act',
    resource: (params) => ({ kind: 'agent', projectKey: params['projectKey'] ?? '', agentId: params['agentId'] ?? '' }),
    run: ({ request, params, refuse, principal, act }) =>
      Effect.gen(function* () {
        const text = yield* request.text.pipe(Effect.orElseSucceed(() => ''));
        let message: unknown;
        try {
          message = (JSON.parse(text) as { message?: unknown } | null)?.message;
        } catch {
          message = undefined;
        }
        if (typeof message !== 'string' || message.trim() === '') return answer({ error: 'body must be { message: string }' }, 400);
        // D-10: plain text only; a slash command never reaches the composer router.
        if (message.trim().startsWith('/')) return refuse('composer-command');
        const agentId = params['agentId'] ?? '';
        if (principal.kind === 'member') {
          const { kind: _, ...member } = principal;
          const issueId = deps.accessDeps().agentIssue(agentId) ?? '';
          return yield* act(() => waitForOwner({ kind: 'message', member, projectKey: params['projectKey'] ?? '', issueId, agentId, requestPath: gatePathnameCased(request.url) ?? '' }, message));
        }
        const from = messageCallerFromCredential(deps.credential(request));
        if (!from.ok) return answer(from.body, from.status);
        return yield* act(() => Effect.promise(() => deps.message(agentId, message, from.caller)));
      }),
  }),
);

const stopRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/agents/:agentId/stop',
  memberMutation({
    action: 'team.stop',
    teamAction: 'own',
    resource: (params) => ({ kind: 'agent', projectKey: params['projectKey'] ?? '', agentId: params['agentId'] ?? '' }),
    run: ({ params, act }) => act(() => deps.stop(params['agentId'] ?? '').pipe(Effect.as(answer({ success: true })))),
  }),
);

export const teamMemberRouteLayer = Layer.mergeAll(meRoute, workRoute, eventsRoute, startRoute, messageRoute, stopRoute);
