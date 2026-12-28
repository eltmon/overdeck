/**
 * A project's Team section (PRD PAN-2608 "UI", FR-2, FR-3, FR-6). It renders one of the server's view states:
 *
 * - loading: "Loading team…";
 * - local: the project is on this machine only, with Share with a team, Join with an invitation, and Link to a
 *   team you belong to (its choices load only when that button is clicked). All three need a signed-in machine;
 * - unavailable: one sentence per reason; the project keeps working locally;
 * - denied: the account is no longer a member, with Unlink this project;
 * - shared: members, the Shared queue panel (PAN-6520; the issue the dialog was opened from first), the Team inbox
 *   (PAN-6521: notes that mention the host or concern tasks it follows, pins and presence), and for owners and admins
 *   the invite form, pending invitations, history, the Dashboard access panel and the Access log (PAN-630).
 *
 * Membership is read live from the account service on each load; nothing is cached across loads (FR-4).
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { settingsPathText } from '@overdeck/contracts';
import { DashboardAccessPanel } from './DashboardAccessPanel';
import { TeamInboxPanel } from '../../team-social/TeamInboxPanel';
import { SharedQueuePanel } from './SharedQueuePanel';
import { SettingsPathText } from '../../settings-path/SettingsPathText';
import { TeamAuditList } from './TeamAuditList';
import { TeamHistoryList } from './TeamHistoryList';
import { TeamInviteForm } from './TeamInviteForm';
import { TeamMemberTable } from './TeamMemberTable';
import { teamGet, teamSend, useProjectTeam, useTeamMutation, type PendingInvitation, type ProjectTeamView, type TeamChoices, type UnavailableReason } from './useProjectTeam';

const INPUT_CLASS = 'min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1.5 text-xs';
const PRIMARY_BUTTON_CLASS = 'rounded bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground disabled:opacity-50';
const LINK_BUTTON_CLASS = 'self-start text-[11px] font-medium text-primary hover:underline disabled:opacity-50';
const MUTED = 'text-[11px] text-muted-foreground';
const SIGN_IN_FIRST = `Sign in to overdeck.ai in ${settingsPathText('anywhere')} first.`;

const UNAVAILABLE_TEXT: Record<UnavailableReason, string> = {
  'signed-out': `This project is linked to a team, but this machine is signed out of overdeck.ai. Sign in in ${settingsPathText('anywhere')} to see the team. Your project still works locally.`,
  unsupported: 'overdeck.ai does not offer teams yet. Your project still works locally.',
  unreachable: 'overdeck.ai cannot be reached right now, so the team cannot be shown. Your project still works locally.',
  'account-refused': `overdeck.ai refused this machine’s sign-in. Sign in again in ${settingsPathText('anywhere')}. Your project still works locally.`,
};

function ErrorText({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <span role="alert" className="text-[11px] text-destructive">
      <SettingsPathText text={error.message} />
    </span>
  );
}

function UnlinkButton({ projectKey, label }: { projectKey: string; label: string }) {
  const unlink = useTeamMutation(projectKey, () => teamSend(projectKey, 'DELETE', '/link'));
  return (
    <div className="flex flex-col gap-1">
      <button type="button" className={LINK_BUTTON_CLASS} disabled={unlink.isPending} onClick={() => unlink.mutate(undefined)}>
        {label}
      </button>
      <span className={MUTED}>Unlinking keeps every local file and conversation; only the team link is removed.</span>
      <ErrorText error={unlink.error} />
    </div>
  );
}

function OneFieldForm(props: { label: string; placeholder: string; submit: string; disabled: boolean; onSubmit: (value: string) => void; pending: boolean; error: Error | null }) {
  const [value, setValue] = useState('');
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (value.trim() !== '') props.onSubmit(value.trim());
  };
  return (
    <form className="flex flex-col gap-1" onSubmit={onSubmit} aria-label={props.submit}>
      <label className={MUTED} htmlFor={`${props.submit}-input`}>
        {props.label}
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id={`${props.submit}-input`}
          className={INPUT_CLASS}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={props.placeholder}
          disabled={props.disabled}
          autoComplete="off"
        />
        <button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={props.disabled || props.pending || value.trim() === ''}>
          {props.submit}
        </button>
      </div>
      <ErrorText error={props.error} />
    </form>
  );
}

function LinkChoices({ projectKey }: { projectKey: string }) {
  const choices = useQuery({ queryKey: ['project-team-choices', projectKey], queryFn: () => teamGet<TeamChoices>(projectKey, '/choices'), retry: false });
  const link = useTeamMutation(projectKey, (body: { orgId: string; projectId?: string; newProjectName?: string }) => teamSend(projectKey, 'POST', '/link', body));
  if (choices.isPending) return <span className={MUTED}>Loading your teams…</span>;
  if (choices.error) return <ErrorText error={choices.error} />;
  if (choices.data.orgs.length === 0) return <span className={MUTED}>You are not a member of any team yet.</span>;
  return (
    <ul className="flex flex-col gap-2" aria-label="Your teams">
      {choices.data.orgs.map((org) => (
        <li key={org.orgId} className="flex flex-col gap-1">
          <span className="text-[13px] text-foreground">{org.name}</span>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {org.projects.map((project) => (
              <button key={project.projectId} type="button" className={LINK_BUTTON_CLASS} disabled={link.isPending} onClick={() => link.mutate({ orgId: org.orgId, projectId: project.projectId })}>
                Link to {project.name}
              </button>
            ))}
            {(org.orgRole === 'owner' || org.orgRole === 'admin') && (
              <button type="button" className={LINK_BUTTON_CLASS} disabled={link.isPending} onClick={() => link.mutate({ orgId: org.orgId, newProjectName: projectKey })}>
                Add this project to {org.name}
              </button>
            )}
          </div>
        </li>
      ))}
      <ErrorText error={link.error} />
    </ul>
  );
}

function LocalState({ projectKey, signedIn }: { projectKey: string; signedIn: boolean }) {
  const [showChoices, setShowChoices] = useState(false);
  const share = useTeamMutation(projectKey, (teamName: string) => teamSend(projectKey, 'POST', '/share', { teamName }));
  const join = useTeamMutation(projectKey, (code: string) => teamSend(projectKey, 'POST', '/join', { code }));
  return (
    <div className="flex flex-col gap-3">
      <span className="text-[13px] text-foreground">This project is local to this machine.</span>
      {!signedIn && <span className={MUTED}><SettingsPathText text={SIGN_IN_FIRST} /></span>}
      <OneFieldForm label="Team name" placeholder="Platform team" submit="Share with a team" disabled={!signedIn} pending={share.isPending} error={share.error} onSubmit={(name) => share.mutate(name)} />
      <OneFieldForm label="Invitation code" placeholder="odi_…" submit="Join with an invitation" disabled={!signedIn} pending={join.isPending} error={join.error} onSubmit={(code) => join.mutate(code)} />
      {showChoices ? (
        <LinkChoices projectKey={projectKey} />
      ) : (
        <button type="button" className={LINK_BUTTON_CLASS} disabled={!signedIn} onClick={() => setShowChoices(true)}>
          Link to a team you belong to
        </button>
      )}
    </div>
  );
}

function PendingInvitations({ projectKey, invitations }: { projectKey: string; invitations: PendingInvitation[] }) {
  const revoke = useTeamMutation(projectKey, (invitationId: string) => teamSend(projectKey, 'DELETE', `/invitations/${encodeURIComponent(invitationId)}`));
  if (invitations.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className={MUTED}>Pending invitations</span>
      <ul className="flex flex-col gap-1" aria-label="Pending invitations">
        {invitations.map((invitation) => (
          <li key={invitation.invitationId} className="flex flex-wrap items-baseline gap-x-3">
            <span className="text-[13px] text-foreground">{invitation.invitee.githubLogin ?? `GitHub account ${invitation.invitee.githubId}`}</span>
            <span className={MUTED}>Expires {new Date(invitation.expiresAt).toLocaleDateString()}</span>
            <button type="button" className={LINK_BUTTON_CLASS} disabled={revoke.isPending} onClick={() => revoke.mutate(invitation.invitationId)}>
              Revoke
            </button>
          </li>
        ))}
      </ul>
      <ErrorText error={revoke.error} />
    </div>
  );
}

function SharedState({ projectKey, issueId, view }: { projectKey: string; issueId: string | null; view: Extract<ProjectTeamView, { state: 'shared' }> }) {
  const access = view.me.access ? `${view.me.access} access` : 'no project access';
  return (
    <div className="flex flex-col gap-3">
      <span className="text-[13px] text-foreground">
        Shared with {view.org.name} as {view.project.name}. You are {view.me.orgRole === 'member' ? 'a member' : `an ${view.me.orgRole}`} with {access}.
      </span>
      <TeamMemberTable projectKey={projectKey} projectId={view.project.projectId} members={view.members} me={view.me} canManage={view.canManage} />
      <SharedQueuePanel projectKey={projectKey} issueId={issueId} />
      {/* PAN-6521: this project's Team inbox (notes that mention or concern the host operator) and presence. */}
      <TeamInboxPanel projectKey={projectKey} audience="operator" />
      {view.canManage && (
        <>
          <TeamInviteForm projectKey={projectKey} myOrgRole={view.me.orgRole} />
          <PendingInvitations projectKey={projectKey} invitations={view.invitations ?? []} />
          <TeamHistoryList projectKey={projectKey} />
          <DashboardAccessPanel projectKey={projectKey} view={view} />
          <TeamAuditList projectKey={projectKey} />
        </>
      )}
      <UnlinkButton projectKey={projectKey} label="Unlink this project" />
    </div>
  );
}

