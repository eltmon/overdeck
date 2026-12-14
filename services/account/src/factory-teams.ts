/**
 * Organizations (teams): durable membership, access roles and their history (PRD PAN-2608, D-1, D-6).
 *
 * An org is one opt-in shared instance. Its rows reference only verified account ids (`users.user_id`).
 * Two role kinds stay separate (FR-2): the org role (`owner`/`admin`/`member`) administers the org and grants
 * no project access, and the access role (`owner`/`editor`/`viewer`) grants project access at `instance` scope
 * (every project of the org) or `project` scope (one project).
 *
 * `resolveMembership` is the one authorization question PAN-630 asks. It reads D1 on every call and caches
 * nothing (FR-4). Nothing here reads the allowlist (`grants`), calls `isOwner()`, or reads a session role:
 * session control (PAN-658) can never raise a durable privilege.
 *
 * Every mutation writes its rows and its one event in one `DB.batch`, so a failed write leaves no partial rows.
 */
import type { RequestContext } from './env.ts';

export type OrgRole = 'owner' | 'admin' | 'member';
export type AccessRole = 'owner' | 'editor' | 'viewer';
export type AccessScope = 'instance' | 'project';

export type OrgsContext = Pick<RequestContext, 'env' | 'deps'>;

/** Effective access is the highest role across the instance row and the project row (owner > editor > viewer). */
export const ROLE_RANK: Record<AccessRole, number> = { viewer: 1, editor: 2, owner: 3 };

export const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'member'];
export const ACCESS_ROLES: readonly AccessRole[] = ['owner', 'editor', 'viewer'];
export const ACCESS_SCOPES: readonly AccessScope[] = ['instance', 'project'];

export const NAME_MAX_LENGTH = 80;
export const REPO_MAX_LENGTH = 200;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type OrgEventAction =
  | 'org.created'
  | 'project.registered'
  | 'invitation.created'
  | 'invitation.revoked'
  | 'invitation.accepted'
  | 'member.role_changed'
  | 'member.removed'
  | 'member.left'
  | 'access.set'
  | 'access.removed'
  | 'owner.promoted';

export type MembershipResult =
  | { ok: true; orgId: string; projectId: string | null; orgRole: OrgRole; access: AccessRole | null; accessSource: AccessScope | null }
  | { ok: false; reason: 'org_not_found' | 'not_a_member' | 'project_not_found' };

export interface OrgRow {
  org_id: string;
  name: string;
  created_by: string;
  created_at: number;
  dissolved_at: number | null;
}

export interface OrgProjectRow {
  project_id: string;
  org_id: string;
  name: string;
  repo: string | null;
  registered_by: string;
  registered_at: number;
}

/** Trimmed display name of 1..80 characters without control characters, or null. */
export function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > NAME_MAX_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/** An optional `owner/name` repository hint: undefined, null and '' mean none; anything else must match. */
export function normalizeRepo(value: unknown): { ok: true; repo: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, repo: null };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, repo: null };
  if (trimmed.length > REPO_MAX_LENGTH || !REPO_RE.test(trimmed)) return { ok: false };
  return { ok: true, repo: trimmed };
}

export interface OrgEvent {
  orgId: string;
  actorId: string;
  action: OrgEventAction;
  subjectId?: string | null;
  /** Role names, project ids, invitation ids. Never an invitation code or a token. */
  detail?: Record<string, unknown>;
}

/** One `org_events` row, as a statement for the caller's batch. */
export function appendEvent(rc: OrgsContext, event: OrgEvent): D1PreparedStatement {
  return rc.env.DB.prepare('INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail) VALUES (?, ?, ?, ?, ?, ?)').bind(
    event.orgId,
    rc.deps.now(),
    event.actorId,
    event.action,
    event.subjectId ?? null,
    JSON.stringify(event.detail ?? {}),
  );
}

