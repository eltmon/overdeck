/**
 * Data for a project's Team section (PRD PAN-2608 "UI"). The view is read live from
 * `GET /api/projects/:projectKey/team` under the key `['project-team', projectKey]`; the server caches nothing,
 * so a revoke shows on the next read (FR-4). Mutations send the dashboard mutation headers and invalidate the
 * view. An invitation code is never put in the query cache: only the invite mutation's own result holds it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { settingsPathText } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

export type OrgRole = 'owner' | 'admin' | 'member';
export type AccessRole = 'owner' | 'editor' | 'viewer';
export type AccessScope = 'instance' | 'project';

export interface TeamMember {
  userId: string;
  githubLogin: string | null;
  orgRole: OrgRole;
  joinedAt: number;
  access: Array<{ scope: AccessScope; projectId: string | null; role: AccessRole }>;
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

export type UnavailableReason = 'signed-out' | 'unsupported' | 'unreachable' | 'account-refused';
export type DeniedReason = 'not_a_member' | 'org_not_found' | 'project_not_found';

export type ProjectTeamView =
  | { state: 'local'; signedIn: boolean }
  | { state: 'unavailable'; reason: UnavailableReason }
  | { state: 'denied'; reason: DeniedReason }
  | {
      state: 'shared';
      org: { orgId: string; name: string };
      project: { projectId: string; name: string };
      me: { userId: string; orgRole: OrgRole; access: AccessRole | null };
      members: TeamMember[];
      invitations: PendingInvitation[] | null;
      canManage: boolean;
    };

export interface TeamChoices {
  orgs: Array<{ orgId: string; name: string; orgRole: OrgRole; projects: Array<{ projectId: string; name: string }> }>;
}

export interface CreatedInvitation {
  invitationId: string;
  code: string;
  expiresAt: number;
  invitee: { githubId: number; githubLogin: string };
}

export interface TeamEvent {
  eventId: number;
  at: number;
  action: string;
  actor: { userId: string; githubLogin: string | null };
  subject: { userId: string; githubLogin: string | null } | null;
  detail: Record<string, unknown>;
}

/** A refused request; `code` is the server's error code, `message` a sentence for the operator. */
export class TeamRequestError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(describeTeamError(code, status));
  }
}

const ERROR_TEXT: Record<string, string> = {
  'signed-out': `Sign in to overdeck.ai in ${settingsPathText('anywhere')} first.`,
  'account-refused': `overdeck.ai refused this machine’s sign-in. Sign in again in ${settingsPathText('anywhere')}.`,
  unsupported: 'overdeck.ai does not offer teams yet.',
  unreachable: 'overdeck.ai cannot be reached right now. Try again later.',
  'already-linked': 'This project is already linked to a team.',
  'not-linked': 'This project is not linked to a team.',
  'operator-session-required': 'Only the operator’s own browser session can change teams.',
  unknown_account: 'No overdeck.ai account uses that GitHub login. Ask them to sign in to overdeck.ai once.',
  ambiguous_login: 'Two overdeck.ai accounts used that login. Ask them to sign in again so their login refreshes.',
  already_member: 'That account is already a member of this team.',
  invitation_not_found: 'That invitation code is not valid.',
  invitation_revoked: 'That invitation was revoked.',
  invitation_used: 'That invitation was already used.',
  invitation_expired: 'That invitation expired. Ask for a new one.',
  wrong_account: 'That invitation is for a different GitHub account.',
  last_owner: 'A team needs at least one owner. Make someone else an owner first.',
  forbidden: 'Your team role does not allow this.',
  not_a_member: 'You are no longer a member of this team.',
  member_not_found: 'That person is no longer a member.',
  org_not_found: 'This team no longer exists.',
  rate_limited: 'Too many team changes in the last 24 hours. Try again later.',
  project_not_found: 'That project is not in this team.',
  // PAN-630 dashboard access.
  'no-access': 'That person has no access to this project. Give them project access first.',
  'audit-unavailable': 'The access log cannot be written right now, so nothing was changed. Try again.',
};

export function describeTeamError(code: string, status: number): string {
  return ERROR_TEXT[code] ?? `The request failed (${code || `HTTP ${status}`}).`;
}

function teamPath(projectKey: string, suffix = ''): string {
  return `/api/projects/${encodeURIComponent(projectKey)}/team${suffix}`;
}

async function readTeam<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new TeamRequestError(body.error ?? '', res.status);
  return body as T;
}

export async function teamGet<T>(projectKey: string, suffix = ''): Promise<T> {
  return readTeam<T>(await fetch(teamPath(projectKey, suffix)));
}

export async function teamSend<T>(projectKey: string, method: 'POST' | 'PATCH' | 'DELETE', suffix: string, body?: unknown): Promise<T> {
  const res = await fetch(teamPath(projectKey, suffix), {
    method,
    headers: await dashboardMutationJsonHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return readTeam<T>(res);
}

export function projectTeamQueryKey(projectKey: string) {
  return ['project-team', projectKey] as const;
}

export function useProjectTeam(projectKey: string) {
  return useQuery({
    queryKey: projectTeamQueryKey(projectKey),
    queryFn: () => teamGet<ProjectTeamView>(projectKey),
    enabled: projectKey !== '',
    retry: false,
  });
}

/** A team mutation that refreshes the view when it succeeds. */
export function useTeamMutation<TVars, TResult = unknown>(projectKey: string, send: (vars: TVars) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectTeamQueryKey(projectKey) }),
  });
}
