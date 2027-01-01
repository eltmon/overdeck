/**
 * Organization API /v1/orgs* (PRD PAN-2608 "Account service API", A1–A12). Bearer device tokens only.
 *
 * Every handler authenticates with `authenticateRequest` first (an expired allowlist grant answers 403
 * grant_expired, as /v1/devices). Then: an unknown or dissolved org answers 404 org_not_found, a caller who is
 * not a member 403 not_a_member, a role refusal 403 forbidden, and a bad body 400 invalid_request with a
 * `field`. No handler reads a header, query or body field about session roles (PAN-658): a session role can
 * never raise a durable privilege. The role rules (D-6) live in factory-teams.ts.
 *
 * PAN-8155: a change that adds rows or gives access answers 429 once the account made TEAM_CHANGES_PER_DAY
 * changes in 24 hours. Taking access away (revoke, remove, `role: null`) always works.
 */
import { authenticateRequest } from './devices.ts';
import type { Handler, RequestContext } from './env.ts';
import {
  ACCESS_ROLES,
  ACCESS_SCOPES,
  acceptInvitation as acceptInvitationRows,
  actorInOrg,
  canAdminister,
  changeOrgRole as changeOrgRoleRow,
  createInvitation as createInvitationRows,
  createOrg as createOrgRows,
  EVENTS_DEFAULT_LIMIT,
  EVENTS_MAX_LIMIT,
  findInvitee,
  getLiveOrg,
  getOrgMember,
  getOrgProject,
  getOrgRole,
  INVITATION_CODE_RE,
  listEvents as listEventRows,
  listOrgMembers,
  listOrgProjects,
  listOrgsForUser,
  listPendingInvitations,
  ORG_ROLES,
  normalizeGithubLogin,
  normalizeName,
  normalizeRepo,
  orgJson,
  projectJson,
  registerProject as registerProjectRow,
  removeMember as removeMemberRows,
  resolveMembership,
  revokeInvitation as revokeInvitationRow,
  setAccess as setAccessRow,
  teamChangesLeft,
  type AccessRole,
  type AccessScope,
  type InvitationInput,
  type OrgRole,
} from './factory-teams.ts';
import { json, noContent } from './http.ts';

function invalid(field: string): Response {
  return json({ error: 'invalid_request', field }, 400);
}

async function readObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type ProjectInput = { ok: true; name: string; repo: string | null } | { ok: false; response: Response };

/** `{ name, repo? }`; `prefix` names the field in a 400 (`project.name` inside A1). */
function parseProjectInput(value: unknown, prefix: string): ProjectInput {
  const source = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!source) return { ok: false, response: invalid(prefix === '' ? 'body' : prefix) };
  const name = normalizeName(source.name);
  if (name === null) return { ok: false, response: invalid(prefix === '' ? 'name' : `${prefix}.name`) };
  const repo = normalizeRepo(source.repo);
  if (!repo.ok) return { ok: false, response: invalid(prefix === '' ? 'repo' : `${prefix}.repo`) };
  return { ok: true, name, repo: repo.repo };
}

function refusal(reason: 'org_not_found' | 'not_a_member' | 'project_not_found'): Response {
  return json({ error: reason }, reason === 'not_a_member' ? 403 : 404);
}

function forbidden(): Response {
  return json({ error: 'forbidden' }, 403);
}

/** The 429 of an account with no team changes left today, or null. */
async function tooManyChanges(rc: RequestContext, userId: string): Promise<Response | null> {
  if ((await teamChangesLeft(rc, userId)) > 0) return null;
  return json({ error: 'rate_limited' }, 429, { 'Retry-After': '3600' });
}

type AccessInput = { ok: true; access: { scope: AccessScope; role: AccessRole } | null } | { ok: false; field: string };

