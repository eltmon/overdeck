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
  actorInOrg,
  canAdminister,
  createOrg as createOrgRows,
  listOrgMembers,
  listOrgProjects,
  listOrgsForUser,
  listPendingInvitations,
  normalizeName,
  normalizeRepo,
  orgJson,
  projectJson,
  registerProject as registerProjectRow,
  resolveMembership,
} from './factory-teams.ts';
import { json } from './http.ts';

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
