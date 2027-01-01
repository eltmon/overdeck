/**
 * The team member fence (PAN-630 D-5, D-6; PAN-6520 D-14).
 *
 * A teammate's member credential reaches only the member routes below (and the
 * `/ws/terminal` upgrade, which `ws-terminal.ts` judges on its own). Every other
 * route answers 403 `{ error: TEAM_ROUTE_NOT_SHARED_MESSAGE, code:
 * 'team-route-not-shared' }`. The route handler of a member route then calls
 * `authorizeWorkspace` with the resource it resolved.
 *
 * `teamMemberFence` is a pure predicate: true refuses. It never judges a
 * credential that is not `kind: 'member'`, so the host operator's requests are
 * unchanged (D-1). A route pattern's `:param` matches one non-empty segment;
 * matching is exact and case-sensitive, like `route-scopes.ts`.
 *
 * The code that builds a member 403 appends the one `denied` audit line with
 * `auditMemberRouteRefusal` (D-26): the remote request gate where it maps the
 * rejection to JSON, and `rejectUnauthorizedDashboardRequest` where it refuses
 * (reached by a member only on paths the gate does not judge), so one request
 * never writes two lines. The write is fire-and-forget: a refusal changes no state.
 *
 * Takes the credential structurally and imports nothing from `routes/dashboard-auth.ts`,
 * which imports this module.
 */
import { appendTeamAudit } from '../../lib/teams/team-audit.js';
import type { TeamAction } from './team-access.js';

export interface MemberRoute {
  method: 'GET' | 'POST';
  pattern: string;
  /** `principal`: the route needs only a live member credential, no project. */
  action: TeamAction | 'principal';
}

/** All HTTP member routes: the six of PAN-630 D-6, the three shared-queue routes of PAN-6520 D-14, the seven team-social routes of PAN-6521, and those of PAN-8187, PAN-8188 and PAN-8198, where a grant for one bot decides. */
export const MEMBER_ROUTES: readonly MemberRoute[] = [
  { method: 'GET', pattern: '/api/team/me', action: 'principal' },
  { method: 'GET', pattern: '/api/team/projects/:projectKey/work', action: 'read' },
  { method: 'GET', pattern: '/api/team/projects/:projectKey/events', action: 'read' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/issues/:issueId/start', action: 'act' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/agents/:agentId/message', action: 'act' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/agents/:agentId/stop', action: 'own' },
  { method: 'GET', pattern: '/api/team/projects/:projectKey/queue', action: 'read' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/issues/:issueId/answer', action: 'act' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/issues/:issueId/owner', action: 'act' },
  { method: 'GET', pattern: '/api/team/inbox', action: 'principal' },
  { method: 'POST', pattern: '/api/team/inbox/read', action: 'principal' },
  { method: 'POST', pattern: '/api/team/preferences', action: 'principal' },
  { method: 'GET', pattern: '/api/team/projects/:projectKey/issues/:issueId/notes', action: 'read' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/issues/:issueId/notes', action: 'act' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/issues/:issueId/subscription', action: 'read' },
  { method: 'POST', pattern: '/api/team/projects/:projectKey/presence', action: 'read' },
  { method: 'GET', pattern: '/api/agent-directory/targets', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/requests', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/jobs/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/jobs/:id/stop', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/chats', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/chats', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/chats/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/chats/:id/messages', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/chats/:id/files', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/files/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/chats/:id/invite', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/chats/:id/remove', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/chats/:id/state', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/shared', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/shared/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/invites/accept', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/members', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/shared', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/shared', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/shared/events', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/handoffs', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/handoffs', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/handoffs/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/handoffs/:id/cancel', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/rooms', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/rooms/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/rooms/:id/posts', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/rooms/:id/files', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/rooms/files/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/rooms/:id/stop', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/rooms/:id/delete', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/memory', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/memory', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/memory/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/memory/:id/change', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/context', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/abilities', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/suggestions/:id/decide', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/items', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/items/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/items', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/items/:id/change', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/items/:id/state', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/work', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/work/targets', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/work', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/work/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/work/:id/stop', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/:id/specialist', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/specialist', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/rules', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/rules/rooms', action: 'principal' },
  { method: 'GET', pattern: '/api/managed-bots/rules/:id', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/rules/preview', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/:id/rules', action: 'principal' },
  { method: 'POST', pattern: '/api/managed-bots/rules/:id/change', action: 'principal' },
];

export const TEAM_ROUTE_NOT_SHARED_MESSAGE = "A teammate's access reaches only the shared-project routes";

/** The 403 body every member refusal answers with. */
export const TEAM_ROUTE_NOT_SHARED_BODY = { error: TEAM_ROUTE_NOT_SHARED_MESSAGE, code: 'team-route-not-shared' } as const;

function matches(pattern: string, pathname: string): boolean {
  const want = pattern.split('/');
  const got = pathname.split('/');
  if (want.length !== got.length) return false;
  return want.every((segment, i) => (segment.startsWith(':') ? got[i] !== '' : segment === got[i]));
}

/** The member route `METHOD pathname` names, or null when it names none. */
export function matchMemberRoute(method: string, pathname: string): MemberRoute | null {
  return MEMBER_ROUTES.find((route) => route.method === method && matches(route.pattern, pathname)) ?? null;
}

/** True refuses: a member credential on a path that is not a member route. Never true for another kind. */
export function teamMemberFence(credential: { kind: string }, method: string, pathname: string): boolean {
  return credential.kind === 'member' && matchMemberRoute(method, pathname) === null;
}

/**
 * Append the one `denied` line for a member request the gate refused (D-26): by default the fence's 403; a revoked
 * member credential's 401 passes `{ status: 401, reason: 'revoked' }`. Never throws.
 */
export function auditMemberRouteRefusal(
  member: { tokenId: string; userId: string; login: string },
  method: string,
  path: string,
  refusal: { status: number; reason: string } = { status: 403, reason: 'team-route-not-shared' },
): void {
  void appendTeamAudit({
    actor: { kind: 'member', userId: member.userId, login: member.login },
    action: 'team.route',
    method,
    path,
    projectKey: null,
    tokenId: member.tokenId,
    outcome: 'denied',
    status: refusal.status,
    reason: refusal.reason,
  }).catch((error: unknown) => {
    console.error(`[team-member-fence] team audit write failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}
