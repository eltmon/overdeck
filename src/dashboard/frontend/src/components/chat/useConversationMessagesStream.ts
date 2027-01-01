import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Stream } from 'effect';
import { getHarnessBehavior, isAgentSessionName, WS_METHODS } from '@overdeck/contracts';
import type { PanRpcProtocolClient } from '../../lib/wsTransport';
import { transportForConversation } from '../../lib/linkedConversation';
import { fetchWithTimeout } from '../../lib/apiFetch';
import type { Conversation } from '../CommandDeck/ConversationList';
import type { BackgroundTaskOutput, ChatMessage, CompactBoundary, ContextUsage, ConversationEvent, ConversationWindow, ProposedPlan, SubagentSummary, WorkLogEntry } from './chat-types';
import { mergeWindowIntoCache, resumePayloadFromCache } from './conversationHistory';
import { mergeFetchedMessages, retryHistoryRead } from './messagesQuery';

export const conversationMessagesQueryKey = (name: string) => ['conversation-messages', name] as const;
export const subagentTranscriptQueryKey = (name: string, agentId: string) => ['conversation-messages', name, 'subagent', agentId] as const;


function allSequencesAfter<T extends { sequence?: number }>(sequence: number, items: T[]): boolean {
  let lastSequence = sequence;
  for (const item of items) {
    if (typeof item.sequence !== 'number' || item.sequence <= lastSequence) return false;
    lastSequence = item.sequence;
  }
  return true;
}

function mergeById<T extends { id: string; sequence?: number }>(previous: T[], next: T[]): T[] {
  if (next.length === 0) return previous;
  if (previous.length === 0) return next;

  const previousLast = previous[previous.length - 1]!;
  const nextFirst = next[0]!;

  if (nextFirst.id === previousLast.id) {
    const replaced = [...previous.slice(0, -1), nextFirst];
    const rest = next.slice(1);
    if (rest.length === 0) return replaced;
    if (typeof nextFirst.sequence === 'number' && allSequencesAfter(nextFirst.sequence, rest)) {
      return [...replaced, ...rest];
    }
  } else if (typeof previousLast.sequence === 'number' && allSequencesAfter(previousLast.sequence, next)) {
    return [...previous, ...next];
  }

  const existingIds = new Set(previous.map((item) => item.id));
  if (next.every((item) => !existingIds.has(item.id))) {
    return [...previous, ...next];
  }

  const merged = new Map<string, T>();
  for (const item of previous) merged.set(item.id, item);
  for (const item of next) merged.set(item.id, item);
  return Array.from(merged.values());
}

export interface ConversationMessagesCache {
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  streaming: boolean;
  subagents?: SubagentSummary[];
  /** PAN-6386: background Bash tasks, upserted by `toolUseId`; newest 50 kept. */
  backgroundTasks?: BackgroundTaskOutput[];
  discovering?: boolean;
  totalCost?: number;
  proposedPlan?: ProposedPlan;
  compactBoundaries?: CompactBoundary[];
  compacting?: boolean;
  contextUsage?: ContextUsage | null;
  /** PAN-4558: cursor and transcript id of the loaded window; older rows page in from `history.cursor`. */
  history?: ConversationWindow;
}

const BACKGROUND_TASKS_MAX = 50;

/** Replaces entries with the same `toolUseId` in place, appends new ones, keeps the last 50. */
export function mergeBackgroundTasks(
  previous: BackgroundTaskOutput[] | undefined,
  incoming: BackgroundTaskOutput[],
): BackgroundTaskOutput[] {
  const merged = new Map<string, BackgroundTaskOutput>();
  for (const task of previous ?? []) merged.set(task.toolUseId, task);
  for (const task of incoming) merged.set(task.toolUseId, task);
  const all = Array.from(merged.values());
  return all.length > BACKGROUND_TASKS_MAX ? all.slice(all.length - BACKGROUND_TASKS_MAX) : all;
}

