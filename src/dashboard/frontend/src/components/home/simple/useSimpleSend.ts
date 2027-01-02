/**
 * PAN-8319 (D-16, D-19): sends a message of the simple conversation through the same store and queue as the full one,
 * so "Show everything" shows it too. A session that has ended is started again first.
 */
import { useQueryClient } from '@tanstack/react-query';
import { enqueueConversationSend } from '../../../lib/composerSendQueue';
import { sendConversationMessage, sendFailureDetails, useComposerStore } from '../../../lib/composerStore';
import type { Conversation } from '../../CommandDeck/conversation-types';
import type { ChatMessage } from '../../chat/chat-types';
import { resumeConversation } from '../../chat/conversationResumeApi';

/** Starts the session again when it has ended, without a note to the AI, and waits until the page knows it. */
export function useWakeSession(conversation: Conversation): () => Promise<void> {
  const queryClient = useQueryClient();
  return async () => {
    if (conversation.sessionAlive) return;
    await resumeConversation(conversation.name, undefined, undefined, undefined, false);
    await queryClient.invalidateQueries({ queryKey: ['conversation'] });
  };
}

/** `rows`: what the server has, when it was read after the last render. */
export function useSimpleSend(conversation: Conversation, saved: readonly ChatMessage[]): (text: string, rows?: readonly ChatMessage[]) => Promise<void> {
  const wake = useWakeSession(conversation);
  const { name } = conversation;
  return async (text, rows = saved) => {
    const clientMessageId = crypto.randomUUID();
    const store = useComposerStore.getState();
    store.addOptimistic(name, text, rows.length, { clientMessageId, echoBaselineIds: rows.map(({ id }) => id) });
    await enqueueConversationSend(name, async () => {
      try {
        await wake();
        store.markSendStarted(name, clientMessageId);
        await sendConversationMessage(name, text, undefined, undefined, undefined, {
          clientMessageId, onReceived: () => store.markReceived(name, clientMessageId),
        });
        store.acknowledgeOptimistic(name, text, clientMessageId);
      } catch (error) {
        store.failSend(name, text, 'prompt', { ...sendFailureDetails(error), clientMessageId });
      }
    });
  };
}
