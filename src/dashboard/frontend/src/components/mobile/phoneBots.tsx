/**
 * The bots on the other screens of the phone (PAN-8200): the way to them from Home and Tools, and the name of a bot in the header. The pages
 * themselves load with `/m/bots` (`../bots/surfaces-phone.tsx`).
 */
import { useQuery } from '@tanstack/react-query';
import { Bot } from 'lucide-react';

import { plain } from '../bots/bot-text';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from '../bots/managedBotsApi';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { navigateMobilePath, PHONE_BOTS_PATH } from './mobileNavigation';
import type { PhoneLink } from './PhoneNavigation';

const open = () => navigateMobilePath(PHONE_BOTS_PATH);

export const botsLink = (): PhoneLink => ({ label: 'Bots', icon: Bot, detail: 'Chats, work, rooms and approvals', onOpen: open });

/** The row on Home, for a person with bots. `waiting` are the bots that are in "Needs you". */
export function usePhoneBots(items: readonly NeedsYouItem[]): PhoneLink[] {
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, staleTime: 30_000, refetchInterval: 60_000, retry: false });
  const bots = directory.data?.bots.filter((bot) => bot.kind === 'connected' || bot.status !== 'archived') ?? [];
  if (bots.length === 0) return [];
  const waiting = items.some(({ key }) => key.startsWith('entry:managed-bot'));
  return [{ ...botsLink(), detail: waiting ? 'Something waits for you' : `${bots.length} ${bots.length === 1 ? 'bot' : 'bots'}` }];
}

/** The title of a page of Bots: the bot it is about. The page itself loads the list. */
export function PhoneBotsTitle({ query }: { query: string }) {
  const named = new URLSearchParams(query).get('bot')?.split('/').at(-1);
  // Follows what the page reads, and asks for nothing itself.
  const { data } = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, enabled: false });
  const bot = named ? data?.bots.find(({ id }) => id === named) : undefined;
  return <>{bot ? plain(bot.name) : 'Bots'}</>;
}
