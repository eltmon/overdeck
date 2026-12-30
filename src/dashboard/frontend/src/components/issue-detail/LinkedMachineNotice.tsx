/**
 * Where a linked machine's conversation runs, with the way to it: the line that
 * the ticket page had (PAN-6979, PAN-8029). A message box without a live session
 * is off, and this line says why.
 */
import { MonitorSmartphone } from 'lucide-react';

import type { Conversation } from '../CommandDeck/ConversationList';
import { conversationMachineState, openConversationRoute } from '../chat/ConversationMachineBanner';
import { machineOf } from './conversationMeta';

export function LinkedMachineNotice({ conversation }: { conversation: Conversation }) {
  if (conversation.origin !== 'linked') return null;
  const machine = machineOf(conversation);
  const takesMessages = conversation.sessionAlive && conversationMachineState(conversation) === 'remote';
  return (
    <div role="status" data-testid="linked-machine-notice" className="flex shrink-0 flex-wrap items-center gap-x-[10px] gap-y-[6px] border-b border-border bg-[var(--surface-remote)] px-[20px] py-[8px] text-[12px] text-foreground">
      <MonitorSmartphone aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-[180px] flex-1">
        This conversation runs on <span className="font-medium">{machine}</span>, a linked machine.{' '}
        {takesMessages ? `To link it to another ticket, open it on ${machine}.` : `You can read it here. To reply or link it to another ticket, open it on ${machine}.`}
      </span>
      <button type="button" data-testid="linked-machine-open" onClick={() => openConversationRoute(conversation.name)} className="shrink-0 rounded-md border border-border px-2 py-1 text-foreground hover:bg-accent">
        Open on {machine}
      </button>
    </div>
  );
}
