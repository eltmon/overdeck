/** PAN-8200: on the session behind a chat with a managed bot, the way back to the chat. What is written here instead has no requester for the bot. */
import { useQuery } from '@tanstack/react-query';

import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './bot-text';
import { goToBots, loadManagedBotChats, MANAGED_BOT_CHATS_QUERY_KEY } from './managedBotChatsApi';

/** As `MANAGED_BOT_CONVERSATION_PREFIX` of the server. */
const SESSION_PREFIX = 'mbot-';

function Notice({ session }: { session: string }) {
  const chats = useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, retry: false, networkMode: 'always' });
  const chat = chats.data?.find((entry) => entry.session === session);
  return (
    <div data-testid="bot-session-notice" className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm text-foreground">
      <span className="min-w-0 flex-1 basis-48">This is the session behind a chat with a bot. Write to the bot in the chat.</span>
      {chat && <button type="button" className={`${formStyles.button} ${touchable}`} onClick={() => goToBots({ bot: chat.botId, chat: chat.id })}>Open the chat</button>}
    </div>
  );
}

export const BotSessionNotice = ({ conversation }: { conversation: string }) => (conversation.startsWith(SESSION_PREFIX) ? <Notice session={conversation} /> : null);
