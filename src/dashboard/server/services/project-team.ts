/**
 * A project's Team section (PRD PAN-2608 "Service", FR-2, FR-4, FR-6, NFR-1).
 *
 * Composes three doors: `account.json` (this machine's overdeck.ai account), `team-links.json` (which local
 * projects opted in, D-2) and the organization client (A1–A12). The account service is the only source of truth
 * for membership: nothing here is cached, so a revoke shows on the next view (FR-4).
 *
 * A project with no link is local: `view` answers `local` and calls nothing remote, so a disabled or signed-out
 * machine behaves exactly as before (NFR-1). Every failure is a named result, never a throw: `unavailable`
 * (signed out, an older service, unreachable, or the account refused) or `denied` (no longer a member).
 * `unlink` only removes the local link: it never deletes local data and never calls the service.
 *
 * Mutations answer `TeamActionResult` with the HTTP status the route sends. A device-token refusal (401) becomes
 * 409 `account-refused`, never a 401, because a dashboard 401 means the browser's own session ended.
 */
import { getMe, type MeResult } from '../../../lib/account/client.js';
import { readAccount, type AccountRecord } from '../../../lib/account/store.js';
import * as teamsClient from '../../../lib/account/teams-client.js';
import type { AccessRole, AccessScope, OrgMember, OrgRole, PendingInvitation, TeamsFailure, TeamsResult } from '../../../lib/account/teams-client.js';
import { readTeamLinks, removeTeamLink, setTeamLink, type TeamLink } from '../../../lib/teams/team-links.js';
import { effectiveAccessRole } from './team-membership.js';

export type { AccessRole, AccessScope, OrgMember, OrgRole, PendingInvitation };

export type ProjectTeamView =
  | { state: 'local'; signedIn: boolean }
  | { state: 'unavailable'; reason: 'signed-out' | 'unsupported' | 'unreachable' | 'account-refused' }
  | { state: 'denied'; reason: 'not_a_member' | 'org_not_found' | 'project_not_found' }
  | {
      state: 'shared';
      org: { orgId: string; name: string };
      project: { projectId: string; name: string };
      me: { userId: string; orgRole: OrgRole; access: AccessRole | null };
      members: OrgMember[];
      /** Pending invitations; null unless the viewer is an owner or admin. */
      invitations: PendingInvitation[] | null;
      canManage: boolean;
    };

export type TeamActionResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string; field?: string };

export interface TeamChoices {
  orgs: Array<{ orgId: string; name: string; orgRole: OrgRole; projects: Array<{ projectId: string; name: string }> }>;
}

export type LinkTarget = { orgId: string; projectId: string } | { orgId: string; newProjectName: string };

export interface MemberUpdate {
  orgRole?: OrgRole;
  access?: { scope: AccessScope; role: AccessRole | null };
}

export interface InviteInput {
  githubLogin: string;
  orgRole: 'admin' | 'member';
  access: { scope: AccessScope; role: AccessRole } | null;
}

type Client = Pick<
  typeof teamsClient,
  | 'createOrg'
  | 'listOrgs'
  | 'getOrg'
  | 'registerProject'
  | 'getMembership'
  | 'createInvitation'
  | 'revokeInvitation'
  | 'acceptInvitation'
  | 'changeOrgRole'
  | 'setAccess'
  | 'removeMember'
  | 'listEvents'
>;

export interface ProjectTeamDeps {
  readAccount(): Promise<AccountRecord | null>;
  getMe(baseUrl: string, token: string): Promise<MeResult>;
  readTeamLinks(): Promise<Record<string, TeamLink>>;
  setTeamLink(projectKey: string, link: TeamLink): Promise<void>;
  removeTeamLink(projectKey: string): Promise<boolean>;
  client: Client;
  now(): number;
}

const DENIED = new Set(['not_a_member', 'org_not_found', 'project_not_found']);

