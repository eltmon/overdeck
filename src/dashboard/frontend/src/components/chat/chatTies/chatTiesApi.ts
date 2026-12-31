/**
 * Client for `/api/anywhere/chat-ties` (PAN-7880): which conversation answers in a Slack channel or a
 * Google Chat space. The wire types mirror `src/dashboard/server/routes/chat-ties.ts`. Every function
 * throws with the server's text.
 *
 * One query, `['chat-ties']`, serves the bar above the composer, the dialog and Settings. It is read again
 * every 10 seconds only while a tie exists. A refused read (a paired device, an old server) shows nothing.
 */
import { type QueryClient, useQuery } from '@tanstack/react-query';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { apiError, type ApiResult, isOk } from '../../Settings/anywhere/anywhereApi';
import { fetchGoogleChatSpaces, fetchSlackChannels, type IntegrationInstallRow } from '../../Settings/anywhere/integrationsApi';

export type ChatTieProvider = 'slack' | 'google-chat';

export interface ChatPlace {
  readonly provider: ChatTieProvider;
  readonly installationId: string;
  /** The channel or space id. */
  readonly place: string;
  readonly placeLabel: string;
}

export interface ChatTieWaiting {
  readonly at: string;
  readonly writer: string;
  /** Empty for a message with nothing but files. */
  readonly words: string;
}

export interface ChatTieRow extends ChatPlace {
  readonly id: string;
  /** What the tie means now; null when it can answer no more. */
  readonly conversation: { readonly name: string; readonly id: number; readonly title: string } | null;
  readonly state: 'ok' | 'archived' | 'stopped' | 'gone';
  readonly waiting: number;
  /** The messages that wait, oldest first (PAN-8249). Absent: the server is older. */
  readonly queue?: readonly ChatTieWaiting[];
}

export const CHAT_PROVIDERS: Readonly<Record<ChatTieProvider, { readonly name: string; readonly room: string }>> = {
  slack: { name: 'Slack', room: 'channel' },
  'google-chat': { name: 'Google Chat', room: 'space' },
};

export const CHAT_TIES_QUERY_KEY = ['chat-ties'] as const;
const PATH = '/api/anywhere/chat-ties';
const REFETCH_MS = 10_000;

async function read<T>(response: Response): Promise<T> {
  const result: ApiResult<T> = { status: response.status, body: (await response.json().catch(() => null)) as T | { error?: string } | null };
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body;
}

async function loadChatTies(): Promise<readonly ChatTieRow[]> {
  const { ties } = await read<{ ties?: readonly ChatTieRow[] }>(await fetch(PATH));
  if (!Array.isArray(ties)) throw new Error('The connections could not be read');
  return ties;
}

/** Every tie of this machine; none while they are unknown. */
export function useChatTies(enabled = true): readonly ChatTieRow[] {
  const { data } = useQuery({
    queryKey: CHAT_TIES_QUERY_KEY,
    queryFn: loadChatTies,
    enabled,
    retry: false,
    refetchInterval: (query) => ((query.state.data?.length ?? 0) > 0 ? REFETCH_MS : false),
  });
  return enabled ? (data ?? []) : [];
}

export function isAtPlace(tie: ChatPlace, { provider, installationId, place }: ChatPlace): boolean {
  return tie.provider === provider && tie.installationId === installationId && tie.place === place;
}

/** Shows the change at once; a read that began before it would bring the old list back. */
async function keep(client: QueryClient, change: (ties: readonly ChatTieRow[]) => readonly ChatTieRow[]): Promise<void> {
  await client.cancelQueries({ queryKey: CHAT_TIES_QUERY_KEY });
  client.setQueryData<readonly ChatTieRow[]>(CHAT_TIES_QUERY_KEY, (old) => change(old ?? []));
}

/** `replace` takes the place from the conversation that has it. */
export async function connectChatPlace(client: QueryClient, place: ChatPlace, conversation: string, replace: boolean): Promise<ChatTieRow> {
  const { provider, installationId, place: id, placeLabel } = place;
  const { tie } = await read<{ tie: ChatTieRow }>(await fetch(PATH, {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ provider, installationId, place: id, placeLabel, conversation, replace }),
  }));
  await keep(client, (ties) => [...ties.filter((other) => !isAtPlace(other, tie)), tie]);
  return tie;
}

export async function disconnectChatPlace(client: QueryClient, tie: ChatTieRow): Promise<void> {
  const { ties } = await read<{ ties: readonly ChatTieRow[] }>(await fetch(`${PATH}/${encodeURIComponent(tie.id)}`, {
    method: 'DELETE',
    headers: await dashboardMutationJsonHeaders(),
  }));
  await keep(client, () => ties);
}

/** An answer of the tied conversation, as it would be posted. */
export interface ChatTieAnswer {
  readonly id: string;
  readonly at: string;
  readonly text: string;
}

const answersPath = (tie: ChatTieRow): string => `${PATH}/${encodeURIComponent(tie.id)}/answers`;

/** The last answers of the conversation, newest first (PAN-7990). */
export async function loadChatTieAnswers(tie: ChatTieRow): Promise<readonly ChatTieAnswer[]> {
  return (await read<{ answers: readonly ChatTieAnswer[] }>(await fetch(answersPath(tie)))).answers;
}

/** Posts one of them again, as a new message of the space. */
export async function sendChatTieAnswer(tie: ChatTieRow, answer: string): Promise<void> {
  await read(await fetch(answersPath(tie), { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ answer }) }));
}

export interface ListedPlaces {
  readonly places: readonly ChatPlace[];
  readonly truncated: boolean;
}

export function isChatInstall(install: IntegrationInstallRow): install is IntegrationInstallRow & { readonly provider: ChatTieProvider } {
  return install.provider === 'slack' || install.provider === 'google-chat';
}

/** The channels or spaces of one installation that Overdeck is in. */
export async function loadChatPlaces(provider: ChatTieProvider, installationId: string): Promise<ListedPlaces> {
  const row = (place: string, placeLabel: string): ChatPlace => ({ provider, installationId, place, placeLabel });
  if (provider === 'slack') {
    const result = await fetchSlackChannels(installationId);
    if (!isOk(result)) throw new Error(apiError(result));
    return { places: result.body.channels.map(({ id, name }) => row(id, `#${name}`)), truncated: result.body.truncated };
  }
  const result = await fetchGoogleChatSpaces(installationId);
  if (!isOk(result)) throw new Error(apiError(result));
  return { places: result.body.spaces.map(({ id, name }) => row(id, name ?? 'Space without a name')), truncated: result.body.truncated };
}
