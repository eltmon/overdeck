/**
 * Composer props that keep identity across streamed deltas (PAN-4560).
 *
 * A streamed delta replaces the conversation's message array. `onSend` reads
 * the latest messages from a ref instead of closing over them. The ref keeps
 * them per conversation: a send that waited for an upload (PAN-7160) can call
 * its `onSend` after this pane has moved to another conversation. The
 * context-window snapshot is rebuilt only when the usage object changes, so
 * the memoized `ComposerFooter` does not re-render on every delta.
 */
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { toContextWindowSnapshot } from '../../lib/contextWindow';
import type { useComposerStore } from '../../lib/composerStore';
import type { Conversation } from '../CommandDeck/ConversationList';
import type { ChatMessage, ContextUsage } from './chat-types';

type AddOptimistic = ReturnType<typeof useComposerStore.getState>['addOptimistic'];

interface StableComposerPropsOptions {
  conversation: Pick<Conversation, 'name' | 'contextUsage'>;
  data: { contextUsage?: ContextUsage | null } | undefined;
  serverMessages: ChatMessage[];
  addOptimistic: AddOptimistic;
}

/** Recently shown conversations whose messages are kept; an upload wait outlasts few switches. */
const KEPT_CONVERSATIONS = 8;

export function useStableComposerProps({ conversation, data, serverMessages, addOptimistic }: StableComposerPropsOptions) {
  const latestByConversation = useRef(new Map<string, ChatMessage[]>());
  useLayoutEffect(() => {
    const latest = latestByConversation.current;
    latest.delete(conversation.name);
    latest.set(conversation.name, serverMessages);
    if (latest.size > KEPT_CONVERSATIONS) latest.delete(latest.keys().next().value!);
  });

  const onSend = useCallback((text: string, clientMessageId?: string) => {
    const messages = latestByConversation.current.get(conversation.name) ?? [];
    // PAN-5237: the composer path runs through runCancellableSend, so its bubble offers Cancel.
    addOptimistic(conversation.name, text, messages.length, {
      clientMessageId, echoBaselineIds: messages.map((message) => message.id), sendPhase: 'queued',
    });
  }, [addOptimistic, conversation.name]);

  // PAN-1523: ContextWindowMeter lives in the composer toolbar (matches
  // t3code's placement). The snapshot adapter normalizes the server's
  // `ContextUsage` shape into t3code's `ContextWindowSnapshot` so future
  // upstream changes port cleanly.
  const contextUsage = data?.contextUsage ?? conversation.contextUsage ?? null;
  const contextWindowUsage = useMemo(() => toContextWindowSnapshot(contextUsage), [contextUsage]);

  return { onSend, contextWindowUsage };
}
