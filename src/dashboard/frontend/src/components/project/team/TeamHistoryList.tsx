/**
 * The team's membership history, newest first (PRD PAN-2608 "UI", FR-1). Shown only to owners and admins, behind
 * a closed <details>; the history is fetched only once the operator opens it.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { teamGet, type TeamEvent } from './useProjectTeam';

const ACTION_TEXT: Record<string, string> = {
  'org.created': 'created the team',
  'project.registered': 'added a project',
  'invitation.created': 'invited',
  'invitation.revoked': 'revoked an invitation',
  'invitation.accepted': 'joined',
  'member.role_changed': 'changed the team role of',
  'member.removed': 'removed',
  'member.left': 'left the team',
  'access.set': 'set the access of',
  'access.removed': 'removed the access of',
  'owner.promoted': 'made an owner:',
};

function who(person: { githubLogin: string | null } | null): string {
  if (!person) return '';
  return person.githubLogin ?? 'deleted account';
}

function describe(event: TeamEvent): string {
  const actor = who(event.actor);
  const text = ACTION_TEXT[event.action] ?? event.action;
  const subject = event.subject && event.subject.userId !== event.actor.userId ? ` ${who(event.subject)}` : '';
  const detail = event.detail as { from?: unknown; to?: unknown };
  const change = typeof detail.to === 'string' || typeof detail.from === 'string' ? ` (${String(detail.from ?? 'none')} → ${String(detail.to ?? 'none')})` : '';
  return `${actor} ${text}${subject}${change}`;
}

export function TeamHistoryList({ projectKey }: { projectKey: string }) {
  const [open, setOpen] = useState(false);
  const history = useQuery({
    queryKey: ['project-team-history', projectKey],
    queryFn: () => teamGet<{ events: TeamEvent[] }>(projectKey, '/history'),
    enabled: open,
    retry: false,
  });
  return (
    <details className="text-[11px]" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-muted-foreground">Membership history</summary>
      <div className="mt-2">
        {history.isPending && open && <span className="text-muted-foreground">Loading history…</span>}
        {history.error && <span role="alert" className="text-destructive">{history.error.message}</span>}
        {history.data && history.data.events.length === 0 && <span className="text-muted-foreground">No history yet.</span>}
        {history.data && history.data.events.length > 0 && (
          <ol className="flex flex-col gap-1">
            {history.data.events.map((event) => (
              <li key={event.eventId} className="flex flex-wrap gap-x-2">
                <time className="text-muted-foreground" dateTime={new Date(event.at).toISOString()}>
                  {new Date(event.at).toLocaleString()}
                </time>
                <span className="text-foreground">{describe(event)}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </details>
  );
}