/** `{ scope, role }` or null. */
function parseAccessInput(value: unknown): AccessInput {
  if (value === null) return { ok: true, access: null };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, field: 'access' };
  const source = value as Record<string, unknown>;
  if (!ACCESS_SCOPES.includes(source.scope as AccessScope)) return { ok: false, field: 'access.scope' };
  if (!ACCESS_ROLES.includes(source.role as AccessRole)) return { ok: false, field: 'access.role' };
  return { ok: true, access: { scope: source.scope as AccessScope, role: source.role as AccessRole } };
}

/** A1 POST /v1/orgs `{ name, project: { name, repo? } }` → 201 `{ org, project, membership }`. */
export const createOrg: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const limited = await tooManyChanges(rc, auth.auth.userId);
  if (limited) return limited;
  const body = await readObject(req);
  if (!body) return invalid('body');
  const name = normalizeName(body.name);
  if (name === null) return invalid('name');
  const project = parseProjectInput(body.project, 'project');
  if (!project.ok) return project.response;
  const actor = { userId: auth.auth.userId };
  const created = await createOrgRows(rc, actor, { name, project: { name: project.name, repo: project.repo } });
  const membership = await resolveMembership(rc, actor, created.org.org_id, created.project.project_id);
  if (!membership.ok) return refusal(membership.reason);
  return json({ org: orgJson(created.org), project: projectJson(created.project), membership }, 201);
};

/** A2 GET /v1/orgs → `{ orgs: [{ orgId, name, orgRole }] }`. */
export const listOrgs: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  return json({ orgs: await listOrgsForUser(rc, auth.auth.userId) });
};

/** A3 GET /v1/orgs/:orgId → `{ org, projects, members, invitations? }`; invitations only for an owner or admin. */
export const getOrg: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  const orgId = found.org.org_id;
  const [projects, members] = await Promise.all([listOrgProjects(rc, orgId), listOrgMembers(rc, orgId)]);
  const body: Record<string, unknown> = { org: orgJson(found.org), projects: projects.map(projectJson), members };
  if (canAdminister(found.orgRole)) body.invitations = await listPendingInvitations(rc, orgId);
  return json(body);
};

/** A4 POST /v1/orgs/:orgId/projects `{ name, repo? }` → 201 `{ project }`; owner or admin only (D-6). */
export const registerProject: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const limited = await tooManyChanges(rc, auth.auth.userId);
  if (limited) return limited;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  if (!canAdminister(found.orgRole)) return json({ error: 'forbidden' }, 403);
  const input = parseProjectInput(await readObject(req), '');
  if (!input.ok) return input.response;
  const project = await registerProjectRow(rc, { userId: auth.auth.userId }, found.org.org_id, { name: input.name, repo: input.repo });
  // The org was dissolved between the read and the write.
  if (!project) return refusal('org_not_found');
  return json({ project: projectJson(project) }, 201);
};

/** A5 GET /v1/orgs/:orgId/membership?project=<projectId> → the `ok: true` MembershipResult. */
export const membership: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const projectParam = new URL(req.url).searchParams.get('project');
  if (projectParam === '') return invalid('project');
  const result = await resolveMembership(rc, { userId: auth.auth.userId }, rc.params.orgId ?? '', projectParam);
  if (!result.ok) return refusal(result.reason);
  return json(result);
};

/** HTTP status for each accept refusal (D-7). */
const ACCEPT_STATUS = {
  invitation_not_found: 404,
  invitation_revoked: 410,
  invitation_used: 409,
  invitation_expired: 410,
  wrong_account: 403,
  org_not_found: 404,
  already_member: 409,
} as const;

/**
 * A6 POST /v1/orgs/:orgId/invitations `{ githubLogin, projectId, orgRole, access: { scope, role } | null }`
 * → 201 `{ invitationId, code, expiresAt, invitee: { githubId, githubLogin } }`. The code appears only here.
 * Owners and admins invite members; only an owner invites an admin (D-6). The project must belong to the org
 * (404 project_not_found), and an account that is already a member is refused at once (409 already_member).
 */
