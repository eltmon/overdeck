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
import { randomHex, sha256Hex } from './crypto.ts';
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
/** D-7: an invitation works for seven days. */
export const INVITATION_TTL_MS = 604_800_000;
export const INVITATION_CODE_RE = /^odi_[0-9a-f]{64}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const REPO_MAX_LENGTH = 200;
/** PAN-8155: team changes one account may make in 24 hours, counted in `org_events`. */
export const TEAM_CHANGES_PER_DAY = 500;
const DAY_MS = 86_400_000;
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

/**
 * How many more team changes the account may make now (PAN-8155). Every successful change writes at least
 * one event, so the events of the last 24 hours are the count and nothing else is stored.
 */
export async function teamChangesLeft(rc: OrgsContext, userId: string): Promise<number> {
  const made = await rc.env.DB.prepare('SELECT COUNT(*) AS n FROM org_events WHERE actor_id = ? AND at > ?')
    .bind(userId, rc.deps.now() - DAY_MS)
    .first<number>('n');
  return Math.max(0, TEAM_CHANGES_PER_DAY - (made ?? 0));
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

/** A GitHub login as typed: a leading `@` and surrounding space are dropped; null when it cannot be a login. */
export function normalizeGithubLogin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^@/, '');
  return GITHUB_LOGIN_RE.test(trimmed) ? trimmed : null;
}

export type InviteeLookup =
  | { ok: true; userId: string; githubId: number; githubLogin: string }
  | { ok: false; reason: 'unknown_account' | 'ambiguous_login' };

/**
 * D-4: the invitee is the live `users` row whose login matches, case ignored. No row: they never signed in.
 * Two rows: a stale login another account later took, so neither is safe to pick. No call to GitHub.
 */
export async function findInvitee(rc: OrgsContext, githubLogin: string): Promise<InviteeLookup> {
  const { results } = await rc.env.DB.prepare('SELECT user_id, github_id, github_login FROM users WHERE lower(github_login) = lower(?) AND deleted_at IS NULL LIMIT 2')
    .bind(githubLogin)
    .all<{ user_id: string; github_id: number; github_login: string }>();
  if (results.length === 0) return { ok: false, reason: 'unknown_account' };
  if (results.length > 1) return { ok: false, reason: 'ambiguous_login' };
  const row = results[0]!;
  return { ok: true, userId: row.user_id, githubId: row.github_id, githubLogin: row.github_login };
}

export interface InvitationRow {
  invitation_id: string;
  code_hash: string;
  org_id: string;
  project_id: string;
  invitee_github_id: number;
  org_role: OrgRole;
  access_scope: AccessScope | null;
  access_role: AccessRole | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  accepted_at: number | null;
  accepted_by: string | null;
  revoked_at: number | null;
}

export interface InvitationInput {
  projectId: string;
  invitee: { userId: string; githubId: number };
  orgRole: Exclude<OrgRole, 'owner'>;
  access: { scope: AccessScope; role: AccessRole } | null;
}

function invitationDetail(row: Pick<InvitationRow, 'invitation_id' | 'project_id' | 'org_role' | 'access_scope' | 'access_role'>) {
  return {
    invitationId: row.invitation_id,
    projectId: row.project_id,
    orgRole: row.org_role,
    access: row.access_scope !== null && row.access_role !== null ? { scope: row.access_scope, role: row.access_role } : null,
  };
}

/**
 * Creates a seven-day, single-use invitation (NFR-3). The code is 256 random bits, returned once, stored only as
 * its SHA-256. One batch: the insert guarded on a live org, and `invitation.created` guarded on the new row.
 * Returns null when the org was dissolved between the caller's read and this write.
 */