function Body({ projectKey, issueId }: { projectKey: string; issueId: string | null }) {
  const team = useProjectTeam(projectKey);
  if (team.isPending) return <span className={MUTED}>Loading team…</span>;
  if (team.error) {
    return (
      <div className="flex flex-col gap-1">
        <ErrorText error={team.error} />
        <button type="button" className={LINK_BUTTON_CLASS} onClick={() => void team.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  const view = team.data;
  switch (view.state) {
    case 'local':
      return <LocalState projectKey={projectKey} signedIn={view.signedIn} />;
    case 'unavailable':
      return <span className="text-[13px] text-foreground"><SettingsPathText text={UNAVAILABLE_TEXT[view.reason]} /></span>;
    case 'denied':
      return (
        <div className="flex flex-col gap-2">
          <span className="text-[13px] text-foreground">You are no longer a member of this team.</span>
          <UnlinkButton projectKey={projectKey} label="Unlink this project" />
        </div>
      );
    case 'shared':
      return <SharedState projectKey={projectKey} issueId={issueId} view={view} />;
  }
}

export function ProjectTeamSection({ projectKey, issueId = null }: { projectKey: string; issueId?: string | null }) {
  return (
    <section id="project-team" aria-labelledby="project-team-heading" className="flex flex-col gap-2 border-b border-border pb-3">
      <h3 id="project-team-heading" style={{ fontSize: 11, fontWeight: 650, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--muted-foreground)' }}>
        Team
      </h3>
      <Body projectKey={projectKey} issueId={issueId} />
    </section>
  );
}