function unavailableReason(failure: TeamsFailure): 'unsupported' | 'unreachable' | 'account-refused' {
  if (failure.kind === 'unsupported') return 'unsupported';
  if (failure.kind === 'unreachable') return 'unreachable';
  return 'account-refused';
}

/** A failed client call as the route's HTTP answer. */
function actionFailure(failure: TeamsFailure): { ok: false; status: number; error: string; field?: string } {
  switch (failure.kind) {
    case 'unauthorized':
      return { ok: false, status: 409, error: 'account-refused' };
    case 'unsupported':
      return { ok: false, status: 501, error: 'unsupported' };
    case 'unreachable':
      return { ok: false, status: 502, error: 'unreachable' };
    case 'refused':
      return { ok: false, status: failure.status, error: failure.error, ...(failure.field ? { field: failure.field } : {}) };
  }
}

const SIGNED_OUT = { ok: false, status: 409, error: 'signed-out' } as const;
const ALREADY_LINKED = { ok: false, status: 409, error: 'already-linked' } as const;
const NOT_LINKED = { ok: false, status: 409, error: 'not-linked' } as const;

export class ProjectTeamService {
  constructor(private readonly deps: ProjectTeamDeps) {}

  private async account(): Promise<AccountRecord | null> {
    try {
      return await this.deps.readAccount();
    } catch {
      // An unreadable account.json is shown as signed out; Settings → Anywhere names the file.
      return null;
    }
  }

  private async linkOf(projectKey: string): Promise<TeamLink | null> {
    return (await this.deps.readTeamLinks())[projectKey] ?? null;
  }

  private newLink(orgId: string, projectId: string): TeamLink {
    return { orgId, projectId, linkedAt: new Date(this.deps.now()).toISOString() };
  }

  async view(projectKey: string): Promise<ProjectTeamView> {
    const link = await this.linkOf(projectKey);
    const account = await this.account();
    if (!link) return { state: 'local', signedIn: account !== null };
    if (!account) return { state: 'unavailable', reason: 'signed-out' };
    const { baseUrl, accessToken } = account;
    const [membership, detail, me] = await Promise.all([
      this.deps.client.getMembership(baseUrl, accessToken, link.orgId, link.projectId),
      this.deps.client.getOrg(baseUrl, accessToken, link.orgId),
      this.deps.getMe(baseUrl, accessToken),
    ]);
    for (const result of [membership, detail]) {
      if (result.ok) continue;
      if (result.kind === 'refused' && DENIED.has(result.error)) return { state: 'denied', reason: result.error as 'not_a_member' };
      return { state: 'unavailable', reason: unavailableReason(result) };
    }
    if (!membership.ok || !detail.ok) return { state: 'unavailable', reason: 'unreachable' };
    if (!me.ok) return { state: 'unavailable', reason: me.kind === 'unauthorized' ? 'account-refused' : 'unreachable' };
    const project = detail.value.projects.find((p) => p.projectId === link.projectId);
    if (!project) return { state: 'denied', reason: 'project_not_found' };
    const { orgRole, access } = membership.value;
    return {
      state: 'shared',
      org: { orgId: detail.value.org.orgId, name: detail.value.org.name },
      project: { projectId: project.projectId, name: project.name },
      me: { userId: me.me.userId, orgRole, access },
      members: detail.value.members,
      invitations: detail.value.invitations ?? null,
      canManage: orgRole === 'owner' || orgRole === 'admin',
    };
  }

  /** A1, then the local link. Refuses a project that is already linked without calling the service. */
  async share(projectKey: string, input: { teamName: string; projectName: string }): Promise<TeamActionResult<{ orgId: string; projectId: string }>> {
    if (await this.linkOf(projectKey)) return ALREADY_LINKED;
    const account = await this.account();
    if (!account) return SIGNED_OUT;
    const created = await this.deps.client.createOrg(account.baseUrl, account.accessToken, { name: input.teamName, project: { name: input.projectName } });
    if (!created.ok) return actionFailure(created);
    const { org, project } = created.value;
    await this.deps.setTeamLink(projectKey, this.newLink(org.orgId, project.projectId));
    return { ok: true, value: { orgId: org.orgId, projectId: project.projectId } };
  }

