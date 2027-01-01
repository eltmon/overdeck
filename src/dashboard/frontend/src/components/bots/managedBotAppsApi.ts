/** PAN-8197 WI-3: the client for the accounts that the operator connects for a managed bot, and the words for them. */
import { useQuery } from '@tanstack/react-query';
import {
  MANAGED_BOT_COMPOSIO_HOST, MANAGED_BOT_GOOGLE_ACCESS, type ManagedBotApp, type ManagedBotAppAnswer, type ManagedBotAppChange, type ManagedBotAppInput, type ManagedBotAppKind, type ManagedBotAppProviderInput, type ManagedBotAppsView,
  type ManagedBotGoogleAccess,
} from '@overdeck/contracts';

import { ManagedBotChatError, post, postOnce, read, type Unsent } from './managedBotChatsApi';

const APPS = '/api/managed-bots/apps';
export const appsKey = (botId: string) => ['managed-bot-apps', botId] as const;

/** Null for a viewer who may not see them. */
async function loadApps(botId: string): Promise<ManagedBotAppsView | null> {
  try {
    const view = await read<Partial<ManagedBotAppsView>>(`/api/managed-bots/${encodeURIComponent(botId)}/apps`);
    if (!Array.isArray(view.apps) || !view.providers) throw new ManagedBotChatError('Overdeck gave no list of accounts.', null);
    return view as ManagedBotAppsView;
  } catch (error) {
    if (error instanceof ManagedBotChatError && error.code === 'operator-in-person') return null;
    throw error;
  }
}

// `networkMode`: a browser without a network must say that it cannot reach Overdeck.
export const useManagedBotApps = (botId: string, everyMs = 10_000) => useQuery({ queryKey: appsKey(botId), queryFn: () => loadApps(botId), refetchInterval: everyMs, retry: false, networkMode: 'always' });

export const connectApp = (botId: string, app: Unsent<ManagedBotAppInput>) => postOnce<ManagedBotAppAnswer>(`/api/managed-bots/${botId}/apps`, null, app);
export const changeApp = (appId: string, change: Unsent<ManagedBotAppChange>) => postOnce<ManagedBotAppAnswer>(`${APPS}/${appId}/change`, null, change);
export const saveProvider = (provider: ManagedBotAppProviderInput) => post<string>(`${APPS}/providers`, 'status', provider);

const isGoogle = (access: string): access is ManagedBotGoogleAccess => Object.hasOwn(MANAGED_BOT_GOOGLE_ACCESS, access);

/** What a bot asks for, and who gets what it sends there. Made here from fixed words, and never from a text of the bot. */
export function appWords(kind: string, access: string): { readonly title: string; readonly host: string; readonly scopes: readonly string[] } {
  if (kind === 'google') {
    const known = isGoogle(access) ? MANAGED_BOT_GOOGLE_ACCESS[access] : null;
    return { title: `Google: ${known?.label ?? access}`, host: known?.host ?? 'googleapis.com', scopes: known?.scopes ?? [] };
  }
  return kind === 'composio'
    ? { title: `${access} through Composio`, host: `${MANAGED_BOT_COMPOSIO_HOST}, which passes it on to the app`, scopes: [] }
    : { title: `${access}, an MCP server of this computer`, host: 'the server', scopes: [] };
}

/** `google:mail.read`, the resource of a step with which a bot asks. */
export function askedFor(resource: string): { readonly kind: ManagedBotAppKind; readonly access: string } {
  const at = resource.indexOf(':');
  return { kind: resource.slice(0, at) as ManagedBotAppKind, access: resource.slice(at + 1) };
}

/** What a connection is kept to, or null when it has no limits of its own. */
export function limitsText({ kind, access, limits: { labels = [], calendars = [], files = [], events = [], leadMinutes } }: ManagedBotApp): string | null {
  if (kind === 'host') return null;
  if (kind === 'composio') return events.length === 0 ? 'No event starts a rule.' : `Events that start rules: ${events.join(', ')}`;
  switch (access) {
    case 'mail.read': return labels.length === 0 ? 'No label is chosen yet, so the bot can read no mail.' : `Mail with these labels: ${labels.join(', ')}`;
    case 'mail.draft': return 'Drafts that the bot wrote itself';
    case 'files': return files.length === 0 ? 'No file is chosen yet.' : `Files: ${files.map(({ name }) => name).join(', ')}`;
    default: return `${calendars.length === 0 ? 'No calendar is chosen, so the bot can read nothing.' : `Calendars: ${calendars.join(', ')}.`}${access === 'calendar.read' && leadMinutes ? ` Rules start ${leadMinutes} minutes before a meeting.` : ''}`;
  }
}