/** The live (not dissolved) org, or null. */
export async function getLiveOrg(rc: OrgsContext, orgId: string): Promise<OrgRow | null> {
  return rc.env.DB.prepare('SELECT * FROM orgs WHERE org_id = ? AND dissolved_at IS NULL').bind(orgId).first<OrgRow>();
}

export async function getOrgRole(rc: OrgsContext, orgId: string, userId: string): Promise<OrgRole | null> {
  return rc.env.DB.prepare('SELECT org_role FROM org_members WHERE org_id = ? AND user_id = ?').bind(orgId, userId).first<OrgRole>('org_role');
}

export async function getOrgProject(rc: OrgsContext, orgId: string, projectId: string): Promise<OrgProjectRow | null> {
  return rc.env.DB.prepare('SELECT * FROM org_projects WHERE project_id = ? AND org_id = ?').bind(projectId, orgId).first<OrgProjectRow>();
}

export type ActorInOrg = { ok: true; org: OrgRow; orgRole: OrgRole } | { ok: false; reason: 'org_not_found' | 'not_a_member' };

/** The org and the caller's org role. An unknown or dissolved org is `org_not_found` before membership is checked. */
export async function actorInOrg(rc: OrgsContext, orgId: string, userId: string): Promise<ActorInOrg> {
  const org = await getLiveOrg(rc, orgId);
  if (!org) return { ok: false, reason: 'org_not_found' };
  const orgRole = await getOrgRole(rc, orgId, userId);
  if (!orgRole) return { ok: false, reason: 'not_a_member' };
  return { ok: true, org, orgRole };
}

/** D-6: owners and admins administer the org (register projects, invite members, read history and invitations). */
export function canAdminister(orgRole: OrgRole): boolean {
  return orgRole === 'owner' || orgRole === 'admin';
}

/**
 * The one authorization question PAN-630 asks. Reads D1 every call; no cache.
 *
 * Checked in this order: unknown or dissolved org, caller not a member, project not in the org. With a
 * `projectId`, effective access is the higher of the instance row and that project's row (the instance row
 * wins a tie); with `null`, only the instance row counts. An org role alone grants no access (`access: null`).
 */
export async function resolveMembership(rc: OrgsContext, actor: { userId: string }, orgId: string, projectId: string | null): Promise<MembershipResult> {
  const found = await actorInOrg(rc, orgId, actor.userId);
  if (!found.ok) return found;
  if (projectId !== null && !(await getOrgProject(rc, orgId, projectId))) return { ok: false, reason: 'project_not_found' };
  const { results } = await rc.env.DB.prepare(
    "SELECT scope, access_role FROM org_access WHERE org_id = ? AND user_id = ? AND (scope = 'instance' OR (scope = 'project' AND project_id = ?))",
  )
    .bind(orgId, actor.userId, projectId ?? '')
    .all<{ scope: AccessScope; access_role: AccessRole }>();
  let access: AccessRole | null = null;
  let accessSource: AccessScope | null = null;
  for (const scope of ACCESS_SCOPES) {
    const row = results.find((r) => r.scope === scope);
    if (row && (access === null || ROLE_RANK[row.access_role] > ROLE_RANK[access])) {
      access = row.access_role;
      accessSource = scope;
    }
  }
  return { ok: true, orgId, projectId, orgRole: found.orgRole, access, accessSource };
}

function projectInsert(rc: OrgsContext, project: OrgProjectRow): D1PreparedStatement {
  return rc.env.DB.prepare('INSERT INTO org_projects (project_id, org_id, name, repo, registered_by, registered_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
    project.project_id,
    project.org_id,
    project.name,
    project.repo,
    project.registered_by,
    project.registered_at,
  );
}

/**
 * Creates an org with its first project. The creator gets org role `owner` and an `instance` access row `owner`
 * (D-6). One batch: org, member, access, project, `org.created` and `project.registered`.
 */