export async function createInvitation(
  rc: OrgsContext,
  actor: { userId: string },
  orgId: string,
  input: InvitationInput,
): Promise<{ invitationId: string; code: string; expiresAt: number } | null> {
  const code = `odi_${randomHex(32)}`;
  const now = rc.deps.now();
  const row = {
    invitation_id: crypto.randomUUID(),
    project_id: input.projectId,
    org_role: input.orgRole,
    access_scope: input.access?.scope ?? null,
    access_role: input.access?.role ?? null,
  };
  const expiresAt = now + INVITATION_TTL_MS;
  const db = rc.env.DB;
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_invitations (invitation_id, code_hash, org_id, project_id, invitee_github_id, org_role, access_scope, access_role, created_by, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM orgs WHERE org_id = ? AND dissolved_at IS NULL)`,
      )
      .bind(row.invitation_id, await sha256Hex(code), orgId, row.project_id, input.invitee.githubId, row.org_role, row.access_scope, row.access_role, actor.userId, now, expiresAt, orgId),
    db
      .prepare('INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM org_invitations WHERE invitation_id = ?)')
      .bind(orgId, now, actor.userId, 'invitation.created', input.invitee.userId, JSON.stringify(invitationDetail(row)), row.invitation_id),
  ]);
  return inserted?.meta.changes === 1 ? { invitationId: row.invitation_id, code, expiresAt } : null;
}

/**
 * Revokes a pending invitation; false when it is unknown, in another org, already revoked or already accepted.
 * The event is written first under the same pending predicate as the update, so both write or neither does.
 */
export async function revokeInvitation(rc: OrgsContext, actor: { userId: string }, orgId: string, invitationId: string): Promise<boolean> {
  const now = rc.deps.now();
  const pending = 'SELECT 1 FROM org_invitations WHERE invitation_id = ? AND org_id = ? AND revoked_at IS NULL AND accepted_at IS NULL';
  const db = rc.env.DB;
  const [, updated] = await db.batch([
    db
      .prepare(`INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail) SELECT ?, ?, ?, 'invitation.revoked', NULL, ? WHERE EXISTS (${pending})`)
      .bind(orgId, now, actor.userId, JSON.stringify({ invitationId }), invitationId, orgId),
    db.prepare('UPDATE org_invitations SET revoked_at = ? WHERE invitation_id = ? AND org_id = ? AND revoked_at IS NULL AND accepted_at IS NULL').bind(now, invitationId, orgId),
  ]);
  return updated?.meta.changes === 1;
}

export type AcceptRefusal =
  | 'invitation_not_found'
  | 'invitation_revoked'
  | 'invitation_used'
  | 'invitation_expired'
  | 'wrong_account'
  | 'org_not_found'
  | 'already_member';

export type AcceptResult = { ok: true; invitation: InvitationRow } | { ok: false; reason: AcceptRefusal };

async function invitationByHash(rc: OrgsContext, codeHash: string): Promise<InvitationRow | null> {
  return rc.env.DB.prepare('SELECT * FROM org_invitations WHERE code_hash = ?').bind(codeHash).first<InvitationRow>();
}

/** D-7 outcome order, read from the invitation as it stands now. Null means the invitation may be accepted. */
async function acceptRefusal(rc: OrgsContext, invitation: InvitationRow | null, actor: { userId: string; githubId: number }): Promise<AcceptRefusal | null> {
  if (!invitation) return 'invitation_not_found';
  if (invitation.revoked_at !== null) return 'invitation_revoked';
  if (invitation.accepted_at !== null) return 'invitation_used';
  if (rc.deps.now() >= invitation.expires_at) return 'invitation_expired';
  if (invitation.invitee_github_id !== actor.githubId) return 'wrong_account';
  if (!(await getLiveOrg(rc, invitation.org_id))) return 'org_not_found';
  if (await getOrgRole(rc, invitation.org_id, actor.userId)) return 'already_member';
  return null;
}

/**
 * Accepts an invitation (D-7, NFR-3). The D-7 checks run first; then ONE batch: (1) the conditional update that
 * consumes the code, then the member insert, the optional access insert and `invitation.accepted`, each guarded
 * on (1) having stamped this caller and this instant. Success needs (1) to change exactly one row. Otherwise the
 * invitation is read again and the matching D-7 refusal returned. A member-row conflict (a concurrent accept of
 * another invitation to the same org) rolls the whole batch back and answers `already_member`.
 */
export async function acceptInvitation(rc: OrgsContext, actor: { userId: string; githubId: number }, code: string): Promise<AcceptResult> {
  const codeHash = await sha256Hex(code);
  const invitation = await invitationByHash(rc, codeHash);
  const refused = await acceptRefusal(rc, invitation, actor);
  if (refused || !invitation) return { ok: false, reason: refused ?? 'invitation_not_found' };

  const now = rc.deps.now();
  const id = invitation.invitation_id;
  const stamped = 'SELECT 1 FROM org_invitations WHERE invitation_id = ? AND accepted_by = ? AND accepted_at = ?';
  const db = rc.env.DB;
  const statements = [
    db
      .prepare(
        'UPDATE org_invitations SET accepted_at = ?, accepted_by = ? WHERE invitation_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND EXISTS (SELECT 1 FROM orgs WHERE org_id = ? AND dissolved_at IS NULL)',
      )
      .bind(now, actor.userId, id, now, invitation.org_id),
    db
      .prepare(`INSERT INTO org_members (org_id, user_id, org_role, joined_at) SELECT ?, ?, ?, ? WHERE EXISTS (${stamped})`)
      .bind(invitation.org_id, actor.userId, invitation.org_role, now, id, actor.userId, now),
  ];
  if (invitation.access_scope !== null && invitation.access_role !== null) {
    statements.push(
      db
        .prepare(`INSERT INTO org_access (org_id, user_id, scope, project_id, access_role, set_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (${stamped})`)
        .bind(invitation.org_id, actor.userId, invitation.access_scope, invitation.access_scope === 'project' ? invitation.project_id : '', invitation.access_role, now, id, actor.userId, now),
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail) SELECT ?, ?, ?, 'invitation.accepted', ?, ? WHERE EXISTS (${stamped})`)
      .bind(invitation.org_id, now, actor.userId, actor.userId, JSON.stringify(invitationDetail(invitation)), id, actor.userId, now),
  );

  let consumed = false;
  try {
    const results = await db.batch(statements);
    consumed = results[0]?.meta.changes === 1;
  } catch (error) {
    if (!/UNIQUE|PRIMARY KEY/i.test(String(error))) throw error;
    const again = await invitationByHash(rc, codeHash);
    if (again && again.accepted_at === null && again.revoked_at === null) return { ok: false, reason: 'already_member' };
    return { ok: false, reason: (await acceptRefusal(rc, again, actor)) ?? 'invitation_used' };
  }
  if (!consumed) return { ok: false, reason: (await acceptRefusal(rc, await invitationByHash(rc, codeHash), actor)) ?? 'invitation_used' };
  return { ok: true, invitation: { ...invitation, accepted_at: now, accepted_by: actor.userId } };
}

