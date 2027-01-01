/**
 * PAN-8194 WI-4: the client for the accounts a managed bot is connected to, `/api/managed-bots/routes`. Only the operator, signed in
 * here, reads and changes them.
 */
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotRouteChange, ManagedBotRouteConnection, ManagedBotRouteDeliveries, ManagedBotRouteInput, ManagedBotRoutePreview, ManagedBotRoutesOverview, ManagedBotRouteView } from '@overdeck/contracts';

import { loadChatPlaces } from '../chat/chatTies/chatTiesApi';
import { ManagedBotChatError, postOnce, read, type Unsent } from './managedBotChatsApi';
import { type ManagedBotAnswer, unreachable } from './managedBotsApi';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export const MANAGED_BOT_ROUTES_QUERY_KEY = ['managed-bot-routes'] as const;
const ROUTES = '/api/managed-bots/routes';
// `networkMode`: a browser without a network must say that it cannot reach Overdeck. The server keeps the list of accounts, so this asks no service.
const LIVE = { refetchInterval: 5000, retry: false, networkMode: 'always' } as const;

async function loadRoutes(): Promise<ManagedBotRoutesOverview> {
  const overview = await read<Partial<ManagedBotRoutesOverview>>(ROUTES);
  if (!Array.isArray(overview.routes) || !Array.isArray(overview.connections)) throw new ManagedBotChatError('Overdeck gave no list of connected accounts.', null);
  return overview as ManagedBotRoutesOverview;
}

export const useManagedBotRoutes = () => useQuery({ queryKey: MANAGED_BOT_ROUTES_QUERY_KEY, queryFn: loadRoutes, ...LIVE });

export const useManagedBotRouteDeliveries = (routeId: string) =>
  useQuery({ queryKey: [...MANAGED_BOT_ROUTES_QUERY_KEY, routeId, 'deliveries'], queryFn: () => read<ManagedBotRouteDeliveries>(`${ROUTES}/${routeId}/deliveries`), ...LIVE });

/** The channels or spaces of a chat that Overdeck is in. */
export function useManagedBotRoutePlaces(connection: ManagedBotRouteConnection | null) {
  const { provider, installationId } = connection ?? { provider: null, installationId: '' };
  return useQuery({
    queryKey: [...MANAGED_BOT_ROUTES_QUERY_KEY, 'places', provider, installationId],
    queryFn: () => loadChatPlaces(provider as 'slack' | 'google-chat', installationId),
    enabled: provider === 'slack' || provider === 'google-chat',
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