  /** A8, then the local link to the invitation's org project. */
  async join(projectKey: string, code: string): Promise<TeamActionResult<{ orgId: string; projectId: string }>> {
    if (await this.linkOf(projectKey)) return ALREADY_LINKED;
    const account = await this.account();
    if (!account) return SIGNED_OUT;
    const joined = await this.deps.client.acceptInvitation(account.baseUrl, account.accessToken, code);
    if (!joined.ok) return actionFailure(joined);
    const { org, project } = joined.value;
    await this.deps.setTeamLink(projectKey, this.newLink(org.orgId, project.projectId));
    return { ok: true, value: { orgId: org.orgId, projectId: project.projectId } };
  }

  /** A2 + A3: the caller's teams and their projects, for "Link to a team you belong to" (D-5). */
  async choices(): Promise<TeamActionResult<TeamChoices>> {
    const account = await this.account();
    if (!account) return SIGNED_OUT;
    const listed = await this.deps.client.listOrgs(account.baseUrl, account.accessToken);
    if (!listed.ok) return actionFailure(listed);
    const orgs: TeamChoices['orgs'] = [];
    for (const org of listed.value.orgs) {
      const detail = await this.deps.client.getOrg(account.baseUrl, account.accessToken, org.orgId);
      if (!detail.ok) return actionFailure(detail);
      orgs.push({ ...org, projects: detail.value.projects.map((p) => ({ projectId: p.projectId, name: p.name })) });
    }
    return { ok: true, value: { orgs } };
  }

  /** Optional A4 (a new org project), then A5; the link is written only when A5 answers a membership (D-5). */
  async link(projectKey: string, target: LinkTarget): Promise<TeamActionResult<{ orgId: string; projectId: string }>> {
    if (await this.linkOf(projectKey)) return ALREADY_LINKED;
    const account = await this.account();
    if (!account) return SIGNED_OUT;
    let projectId: string;
    if ('newProjectName' in target) {
      const registered = await this.deps.client.registerProject(account.baseUrl, account.accessToken, target.orgId, { name: target.newProjectName });
      if (!registered.ok) return actionFailure(registered);
      projectId = registered.value.project.projectId;
    } else {
      projectId = target.projectId;
    }
    const membership = await this.deps.client.getMembership(account.baseUrl, account.accessToken, target.orgId, projectId);
    if (!membership.ok) return actionFailure(membership);
    await this.deps.setTeamLink(projectKey, this.newLink(target.orgId, projectId));
    return { ok: true, value: { orgId: target.orgId, projectId } };
  }

  /** Removes only the local link; the project keeps working locally. Never calls the service. */
  async unlink(projectKey: string): Promise<TeamActionResult<{ removed: boolean }>> {
    return { ok: true, value: { removed: await this.deps.removeTeamLink(projectKey) } };
  }

  /** Resolves the link and the account for a call that acts on the linked org. */
  private async linked(projectKey: string): Promise<{ ok: true; link: TeamLink; account: AccountRecord } | { ok: false; status: number; error: string }> {
    const link = await this.linkOf(projectKey);
    if (!link) return NOT_LINKED;
    const account = await this.account();
    if (!account) return SIGNED_OUT;
    return { ok: true, link, account };
  }

  private async withLinked<T>(projectKey: string, run: (ctx: { link: TeamLink; baseUrl: string; token: string }) => Promise<TeamsResult<T>>): Promise<TeamActionResult<T>> {
    const ctx = await this.linked(projectKey);
    if (!ctx.ok) return ctx;
    const result = await run({ link: ctx.link, baseUrl: ctx.account.baseUrl, token: ctx.account.accessToken });
    return result.ok ? result : actionFailure(result);
  }