/** One member with its login and access rows; null when the account is not a member of the org. */
export async function getOrgMember(rc: OrgsContext, orgId: string, userId: string): Promise<OrgMember | null> {
  return (await listOrgMembers(rc, orgId)).find((m) => m.userId === userId) ?? null;
}

interface MemberGuard {
  orgId: string;
  userId: string;
  /** The row must not already hold this org role (a no-op change matches nothing). */
  roleNot?: OrgRole;
  /** The row must hold the `member` org role (an admin acting on someone else, D-6). */
  memberOnly?: boolean;
  /** D-6 last-owner guard: an owner row matches only while the org has another owner. */
  keepAnOwner?: boolean;
}

/**
 * The `org_members` predicate for one target row, used verbatim by a mutation and by its event so both match the
 * same state. The last-owner count is part of the predicate, never a separate read, so two owners demoting each
 * other at once cannot both succeed: D1 serializes writes, and the second statement sees the first one's result.
 */
function memberPredicate(guard: MemberGuard): { sql: string; binds: unknown[] } {
  let sql = 'org_id = ? AND user_id = ?';
  const binds: unknown[] = [guard.orgId, guard.userId];
  if (guard.roleNot) {
    sql += ' AND org_role <> ?';
    binds.push(guard.roleNot);
  }
  if (guard.memberOnly) sql += " AND org_role = 'member'";
  if (guard.keepAnOwner) {
    sql += " AND (org_role <> 'owner' OR (SELECT COUNT(*) FROM org_members o WHERE o.org_id = ? AND o.org_role = 'owner') > 1)";
    binds.push(guard.orgId);
  }
  return { sql, binds };
}

/**
 * Changes an org role (owners only, checked by the caller). One batch: `member.role_changed` (recording the old
 * role) and the update, both under the same predicate. True when the role changed.
 */
