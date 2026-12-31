/** PAN-8188 WI-3: the Home of each managed bot, above the conversations of the left column. Nothing without a bot. */
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotEntry } from '@overdeck/contracts';

import { UnreadMark } from '../CommandDeck/UnreadMark';
import { BotAvatar } from './BotAvatar';
import { goToBots, loadManagedBotChats, MANAGED_BOT_CHATS_QUERY_KEY } from './managedBotChatsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';

const POLL_MS = 15_000;

export function ManagedBotHomeRows() {
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: POLL_MS, retry: false, networkMode: 'always' });
  const bots = (directory.data?.bots ?? []).filter((bot): bot is ManagedBotEntry => bot.kind === 'managed' && bot.status !== 'archived');
  const chats = useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, refetchInterval: POLL_MS, enabled: bots.length > 0, retry: false, networkMode: 'always' });
  if (bots.length === 0) return null;
  return (
    <ul aria-label="Bots" data-testid="bot-home-rows" className="border-b border-border px-1 pb-1">
      {bots.map((bot) => {
        const theirs = (chats.data ?? []).filter((chat) => chat.botId === bot.id);
        const unread = theirs.filter((chat) => chat.unread > 0);
        // One chat with news opens that chat; more of them open the list.
        const [news] = unread;
        const chat = unread.length === 0 ? 'home' : unread.length === 1 && news ? (news.kind === 'home' ? 'home' : news.id) : undefined;
        return (
          <li key={bot.id}>
            <button
              type="button"
              className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-foreground hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary max-md:min-h-11"
              onClick={() => goToBots({ bot: bot.id, chat })}
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground"><BotAvatar avatar={bot.avatar} /></span>
              <span className={`min-w-0 flex-1 truncate ${unread.length > 0 ? 'font-medium' : ''}`}>{bot.name}</span>
              {unread.length > 0 && <UnreadMark />}
              {bot.status === 'paused' && <span className="text-xs text-muted-foreground">paused</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
