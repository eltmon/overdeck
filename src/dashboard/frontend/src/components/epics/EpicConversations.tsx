/**
 * The epic page's conversations: the epic's own and those of its tickets
 * (PAN-7139). One without a ticket is attached here, by its link to the epic's
 * key. A linked machine's row is read-only: it opens `PeekDrawer`,
 * and nothing here writes to it.
 */
import { useState } from 'react';
import type { EpicReadResponse } from '@overdeck/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { Link2, X } from 'lucide-react';
import { toast } from 'sonner';

import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { cn } from '../../lib/utils';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { canLinkConversationToIssue, linkConversationToIssue } from '../chat/LinkIssueDialog';
import type { EpicConversation } from '../issue-detail/useIssueConversations';
import { LinkConversationPanel } from '../workspace/LinkConversationPanel';
import { machineOf, metaLine } from '../issue-detail/conversationMeta';
import { BUTTON, ICON_BUTTON, StateDot } from './EpicParts';
import { PeekDrawer } from './PeekDrawer';
import { useEpicActions } from './useEpic';

/** Linked to the epic's own key, by the operator: an agent's or a lane's row cannot be. */
export const isAttachedByYou = (row: EpicConversation, epicKey: string) =>
  row.issueId?.toUpperCase() === epicKey.toUpperCase() && canLinkConversationToIssue(row);

function originText(row: EpicConversation, epicKey: string): string {
  const origin = row.ticket ? `Comes with ${row.ticket}` : isAttachedByYou(row, epicKey) ? 'Attached by you · no ticket' : `Works on ${epicKey}`;
  return row.readOnly ? `${origin} · on ${machineOf(row)}, read only here` : origin;
}

function ConversationRow({ row, epicKey, onPeek }: { row: EpicConversation; epicKey: string; onPeek: (row: EpicConversation) => void }) {
  const { run } = useEpicActions();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const title = row.title ?? row.name;
  const working = !row.asks && row.sessionAlive && row.isWorking === true;
  const link = (issueId: string | null) => linkConversationToIssue(row.name, issueId).then(() => { void queryClient.invalidateQueries({ queryKey: ['conversations'] }); });
  const detach = () => {
    setBusy(true);
    void run(() => link(null), { text: 'Detached. The conversation itself is unchanged.', undo: () => link(epicKey) }).then((error) => {
      setBusy(false);
      if (error) toast.error(error);
    });
  };
  return (
    <li data-testid={`epic-conversation-${row.name}`} data-read-only={row.readOnly ? 'true' : undefined} className={cn('flex items-start border-t border-border first:border-t-0', row.readOnly && 'bg-[var(--surface-remote)]')}>
      <button type="button" onClick={() => (row.readOnly ? onPeek(row) : openConversationRoute(row.name))} className="list-row flex min-w-0 flex-1 gap-2 py-2 pl-3 pr-2 text-left">
        <span className="mt-[3px]"><StateDot tone={row.asks ? 'warning' : working ? 'info' : 'muted'} hollow={!row.asks && !working} /></span>
        <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">
          <span className="block text-[13px] font-medium leading-snug text-foreground [overflow-wrap:anywhere]">{title}</span>
          <span className="block">
            {row.asks ? <span className="text-warning-foreground">{row.asks} · </span> : working ? <span className="text-info-foreground">Working · </span> : null}
            {[metaLine(row), formatRelativeTime(row.lastActivityAt ?? row.createdAt, new Date())].filter(Boolean).join(' · ')}
          </span>
          <span className="block">{originText(row, epicKey)}</span>
        </span>
      </button>
      {!row.ticket && isAttachedByYou(row, epicKey) ? (
        <button type="button" disabled={busy} onClick={detach} aria-label={`Detach ${title}`} title="Detach" className={cn(ICON_BUTTON, 'mr-1.5 mt-1.5')}><X aria-hidden className="h-3.5 w-3.5" /></button>
      ) : null}
    </li>
  );
}

export function EpicConversations({ epic, conversations }: { epic: EpicReadResponse; conversations: readonly EpicConversation[] }) {
  const [attaching, setAttaching] = useState(false);
  const [peek, setPeek] = useState<EpicConversation | null>(null);
  return (
    <section aria-label="Conversations" data-testid="epic-conversations" className="space-y-2">
      <div className="flex min-h-[30px] items-center gap-2">
        <h2 className="text-[15px] font-medium text-foreground">Conversations</h2>
        <span className="font-mono-ui text-[12px] text-muted-foreground">{conversations.length}</span>
        <button type="button" aria-label="Attach a conversation" aria-expanded={attaching} onClick={() => setAttaching(!attaching)} className={cn(BUTTON, 'ml-auto border-dashed')}>
          <Link2 aria-hidden className="h-3.5 w-3.5" />Attach…
        </button>
      </div>
      {attaching ? <LinkConversationPanel issueId={epic.key} epic onClose={() => setAttaching(false)} /> : null}
      {conversations.length > 0 ? (
        <ul className="overflow-hidden rounded-md border border-border bg-card">
          {conversations.map((row) => <ConversationRow key={`${row.origin ?? 'local'}:${row.name}`} row={row} epicKey={epic.key} onPeek={setPeek} />)}
        </ul>
      ) : (
        <p className="rounded-md border border-dashed border-border px-4 py-3 text-[12px] text-muted-foreground">
          No conversations yet. One that is linked to a ticket of this epic shows here by itself.
        </p>
      )}
      {peek ? <PeekDrawer row={peek} onClose={() => setPeek(null)} /> : null}
    </section>
  );
}