export const createInvitation: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const limited = await tooManyChanges(rc, auth.auth.userId);
  if (limited) return limited;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  if (!canAdminister(found.orgRole)) return forbidden();
  const body = await readObject(req);
  if (!body) return invalid('body');
  const githubLogin = normalizeGithubLogin(body.githubLogin);
  if (githubLogin === null) return invalid('githubLogin');
  if (typeof body.projectId !== 'string' || body.projectId === '') return invalid('projectId');
  const orgRole = body.orgRole;
  if (orgRole !== 'admin' && orgRole !== 'member') return invalid('orgRole');
  const access = parseAccessInput(body.access);
  if (!access.ok) return invalid(access.field);
  if (orgRole === 'admin' && found.orgRole !== 'owner') return forbidden();

  const orgId = found.org.org_id;
  if (!(await getOrgProject(rc, orgId, body.projectId))) return refusal('project_not_found');
  const invitee = await findInvitee(rc, githubLogin);
  if (!invitee.ok) return json({ error: invitee.reason }, invitee.reason === 'unknown_account' ? 404 : 409);
  if (await getOrgRole(rc, orgId, invitee.userId)) return json({ error: 'already_member' }, 409);

  const input: InvitationInput = { projectId: body.projectId, invitee, orgRole, access: access.access };
  const created = await createInvitationRows(rc, { userId: auth.auth.userId }, orgId, input);
  if (!created) return refusal('org_not_found');
  return json({ ...created, invitee: { githubId: invitee.githubId, githubLogin: invitee.githubLogin } }, 201);
};

/** A7 DELETE /v1/orgs/:orgId/invitations/:invitationId → 204; owner or admin; not pending ⇒ 404 invitation_not_found. */
export const revokeInvitation: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  if (!canAdminister(found.orgRole)) return forbidden();
  const revoked = await revokeInvitationRow(rc, { userId: auth.auth.userId }, found.org.org_id, rc.params.invitationId ?? '');
  if (!revoked) return json({ error: 'invitation_not_found' }, 404);
  return noContent();
};

/** A8 POST /v1/invitations/accept `{ code }` → 200 `{ org, project, membership }`; refusals in D-7 order. */
export const acceptInvitation: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const limited = await tooManyChanges(rc, auth.auth.userId);
  if (limited) return limited;
  const body = await readObject(req);
  if (!body || typeof body.code !== 'string') return invalid('code');
  const code = body.code.trim();
  // A malformed code is an unknown code: it can match no stored hash.
  if (!INVITATION_CODE_RE.test(code)) return json({ error: 'invitation_not_found' }, 404);
  const actor = { userId: auth.auth.userId, githubId: auth.auth.githubId };
  const accepted = await acceptInvitationRows(rc, actor, code);
  if (!accepted.ok) return json({ error: accepted.reason }, ACCEPT_STATUS[accepted.reason]);
  const { org_id: orgId, project_id: projectId } = accepted.invitation;
  const [org, project, membership] = await Promise.all([getLiveOrg(rc, orgId), getOrgProject(rc, orgId, projectId), resolveMembership(rc, actor, orgId, projectId)]);
  if (!org || !project || !membership.ok) return refusal('org_not_found');
  return json({ org: orgJson(org), project: projectJson(project), membership });
};

function memberNotFound(): Response {
  return json({ error: 'member_not_found' }, 404);
}

/**
 * A9 PATCH /v1/orgs/:orgId/members/:userId `{ orgRole }` → 200 `{ member }`. Owners only (D-6). An unchanged role
 * answers 200 with no event; a change that would leave no owner answers 409 last_owner.
 */
export const changeOrgRole: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const limited = await tooManyChanges(rc, auth.auth.userId);
  if (limited) return limited;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  if (found.orgRole !== 'owner') return forbidden();
  const body = await readObject(req);
  if (!body || !ORG_ROLES.includes(body.orgRole as OrgRole)) return invalid('orgRole');
  const orgRole = body.orgRole as OrgRole;
  const orgId = found.org.org_id;
  const userId = rc.params.userId ?? '';
  await changeOrgRoleRow(rc, { userId: auth.auth.userId }, orgId, userId, orgRole);
  const member = await getOrgMember(rc, orgId, userId);
  if (!member) return memberNotFound();
  // Not changed and not already the asked role: the last-owner guard refused it.
  if (member.orgRole !== orgRole) return json({ error: 'last_owner' }, 409);
  return json({ member });
};

