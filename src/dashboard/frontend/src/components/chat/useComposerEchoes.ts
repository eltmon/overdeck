import { useEffect, useState } from 'react';
import type { ChatMessage, SubagentSummary } from './chat-types';
import { useComposerStore, useConversationOptimistic, useConversationFailed } from '../../lib/composerStore';
import { TURN_STALL_MS } from '../../lib/workingPhase';

/** What a fresh server read of the transcript says, or null when the read failed. */
export interface TranscriptCheck {
  messages: ChatMessage[];
  subagents?: SubagentSummary[];
  streaming: boolean;
}

/**
 * A display delay alone cannot prove delivery failed, even across compaction
 * boundaries — so an accepted bubble only ever moves to the not-found outbox
 * after it stays unmatched for TURN_STALL_MS AND the conversation is not
 * streaming (a message queued behind a long tool call is legitimately
 * unrendered until consumed) (PAN-4247).
 *
 * The live feed can also be stale (for example across a dashboard reload), and
 * then `messages` and `streaming` describe an old transcript. So when the stall
 * timer expires, `checkTranscript` reads the transcript from the server first:
 * the bubble moves to the outbox only when that fresh read still has no record
 * of it and the agent is idle. A failed read proves nothing, so the check runs
 * again after another TURN_STALL_MS.
 */
export function useComposerEchoes(
  conversationName: string,
  messages: ChatMessage[],
  subagents: SubagentSummary[] = [],
  streaming = false,
  checkTranscript?: () => Promise<TranscriptCheck | null>,
) {
  const optimistic = useConversationOptimistic(conversationName);
  const failed = useConversationFailed(conversationName);
  const reconcile = useComposerStore((state) => state.reconcileEchoes);
  const markUnknown = useComposerStore((state) => state.markDeliveryUnknown);
  const markNotFoundInTranscript = useComposerStore((state) => state.markNotFoundInTranscript);
  const [checkRetry, setCheckRetry] = useState(0);
  useEffect(() => {
    reconcile(conversationName, messages, subagents);
  }, [conversationName, messages, subagents, optimistic, failed, reconcile]);
  useEffect(() => {
    // A held message (PAN-4278) is waiting on purpose, not stalled.
    const pending = optimistic.find((message) => !message.acknowledged && message.deliveryState !== 'unknown' && message.deliveryState !== 'held');
    if (!pending) return;
    const timer = setTimeout(() => markUnknown(conversationName, pending.id),
      Math.max(0, Date.parse(pending.createdAt) + TURN_STALL_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [conversationName, optimistic, markUnknown]);
  // A message queued behind a long tool call is legitimately unrendered until
  // consumed — gate on `streaming` so a busy conversation never mislabels a
  // message that's simply waiting its turn (PAN-4247).
  useEffect(() => {
    if (streaming) return;
    const pending = optimistic.find((message) => message.acknowledged && message.deliveryState === 'accepted');
    if (!pending) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const expire = async () => {
      if (checkTranscript) {
        const fresh = await checkTranscript();
        if (cancelled) return;
        if (!fresh) {
          retryTimer = setTimeout(() => setCheckRetry((n) => n + 1), TURN_STALL_MS);
          return;
        }
        reconcile(conversationName, fresh.messages, fresh.subagents ?? []);
        const stillUnmatched = useComposerStore.getState().byConversation[conversationName]?.optimistic
          .some((message) => message.id === pending.id && message.deliveryState === 'accepted');
        // The agent is working, so the message may still be queued behind a tool call.
        if (!stillUnmatched || fresh.streaming) return;
      }
      markNotFoundInTranscript(conversationName, pending.id);
    };
    const timer = setTimeout(() => { void expire(); },
      Math.max(0, Date.parse(pending.createdAt) + TURN_STALL_MS - Date.now()));
    return () => { cancelled = true; clearTimeout(timer); clearTimeout(retryTimer); };
  }, [conversationName, optimistic, streaming, markNotFoundInTranscript, checkTranscript, reconcile, checkRetry]);
  return optimistic;
}
