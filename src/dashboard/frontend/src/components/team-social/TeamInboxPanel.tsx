/**
 * One person's Team inbox for a shared project (PAN-6521 FR-1, FR-2, FR-3, D-6, D-9, D-14): inside the host
 * operator's Team dialog, and above each project's queue on a teammate's `/team` page.
 *
 * It reads `GET /api/team/inbox?project=<key>` every INBOX_REFETCH_MS and shows the presence opt-in ("Show me to my
 * team"), who else is in the project right now ("Online now", from the presence heartbeat this panel sends), the
 * reader's pinned tasks, and their notifications, newest first, with the unread count and "Mark all read".
 *
 * An operator row links to the task's Team tab in Work (`/work/board?project=…&issue=…&tab=team`); clicking it marks
 * the row read and navigates in place, like the conversation menu's Work links. A teammate row has an "Open notes"
 * button that marks it read and shows the task's notes inline. A row the reader can no longer read (D-6) says so and
 * carries no project, issue, author or text.
 *
 * States: loading; empty; denied (401/403); a first load that fails shows the host's sentence and Try again; a
 * refetch that fails after one successful load keeps the inbox, says the host is unreachable and turns every control
 * off until a refetch succeeds. Previews are plain text.
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type MouseEvent } from 'react';
import { workLink } from '../../lib/work/workRoute';
import { TaskNotesPanel } from './TaskNotesPanel';
import {
  failureSentence,
  fetchInbox,
  isDeniedError,
  loginOf,
  postInboxRead,
  postPreferences,
  teamSocialKeys,
  usePresenceHeartbeat,
  type InboxBody,
  type InboxRow,
  type PresencePeer,
} from './teamSocialApi';

export const INBOX_REFETCH_MS = 15_000;

const MUTED = 'text-[11px] text-muted-foreground';
const TEXT = 'text-[13px] text-foreground';
const HEADING = 'text-[11px] font-semibold uppercase tracking-wide text-muted-foreground';
const LINK_BUTTON_CLASS = 'self-start text-[11px] font-medium text-primary hover:underline disabled:opacity-50';
const HIDDEN_ROW_TEXT = 'A note in a project you can no longer read.';
const MEMBER_DENIED_TEXT = 'This access was revoked. Ask the host for a new link.';
const OPERATOR_DENIED_TEXT = "You do not have access to this project's notes.";

type VisibleRow = Extract<InboxRow, { hidden: false }>;

function reasonText(row: VisibleRow): string {
  return row.reason === 'mention' ? 'mentioned you' : 'on a task you follow';
}

function OnlineNow({ optedIn, peers }: { optedIn: boolean; peers: PresencePeer[] }) {
  let body;
  if (!optedIn) body = <span className={MUTED}>Turn on Show me to my team to see who is here.</span>;
  else if (peers.length === 0) body = <span className={MUTED}>Nobody else is here.</span>;
  else {
    body = (
      <ul className="flex flex-col gap-0.5" aria-label="Online now">
        {peers.map((peer) => (
          <li key={peer.principal.kind === 'member' ? peer.principal.userId : 'operator'} className={TEXT}>
            @{loginOf(peer.principal)}
            {peer.issueIds.length > 0 ? <span className={MUTED}> · viewing {peer.issueIds.join(', ')}</span> : null}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <span className={HEADING}>Online now</span>
      {body}
    </div>
  );
}

function RowText({ row }: { row: VisibleRow }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className={TEXT}>{row.issueId}</span>
        {row.title ? <span className={TEXT}>{row.title}</span> : null}
        <span className={MUTED}>
          @{loginOf(row.author)} {reasonText(row)}
        </span>
        {row.readAt === null ? <span className="text-[11px] font-medium text-foreground">Unread</span> : null}
      </span>
      <span className={MUTED} style={{ overflowWrap: 'anywhere' }}>
        {row.preview}
      </span>
    </span>
  );
}

export function TeamInboxPanel({ projectKey, audience }: { projectKey: string | null; audience: 'operator' | 'member' }) {
  const inbox = useQuery({
    queryKey: teamSocialKeys.inbox(projectKey),
    queryFn: () => fetchInbox(projectKey),
    refetchInterval: INBOX_REFETCH_MS,
    retry: false,
  });
  const peers = usePresenceHeartbeat(projectKey, null);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [openRow, setOpenRow] = useState<string | null>(null);

  if (isDeniedError(inbox.error)) return <span role="alert" className={TEXT}>{audience === 'member' ? MEMBER_DENIED_TEXT : OPERATOR_DENIED_TEXT}</span>;
  if (inbox.isPending) return <span className={MUTED}>Loading your inbox…</span>;
  if (!inbox.data) {
    return (
      <div className="flex flex-col gap-1">
        <span role="alert" className={TEXT}>{failureSentence(inbox.error)}</span>
        <button type="button" className={LINK_BUTTON_CLASS} onClick={() => void inbox.refetch()}>
          Try again
        </button>
      </div>
    );
  }

  const data: InboxBody = inbox.data;
  const offline = inbox.error !== null;
  const off = offline || busy;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setAlert(null);
    try {
      await action();
    } catch (error) {
      setAlert(failureSentence(error));
    }
    setBusy(false);
    void inbox.refetch();
  }

  function markRead(row: InboxRow) {
    if (row.readAt === null) void run(() => postInboxRead({ ids: [row.id] }));
  }

  function openInWork(event: MouseEvent<HTMLAnchorElement>, row: VisibleRow, href: string) {
    markRead(row);
    // A modified click opens a new tab as usual; a plain click navigates in place, like the conversation menu's Work links.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.history.pushState({ tab: 'kanban' }, '', href);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }

  return (
    <section className="flex flex-col gap-3" aria-label="Team inbox">
      <h3 className="text-[13px] font-semibold text-foreground">Team inbox</h3>
      {offline ? (
        <span role="status" className={TEXT}>
          {`The host is unreachable. Showing your inbox from ${new Date(inbox.dataUpdatedAt).toLocaleTimeString()}. Changes are off until it reconnects.`}
        </span>
      ) : null}
      {alert ? <span role="alert" className="text-[11px] text-destructive">{alert}</span> : null}
      <label className="flex items-center gap-2 text-[13px] text-foreground">
        <input type="checkbox" checked={data.presenceOptIn} disabled={off} onChange={(event) => void run(() => postPreferences(event.target.checked))} />
        Show me to my team
      </label>
      <OnlineNow optedIn={data.presenceOptIn} peers={peers} />
      {data.pinned.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className={HEADING}>Pinned</span>
          <ul className="flex flex-col gap-0.5" aria-label="Pinned tasks">
            {data.pinned.map((pin) => (
              <li key={`${pin.projectKey}/${pin.issueId}`} className={TEXT}>
                {pin.issueId}
                {pin.title ? <span className={MUTED}> {pin.title}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <span className={HEADING}>Notifications</span>
          <span className={MUTED}>{data.unread} unread</span>
          <button
            type="button"
            className={LINK_BUTTON_CLASS}
            disabled={off || data.unread === 0}
            onClick={() => void run(() => postInboxRead(projectKey ? { all: true, projectKey } : { all: true }))}
          >
            Mark all read
          </button>
        </div>
        {data.notifications.length === 0 ? (
          <span className={MUTED}>No notifications.</span>
        ) : (
          <ul className="flex flex-col gap-2" aria-label="Notifications">
            {data.notifications.map((row) => {
              if (row.hidden) {
                return (
                  <li key={row.id} className={`border-b border-border pb-2 ${MUTED}`}>
                    {HIDDEN_ROW_TEXT}
                  </li>
                );
              }
              if (audience === 'operator') {
                const href = workLink('board', { project: row.projectKey, issue: row.issueId, tab: 'team' });
                return (
                  <li key={row.id} className="border-b border-border pb-2">
                    <a href={href} className="flex hover:underline" onClick={(event) => openInWork(event, row, href)}>
                      <RowText row={row} />
                    </a>
                  </li>
                );
              }
              const expanded = openRow === row.id;
              return (
                <li key={row.id} className="flex flex-col gap-1 border-b border-border pb-2">
                  <RowText row={row} />
                  <button
                    type="button"
                    className={LINK_BUTTON_CLASS}
                    aria-expanded={expanded}
                    disabled={offline}
                    onClick={() => {
                      setOpenRow(expanded ? null : row.id);
                      if (!expanded) markRead(row);
                    }}
                  >
                    Open notes
                  </button>
                  {expanded ? <TaskNotesPanel projectKey={row.projectKey} issueId={row.issueId} audience="member" /> : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
