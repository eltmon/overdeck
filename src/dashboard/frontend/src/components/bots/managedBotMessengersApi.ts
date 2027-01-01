/**
 * PAN-8195 WI-3: the client for the Telegram and Discord bots that the operator connects with a token, `/api/managed-bots/messengers`.
 * Only the operator, signed in here, reads and changes them. A token goes to the server once and is kept in no cache here.
 */
import { useQuery } from '@tanstack/react-query';
import {
  MANAGED_BOT_MESSENGER_PROVIDERS, type ManagedBotMessengerChange, type ManagedBotMessengerCheck, type ManagedBotMessengerCode, type ManagedBotMessengerCodeInput, type ManagedBotMessengerInput,
  managedBotMessengerKey, type ManagedBotMessengerProvider, type ManagedBotMessengersOverview, type ManagedBotMessengerView,
} from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { ManagedBotChatError, post, postOnce, read, type Unsent } from './managedBotChatsApi';
import { type ManagedBotAnswer, unreachable } from './managedBotsApi';

export const MANAGED_BOT_MESSENGERS_QUERY_KEY = ['managed-bot-messengers'] as const;
const MESSENGERS = '/api/managed-bots/messengers';
export const SERVICE_NAMES: Record<ManagedBotMessengerProvider, string> = { telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages' };

export const isMessenger = (provider: string): provider is ManagedBotMessengerProvider => (MANAGED_BOT_MESSENGER_PROVIDERS as readonly string[]).includes(provider);

async function loadMessengers(): Promise<readonly ManagedBotMessengerView[]> {
  const { messengers } = await read<Partial<ManagedBotMessengersOverview>>(MESSENGERS);
  if (!Array.isArray(messengers)) throw new ManagedBotChatError('Overdeck gave no list of Telegram and Discord bots.', null);
  return messengers as readonly ManagedBotMessengerView[];
}

// `networkMode`: a browser without a network must say that it cannot reach Overdeck. This asks neither service.
export const useManagedBotMessengers = () => useQuery({ queryKey: MANAGED_BOT_MESSENGERS_QUERY_KEY, queryFn: loadMessengers, refetchInterval: 3000, retry: false, networkMode: 'always' });

/** The groups, servers and channels in which this bot was seen. */
export async function loadMessengerPlaces(provider: ManagedBotMessengerProvider, installationId: string): Promise<{ readonly places: readonly { readonly place: string; readonly placeLabel: string }[]; readonly truncated: boolean }> {
  const messenger = (await loadMessengers()).find((candidate) => candidate.provider === provider && candidate.installationId === installationId);
  return { places: (messenger?.places ?? []).map(({ id, label }) => ({ place: id, placeLabel: label })), truncated: false };
}

/** For an answer that is the value itself. */
async function ask<T>(path: string, body: object): Promise<ManagedBotAnswer<T>> {
  try {
    const response = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    const value = (await response.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
    if (response.ok && value) return { ok: true, value };
    return { ok: false, failure: { code: value?.code ?? 'request-failed', error: value?.error ?? `Request failed (${response.status})` } };
  } catch {
    return unreachable;
  }
}

/** Whose token it is. Changes nothing, here or at the service. */
export const checkMessengerToken = (provider: ManagedBotMessengerProvider, token: string) => ask<ManagedBotMessengerCheck>(`${MESSENGERS}/check`, { provider, token });

/** The caller keeps the operation id, because `postOnce` would keep the token with it. */
export const connectMessenger = (input: ManagedBotMessengerInput) => post<ManagedBotMessengerView>(MESSENGERS, 'messenger', input);

const pathOf = (messenger: ManagedBotMessengerView): string => `${MESSENGERS}/${managedBotMessengerKey(messenger)}`;

export const changeMessenger = (messenger: ManagedBotMessengerView, change: Unsent<ManagedBotMessengerChange>) => postOnce<ManagedBotMessengerView>(`${pathOf(messenger)}/change`, 'messenger', change);

export const makeMessengerCode = (messenger: ManagedBotMessengerView, input: ManagedBotMessengerCodeInput) => ask<ManagedBotMessengerCode>(`${pathOf(messenger)}/code`, input);

/** One fixed sentence, to the operator alone. */
export const testMessenger = (messenger: ManagedBotMessengerView) => postOnce<string>(`${pathOf(messenger)}/test`, 'sentTo', {});
