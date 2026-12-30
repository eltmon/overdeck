/**
 * PAN-6979 · the workspace page's Conversations panel (approved design, item
 * 6). It lists every conversation tied to the ticket (`useTicketConversations`:
 * the issue link, a cwd inside a member worktree, work on the issue, and the
 * linked machines' rows that name the ticket), each with its harness, model,
 * state and why it belongs here.
 *
 * A local row opens the conversation. A linked machine's row is tinted
 * (`--surface-remote`) and opens a read-only peek drawer: its newest
 * messages, the banner that says where it runs, and "Open on <machine>",
 * which opens the linked conversation's own view. The page never writes to a
 * linked row, so it offers no link or reply action on one.
 */
import { useState } from 'react';
import { Link2, MonitorSmartphone } from 'lucide-react';

import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { cn } from '../../lib/utils';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { PeekDrawer } from '../epics/PeekDrawer';
import { machineOf, metaLine } from '../issue-detail/conversationMeta';
import { issueWorkText, useTicketConversations, type TicketConversation } from '../issue-detail/useIssueConversations';
import type { IssueMemberRow } from '../issue-detail/AddMemberRepository';
import { LinkConversationPanel } from './LinkConversationPanel';

/** Why the row belongs to the ticket, in the panel's words. */
export function conversationReason(row: TicketConversation, issueId: string, members: readonly Pick<IssueMemberRow, 'key' | 'isHome' | 'path'>[]): string {
  if (row.readOnly) return `On ${machineOf(row)} · read only here · Names ${issueId}`;
  if (row.matchedBy === 'member-cwd') {
    const member = [...members]
      .filter((entry) => entry.path && (row.cwd === entry.path || row.cwd.startsWith(`${entry.path}/`)))
      .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))[0];
    if (!member || member.isHome) return 'Started in this workspace';
    return `Ran in the ${member.key} checkout`;
  }
  return (row.issueWork && issueWorkText(row.issueWork)) || 'Linked to this ticket';
}

export function TicketConversationsPanel({ issueId, members }: { issueId: string; members: readonly IssueMemberRow[] }) {
  const rows = useTicketConversations(issueId);
  const [linking, setLinking] = useState(false);
  const [peek, setPeek] = useState<TicketConversation | null>(null);
  const now = new Date();

  return (
    <section aria-label="Conversations" data-testid="ticket-conversations" className="space-y-2">
      <div className="flex items-center gap-2">
        <h2 className="text-[15px] font-medium text-foreground">Conversations</h2>
        <span className="font-mono-ui text-[12px] text-muted-foreground">{rows.length}</span>
        <button
          type="button"
          data-testid="ticket-link-conversation"
          onClick={() => setLinking((value) => !value)}
          aria-expanded={linking}
          className="ml-auto inline-flex items-center gap-[6px] rounded-md border border-border px-2 py-1 text-[12px] text-foreground hover:bg-accent"
        >
          <Link2 aria-hidden className="h-3.5 w-3.5" />Link a conversation
        </button>
      </div>
      {linking ? <LinkConversationPanel issueId={issueId} onClose={() => setLinking(false)} /> : null}
      {rows.length === 0 ? (
        <p data-testid="ticket-conversations-empty" className="rounded-md border border-dashed border-border px-4 py-3 text-[12px] text-muted-foreground">
          No conversations yet. Conversations that start in this workspace show here. Use Link a conversation to add an earlier one.
        </p>
      ) : (
        <ul className="overflow-hidden rounded-md border border-border bg-card">
          {rows.map((row) => {
            const working = row.sessionAlive && row.isWorking === true;
            return (
              <li key={`${row.origin ?? 'local'}:${row.name}`} className="border-t border-border first:border-t-0">
                <button
                  type="button"
                  data-testid={`ticket-conversation-${row.name}`}
                  data-read-only={row.readOnly ? 'true' : undefined}
                  onClick={() => (row.readOnly ? setPeek(row) : openConversationRoute(row.name))}
                  className={cn('list-row flex w-full gap-2 px-3 py-2.5 text-left', row.readOnly && 'bg-[var(--surface-remote)]')}
                >
                  {row.readOnly
                    ? <MonitorSmartphone aria-hidden className="mt-[3px] h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    : <span aria-hidden className={cn('mt-[7px] inline-block h-[6px] w-[6px] shrink-0 rounded-full', working ? 'bg-info' : 'bg-muted-foreground')} />}
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-foreground">{row.title ?? row.name}</span>
                    <span className="block text-[11px] text-muted-foreground">
                      {working ? <span className="text-info-foreground">Working · </span> : null}{metaLine(row)}
                    </span>
                    <span className="block text-[11px] text-muted-foreground">{conversationReason(row, issueId, members)}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">{formatRelativeTime(row.lastActivityAt ?? row.createdAt, now)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-[12px] text-muted-foreground">
        Shown: conversations linked to {issueId}, conversations that ran in one of its checkouts, wrote its commits or reviewed it, and conversations a linked machine reports for the key.
      </p>
      {peek ? <PeekDrawer row={peek} onClose={() => setPeek(null)} /> : null}
    </section>
  );
}
