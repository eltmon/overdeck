/**
 * The content of the sheet "Model" in the phone app (PAN-8567): which model and program a conversation runs
 * with, and what can be changed about it. `modelChoiceOf` decides that; docs/DASHBOARD-ARCHITECTURE.md lists
 * the cases.
 */
import { type ReactNode, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { fetchWithTimeout } from '../../lib/apiFetch';
import { isServerWriteBlocked } from '../../lib/connectionState';
import type { Conversation } from '../CommandDeck/ConversationList';
import { shortHarness } from '../CommandDeck/conversationMeta';
import { conversationModelLabel } from '../CommandDeck/modelLabels';
import type { Harness, PickerModel } from '../shared/ModelPicker';
import { PhoneContinueWith } from './PhoneContinueWith';
import { harnessOf, isEmptyTranscript, modelChoiceOf, type ModelChoice } from './phoneModels';
import { focusOnMount, PhoneModelList } from './PhoneModelList';

const NOTES: Record<Exclude<ModelChoice, 'fresh'>, string> = {
  agent: "An agent's model is fixed when it starts.",
  elsewhere: 'Change the model on the computer that has this conversation.',
  starting: 'It is still starting. Look again later.',
  switch: 'This conversation has not started yet. It starts with the model you choose.',
  'switch-live': 'The running session goes on with the model you choose.',
  handoff: 'The model is fixed once a conversation starts.',
};

/** With an issue, the server prefers the workspace of that issue to the folder of this chat. */
const freshNote = ({ issueId }: Conversation) =>
  `Nothing is written here yet. Overdeck opens a new conversation with the model you choose, ${issueId ? `for ${issueId}` : 'in the same folder'}. This one stays in Chats.`;

/** The model as every view of the phone names it. */
export const modelNameOf = (conversation: Conversation): string => conversationModelLabel(conversation.model) ?? 'The default model';
export const programNameOf = (conversation: Conversation): string => shortHarness(harnessOf(conversation));

export function PhoneModelView({ conversation, agentId, onClose }: { conversation: Conversation; agentId?: string; onClose: () => void }) {
  const client = useQueryClient();
  // Once: the first message of a chat must not change what the open sheet offers.
  const [empty] = useState(() => isEmptyTranscript(client, conversation.name));
  const [picking, setPicking] = useState(false);
  const choice = modelChoiceOf(conversation, { agentId, empty });
  return (
    <>
      <dl className="flex flex-col gap-3">
        <PhoneFact label="Model"><span tabIndex={-1} ref={focusOnMount} className="outline-none">{modelNameOf(conversation)}</span></PhoneFact>
        <PhoneFact label="Program">{programNameOf(conversation)}</PhoneFact>
      </dl>
      <p className="text-sm text-foreground">{choice === 'fresh' ? freshNote(conversation) : NOTES[choice]}</p>
      {(choice === 'switch' || choice === 'switch-live') && <SwitchModel conversation={conversation} choice={choice} onClose={onClose} />}
      {choice === 'handoff' && !picking && (
        <button type="button" onClick={() => setPicking(true)} className="min-h-touch w-full rounded-sm border border-border px-3 text-sm font-medium text-foreground active:bg-muted">
          Continue with another model
        </button>
      )}
      {(choice === 'fresh' || (choice === 'handoff' && picking)) && <PhoneContinueWith conversation={conversation} choice={choice} onClose={onClose} />}
    </>
  );
}

/** One line of a list of facts in a sheet. */
export function PhoneFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-foreground">{children}</dd>
    </div>
  );
}

/** The machine answered that it kept the model. */
class SwitchRefused extends Error {}

async function switchModel(name: string, model: string, harness: Harness | undefined): Promise<void> {
  if (isServerWriteBlocked()) throw new SwitchRefused('The machine cannot be reached. Nothing was sent.');
  const res = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(name)}/switch-model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, harness }),
  });
  if (res.ok) return;
  const body = await res.json().catch(() => null) as { error?: string } | null;
  throw new SwitchRefused(body?.error ?? `The machine did not change the model (HTTP ${res.status}).`);
}

function SwitchModel({ conversation, choice, onClose }: { conversation: Conversation; choice: 'switch' | 'switch-live'; onClose: () => void }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: ({ row, harness }: { row: PickerModel; harness: Harness | undefined }) => switchModel(conversation.name, row.id, harness),
    retry: false,
    onSuccess: (_, { row }) => { toast.success(`The model is now ${row.label}.`); },
    // After no answer too: the model can have changed.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['conversations'] });
      void client.invalidateQueries({ queryKey: ['mobile-conversation'] });
    },
  });
  return (
    <>
      {change.isError && (
        <p role="alert" className="text-sm text-phone-danger">
          {change.error instanceof SwitchRefused ? change.error.message : 'The machine did not answer. The model may have changed: look at it again in a moment.'}
        </p>
      )}
      {change.isPending && <p role="status" className="text-sm text-muted-foreground">Changing the model…</p>}
      <PhoneModelList conversation={conversation} choice={choice} busy={change.isPending} onPick={(row, harness) => change.mutate({ row, harness }, { onSuccess: onClose })} />
    </>
  );
}