/**
 * A10 PUT /v1/orgs/:orgId/members/:userId/access `{ scope, projectId?, role | null }` → 200 `{ member }`;
 * `role: null` removes the row. Owners act on anyone; admins only on members (D-6). An unchanged role answers 200
 * with no event.
 */
export const setAccess: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  if (!canAdminister(found.orgRole)) return forbidden();
  const body = await readObject(req);
  if (!body) return invalid('body');
  const scope = body.scope as AccessScope;
  if (!ACCESS_SCOPES.includes(scope)) return invalid('scope');
  if (!('role' in body) || (body.role !== null && !ACCESS_ROLES.includes(body.role as AccessRole))) return invalid('role');
  const role = body.role as AccessRole | null;
  const limited = role === null ? null : await tooManyChanges(rc, auth.auth.userId);
  if (limited) return limited;
  const orgId = found.org.org_id;
  let projectId = '';
  if (scope === 'project') {
    if (typeof body.projectId !== 'string' || body.projectId === '') return invalid('projectId');
    if (!(await getOrgProject(rc, orgId, body.projectId))) return refusal('project_not_found');
    projectId = body.projectId;
  } else if (body.projectId !== undefined && body.projectId !== null && body.projectId !== '') {
    return invalid('projectId');
  }

  const userId = rc.params.userId ?? '';
  const target = await getOrgMember(rc, orgId, userId);
  if (!target) return memberNotFound();
  const memberOnly = found.orgRole === 'admin';
  if (memberOnly && target.orgRole !== 'member') return forbidden();
  const changed = await setAccessRow(rc, { userId: auth.auth.userId }, orgId, userId, { scope, projectId, role }, memberOnly);
  const member = await getOrgMember(rc, orgId, userId);
  if (!member) return memberNotFound();
  // The target became an admin or owner between the read and the write.
  if (!changed && memberOnly && member.orgRole !== 'member') return forbidden();
  return json({ member });
};

/**
 * A11 DELETE /v1/orgs/:orgId/members/:userId → 204. Anyone may leave; owners remove anyone; admins remove members
 * (D-6). The last owner is never removed (409 last_owner). Removal deletes the member's access rows too.
 */
export const removeMember: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  const orgId = found.org.org_id;
  const userId = rc.params.userId ?? '';
  const targetRole = await getOrgRole(rc, orgId, userId);
  if (!targetRole) return memberNotFound();
  const self = userId === auth.auth.userId;
  if (!self && (found.orgRole === 'member' || (found.orgRole === 'admin' && targetRole !== 'member'))) return forbidden();
  const memberOnly = !self && found.orgRole === 'admin';
  if (await removeMemberRows(rc, { userId: auth.auth.userId }, orgId, userId, memberOnly)) return noContent();
  const now = await getOrgRole(rc, orgId, userId);
  if (!now) return memberNotFound();
  return now === 'owner' ? json({ error: 'last_owner' }, 409) : forbidden();
};

/** A12 GET /v1/orgs/:orgId/events?limit=<1..200> → `{ events }`, newest first, default 100; owners and admins only. */
export const listEvents: Handler = async (req, rc) => {
  const auth = await authenticateRequest(req, rc);
  if (!auth.ok) return auth.response;
  const found = await actorInOrg(rc, rc.params.orgId ?? '', auth.auth.userId);
  if (!found.ok) return refusal(found.reason);
  if (!canAdminister(found.orgRole)) return forbidden();
  const raw = new URL(req.url).searchParams.get('limit');
  const limit = raw === null ? EVENTS_DEFAULT_LIMIT : /^[0-9]{1,3}$/.test(raw) ? Number(raw) : 0;
  if (limit < 1 || limit > EVENTS_MAX_LIMIT) return invalid('limit');
  return json({ events: await listEventRows(rc, found.org.org_id, limit) });
};
