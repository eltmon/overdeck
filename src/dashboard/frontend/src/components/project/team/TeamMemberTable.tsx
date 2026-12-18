/**
 * The Team section's member list (PRD PAN-2608 "UI"). One row per member: login, team role and access. A viewer
 * who may manage the team (owner or admin) gets a team-role select, two access selects (this project, every
 * project) and Remove, each a real control reachable by Tab. Every viewer can leave. Removal asks once more in
 * the row itself (no browser dialog). The account service enforces the role rules (D-6); a refusal shows here.
 */
import { useState } from 'react';
import {
  describeTeamError,
  teamSend,
  useTeamMutation,
  type AccessRole,
  type AccessScope,
  type OrgRole,
  type TeamMember,
} from './useProjectTeam';

const ORG_ROLE_LABEL: Record<OrgRole, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const ACCESS_LABEL: Record<AccessRole, string> = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' };
const SELECT_CLASS = 'rounded-md border border-input bg-background px-2 py-1 text-xs disabled:opacity-50';
const LINK_BUTTON_CLASS = 'text-[11px] font-medium text-primary hover:underline disabled:opacity-50';

interface Props {
  projectKey: string;
  projectId: string;
  members: TeamMember[];
  me: { userId: string; orgRole: OrgRole };
  canManage: boolean;
}

function accessOf(member: TeamMember, scope: AccessScope, projectId: string): AccessRole | null {
  return member.access.find((a) => a.scope === scope && (scope === 'instance' || a.projectId === projectId))?.role ?? null;
}

function accessText(member: TeamMember, projectId: string): string {
  const here = accessOf(member, 'project', projectId);
  const everywhere = accessOf(member, 'instance', projectId);
  const parts = [here && `${ACCESS_LABEL[here]} on this project`, everywhere && `${ACCESS_LABEL[everywhere]} on every project`].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'No project access';
}

function MemberRow({ projectKey, projectId, member, me, canManage }: Omit<Props, 'members'> & { member: TeamMember }) {
  const [confirming, setConfirming] = useState(false);
  const update = useTeamMutation(projectKey, (body: { orgRole?: OrgRole; access?: { scope: AccessScope; role: AccessRole | null } }) =>
    teamSend(projectKey, 'PATCH', `/members/${encodeURIComponent(member.userId)}`, body),
  );
  const remove = useTeamMutation(projectKey, () => teamSend(projectKey, 'DELETE', `/members/${encodeURIComponent(member.userId)}`));
  const isMe = member.userId === me.userId;
  const login = member.githubLogin ?? 'Deleted account';
  const busy = update.isPending || remove.isPending;
  // D-6: only an owner changes team roles; an admin manages access only for members.
  const mayChangeRole = me.orgRole === 'owner';
  const mayChangeAccess = me.orgRole === 'owner' || member.orgRole === 'member';
  const error = update.error ?? remove.error;

  const accessSelect = (scope: AccessScope, label: string) => (
    <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
      {label}
      <select
        className={SELECT_CLASS}
        aria-label={`${label} access for ${login}`}
        value={accessOf(member, scope, projectId) ?? ''}
        disabled={busy || !mayChangeAccess}
        onChange={(event) => update.mutate({ access: { scope, role: (event.target.value || null) as AccessRole | null } })}
      >
        <option value="">None</option>
        <option value="viewer">Viewer</option>
        <option value="editor">Editor</option>
        <option value="owner">Owner</option>
      </select>
    </label>
  );

  return (
    <li className="flex flex-col gap-1.5 border-t border-border py-2 first:border-t-0" data-testid="team-member-row">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-[13px] text-foreground">
          {login}
          {isMe && <span className="text-muted-foreground"> (you)</span>}
        </span>
        <span className="text-[11px] text-muted-foreground">{ORG_ROLE_LABEL[member.orgRole]}</span>
        <span className="text-[11px] text-muted-foreground">{accessText(member, projectId)}</span>
      </div>
      {(canManage || isMe) && (
        <div className="flex flex-wrap items-center gap-3">
          {canManage && (
            <>
              <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
                Team role
                <select
                  className={SELECT_CLASS}
                  aria-label={`Team role for ${login}`}
                  value={member.orgRole}
                  disabled={busy || !mayChangeRole}
                  onChange={(event) => update.mutate({ orgRole: event.target.value as OrgRole })}
                >
                  <option value="owner">Owner</option>
                  <option value="admin">Admin</option>
                  <option value="member">Member</option>
                </select>
              </label>
              {accessSelect('project', 'This project')}
              {accessSelect('instance', 'Every project')}
            </>
          )}
          {(isMe || (canManage && (me.orgRole === 'owner' || member.orgRole === 'member'))) &&
            (confirming ? (
              <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
                {isMe ? 'Leave this team?' : `Remove ${login}?`}
                <button type="button" className={LINK_BUTTON_CLASS} disabled={busy} onClick={() => remove.mutate(undefined)}>
                  {isMe ? 'Leave' : 'Remove'}
                </button>
                <button type="button" className={LINK_BUTTON_CLASS} onClick={() => setConfirming(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button type="button" className={LINK_BUTTON_CLASS} disabled={busy} onClick={() => setConfirming(true)}>
                {isMe ? 'Leave team' : 'Remove'}
              </button>
            ))}
        </div>
      )}
      {error && (
        <span role="alert" className="text-[11px] text-destructive">
          {error instanceof Error ? error.message : describeTeamError(String(error), 0)}
        </span>
      )}
    </li>
  );
}

export function TeamMemberTable(props: Props) {
  return (
    <ul aria-label="Team members" className="flex flex-col">
      {props.members.map((member) => (
        <MemberRow key={member.userId} projectKey={props.projectKey} projectId={props.projectId} member={member} me={props.me} canManage={props.canManage} />
      ))}
    </ul>
  );
}