export async function changeOrgRole(rc: OrgsContext, actor: { userId: string }, orgId: string, userId: string, orgRole: OrgRole): Promise<boolean> {
  const where = memberPredicate({ orgId, userId, roleNot: orgRole, keepAnOwner: true });
  const db = rc.env.DB;
  const [, updated] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
         SELECT ?, ?, ?, 'member.role_changed', user_id, json_object('from', org_role, 'to', ?) FROM org_members WHERE ${where.sql}`,
      )
      .bind(orgId, rc.deps.now(), actor.userId, orgRole, ...where.binds),
    db.prepare(`UPDATE org_members SET org_role = ? WHERE ${where.sql}`).bind(orgRole, ...where.binds),
  ]);
  return updated?.meta.changes === 1;
}

export interface AccessChange {
  scope: AccessScope;
  /** '' for scope instance. */
  projectId: string;
  /** null removes the row. */
  role: AccessRole | null;
}

/**
 * Sets or removes one access row of a member. `memberOnly` limits the target to org role `member` (an admin
 * acting, D-6). One batch under the same predicate: the event (`access.set` with the old role, or
 * `access.removed`) and the write. An unchanged role or removing an absent row writes nothing. True when a row changed.
 */
export async function setAccess(rc: OrgsContext, actor: { userId: string }, orgId: string, userId: string, change: AccessChange, memberOnly: boolean): Promise<boolean> {
  const member = memberPredicate({ orgId, userId, memberOnly });
  const now = rc.deps.now();
  const db = rc.env.DB;
  const row = 'org_id = ? AND user_id = ? AND scope = ? AND project_id = ?';
  const rowBinds = [orgId, userId, change.scope, change.projectId];
  const detail = "json_object('scope', ?, 'projectId', NULLIF(?, ''), 'from', (SELECT access_role FROM org_access WHERE " + row + "), 'to', ?)";
  const memberExists = `EXISTS (SELECT 1 FROM org_members WHERE ${member.sql})`;
  if (change.role === null) {
    const [, removed] = await db.batch([
      db
        .prepare(
          `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
           SELECT ?, ?, ?, 'access.removed', ?, ${detail} WHERE ${memberExists} AND EXISTS (SELECT 1 FROM org_access WHERE ${row})`,
        )
        .bind(orgId, now, actor.userId, userId, change.scope, change.projectId, ...rowBinds, null, ...member.binds, ...rowBinds),
      db.prepare(`DELETE FROM org_access WHERE ${row} AND ${memberExists}`).bind(...rowBinds, ...member.binds),
    ]);
    return removed?.meta.changes === 1;
  }
  const differs = `NOT EXISTS (SELECT 1 FROM org_access WHERE ${row} AND access_role = ?)`;
  const [, written] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
         SELECT ?, ?, ?, 'access.set', ?, ${detail} WHERE ${memberExists} AND ${differs}`,
      )
      .bind(orgId, now, actor.userId, userId, change.scope, change.projectId, ...rowBinds, change.role, ...member.binds, ...rowBinds, change.role),
    db
      .prepare(
        `INSERT INTO org_access (org_id, user_id, scope, project_id, access_role, set_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${memberExists}
         ON CONFLICT (org_id, user_id, scope, project_id) DO UPDATE SET access_role = excluded.access_role, set_at = excluded.set_at
         WHERE org_access.access_role <> excluded.access_role`,
      )
      .bind(orgId, userId, change.scope, change.projectId, change.role, now, ...member.binds),
  ]);
  return written?.meta.changes === 1;
}

/**
 * Removes a member and all its access rows. `memberOnly` limits the target to org role `member` (an admin removing
 * someone else, D-6). The last owner is never removed. One batch under the same predicate: the event
 * (`member.left` when the actor is the target, else `member.removed`), the access delete, the member delete last.
 * True when the member row was deleted.
 */