  /** A6 for the linked org project. The answer carries the one-time code. */
  invite(projectKey: string, input: InviteInput) {
    return this.withLinked(projectKey, ({ link, baseUrl, token }) =>
      this.deps.client.createInvitation(baseUrl, token, link.orgId, { githubLogin: input.githubLogin, projectId: link.projectId, orgRole: input.orgRole, access: input.access }),
    );
  }

  /** A7. */
  revokeInvitation(projectKey: string, invitationId: string) {
    return this.withLinked(projectKey, ({ link, baseUrl, token }) => this.deps.client.revokeInvitation(baseUrl, token, link.orgId, invitationId));
  }

  /** A9 and/or A10; a project-scoped access row applies to the linked org project. */
  updateMember(projectKey: string, userId: string, update: MemberUpdate): Promise<TeamActionResult<{ member: OrgMember }>> {
    return this.withLinked(projectKey, async ({ link, baseUrl, token }) => {
      let result: TeamsResult<{ member: OrgMember }> = { ok: false, kind: 'refused', status: 400, error: 'invalid_request', field: 'body' };
      if (update.orgRole) {
        result = await this.deps.client.changeOrgRole(baseUrl, token, link.orgId, userId, update.orgRole);
        if (!result.ok) return result;
      }
      if (update.access) {
        const { scope, role } = update.access;
        result = await this.deps.client.setAccess(baseUrl, token, link.orgId, userId, { scope, role, ...(scope === 'project' ? { projectId: link.projectId } : {}) });
      }
      return result;
    });
  }

  /** A11; removing yourself is leaving. */
  removeMember(projectKey: string, userId: string) {
    return this.withLinked(projectKey, ({ link, baseUrl, token }) => this.deps.client.removeMember(baseUrl, token, link.orgId, userId));
  }

  /** The org the project is linked to, or null when it is local (PAN-630: Team mutations invalidate that org's snapshot). */
  async linkedOrgId(projectKey: string): Promise<string | null> {
    return (await this.linkOf(projectKey))?.orgId ?? null;
  }

  /**
   * A3, read live: one org member's effective access to the linked project (PAN-630 D-15). Answers 404
   * `member_not_found` when the account is not a member of the org; `role` is null when it has no access.
   */
  async memberAccess(projectKey: string, userId: string): Promise<TeamActionResult<{ orgId: string; userId: string; login: string | null; role: AccessRole | null }>> {
    const ctx = await this.linked(projectKey);
    if (!ctx.ok) return ctx;
    const detail = await this.deps.client.getOrg(ctx.account.baseUrl, ctx.account.accessToken, ctx.link.orgId);
    if (!detail.ok) return actionFailure(detail);
    const member = detail.value.members.find((m) => m.userId === userId);
    if (!member) return { ok: false, status: 404, error: 'member_not_found' };
    return { ok: true, value: { orgId: ctx.link.orgId, userId, login: member.githubLogin, role: effectiveAccessRole(member.access, ctx.link.projectId) } };
  }

  /** A12, newest first. */
  history(projectKey: string, limit: number | null = null) {
    return this.withLinked(projectKey, ({ link, baseUrl, token }) => this.deps.client.listEvents(baseUrl, token, link.orgId, limit));
  }
}

export function defaultProjectTeamDeps(): ProjectTeamDeps {
  return {
    readAccount,
    getMe: (baseUrl, token) => getMe(baseUrl, token),
    readTeamLinks,
    setTeamLink,
    removeTeamLink,
    client: teamsClient,
    now: () => Date.now(),
  };
}

let singleton: ProjectTeamService | null = null;

export function projectTeamService(): ProjectTeamService {
  singleton ??= new ProjectTeamService(defaultProjectTeamDeps());
  return singleton;
}
