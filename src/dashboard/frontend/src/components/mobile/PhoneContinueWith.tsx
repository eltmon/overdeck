/**
 * "Continue with another model" in the phone app (PAN-8567): a hand-off to a new conversation with the chosen
 * model, or a fresh start when nothing was written yet. It ends in the new conversation.
 *
 * A failure never leads to two conversations: the request is never sent again by itself, one runs at a time
 * for each conversation, and when no answer came the view says that the new one may exist.
 */
import { useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { isServerWriteBlocked } from '../../lib/connectionState';
import { watchHandoffOutcome } from '../../lib/handoffOutcome';
import type { Conversation } from '../CommandDeck/ConversationList';
import { ForkRefused, summaryForkConversation } from '../CommandDeck/useConversationMutations';
import type { PickerModel } from '../shared/ModelPicker';
import { mobileConversationsQuery } from './mobileConversationList';
import { mobileConversationPath, navigateMobilePath, tabRootPath } from './mobileNavigation';
import { focusOnMount, PhoneModelList } from './PhoneModelList';

const BUTTON = 'min-h-touch w-full rounded-sm border border-border px-3 text-sm font-medium text-foreground active:bg-muted aria-disabled:text-muted-foreground';
/** The server refuses a longer text. */
const MAX_FOCUS = 10_000;

interface Start { readonly row: PickerModel; readonly focus?: string }

async function continueWith(conversation: Conversation, fresh: boolean, { row, focus }: Start): Promise<{ id: number; name: string }> {
  if (isServerWriteBlocked()) throw new ForkRefused('The machine cannot be reached. Nothing was sent.');
  const created = await summaryForkConversation({
    conv: conversation,
    model: row.id,
    // Only when the model needs one program; else the server finds it.
    harness: row.harness,
    forkMode: 'handoff',
    focus: focus?.trim() || undefined,
    ...(fresh ? { issueId: conversation.issueId ?? undefined, handoffExtras: { fresh: true } } : {}),
  });
  if (!created) throw new Error('The answer names no conversation');
  return created;
}

export function PhoneContinueWith({ conversation, choice, onClose }: { conversation: Conversation; choice: 'fresh' | 'handoff'; onClose: () => void }) {
  const client = useQueryClient();
  const [row, setRow] = useState<PickerModel | null>(null);
  const [focus, setFocus] = useState('');
  const mutationKey = ['phone-continue-with', conversation.name];
  // Not only the request of this view: the sheet can be closed and opened again while one runs.
  const busy = useIsMutating({ mutationKey }) > 0;
  const readListsAgain = () => {
    void client.invalidateQueries({ queryKey: ['conversations'] });
    void client.invalidateQueries({ queryKey: mobileConversationsQuery.queryKey });
  };
  const { mutate, error } = useMutation({
    mutationKey,
    mutationFn: (start: Start) => continueWith(conversation, choice === 'fresh', start),
    retry: false,
    // After no answer too: Chats must show whether there is a new one.
    onSettled: readListsAgain,
    onSuccess: ({ name }) => {
      watchHandoffOutcome(name, (message) => {
        toast.error(`Handoff failed: ${message} No conversation was kept.`, { duration: 10_000 });
        readListsAgain();
      });
    },
  });
  // Closes first: at its end the sheet steps back in the history, which would undo the page opened before it.
  const leaveTo = (path: string) => {
    onClose();
    navigateMobilePath(path);
  };
  const start = (next: Start) => {
    if (client.isMutating({ mutationKey }) > 0) return;
    mutate(next, { onSuccess: ({ id }) => leaveTo(mobileConversationPath(String(id))) });
  };
  const running = error instanceof ForkRefused ? error.running : undefined;
  const outcome = (
    <>
      {busy && <p role="status" className="text-sm text-muted-foreground">Starting the new conversation…</p>}
      {error && !busy && (
        <div role="alert" className="flex flex-col gap-2 text-sm text-phone-danger">
          <p>{error instanceof ForkRefused ? error.message : 'The machine did not answer. The new conversation may exist. Look in Chats first.'}</p>
          {running && <button type="button" onClick={() => leaveTo(mobileConversationPath(String(running.id)))} className={BUTTON}>Open it</button>}
          {!(error instanceof ForkRefused) && <button type="button" onClick={() => leaveTo(tabRootPath('chats'))} className={BUTTON}>Look in Chats</button>}
        </div>
      )}
    </>
  );

  if (row === null) {
    return (
      <>
        {outcome}
        <PhoneModelList
          conversation={conversation}
          choice={choice}
          busy={busy}
          onPick={(picked) => (choice === 'fresh' ? start({ row: picked }) : setRow(picked))}
        />
      </>
    );
  }
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        start({ row, focus });
      }}
    >
      <p tabIndex={-1} ref={focusOnMount} className="text-sm text-foreground outline-none">
        A new conversation goes on from here with {row.label}. This one stays in Chats.
      </p>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        What should it do next? (optional)
        <textarea
          rows={3}
          maxLength={MAX_FOCUS}
          value={focus}
          onChange={(event) => setFocus(event.target.value)}
          className="w-full rounded-sm border border-border bg-background px-3 py-2 text-[length:max(16px,1rem)] text-foreground"
        />
      </label>
      {outcome}
      <button type="submit" aria-disabled={busy} className={BUTTON}>Continue with {row.label}</button>
      <button type="button" aria-disabled={busy} onClick={() => { if (!busy) setRow(null); }} className={BUTTON}>Choose another model</button>
    </form>
  );
}
