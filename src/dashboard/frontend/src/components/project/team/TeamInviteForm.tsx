/**
 * Invite a teammate by GitHub login (PRD PAN-2608 "UI", D-4). On success the one-time code shows once, in a
 * read-only field with Copy, until the operator clicks Done or leaves the section: it lives only in this form's
 * state, never in the team query, so a reload never shows it again.
 */
import { useState, type FormEvent } from 'react';
import { teamSend, useTeamMutation, type AccessRole, type AccessScope, type CreatedInvitation, type OrgRole } from './useProjectTeam';

const INPUT_CLASS = 'rounded-md border border-input bg-background px-2 py-1.5 text-xs';
const PRIMARY_BUTTON_CLASS = 'rounded bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground disabled:opacity-50';

interface InviteBody {
  githubLogin: string;
  orgRole: 'admin' | 'member';
  access: { scope: AccessScope; role: AccessRole } | null;
}

export function TeamInviteForm({ projectKey, myOrgRole }: { projectKey: string; myOrgRole: OrgRole }) {
  const [login, setLogin] = useState('');
  const [orgRole, setOrgRole] = useState<'admin' | 'member'>('member');
  const [accessRole, setAccessRole] = useState<AccessRole | ''>('editor');
  const [scope, setScope] = useState<AccessScope>('project');
  const [created, setCreated] = useState<CreatedInvitation | null>(null);
  const [copied, setCopied] = useState(false);
  const invite = useTeamMutation(projectKey, (body: InviteBody) => teamSend<CreatedInvitation>(projectKey, 'POST', '/invitations', body));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const githubLogin = login.trim();
    if (githubLogin === '') return;
    setCopied(false);
    invite.mutate(
      { githubLogin, orgRole, access: accessRole === '' ? null : { scope, role: accessRole } },
      {
        onSuccess: (result) => {
          setCreated(result);
          setLogin('');
        },
      },
    );
  };

  if (created) {
    return (
      <div className="flex flex-col gap-2" data-testid="team-invite-created">
        <span className="text-[13px] text-foreground">Invitation for {created.invitee.githubLogin}</span>
        <div className="flex flex-wrap items-center gap-2">
          <input readOnly aria-label="Invitation code" className={`${INPUT_CLASS} min-w-0 flex-1 font-mono`} value={created.code} onFocus={(event) => event.target.select()} />
          <button
            type="button"
            className={PRIMARY_BUTTON_CLASS}
            onClick={() => {
              void navigator.clipboard?.writeText(created.code).then(() => setCopied(true), () => setCopied(false));
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button type="button" className="text-[11px] font-medium text-primary hover:underline" onClick={() => setCreated(null)}>
            Done
          </button>
        </div>
        <span className="text-[11px] text-muted-foreground">
          Expires {new Date(created.expiresAt).toLocaleString()}. Share it privately; it works once.
        </span>
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={submit} aria-label="Invite a teammate">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-[11px] text-muted-foreground">
          GitHub login
          <input className={INPUT_CLASS} value={login} onChange={(event) => setLogin(event.target.value)} placeholder="octo-teammate" autoComplete="off" />
        </label>
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          Team role
          <select className={INPUT_CLASS} value={orgRole} onChange={(event) => setOrgRole(event.target.value as 'admin' | 'member')}>
            <option value="member">Member</option>
            {myOrgRole === 'owner' && <option value="admin">Admin</option>}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          Access
          <select className={INPUT_CLASS} value={accessRole} onChange={(event) => setAccessRole(event.target.value as AccessRole | '')}>
            <option value="">None</option>
            <option value="viewer">Viewer</option>
            <option value="editor">Editor</option>
            <option value="owner">Owner</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          On
          <select className={INPUT_CLASS} value={scope} disabled={accessRole === ''} onChange={(event) => setScope(event.target.value as AccessScope)}>
            <option value="project">This project</option>
            <option value="instance">Every project</option>
          </select>
        </label>
        <button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={invite.isPending || login.trim() === ''}>
          Invite
        </button>
      </div>
      {invite.error && (
        <span role="alert" className="text-[11px] text-destructive">
          {invite.error.message}
        </span>
      )}
    </form>
  );
}
