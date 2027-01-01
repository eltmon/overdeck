/**
 * PAN-8194 WI-4: the client for the accounts a managed bot is connected to, `/api/managed-bots/routes`. Only the operator, signed in
 * here, reads and changes them.
 */
import { useQuery } from '@tanstack/react-query';
import { isManagedBotChatRoute, type ManagedBotRouteChange, type ManagedBotRouteConnection, type ManagedBotRouteDeliveries, type ManagedBotRouteDeliveryView, type ManagedBotRouteInput, type ManagedBotRoutePreview, type ManagedBotRoutesOverview, type ManagedBotRouteView } from '@overdeck/contracts';

import { loadChatPlaces } from '../chat/chatTies/chatTiesApi';
import { isMessenger, loadMessengerPlaces } from './managedBotMessengersApi';
import { ManagedBotChatError, postOnce, read, type Unsent } from './managedBotChatsApi';
import { type ManagedBotAnswer, unreachable } from './managedBotsApi';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export const MANAGED_BOT_ROUTES_QUERY_KEY = ['managed-bot-routes'] as const;
const ROUTES = '/api/managed-bots/routes';
// `networkMode`: a browser without a network must say that it cannot reach Overdeck. The server keeps the list of accounts, so this asks no service.
const LIVE = { refetchInterval: 5000, retry: false, networkMode: 'always' } as const;

export const WHAT_WORDS: Record<ManagedBotRouteDeliveryView['what'], string> = { answer: 'Answer', file: 'File', notes: 'Notes on the change', line: 'Short note' };
export const STATE_WORDS: Record<ManagedBotRouteDeliveryView['state'], string> = {
  waiting: 'Waits to be sent', delivered: 'Delivered', unknown: 'Nobody knows whether it arrived', failed: 'Could not be sent', blocked: 'Not sent', held: 'Waits for you in To approve',
};

async function loadRoutes(): Promise<ManagedBotRoutesOverview> {
  const overview = await read<Partial<ManagedBotRoutesOverview>>(ROUTES);
  if (!Array.isArray(overview.routes) || !Array.isArray(overview.connections)) throw new ManagedBotChatError('Overdeck gave no list of connected accounts.', null);
  return overview as ManagedBotRoutesOverview;
}

export const useManagedBotRoutes = () => useQuery({ queryKey: MANAGED_BOT_ROUTES_QUERY_KEY, queryFn: loadRoutes, ...LIVE });

export const useManagedBotRouteDeliveries = (routeId: string) =>
  useQuery({ queryKey: [...MANAGED_BOT_ROUTES_QUERY_KEY, routeId, 'deliveries'], queryFn: () => read<ManagedBotRouteDeliveries>(`${ROUTES}/${routeId}/deliveries`), ...LIVE });

/** What the thread of one chat got, or did not get. */
export const useManagedBotChatDeliveries = (chatId: string) =>
  useQuery({ queryKey: [...MANAGED_BOT_ROUTES_QUERY_KEY, 'chat', chatId], queryFn: () => read<ManagedBotRouteDeliveries>(`/api/managed-bots/chats/${chatId}/deliveries`), ...LIVE });

/** The channels, spaces or groups of a chat that Overdeck is in. */
export function useManagedBotRoutePlaces({ provider, installationId }: ManagedBotRouteConnection) {
  return useQuery({
    queryKey: [...MANAGED_BOT_ROUTES_QUERY_KEY, 'places', provider, installationId],
    queryFn: () => (isMessenger(provider) ? loadMessengerPlaces(provider, installationId) : loadChatPlaces(provider as 'slack' | 'google-chat', installationId)),
    enabled: isManagedBotChatRoute(provider),
    staleTime: 60_000, retry: false, networkMode: 'always',
  });
}

/** What connecting would do. Sends no message to anybody and saves nothing. */
export async function previewManagedBotRoute(botId: string, route: Omit<ManagedBotRouteInput, 'operationId'>): Promise<ManagedBotAnswer<ManagedBotRoutePreview>> {
  try {
    const response = await fetch(`/api/managed-bots/${botId}/routes/preview`, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(route) });
    const body = (await response.json().catch(() => null)) as (ManagedBotRoutePreview & { error?: string; code?: string }) | null;
    if (response.ok && body) return { ok: true, value: body };
    return { ok: false, failure: { code: body?.code ?? 'request-failed', error: body?.error ?? `Request failed (${response.status})` } };
  } catch {
    return unreachable;
  }
}

export const connectManagedBotRoute = (botId: string, route: Omit<ManagedBotRouteInput, 'operationId'>) => postOnce<ManagedBotRouteView>(`/api/managed-bots/${botId}/routes`, 'route', route);

export const changeManagedBotRoute = (routeId: string, change: Unsent<ManagedBotRouteChange>) => postOnce<ManagedBotRouteView>(`${ROUTES}/${routeId}/change`, 'route', change);