export async function createOrg(
  rc: OrgsContext,
  actor: { userId: string },
  input: { name: string; project: { name: string; repo: string | null } },
): Promise<{ org: OrgRow; project: OrgProjectRow }> {
  const now = rc.deps.now();
  const org: OrgRow = { org_id: crypto.randomUUID(), name: input.name, created_by: actor.userId, created_at: now, dissolved_at: null };
  const project: OrgProjectRow = {
    project_id: crypto.randomUUID(),
    org_id: org.org_id,
    name: input.project.name,
    repo: input.project.repo,
    registered_by: actor.userId,
    registered_at: now,
  };
  const db = rc.env.DB;
  await db.batch([
    db.prepare('INSERT INTO orgs (org_id, name, created_by, created_at) VALUES (?, ?, ?, ?)').bind(org.org_id, org.name, org.created_by, org.created_at),
    db.prepare("INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES (?, ?, 'owner', ?)").bind(org.org_id, actor.userId, now),
    db
      .prepare("INSERT INTO org_access (org_id, user_id, scope, project_id, access_role, set_at) VALUES (?, ?, 'instance', '', 'owner', ?)")
      .bind(org.org_id, actor.userId, now),
    projectInsert(rc, project),
    appendEvent(rc, { orgId: org.org_id, actorId: actor.userId, action: 'org.created', subjectId: actor.userId, detail: { orgRole: 'owner', access: 'owner' } }),
    appendEvent(rc, { orgId: org.org_id, actorId: actor.userId, action: 'project.registered', detail: { projectId: project.project_id } }),
  ]);
  return { org, project };
}

/**
 * Registers another project in an org. The caller checks the org role first (D-6: owner or admin).
 * The insert is guarded on the org still being live, and the event on the project row existing.
 */
export async function registerProject(
  rc: OrgsContext,
  actor: { userId: string },
  orgId: string,
  input: { name: string; repo: string | null },
): Promise<OrgProjectRow | null> {
  const project: OrgProjectRow = {
    project_id: crypto.randomUUID(),
    org_id: orgId,
    name: input.name,
    repo: input.repo,
    registered_by: actor.userId,
    registered_at: rc.deps.now(),
  };
  const db = rc.env.DB;
  const [inserted] = await db.batch([
    db
      .prepare(
        'INSERT INTO org_projects (project_id, org_id, name, repo, registered_by, registered_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM orgs WHERE org_id = ? AND dissolved_at IS NULL)',
      )
      .bind(project.project_id, orgId, project.name, project.repo, project.registered_by, project.registered_at, orgId),
    db
      .prepare(
        'INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail) SELECT ?, ?, ?, ?, NULL, ? WHERE EXISTS (SELECT 1 FROM org_projects WHERE project_id = ?)',
      )
      .bind(orgId, project.registered_at, actor.userId, 'project.registered', JSON.stringify({ projectId: project.project_id }), project.project_id),
  ]);
  return inserted?.meta.changes === 1 ? project : null;
}

export interface OrgSummary {
  orgId: string;
  name: string;
  orgRole: OrgRole;
}

/** The caller's live orgs, oldest membership first. */
export async function listOrgsForUser(rc: OrgsContext, userId: string): Promise<OrgSummary[]> {
  const { results } = await rc.env.DB.prepare(
    'SELECT o.org_id, o.name, m.org_role FROM org_members m JOIN orgs o ON o.org_id = m.org_id WHERE m.user_id = ? AND o.dissolved_at IS NULL ORDER BY m.joined_at ASC, o.org_id ASC',
  )
    .bind(userId)
    .all<{ org_id: string; name: string; org_role: OrgRole }>();
  return results.map((r) => ({ orgId: r.org_id, name: r.name, orgRole: r.org_role }));
}

