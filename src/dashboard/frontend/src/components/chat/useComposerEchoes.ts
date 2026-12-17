import { useEffect, useRef, useState } from 'react';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { hasToolResult } from '@overdeck/contracts';
import type { ChatMessage, SubagentSummary } from './chat-types';
import type { MessagesResponse } from './messagesQuery';
import { useComposerStore, useConversationOptimistic, useConversationFailed } from '../../lib/composerStore';
import { TURN_STALL_MS } from '../../lib/workingPhase';
import { deriveConnectionPhase, useConnectionPhase, useConnectionState } from '../../lib/connectionState';

/** PAN-6644: a tool call still running holds the transcript file unchanged, so the server's 5 s `streaming` heuristic reads false mid-turn. */
export const PENDING_TOOL_BUSY_MS = 30 * 60_000;

/** True when the newest work-log entry is a tool call with no result, not older than the last message, started under PENDING_TOOL_BUSY_MS ago. */
export function hasRunningTool(fresh: Pick<MessagesResponse, 'messages' | 'workLog'>, nowMs = Date.now()): boolean {
  const last = fresh.workLog?.[fresh.workLog.length - 1];
  if (!last || last.tone !== 'tool' || hasToolResult(last)) return false;
  const startedAt = Date.parse(last.createdAt);
  if (Number.isNaN(startedAt) || nowMs - startedAt >= PENDING_TOOL_BUSY_MS) return false;
  const lastMessage = fresh.messages[fresh.messages.length - 1];
  const messageAt = lastMessage ? Date.parse(lastMessage.createdAt) : Number.NaN;
  return Number.isNaN(messageAt) || startedAt >= messageAt;
}

/** Where the stall timer reads the transcript from the server: the panel's messages query. */
export interface TranscriptSource {
  queryClient: QueryClient;
  queryKey: QueryKey;
  queryFn: (context: { signal?: AbortSignal }) => Promise<MessagesResponse>;
}

/** A fresh server read of the transcript, or null when the read failed. */
async function readTranscript({ queryClient, queryKey, queryFn }: TranscriptSource): Promise<MessagesResponse | null> {
  try {
    // staleTime: 0, because fetchQuery otherwise returns fresh cached data without calling queryFn.
    return await queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0 });
  } catch {
    return null;
  }
}

/**
 * A display delay alone cannot prove delivery failed, even across compaction
 * boundaries — so an accepted bubble only ever moves to the not-found outbox
 * after it stays unmatched for TURN_STALL_MS AND the conversation is not
 * busy: not `streaming` (PAN-4247) and not mid-tool-call per `hasRunningTool`
 * (PAN-6644, for a long tool call the 5 s `streaming` heuristic misses) — a
 * message queued behind either is legitimately unrendered until consumed.
 *
 * The live feed can also be stale (for example across a dashboard reload), and
 * then `messages` and `streaming` describe an old transcript. So when the stall
 * timer expires, the hook reads the transcript from the server first (through
 * `transcriptSource`, the panel's messages query):
 * the bubble moves to the outbox only when that fresh read still has no record
 * of it and the agent is idle. A failed read proves nothing, so the check runs
 * again after another TURN_STALL_MS.
 */
export function useComposerEchoes(
  conversationName: string,
  messages: ChatMessage[],
  subagents: SubagentSummary[] = [],
  streaming = false,
  transcriptSource?: TranscriptSource,
) {
  // Depend on the parts, not the object, so a caller may build it inline.
  const sourceClient = transcriptSource?.queryClient;
  const sourceKey = transcriptSource?.queryKey;
  const sourceFn = transcriptSource?.queryFn;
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
    // A live feed can also be disconnected, not merely stale — the phone
    // losing its connection to the machine (PAN-6644) proves nothing either
    // way, so the check defers instead of marking not-found.
    const connectionNotLive = () => deriveConnectionPhase(useConnectionState.getState()) !== 'live';
    const expire = async () => {
      if (connectionNotLive()) {
        retryTimer = setTimeout(() => setCheckRetry((n) => n + 1), TURN_STALL_MS);
        return;
      }
      if (sourceClient && sourceKey && sourceFn) {
        const fresh = await readTranscript({ queryClient: sourceClient, queryKey: sourceKey, queryFn: sourceFn });
        if (cancelled) return;
        if (!fresh) {
          retryTimer = setTimeout(() => setCheckRetry((n) => n + 1), TURN_STALL_MS);
          return;
        }
        reconcile(conversationName, fresh.messages, fresh.subagents ?? []);
        const stillUnmatched = useComposerStore.getState().byConversation[conversationName]?.optimistic
          .some((message) => message.id === pending.id && message.deliveryState === 'accepted');
        if (!stillUnmatched || fresh.streaming) return;
        // The agent is working, so the message may still be queued behind a tool
        // call — recheck once the tool may have passed PENDING_TOOL_BUSY_MS, since
        // nothing else re-runs this effect while the same tool call stays open
        // (CodeRabbit PAN-6644 PR #6646, thread 4954936932).
        if (hasRunningTool(fresh)) {
          retryTimer = setTimeout(() => setCheckRetry((n) => n + 1), TURN_STALL_MS);
          return;
        }
      }
      if (connectionNotLive()) {
        retryTimer = setTimeout(() => setCheckRetry((n) => n + 1), TURN_STALL_MS);
        return;
      }
      markNotFoundInTranscript(conversationName, pending.id);
    };
    const timer = setTimeout(() => { void expire(); },
      Math.max(0, Date.parse(pending.createdAt) + TURN_STALL_MS - Date.now()));
    return () => { cancelled = true; clearTimeout(timer); clearTimeout(retryTimer); };
  }, [conversationName, optimistic, streaming, markNotFoundInTranscript, sourceClient, sourceKey, sourceFn, reconcile, checkRetry]);
  // PAN-6644 WI-4: a reconnect can land after the phone's live feed missed
  // the delivery entirely, so re-read the transcript once on every
  // non-live→live transition while something is still waiting on it.
  const phase = useConnectionPhase();
  const previousPhase = useRef(phase);
  useEffect(() => {
    const was = previousPhase.current;
    previousPhase.current = phase;
    if (was === 'live' || phase !== 'live') return;
    if (!sourceClient || !sourceKey || !sourceFn) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // A failed read proves nothing, so retry rather than leave a not-found/
    // delivery-unknown entry stuck until some unrelated reconcile clears it
    // (CodeRabbit PAN-6644 PR #6646, thread 4954936957); each attempt re-checks
    // whether anything is still waiting, so the retries stop on their own.
    const attempt = () => {
      const slice = useComposerStore.getState().byConversation[conversationName];
      const waiting = (slice?.optimistic.length ?? 0) > 0
        || (slice?.failed ?? []).some((f) => f.kind === 'prompt' && (f.notFoundInTranscript || f.deliveryUnknown));
      if (!waiting) return;
      void readTranscript({ queryClient: sourceClient, queryKey: sourceKey, queryFn: sourceFn }).then((fresh) => {
        if (cancelled) return;
        if (!fresh) {
          retryTimer = setTimeout(attempt, TURN_STALL_MS);
          return;
        }
        reconcile(conversationName, fresh.messages, fresh.subagents ?? []);
      });
    };
    attempt();
    return () => { cancelled = true; clearTimeout(retryTimer); };
  }, [phase, conversationName, sourceClient, sourceKey, sourceFn, reconcile]);
  return optimistic;
}
