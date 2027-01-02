/**
 * PAN-8319: whether the opened conversation shows in the simple view. It does when it began there and has a folder of
 * its own; the server says so by `GET …/result`, and 404 means the full page. Until both answers are here the page
 * stays empty and the frame stays away, so the full Overdeck never flashes up.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ThingResult } from '@overdeck/contracts';
import type { Conversation } from '../components/CommandDeck/conversation-types';
import { conversationQuery } from '../components/CommandDeck/usePriorityConversation';
import { useWaitingStart } from '../lib/waitingStart';
import { thingResultQuery, thingResultQueryKey } from '../components/home/simple/useThingResult';

/** No list of conversations is mounted here that would keep the row fresh. */
const ROW_POLL_MS = 3_000;

/** Null: the full page. */
export type SimpleConversationState = null | 'pending' | { conversation: Conversation; result: ThingResult };

/** `id`: the id or name in the address, or null when the view is not simple or the address is another one. */
export function useSimpleConversation(id: string | null): SimpleConversationState {
  const queryClient = useQueryClient();
  const row = useQuery({
    ...conversationQuery(id),
    enabled: id !== null,
    refetchInterval: ({ state }) => (state.data && queryClient.getQueryData(thingResultQueryKey(state.data.name)) ? ROW_POLL_MS : false),
  });
  const conversation = row.data;
  const here = conversation !== undefined && (conversation.origin === undefined || conversation.origin === 'local');
  const waits = here && Boolean(conversation.startWait);
  const thing = useQuery({ ...thingResultQuery(here ? conversation.name : ''), enabled: id !== null && here });
  const { data: firstScreen, isError: unknown } = useWaitingStart(id !== null && waits);
  // The first screen shows only the newest message of its own that has not gone out.
  const onFirstScreen = waits && firstScreen?.waiting?.name === conversation.name;

  useEffect(() => {
    if (id !== null && onFirstScreen) window.location.replace('/');
  }, [id, onFirstScreen]);

  if (id === null) return null;
  if (!conversation) return row.isError ? null : 'pending';
  if (!here) return null;
  if (thing.data === null) return null;
  if (waits) return (firstScreen && !onFirstScreen) || unknown ? null : 'pending';
  if (thing.data) return { conversation, result: thing.data };
  return thing.isError ? null : 'pending';
}