export async function listOrgProjects(rc: OrgsContext, orgId: string): Promise<OrgProjectRow[]> {
  const { results } = await rc.env.DB.prepare('SELECT * FROM org_projects WHERE org_id = ? ORDER BY registered_at ASC, project_id ASC').bind(orgId).all<OrgProjectRow>();
  return results;
}

export interface MemberAccess {
  scope: AccessScope;
  projectId: string | null;
  role: AccessRole;
}

export interface OrgMember {
  userId: string;
  /** Display only; null when the account was deleted. */
  githubLogin: string | null;
  orgRole: OrgRole;
  joinedAt: number;
  access: MemberAccess[];
}

/** Every member with its login and access rows, earliest joined first. */
export async function listOrgMembers(rc: OrgsContext, orgId: string): Promise<OrgMember[]> {
  const db = rc.env.DB;
  const [members, access] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        'SELECT m.user_id, u.github_login, m.org_role, m.joined_at FROM org_members m LEFT JOIN users u ON u.user_id = m.user_id AND u.deleted_at IS NULL WHERE m.org_id = ? ORDER BY m.joined_at ASC, m.user_id ASC',
      )
      .bind(orgId),
    db.prepare("SELECT user_id, scope, project_id, access_role FROM org_access WHERE org_id = ? ORDER BY scope ASC, project_id ASC").bind(orgId),
  ]);
  const accessRows = (access?.results ?? []) as Array<{ user_id: string; scope: AccessScope; project_id: string; access_role: AccessRole }>;
  return ((members?.results ?? []) as Array<{ user_id: string; github_login: string | null; org_role: OrgRole; joined_at: number }>).map((m) => ({
    userId: m.user_id,
    githubLogin: m.github_login,
    orgRole: m.org_role,
    joinedAt: m.joined_at,
    access: accessRows
      .filter((a) => a.user_id === m.user_id)
      .map((a) => ({ scope: a.scope, projectId: a.scope === 'project' ? a.project_id : null, role: a.access_role })),
  }));
}

export interface PendingInvitation {
  invitationId: string;
  projectId: string;
  invitee: { githubId: number; githubLogin: string | null };
  orgRole: OrgRole;
  access: { scope: AccessScope; role: AccessRole } | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
}

/** Pending invitations (not accepted, not revoked, not expired), newest first. Never a code or a code hash. */
export async function listPendingInvitations(rc: OrgsContext, orgId: string): Promise<PendingInvitation[]> {
  const { results } = await rc.env.DB.prepare(
    `SELECT i.invitation_id, i.project_id, i.invitee_github_id, u.github_login, i.org_role, i.access_scope, i.access_role, i.created_by, i.created_at, i.expires_at
     FROM org_invitations i LEFT JOIN users u ON u.github_id = i.invitee_github_id AND u.deleted_at IS NULL
     WHERE i.org_id = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?
     ORDER BY i.created_at DESC, i.invitation_id ASC`,
  )
    .bind(orgId, rc.deps.now())
    .all<{
      invitation_id: string;
      project_id: string;
      invitee_github_id: number;
      github_login: string | null;
      org_role: OrgRole;
      access_scope: AccessScope | null;
      access_role: AccessRole | null;
      created_by: string;
      created_at: number;
      expires_at: number;
    }>();
  return results.map((r) => ({
    invitationId: r.invitation_id,
    projectId: r.project_id,
    invitee: { githubId: r.invitee_github_id, githubLogin: r.github_login },
    orgRole: r.org_role,
    access: r.access_scope !== null && r.access_role !== null ? { scope: r.access_scope, role: r.access_role } : null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  }));
}

export function orgJson(org: OrgRow) {
  return { orgId: org.org_id, name: org.name, createdBy: org.created_by, createdAt: org.created_at };
}

export function projectJson(project: OrgProjectRow) {
  return {
    projectId: project.project_id,
    orgId: project.org_id,
    name: project.name,
    repo: project.repo,
    registeredBy: project.registered_by,
    registeredAt: project.registered_at,
  };
}
