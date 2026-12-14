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
 *
 * The host operator reaches these routes through the ordinary admin check; a member passes the gate only on the
 * member routes (`team-member-fence.ts`). Nothing here takes the principal from a header, query or body (FR-2).
 * Doors are injectable (`_setTeamMemberRouteDepsForTests`) so tests stub them.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { listAgentStatesSync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { memberOfStartedBy } from '../../../lib/agents/provenance.js';
import { readAccount } from '../../../lib/account/store.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { appendTeamAudit } from '../../../lib/teams/team-audit.js';
import { readTeamLinks, type TeamLink } from '../../../lib/teams/team-links.js';
import { jsonResponse } from '../http-helpers.js';
import { gatePathnameCased } from '../route-scopes.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { teamMembership, type TeamMembership } from '../services/team-membership.js';
import { authorizeWorkspace, type Principal, type TeamAccessDeps, type TeamAction, type TeamDecision, type TeamResource } from '../team-access.js';
import { liveTeamAccessDeps } from '../team-access-live.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, resolveRequestCredential } from './dashboard-auth.js';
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
  void appendTeamAudit({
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

export const teamMemberRouteLayer = Layer.mergeAll(meRoute, workRoute, eventsRoute);
