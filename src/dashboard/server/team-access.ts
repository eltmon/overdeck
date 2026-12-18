/**
 * The team access contract (PAN-630 D-6, D-7): may this principal take this
 * action on this resource?
 *
 * Only a teammate's member credential is judged here. The host operator (every
 * credential that is not `kind: 'member'`) is answered `ok` with role
 * `'operator'` for every resource and action (D-1), so a host with no member
 * credentials behaves exactly as before.
 *
 * For a member the rules run in this order:
 * 1. The resource resolves to exactly one local project key. A `project` must
 *    exist; an `issue` must map to the path's project; an `agent` must have
 *    state whose issue maps to the path's project; a terminal `session` is the
 *    agent whose id equals the session name, then its issue, then its project.
 *    Anything that yields nothing answers 403 `no-project-context`.
 * 2. The org's membership snapshot is fresh, else 503 `team-unavailable`
 *    (NFR-3: fail closed when the host cannot check access).
 * 3. The project is linked to the principal's org, else 403 `not-shared`.
 * 4. The principal has effective access to the project, else 403 `no-access`.
 * 5. Its role ranks at least `ACTION_MIN_ROLE[action]`, else 403 `role-too-low`.
 *
 * This module is pure: every fact comes through the required `deps` parameter.
 * The live deps are built in `team-access-live.ts` (D-23), so no import cycle
 * forms between this contract and the membership service.
 */

export type AccessRole = 'owner' | 'editor' | 'viewer';
export type TeamAction = 'read' | 'act' | 'own';

/** The lowest role that may take each action (D-6). */
export const ACTION_MIN_ROLE: Record<TeamAction, AccessRole> = { read: 'viewer', act: 'editor', own: 'owner' };

/** Access roles rank owner > editor > viewer. */
export const ROLE_RANK: Record<AccessRole, number> = { viewer: 1, editor: 2, owner: 3 };

/** Who a request acts as: the host operator, or a teammate's member credential. */
export type Principal =
  | { kind: 'operator' }
  | { kind: 'member'; tokenId: string; userId: string; orgId: string; login: string };

/** What a request touches. Every resource must resolve to exactly one local project key. */
export type TeamResource =
  | { kind: 'project'; projectKey: string }
  | { kind: 'issue'; projectKey: string; issueId: string }
  | { kind: 'agent'; projectKey: string; agentId: string }
  | { kind: 'session'; sessionName: string };

export type TeamDenyReason = 'no-project-context' | 'not-shared' | 'no-access' | 'role-too-low';

export type TeamDecision =
  | { ok: true; projectKey: string; role: AccessRole | 'operator' }
  | { ok: false; status: 403; reason: TeamDenyReason }
  | { ok: false; status: 503; reason: 'team-unavailable' };

export interface TeamAccessDeps {
  /** Snapshot read: `{ fresh: false }` when no fresh snapshot exists for the org (NFR-3). */
  effectiveRole(orgId: string, userId: string, projectKey: string): { fresh: false } | { fresh: true; linked: boolean; role: AccessRole | null };
  /** True when `projectKey` is a key in projects.yaml. */
  projectExists(projectKey: string): boolean;
  /** The project key an issue belongs to; null when it maps to none. */
  issueProject(issueId: string): string | null;
  /** The issue an agent works on; null when the agent has no state. */
  agentIssue(agentId: string): string | null;
}

function deny(reason: TeamDenyReason): TeamDecision {
  return { ok: false, status: 403, reason };
}

/** The one project key a resource resolves to, or null when it resolves to none. */
function resolveProjectKey(resource: TeamResource, deps: TeamAccessDeps): string | null {
  switch (resource.kind) {
    case 'project':
      return deps.projectExists(resource.projectKey) ? resource.projectKey : null;
    case 'issue': {
      if (!deps.projectExists(resource.projectKey)) return null;
      return deps.issueProject(resource.issueId) === resource.projectKey ? resource.projectKey : null;
    }
    case 'agent': {
      if (!deps.projectExists(resource.projectKey)) return null;
      const issueId = deps.agentIssue(resource.agentId);
      if (issueId === null) return null;
      return deps.issueProject(issueId) === resource.projectKey ? resource.projectKey : null;
    }
    case 'session': {
      // A work agent's terminal session name is its agent id (D-7).
      const issueId = deps.agentIssue(resource.sessionName);
      if (issueId === null) return null;
      const projectKey = deps.issueProject(issueId);
      return projectKey !== null && deps.projectExists(projectKey) ? projectKey : null;
    }
  }
}

/** Decide whether `principal` may take `action` on `resource` (D-6, D-7). Pure: reads only `deps`. */
export function authorizeWorkspace(principal: Principal, resource: TeamResource, action: TeamAction, deps: TeamAccessDeps): TeamDecision {
  if (principal.kind === 'operator') {
    // D-1: the host operator is never judged. A session names no project, so its key is resolved when it can be and '' otherwise.
    const projectKey = resource.kind === 'session' ? resolveProjectKey(resource, deps) ?? '' : resource.projectKey;
    return { ok: true, projectKey, role: 'operator' };
  }
  const projectKey = resolveProjectKey(resource, deps);
  if (projectKey === null) return deny('no-project-context');
  const access = deps.effectiveRole(principal.orgId, principal.userId, projectKey);
  if (!access.fresh) return { ok: false, status: 503, reason: 'team-unavailable' };
  if (!access.linked) return deny('not-shared');
  if (access.role === null) return deny('no-access');
  if (ROLE_RANK[access.role] < ROLE_RANK[ACTION_MIN_ROLE[action]]) return deny('role-too-low');
  return { ok: true, projectKey, role: access.role };
}