export async function removeMember(rc: OrgsContext, actor: { userId: string }, orgId: string, userId: string, memberOnly: boolean): Promise<boolean> {
  const where = memberPredicate({ orgId, userId, memberOnly, keepAnOwner: true });
  const action: OrgEventAction = actor.userId === userId ? 'member.left' : 'member.removed';
  const db = rc.env.DB;
  const [, , deleted] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
         SELECT ?, ?, ?, ?, user_id, json_object('orgRole', org_role) FROM org_members WHERE ${where.sql}`,
      )
      .bind(orgId, rc.deps.now(), actor.userId, action, ...where.binds),
    db.prepare(`DELETE FROM org_access WHERE org_id = ? AND user_id = ? AND EXISTS (SELECT 1 FROM org_members WHERE ${where.sql})`).bind(orgId, userId, ...where.binds),
    db.prepare(`DELETE FROM org_members WHERE ${where.sql}`).bind(...where.binds),
  ]);
  return deleted?.meta.changes === 1;
}

export const EVENTS_DEFAULT_LIMIT = 100;
export const EVENTS_MAX_LIMIT = 200;

export interface OrgEventView {
  eventId: number;
  at: number;
  action: OrgEventAction;
  /** githubLogin is null when the account was deleted. */
  actor: { userId: string; githubLogin: string | null };
  subject: { userId: string; githubLogin: string | null } | null;
  detail: Record<string, unknown>;
}

/** The membership history, newest first. Logins are joined live, so a deleted account shows a null login. */
export async function listEvents(rc: OrgsContext, orgId: string, limit: number): Promise<OrgEventView[]> {
  const { results } = await rc.env.DB.prepare(
    `SELECT e.event_id, e.at, e.action, e.actor_id, a.github_login AS actor_login, e.subject_id, s.github_login AS subject_login, e.detail
     FROM org_events e
     LEFT JOIN users a ON a.user_id = e.actor_id AND a.deleted_at IS NULL
     LEFT JOIN users s ON s.user_id = e.subject_id AND s.deleted_at IS NULL
     WHERE e.org_id = ? ORDER BY e.event_id DESC LIMIT ?`,
  )
    .bind(orgId, limit)
    .all<{
      event_id: number;
      at: number;
      action: OrgEventAction;
      actor_id: string;
      actor_login: string | null;
      subject_id: string | null;
      subject_login: string | null;
      detail: string;
    }>();
  return results.map((r) => ({
    eventId: r.event_id,
    at: r.at,
    action: r.action,
    actor: { userId: r.actor_id, githubLogin: r.actor_login },
    subject: r.subject_id === null ? null : { userId: r.subject_id, githubLogin: r.subject_login },
    detail: parseDetail(r.detail),
  }));
}

function parseDetail(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * D-8: takes a deleted account out of every org. Idempotent, so a retried deletion is safe. One batch:
 * (1) revoke pending invitations addressed to its github_id, each with an `invitation.revoked` event;
 * (2) one `member.left` event per org it belonged to, then delete its access and member rows;
 * (3) in each of those orgs left with members but no owner, promote the earliest-joined admin, else the
 *     earliest-joined member, with an `owner.promoted` event;
 * (4) dissolve each of those orgs left with no members.
 * Steps (3) and (4) find "those orgs" through the `member.left` events step (2) wrote, so no pre-read can race.
 * Events keep the deleted account's id here; forgetDeletedAccounts (forget-accounts.ts, PAN-7698) replaces it
 * afterwards, and deletes a team that step (4) dissolved. It must not run inside this batch: steps (3) and (4)
 * match the events by that id.
 */
export async function removeAccountFromOrgs(rc: OrgsContext, userId: string, githubId: number): Promise<void> {
  const now = rc.deps.now();
  const db = rc.env.DB;
  const pendingFor = 'invitee_github_id = ? AND accepted_at IS NULL AND revoked_at IS NULL';
  const leftOrgs = "SELECT org_id FROM org_events WHERE action = 'member.left' AND subject_id = ? AND at = ?";
  const candidate =
    "SELECT m.user_id FROM org_members m WHERE m.org_id = o.org_id ORDER BY CASE m.org_role WHEN 'admin' THEN 0 ELSE 1 END, m.joined_at ASC, m.user_id ASC LIMIT 1";
  await db.batch([
    db
      .prepare(
        `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
         SELECT org_id, ?, ?, 'invitation.revoked', NULL, json_object('invitationId', invitation_id, 'reason', 'account_deleted') FROM org_invitations WHERE ${pendingFor}`,
      )
      .bind(now, userId, githubId),
    db.prepare(`UPDATE org_invitations SET revoked_at = ? WHERE ${pendingFor}`).bind(now, githubId),
    db
      .prepare(
        `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
         SELECT org_id, ?, ?, 'member.left', user_id, json_object('orgRole', org_role, 'reason', 'account_deleted') FROM org_members WHERE user_id = ?`,
      )
      .bind(now, userId, userId),
    db.prepare('DELETE FROM org_access WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM org_members WHERE user_id = ?').bind(userId),
    db
      .prepare(
        `INSERT INTO org_events (org_id, at, actor_id, action, subject_id, detail)
         SELECT o.org_id, ?, ?, 'owner.promoted', (${candidate}), json_object('reason', 'account_deleted')
         FROM orgs o
         WHERE o.dissolved_at IS NULL AND o.org_id IN (${leftOrgs})
           AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.org_id AND m.org_role = 'owner')
           AND EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.org_id)`,
      )
      .bind(now, userId, userId, now),
    db
      .prepare(
        `UPDATE org_members SET org_role = 'owner'
         WHERE EXISTS (SELECT 1 FROM org_events e WHERE e.org_id = org_members.org_id AND e.subject_id = org_members.user_id
                       AND e.action = 'owner.promoted' AND e.actor_id = ? AND e.at = ?)`,
      )
      .bind(userId, now),
    db
      .prepare(`UPDATE orgs SET dissolved_at = ? WHERE dissolved_at IS NULL AND org_id IN (${leftOrgs}) AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = orgs.org_id)`)
      .bind(now, userId, now),
  ]);
}
