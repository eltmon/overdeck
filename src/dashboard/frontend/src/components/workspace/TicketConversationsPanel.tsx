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
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Eye, Link2, MonitorSmartphone, X } from 'lucide-react';

import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { compactModelName } from '../../lib/model-names';
import { cn } from '../../lib/utils';
import type { ChatMessage } from '../chat/chat-types';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { chipMachineLabel } from '../CommandDeck/LinkedConversationRow';
import { issueWorkText, useTicketConversations, type TicketConversation } from '../issue-detail/useIssueConversations';
import type { IssueMemberRow } from '../issue-detail/AddMemberRepository';
import { HARNESS_BRANDS } from '../shared/branding';
import { LinkConversationPanel } from './LinkConversationPanel';

/** What the drawer and the quiet line of a row read. The epic page's rows have it too (PAN-7139). */
type PeekRow = Pick<TicketConversation, 'name' | 'title' | 'harness' | 'model' | 'machineLabel'>;

export function machineOf(row: Pick<PeekRow, 'machineLabel'>): string {
  return chipMachineLabel(row.machineLabel ?? 'a linked machine');
}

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

export function metaLine(row: Pick<PeekRow, 'harness' | 'model'>): string {
  return [row.harness ? HARNESS_BRANDS[row.harness].label : null, row.model ? compactModelName(row.model) : null].filter(Boolean).join(' · ');
}

export function PeekDrawer({ row, onClose }: { row: PeekRow; onClose: () => void }) {
  const machine = machineOf(row);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const messages = useQuery({
    queryKey: ['ticket-conversation-peek', row.name],
    queryFn: async () => {
      const res = await fetch(`/api/conversations/${encodeURIComponent(row.name)}/messages`);
      const body = (await res.json().catch(() => null)) as { messages?: ChatMessage[]; error?: string } | null;
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      return (body?.messages ?? []).filter((message) => message.role !== 'system' && message.text.trim().length > 0).slice(-20);
    },
    retry: false,
  });
  return (
    <>
      <div className="fixed inset-0 z-40 bg-[var(--overlay-scrim)]" onClick={onClose} aria-hidden />
      <aside
        role="dialog"
        aria-label={`${row.title ?? row.name} (read only)`}
        data-testid="ticket-conversation-peek"
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[520px] flex-col border-l border-border bg-background shadow-overlay"
      >
        <header className="flex items-start gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-medium text-foreground">{row.title ?? row.name}</div>
            <div className="truncate text-[12px] text-muted-foreground">{metaLine(row)}</div>
          </div>
          {/* Keyboard focus moves into the dialog when it opens. */}
          <button type="button" autoFocus onClick={onClose} aria-label="Close" data-testid="ticket-conversation-peek-close" className="rounded-md p-1 text-muted-foreground hover:text-foreground"><X aria-hidden className="h-4 w-4" /></button>
        </header>
        <div role="status" className="flex gap-2 border-b border-border bg-[var(--surface-remote)] px-4 py-3 text-[12px] text-foreground">
          <MonitorSmartphone aria-hidden className="mt-[2px] h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span>This conversation runs on <span className="font-medium">{machine}</span>, a linked machine. You can read it here. To reply or link it to another ticket, open it on {machine}.</span>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 text-[13px]">
          {messages.isPending ? <p className="text-muted-foreground">Loading messages…</p> : null}
          {messages.isError ? <p role="alert" className="text-destructive">Cannot read this conversation: {messages.error.message}</p> : null}
          {messages.isSuccess && messages.data.length === 0 ? <p className="text-muted-foreground">No messages yet.</p> : null}
          {messages.data?.map((message) => (
            <div key={message.id}>
              <div className="text-[11px] text-muted-foreground">{message.role === 'user' ? 'You' : metaLine(row) || 'Agent'}</div>
              <div className={cn('whitespace-pre-wrap break-words text-foreground', message.role === 'user' && 'rounded-md border border-border px-3 py-2')}>{message.text}</div>
            </div>
          ))}
        </div>
        <footer className="flex items-center gap-2 border-t border-border px-4 py-3 text-[12px] text-muted-foreground">
          <Eye aria-hidden className="h-3.5 w-3.5" />Read only on this machine
          <button
            type="button"
            data-testid="ticket-conversation-peek-open"
            onClick={() => { onClose(); openConversationRoute(row.name); }}
            className="ml-auto rounded-md border border-border px-2 py-1 text-foreground hover:bg-accent"
          >
            Open on {machine}
          </button>
        </footer>
      </aside>
    </>
  );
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
