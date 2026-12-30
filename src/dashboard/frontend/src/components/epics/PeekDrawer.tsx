/**
 * A linked machine's conversation, read-only (PAN-6979): its newest messages, the
 * banner that says where it runs, and "Open on <machine>", which opens the linked
 * conversation's own view. The epic page opens it (PAN-7139).
 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Eye, MonitorSmartphone, X } from 'lucide-react';

import { cn } from '../../lib/utils';
import type { ChatMessage } from '../chat/chat-types';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import type { Conversation } from '../CommandDeck/conversation-types';
import { machineOf, metaLine } from '../issue-detail/conversationMeta';

type PeekRow = Pick<Conversation, 'name' | 'title' | 'harness' | 'model' | 'machineLabel'>;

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
