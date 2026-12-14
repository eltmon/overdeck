/**
 * A shared project's Dashboard access panel (PAN-630 FR-2, FR-4, D-14, D-24). Shown to owners and admins only.
 *
 * One row per teammate in the team view: login, effective access to this project, the work their agents run
 * (with its owner), each live member credential with Revoke, and Give dashboard access. A grant answers a one-time
 * pairing code; the panel shows the link `<origin>/team#pair=<code>` once, in a read-only field with Copy, until the
 * access list next refetches. Editors and owners can run commands on this machine through agents and terminals,
 * so their grant area says so.
 *
 * States: loading, empty (no live credential), denied (403), unavailable (5xx).
 */
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { OwnerBadge } from './OwnerBadge';
import { dashboardAccessQueryKey, useDashboardAccess, useGrantDashboardAccess, useRevokeDashboardAccess, type DashboardAccessCredential } from './useDashboardAccess';
import { TeamRequestError, type AccessRole, type ProjectTeamView, type TeamMember } from './useProjectTeam';

const MUTED = 'text-[11px] text-muted-foreground';
const LINK_BUTTON_CLASS = 'self-start text-[11px] font-medium text-primary hover:underline disabled:opacity-50';
const INPUT_CLASS = 'min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1.5 text-xs';
const ROLE_RANK: Record<AccessRole, number> = { viewer: 1, editor: 2, owner: 3 };
const EDITOR_WARNING = 'Editors can run commands on this machine through agents and terminals.';

/** The higher of the member's instance row and its row for this project (PAN-2608 effective access). */
function effectiveRole(member: TeamMember, projectId: string): AccessRole | null {
  let best: AccessRole | null = null;
  for (const row of member.access) {
    if (row.scope !== 'instance' && row.projectId !== projectId) continue;
    if (best === null || ROLE_RANK[row.role] > ROLE_RANK[best]) best = row.role;
  }
  return best;
}

function loadErrorText(error: Error): string {
  if (error instanceof TeamRequestError && error.status === 403) return 'You cannot manage dashboard access from this session.';
  if (error instanceof TeamRequestError && error.status >= 500) return 'Dashboard access cannot be loaded right now. Try again later.';
  return error.message;
}

interface ShownLink {
  userId: string;
  url: string;
  expiresAt: string;
  /** The access list's `dataUpdatedAt` when the link appeared; the next refetch hides the link. */
  seenAt: number;
}

function CredentialRow({ credential, revoking, onRevoke }: { credential: DashboardAccessCredential; revoking: boolean; onRevoke: () => void }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-3">
      <span className={MUTED}>Access since {new Date(credential.createdAt).toLocaleDateString()}</span>
      <span className={MUTED}>{credential.lastUsedAt ? `last used ${new Date(credential.lastUsedAt).toLocaleString()}` : 'not used yet'}</span>
      {credential.activeWork.map((work) => (
        <span key={work.agentId} className="flex items-baseline gap-1">
          <span className="text-[11px] text-foreground">{work.issueId}</span>
          <OwnerBadge login={credential.login} />
        </span>
      ))}
      <button type="button" className={LINK_BUTTON_CLASS} disabled={revoking} onClick={onRevoke}>
        Revoke
      </button>
    </li>
  );
}

export function DashboardAccessPanel({ projectKey, view }: { projectKey: string; view: Extract<ProjectTeamView, { state: 'shared' }> }) {
  const queryClient = useQueryClient();
  const access = useDashboardAccess(projectKey);
  const grant = useGrantDashboardAccess(projectKey);
  const revoke = useRevokeDashboardAccess(projectKey);
  const [link, setLink] = useState<ShownLink | null>(null);
  const shownLink = link !== null && access.dataUpdatedAt === link.seenAt ? link : null;

  const onGrant = (userId: string) => {
    grant.mutate(userId, {
      // Runs after the grant's refetch of the access list, so the link stays until the list refetches again.
      onSuccess: (granted) => setLink({
        userId,
        url: `${window.location.origin}/team#pair=${granted.code}`,
        expiresAt: granted.expiresAt,
        seenAt: queryClient.getQueryState(dashboardAccessQueryKey(projectKey))?.dataUpdatedAt ?? 0,
      }),
    });
  };

  let body;
  if (access.isPending) {
    body = <span className={MUTED}>Loading dashboard access…</span>;
  } else if (access.error) {
    body = <span role="alert" className="text-[11px] text-destructive">{loadErrorText(access.error)}</span>;
  } else {
    const credentials = access.data.credentials ?? [];
    const teammates = view.members.filter((member) => member.userId !== view.me.userId);
    body = (
      <>
        {credentials.length === 0 && <span className={MUTED}>No teammate has dashboard access yet.</span>}
        <ul className="flex flex-col gap-2" aria-label="Teammates">
          {teammates.map((member) => {
            const role = effectiveRole(member, view.project.projectId);
            const login = member.githubLogin ?? member.userId;
            const own = credentials.filter((credential) => credential.userId === member.userId);
            return (
              <li key={member.userId} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="text-[13px] text-foreground">{login}</span>
                  <span className={MUTED}>{role ? `${role} access` : 'no access to this project'}</span>
                  {role !== null && (
                    <button type="button" className={LINK_BUTTON_CLASS} disabled={grant.isPending} onClick={() => onGrant(member.userId)}>
                      Give dashboard access
                    </button>
                  )}
                </div>
                {(role === 'editor' || role === 'owner') && <span className={MUTED}>{EDITOR_WARNING}</span>}
                {own.length > 0 && (
                  <ul className="flex flex-col gap-1" aria-label={`Dashboard access of ${login}`}>
                    {own.map((credential) => (
                      <CredentialRow key={credential.tokenId} credential={credential} revoking={revoke.isPending} onRevoke={() => revoke.mutate(credential.tokenId)} />
                    ))}
                  </ul>
                )}
                {shownLink?.userId === member.userId && (
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap gap-2">
                      <input className={INPUT_CLASS} readOnly value={shownLink.url} aria-label={`Dashboard access link for ${login}`} />
                      <button type="button" className={LINK_BUTTON_CLASS} onClick={() => void navigator.clipboard?.writeText(shownLink.url)}>
                        Copy
                      </button>
                    </div>
                    <span className={MUTED}>Expires {new Date(shownLink.expiresAt).toLocaleTimeString()}. It works once.</span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <span className="text-[13px] text-foreground">Dashboard access</span>
      {body}
      {grant.error && <span role="alert" className="text-[11px] text-destructive">{grant.error.message}</span>}
      {revoke.error && <span role="alert" className="text-[11px] text-destructive">{revoke.error.message}</span>}
    </div>
  );
}