export function applyConversationMessagesEvent(
  previous: ConversationMessagesCache | undefined,
  event: ConversationEvent,
): ConversationMessagesCache {
  if (event.kind === 'discovering') {
    if (previous?.discovering) return previous;
    return {
      messages: previous?.messages ?? [],
      workLog: previous?.workLog ?? [],
      streaming: previous?.streaming ?? true,
      ...previous,
      discovering: true,
    };
  }
  if (event.kind === 'subagents') {
    return {
      messages: previous?.messages ?? [],
      workLog: previous?.workLog ?? [],
      streaming: previous?.streaming ?? true,
      ...previous,
      subagents: event.subagents,
    };
  }
  if (event.kind === 'backgroundTasks') {
    return {
      messages: previous?.messages ?? [],
      workLog: previous?.workLog ?? [],
      streaming: previous?.streaming ?? true,
      ...previous,
      backgroundTasks: mergeBackgroundTasks(previous?.backgroundTasks, event.tasks),
    };
  }

  // Claude Code JSONL writes complete message/tool records per line, not raw
  // provider token chunks. The first event is a full snapshot; subsequent live
  // events are message/tool deltas from appended JSONL bytes. Merge deltas
  // locally so the hot path does not ship the full transcript on every append.
  const isSnapshot = event.snapshot !== false;
  // A snapshot is meant to be the authoritative full transcript, but the server
  // can transiently emit an empty/partial snapshot (WS reconnect, session
  // re-resolve, or a brief read failure) that would blank or truncate a
  // populated conversation mid-view ("How can I help you?" / only-last-parts).
  // Live Claude transcripts are append-only — compaction is recorded as
  // boundaries, not message removal — so never let a snapshot SHRINK what we
  // already have; merge instead, preserving history while still adopting any
  // new records the snapshot carries.
  const snapshotShrinks =
    isSnapshot && !event.reset && event.messages.length < (previous?.messages.length ?? 0);
  const replaceFromSnapshot = isSnapshot && !snapshotShrinks;
  // PAN-4558: a windowed snapshot replaces only the rows from its cursor on,
  // keeping older rows the user paged in.
  const rows = event.window
    ? mergeWindowIntoCache(previous, event)
    : replaceFromSnapshot
      ? { messages: event.messages, workLog: event.workLog, history: undefined }
      : {
          messages: mergeById(previous?.messages ?? [], event.messages),
          workLog: mergeById(previous?.workLog ?? [], event.workLog),
          history: previous?.history,
        };
  // PAN-6386: a fork switch sends a reset (or a windowed snapshot naming a
  // different transcript) carrying copied Bash toolUseIds from the parent
  // session; keeping the parent's background tasks would show the parent's
  // output on the fork's cards, so they are cleared and the server re-sends
  // the fork's own tasks after the reset.
  const transcriptChanged =
    event.window?.transcript !== undefined
    && previous?.history?.transcript !== undefined
    && event.window.transcript !== previous.history.transcript;
  const clearBackgroundTasks = event.reset === true || transcriptChanged;
  return {
    ...previous,
    ...rows,
    streaming: event.streaming,
    totalCost: event.totalCost ?? previous?.totalCost,
    proposedPlan: event.metadataSnapshot ? event.proposedPlan : event.proposedPlan ?? previous?.proposedPlan,
    compactBoundaries: event.metadataSnapshot || replaceFromSnapshot || event.window
      ? event.compactBoundaries
      : mergeById(previous?.compactBoundaries ?? [], event.compactBoundaries ?? []),
    contextUsage: 'contextUsage' in event ? event.contextUsage : previous?.contextUsage,
    discovering: false,
    backgroundTasks: clearBackgroundTasks ? undefined : previous?.backgroundTasks,
  };
}

function resumeField(cache: ConversationMessagesCache | undefined) {
  const resume = resumePayloadFromCache(cache);
  return resume ? { resume } : {};
}

export function shouldStreamConversationMessages(conversation: Pick<Conversation, 'name' | 'harness' | 'sessionAlive'> & { id?: number; endedAt?: string | null }): boolean {
  // Real DB conversations (id >= 0) stream for every transcript-backed harness
  // as soon as the row exists and the conversation has NOT ended. We intentionally
  // do NOT gate on `sessionAlive`: a freshly-created conversation reports
  // sessionAlive:false until its background spawn finishes, and gating here left
  // the feed frozen (no stream, no HTTP poll) until a full page reload. The server's
  // subscribe handler tolerates a not-yet-written session file (it polls until the
  // transcript appears, then emits the full snapshot), so subscribing early is safe
  // and self-heals the view the instant the runtime writes — no reload. Ended
  // conversations stay on the one-shot HTTP path (historical view; no live tail).
  // Claude Code uses the incremental JSONL stream; pi/codex use snapshot + delta
  // streams — polling those every 2s is visibly stale during fast turns.
  if (conversation.id !== undefined && conversation.id >= 0) {
    if (conversation.endedAt) return false;
    if (conversation.harness == null) return true;
    const behavior = getHarnessBehavior(conversation.harness);
    return behavior.supportsConversationStreaming || behavior.supportsPatchProjection;
  }
  // Synthetic agent sessions have no conversations-table row, but the RPC
  // stream resolves them from durable agent state and tails every supported
  // harness while live. Historical reads remain one-shot HTTP.
  if (!conversation.sessionAlive) return false;
  const behavior = getHarnessBehavior(conversation.harness);
  const streamable = behavior.supportsConversationStreaming || behavior.supportsPatchProjection;
  return isAgentSessionName(conversation.name ?? '') && streamable;
}

