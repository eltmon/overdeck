/**
 * The line above the composer for each chat place that this conversation answers in (PAN-7880 FR-9), with
 * one click to end it. For a Google Chat space it also offers to send an answer again (PAN-7990). It reads nothing in the phone app or for a row that cannot have a tie.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { MessagesSquare } from 'lucide-react';
import { toast } from 'sonner';

import { isNativeShell } from '../../../lib/nativeShell';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { canLinkConversationToIssue } from '../LinkIssueDialog';
import { CHAT_PROVIDERS, type ChatTieRow, disconnectChatPlace, useChatTies } from './chatTiesApi';
import { ResendAnswerDialog } from './ResendAnswerDialog';

const BUTTON = 'shrink-0 rounded-md border border-border px-2 py-0.5 text-[12px] text-foreground hover:bg-accent disabled:text-muted-foreground';

export function DisconnectChatPlaceButton({ tie, className }: { tie: ChatTieRow; className: string }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const disconnect = async () => {
    setBusy(true);
    const failure = await disconnectChatPlace(client, tie).then(() => null, (error: unknown) => error as Error);
    setBusy(false);
    if (failure) toast.error(failure.message);
    else toast.success(`Disconnected from ${tie.placeLabel}`);
  };
  return (
    <button type="button" className={className} disabled={busy} aria-label={`Disconnect ${tie.placeLabel}`} onClick={() => void disconnect()}>
      Disconnect
    </button>
  );
}

function ResendAnswerButton({ tie }: { tie: ChatTieRow }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={BUTTON} aria-label={`Send an answer again… to ${tie.placeLabel}`} onClick={() => setOpen(true)}>
        Send an answer again…
      </button>
      {open ? <ResendAnswerDialog tie={tie} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function ChatTieBar({ conversation }: { conversation: Conversation }) {
  const shown = !isNativeShell() && canLinkConversationToIssue(conversation);
  const ties = useChatTies(shown).filter((tie) => tie.conversation?.name === conversation.name);
  if (ties.length === 0) return null;
  return (
    <ul data-testid="chat-tie-bar" aria-label="Connected chat spaces" className="shrink-0 border-t border-border px-4 py-1 text-[12px] text-muted-foreground">
      {ties.map((tie) => (
        <li key={tie.id} className="flex flex-wrap items-center justify-end gap-2 py-0.5">
          <MessagesSquare size={14} aria-hidden className="shrink-0" />
          <span className="min-w-0 flex-1 basis-60 break-words">
            Connected to <span className="text-foreground">{tie.placeLabel}</span> in {CHAT_PROVIDERS[tie.provider].name}. Your messages that mention Overdeck come in. Those of other people wait in To approve.
          </span>
          {tie.provider === 'google-chat' ? <ResendAnswerButton tie={tie} /> : null}
          <DisconnectChatPlaceButton tie={tie} className={BUTTON} />
        </li>
      ))}
    </ul>
  );
}
