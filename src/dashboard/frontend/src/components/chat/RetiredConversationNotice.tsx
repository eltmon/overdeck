/**
 * PAN-8044: in the composer of a conversation whose stored model a provider switched off. The session
 * runs the successor; the button stores it. An agent's model is fixed, so an agent gets no button.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { launchModelId } from '../../../../../lib/model-retirements.js';
import type { Conversation } from '../CommandDeck/ConversationList';
import { RetiredModelNotice } from '../shared/RetiredModelNotice';

const LAYOUT = 'px-3 pb-2';

function StoreSuccessorNotice({ name, model }: { name: string; model: string }) {
  const queryClient = useQueryClient();
  const store = useMutation({
    mutationFn: async (successor: string) => {
      const res = await fetch(`/api/conversations/${encodeURIComponent(name)}/switch-model`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: successor }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error || `Failed to switch model (${res.status})`);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['conversations'] }),
    onError: (error: Error) => { toast.error(error.message); },
  });
  return <RetiredModelNotice className={LAYOUT} modelId={model} onUse={(successor) => { if (!store.isPending) store.mutate(successor); }} />;
}

export function RetiredConversationNotice({ conversation, agentId }: { conversation: Conversation; agentId?: string }) {
  const model = conversation.model;
  // A deprecated id without a retirement row still launches as written, so there is nothing to say.
  if (!model || launchModelId(model) === model) return null;
  if (agentId) return <RetiredModelNotice className={LAYOUT} modelId={model} />;
  return <StoreSuccessorNotice name={conversation.name} model={model} />;
}