export function useConversationMessagesStream(
  conversation: Pick<Conversation, 'name' | 'harness' | 'sessionAlive'> & { id?: number; endedAt?: string | null },
  disabled = false,
): { enabled: boolean; receivedFirstPayload: boolean } {
  const queryClient = useQueryClient();
  const enabled = !disabled && shouldStreamConversationMessages(conversation);
  // The server picks the transcript reader by the row's program at subscribe time, and a waiting
  // conversation can still get another program (PAN-8316).
  const streamIdentity = `${enabled ? 'enabled' : 'disabled'}:${conversation.harness ?? ''}:${conversation.name}`;
  const [firstPayloadIdentity, setFirstPayloadIdentity] = useState<string | null>(null);
  const receivedFirstPayload = firstPayloadIdentity === streamIdentity;

  useLayoutEffect(() => {
    setFirstPayloadIdentity(null);
  }, [streamIdentity]);

  useEffect(() => {
    if (!enabled) return;

    const queryKey = conversationMessagesQueryKey(conversation.name);
    const { transport, subscribeName } = transportForConversation(conversation.name);
    const unsubscribe = transport.subscribe(
      (client) =>
        (client as PanRpcProtocolClient)[WS_METHODS.subscribeConversationMessages]({
          conversationName: subscribeName,
          // Read at every (re)subscribe so the server sends only rows this cache lacks.
          ...resumeField(queryClient.getQueryData<ConversationMessagesCache>(queryKey)),
        }) as Stream.Stream<ConversationEvent, Error>,
      (event) => {
        setFirstPayloadIdentity(streamIdentity);
        queryClient.setQueryData<ConversationMessagesCache>(queryKey, (previous) =>
          applyConversationMessagesEvent(previous, event));
      },
    );

    return () => {
      unsubscribe();
    };
  }, [conversation.name, enabled, queryClient, streamIdentity]);

  return { enabled, receivedFirstPayload };
}

export function useSubagentTranscript(
  conversation: Pick<Conversation, 'name' | 'harness' | 'sessionAlive'> & { id?: number; endedAt?: string | null },
  agentId: string | null,
) {
  const queryClient = useQueryClient();
  const streaming = agentId !== null && shouldStreamConversationMessages(conversation);
  const queryKey = useMemo(
    () => subagentTranscriptQueryKey(conversation.name, agentId ?? ''),
    [agentId, conversation.name],
  );

  useEffect(() => {
    if (!agentId || !streaming) return;

    void queryClient.cancelQueries({ queryKey });
    const { transport, subscribeName } = transportForConversation(conversation.name);
    const unsubscribe = transport.subscribe(
      (client) =>
        (client as PanRpcProtocolClient)[WS_METHODS.subscribeConversationMessages]({
          conversationName: subscribeName,
          agentId,
          ...resumeField(queryClient.getQueryData<ConversationMessagesCache>(queryKey)),
        }) as Stream.Stream<ConversationEvent, Error>,
      (event) => {
        queryClient.setQueryData<ConversationMessagesCache>(queryKey, (previous) =>
          applyConversationMessagesEvent(previous, event));
      },
    );
    return () => unsubscribe();
  }, [agentId, conversation.name, queryClient, queryKey, streaming]);

  useEffect(() => {
    if (!agentId) return;
    return () => queryClient.removeQueries({ queryKey, exact: true });
  }, [agentId, queryClient, queryKey]);

  return useQuery<ConversationMessagesCache>({
    queryKey,
    queryFn: async ({ signal }) => {
      const response = await fetchWithTimeout(
        `/api/conversations/${encodeURIComponent(conversation.name)}/messages?agentId=${encodeURIComponent(agentId ?? '')}`,
        { signal },
      );
      if (!response.ok) throw new Error('Failed to fetch subagent messages');
      const fetched = await response.json() as ConversationMessagesCache & { window?: ConversationWindow };
      return mergeFetchedMessages(queryClient.getQueryData<ConversationMessagesCache>(queryKey), fetched);
    },
    retry: retryHistoryRead,
    enabled: agentId !== null && !streaming,
  });
}
