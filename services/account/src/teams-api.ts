/**
 * Organization API /v1/orgs* (PRD PAN-2608 "Account service API", A1–A12). Bearer device tokens only.
 *
 * Every handler authenticates with `authenticateRequest` first (an expired allowlist grant answers 403
 * grant_expired, as /v1/devices). Then: an unknown or dissolved org answers 404 org_not_found, a caller who is
 * not a member 403 not_a_member, a role refusal 403 forbidden, and a bad body 400 invalid_request with a
 * `field`. No handler reads a header, query or body field about session roles (PAN-658): a session role can
 * never raise a durable privilege. The role rules (D-6) live in factory-teams.ts.
 */
import { authenticateRequest } from './devices.ts';
import type { Handler } from './env.ts';
import {
  ACCESS_ROLES,
  ACCESS_SCOPES,
  acceptInvitation as acceptInvitationRows,
  actorInOrg,
  canAdminister,
  createInvitation as createInvitationRows,
  createOrg as createOrgRows,
  findInvitee,
  getLiveOrg,
  getOrgProject,
  getOrgRole,
  INVITATION_CODE_RE,
  listOrgMembers,
  listOrgProjects,
  listOrgsForUser,
  listPendingInvitations,
  normalizeGithubLogin,
  normalizeName,
  normalizeRepo,
  orgJson,
  projectJson,
  registerProject as registerProjectRow,
  resolveMembership,
  revokeInvitation as revokeInvitationRow,
  type AccessRole,
  type AccessScope,
  type InvitationInput,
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
