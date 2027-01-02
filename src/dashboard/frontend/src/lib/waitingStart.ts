/**
 * PAN-8316: the message that the first screen holds until it has gone out, and the account it goes to.
 * The server decides both and pushes them with the small page statuses.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { StartAccount, StartAccountChoice, WaitingStartState } from '@overdeck/contracts';
import { applyDefaultConversationModel } from '../components/chat/defaultConversationModel';
import { usePageStatusPolling } from './pageStatusPush';
import { forgetSettingsRead } from './settingsRead';
import { noteAccountChoice, SIGN_IN_QUERY_KEY } from './signIn';
import { dashboardMutationJsonHeaders } from './wsTransport';

export const WAITING_START_QUERY_KEY = ['waiting-start'] as const;

export async function fetchWaitingStart(): Promise<WaitingStartState> {
  const res = await fetch('/api/waiting-start');
  if (!res.ok) throw new Error(`GET /api/waiting-start failed: ${res.status}`);
  return res.json();
}

export function useWaitingStart(enabled = true) {
  return useQuery({
    queryKey: WAITING_START_QUERY_KEY,
    queryFn: fetchWaitingStart,
    staleTime: 60_000,
    retry: false,
    enabled,
    ...usePageStatusPolling('waitingStart', 60_000),
  });
}

interface AccountChoice {
  /** Null: another account than the one chosen before, so the question comes again. */
  account: StartAccount | null;
  /** The conversation whose message goes to it. Without one only the default changes. */
  conversation?: string | undefined;
  /** Nobody clicked: a default model that somebody saved meanwhile stays, and no sign-in page opens (PAN-8322). */
  automatic?: true | undefined;
}

/** Null: there is nothing to choose. The message does not wait any more or may have gone out, or the default is set. */
async function postChoice({ account, conversation, automatic }: AccountChoice): Promise<StartAccountChoice | null> {
  const res = await fetch('/api/start-account', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ account, conversation, automatic }),
  });
  if (res.ok) return res.json();
  const { code } = await res.json().catch(() => ({})) as { code?: string };
  if (code === 'already-started' || code === 'being-sent' || code === 'default-set') return null;
  throw new Error(`POST /api/start-account failed: ${res.status}`);
}

export function useChooseAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: postChoice,
    onSuccess: async (choice, { account, conversation, automatic }) => {
      if (!automatic) noteAccountChoice(choice && account, conversation);
      if (!choice && automatic) return queryClient.invalidateQueries({ queryKey: ['prerequisites'] });
      if (!choice) return queryClient.invalidateQueries({ queryKey: WAITING_START_QUERY_KEY });
      // A read that began before the choice must not bring the question back.
      await queryClient.cancelQueries({ queryKey: WAITING_START_QUERY_KEY });
      queryClient.setQueryData(WAITING_START_QUERY_KEY, { waiting: choice.waiting } satisfies WaitingStartState);
      // The sign-in can be on the screen already, and then only a new read opens its page.
      void queryClient.invalidateQueries({ queryKey: SIGN_IN_QUERY_KEY });
      forgetSettingsRead();
      if (choice.model) applyDefaultConversationModel(choice.model);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      // Who waits for the choice then finds a report that knows it.
      await queryClient.invalidateQueries({ queryKey: ['prerequisites'] });
    },
    // Another account can be on offer by now.
    onError: () => { void queryClient.invalidateQueries({ queryKey: ['prerequisites'] }); },
  });
}
