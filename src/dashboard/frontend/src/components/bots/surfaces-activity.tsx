/**
 * PAN-8200 WI-2: what a bot did: the record of its requests, steps and decisions, and the commands of each of its sessions.
 *
 * The record holds fixed words and no text of anybody. The commands are in the session behind a chat, which only the operator can open. Here it
 * is read: whoever wants to say something does it in the chat, where the bot knows who asked.
 */
import { lazy, Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';

import type { Conversation } from '../CommandDeck/ConversationList';
import formStyles from '../shared/ModalForm.module.css';
import { receiptText } from './authority-review';
import { plain, touchable } from './bot-text';
import { useManagedBotAuthority } from './managedBotAuthorityApi';
import { goToBots, loadManagedBotChats, MANAGED_BOT_CHATS_QUERY_KEY, read, useBotsAddress } from './managedBotChatsApi';
import { useBotDirectory } from './managedBotSurfacesApi';
import { useHeadingFocus } from './surfaces-work';

const ConversationPanel = lazy(async () => ({ default: (await import('../chat/ConversationPanel')).ConversationPanel }));
const BUTTON = `${formStyles.button} ${touchable}`;
const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Commands({ session }: { session: string }) {
  const conversation = useQuery({ queryKey: ['managed-bot-session', session], queryFn: () => read<Conversation>(`/api/conversations/${encodeURIComponent(session)}`), refetchInterval: 5000, retry: false, networkMode: 'always' });
  if (!conversation.data) return <p role={conversation.isError ? 'alert' : undefined} className="mt-2 text-sm text-muted-foreground">{conversation.isError ? `Could not load the session. ${conversation.error.message}` : 'Loading the session…'}</p>;
  return (
    <div data-testid="bot-session" className="mt-2 flex h-[60vh] min-h-64 flex-col overflow-hidden rounded-lg border border-border">
      <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">Loading the session…</p>}>
        <ConversationPanel key={session} conversation={conversation.data} embedded hideComposer subagentRailCollapsed />
      </Suspense>
    </div>
  );
}

export function ActivityManagedBotSurfaces({ botId }: { botId: string }) {
  const headingRef = useHeadingFocus();
  const { chat: shown } = useBotsAddress();
  const botName = useBotDirectory().data?.bots.find(({ id }) => id === botId)?.name ?? 'The bot';
  const authority = useManagedBotAuthority();
  const chats = useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, refetchInterval: 5000, retry: false, networkMode: 'always' });
  const sessions = (chats.data ?? []).flatMap((chat) => (chat.botId === botId && chat.session !== null ? [{ ...chat, session: chat.session }] : []));
  const receipts = (authority.data?.receipts ?? []).filter((receipt) => receipt.botId === botId);
  const error = chats.error ?? authority.error;
  return (
    <div data-testid="bot-activity" className="mx-auto w-full max-w-3xl px-6 py-6 max-md:px-4">
      <h1 ref={headingRef} tabIndex={-1} className="text-xl font-medium text-foreground">Activity</h1>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{chats.data && authority.data !== undefined ? 'This page may be old.' : 'Could not load all of this page.'} {error.message}</p>}
      <section aria-labelledby="bot-commands-heading" className="mt-4">
        <h2 id="bot-commands-heading" className="text-base font-medium text-foreground">Commands</h2>
        <p className="mt-1 text-sm text-muted-foreground">What the bot ran and read for each chat. To say something, open the chat.</p>
        {chats.data && sessions.length === 0 && <p className="mt-2 text-sm text-muted-foreground">No chat has a session on this computer now.</p>}
        {sessions.length > 0 && (
          <ul aria-label="Sessions" className="mt-2 divide-y divide-border rounded-lg border border-border">
            {sessions.map(({ id, title, kind, session }) => {
              const name = kind === 'home' ? 'Home' : plain(title);
              const isShown = shown === id;
              return (
                <li key={id} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 basis-48 break-words text-sm text-foreground">{name}</span>
                    <button type="button" className={BUTTON} aria-expanded={isShown} aria-label={`${isShown ? 'Hide' : 'Show'} commands: ${name}`} onClick={() => goToBots({ bot: botId, view: 'activity', ...(isShown ? {} : { chat: id }) })}>{isShown ? 'Hide commands' : 'Show commands'}</button>
                    <button type="button" className={BUTTON} aria-label={`Open the chat ${name}`} onClick={() => goToBots({ bot: botId, chat: id })}>Open the chat</button>
                  </div>
                  {isShown && <Commands session={session} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {authority.data && (
        <section aria-labelledby="bot-record-heading" className="mt-6">
          <h2 id="bot-record-heading" className="text-base font-medium text-foreground">Record</h2>
          <p className="mt-1 text-sm text-muted-foreground">Requests, steps and decisions, from the newest 50 of all bots.</p>
          {receipts.length === 0 && <p className="mt-2 text-sm text-muted-foreground">Nothing of {botName} is among them.</p>}
          <ol aria-label="Record" className="mt-2 space-y-1 text-sm">
            {receipts.map((receipt) => (
              <li key={receipt.seq} className="text-foreground sm:flex sm:gap-3">
                <time dateTime={receipt.at} className="block shrink-0 text-muted-foreground">{when(receipt.at)}</time>
                <span className="min-w-0 break-words">{receiptText(receipt, botName)}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
