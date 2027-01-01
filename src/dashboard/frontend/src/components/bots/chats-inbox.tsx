/**
 * PAN-8188 WI-3: the chats of the person at this dashboard with each managed bot, at `/bots?bot=<id>`.
 *
 * Every bot has one private Home and any number of side chats. The list shows Home also before it exists: a chat is
 * made with its first message, so looking at a bot stores nothing and starts nothing. A switch to another bot goes
 * back to the side chat that was last open there, as this browser remembers it. A closed chat keeps its messages and
 * stays in the list. Where there is no room for both, one is shown: the list, or the chat that `chat=` names.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { type InfiniteData, type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ManagedBotChatView, ManagedBotEntry } from '@overdeck/contracts';
import { create } from 'zustand';

import { UnreadMark } from '../CommandDeck/UnreadMark';
import formStyles from '../shared/ModalForm.module.css';
import { type ChatDraft, ManagedBotChatThread, touchable } from './chats-thread';
import {
  actOnManagedBotChat,
  addManagedBotChatFile,
  computerOf,
  goToBots,
  loadManagedBotChats,
  type ManagedBotChatPage,
  MANAGED_BOT_CHATS_QUERY_KEY,
  openManagedBotChat,
  sendManagedBotChatMessage,
  useBotsAddress,
} from './managedBotChatsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { useHabitsOf } from './managedBotSurfacesApi';
import { useKept } from './surfaces-back';

const LIST_POLL_MS = 5000;
/** The list and a readable chat. The side columns of the page take their part of the window, so the window says nothing. */
const BOTH_MIN_PX = 540;
const LAST_CHAT_KEY = 'overdeck.bots.lastChat';

function lastChats(): Record<string, string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LAST_CHAT_KEY) ?? '{}');
    return typeof stored === 'object' && stored !== null ? stored as Record<string, string> : {};
  } catch {
    return {};
  }
}

function storeLastChats(last: Record<string, string>): void {
  try {
    localStorage.setItem(LAST_CHAT_KEY, JSON.stringify(last));
  } catch {
    // Without storage the switch goes to Home.
  }
}

/** The first change of a draft gives it an id of its own, so two new chats never share one. */
export const BLANK_DRAFT: ChatDraft = { text: '', files: [], project: '', operationId: '' };

/** What is written and not sent yet, by bot and chat. It outlives the page: a person looks something up under "Manage bots" and comes back. */
export const useChatDrafts = create<{ drafts: Record<string, ChatDraft> }>(() => ({ drafts: {} }));
export const setDrafts = (change: (drafts: Record<string, ChatDraft>) => Record<string, ChatDraft>): void => useChatDrafts.setState(({ drafts }) => ({ drafts: change(drafts) }));

export const without = (drafts: Record<string, ChatDraft>, key: string): Record<string, ChatDraft> => Object.fromEntries(Object.entries(drafts).filter(([other]) => other !== key));
const byNewest = (a: ManagedBotChatView, b: ManagedBotChatView): number => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '');

/** The arrow keys go through the rows of the list; Enter opens one, as every button. */
function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-chat-row]')];
  const at = rows.findIndex((row) => row === document.activeElement);
  if (step === 0 || at === -1) return;
  event.preventDefault();
  rows[at + step]?.focus();
}

/** Whether the bot works on a message of this chat, as the page last saw it. */
const isAtWork = (queryClient: QueryClient, chatId: string): boolean =>
  (queryClient.getQueryData<InfiniteData<ManagedBotChatPage>>([...MANAGED_BOT_CHATS_QUERY_KEY, chatId])?.pages ?? []).some(({ messages }) => messages.some(({ status }) => status === 'running'));

export function InboxManagedBotChats() {
  const queryClient = useQueryClient();
  const address = useBotsAddress();
  const [search, setSearch] = useKept('chats/search', '');
  const drafts = useChatDrafts((state) => state.drafts);
  const [sending, setSending] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  // Null until the page is measured. Before that a chat would take the keyboard and then be hidden.
  const [isWide, setIsWide] = useState<boolean | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const wentBack = useRef(false);
  const [last, setLast] = useState(lastChats);
  const [focus, setFocus] = useState<'composer' | 'heading' | null>(null);
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: LIST_POLL_MS, retry: false, networkMode: 'always' });
  const list = useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, refetchInterval: LIST_POLL_MS, retry: false, networkMode: 'always' });

  const all = list.data ?? [];
  const bots = (directory.data?.bots ?? []).filter((entry): entry is ManagedBotEntry => entry.kind === 'managed' && (entry.status !== 'archived' || entry.id === address.bot || all.some((chat) => chat.botId === entry.id)));
  // A link to a bot never opens another one.
  const bot = (address.bot === null ? bots[0] : bots.find(({ id }) => id === address.bot)) ?? null;
  const chats = all.filter((chat) => chat.botId === bot?.id);
  const home = chats.find(({ kind }) => kind === 'home');
  const sides = chats.filter(({ kind }) => kind === 'side').sort(byNewest);
  const remembered = sides.find(({ id }) => id === last[bot?.id ?? '']);
  const wanted = address.chat ?? remembered?.id ?? 'home';
  const { steering } = useHabitsOf(bot?.id);
  const isHome = wanted === 'home' || wanted === home?.id;
  const chatId = isHome ? home?.id ?? null : wanted === 'new' ? null : wanted;
  const draftKey = `${bot?.id}/${isHome ? 'home' : wanted}`;
  const draft = drafts[draftKey] ?? BLANK_DRAFT;

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => setIsWide(root.clientWidth === 0 || root.clientWidth >= BOTH_MIN_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const botId = bot?.id;
  const sideId = sides.find(({ id }) => id === chatId)?.id;
  if (botId !== undefined && sideId !== undefined && last[botId] !== sideId) setLast({ ...last, [botId]: sideId });
  useEffect(() => storeLastChats(last), [last]);
  // Without room for both the list comes back in place of the chat, and the keyboard goes on where it was.
  useEffect(() => {
    if (!wentBack.current || address.chat !== null) return;
    wentBack.current = false;
    listRef.current?.querySelector<HTMLElement>('[aria-current]')?.focus();
  }, [address.chat]);

  // Whoever comes from another page has lost the button they used. The chat takes the keyboard, or, without room for it, the list.
  const isReady = bot !== null && list.data !== undefined && isWide !== null;
  useEffect(() => {
    if (isReady && document.activeElement === document.body) listRef.current?.querySelector<HTMLElement>('[aria-current]')?.focus();
  }, [isReady]);

  const patch = (change: Partial<ChatDraft>) => {
    setFailed(null);
    const fresh = { ...BLANK_DRAFT, operationId: crypto.randomUUID() };
    setDrafts((current) => ({ ...current, [draftKey]: { ...(current[draftKey] ?? fresh), ...change } }));
  };

  const fail = (error: string) => setFailed({ key: draftKey, error });

  async function deliver(to: ManagedBotEntry) {
    const from = window.location.search;
    let target = chatId;
    if (target === null) {
      const project = { project: draft.project === '' ? null : draft.project };
      const opened = await openManagedBotChat(to.id, isHome ? { kind: 'home', ...project } : { kind: 'side', operationId: draft.operationId, ...project });
      if (!opened.ok) return fail(opened.failure.error);
      target = opened.value.id;
    }
    const files: string[] = [];
    for (const entry of draft.files) {
      if (entry.id !== undefined) {
        files.push(entry.id);
        continue;
      }
      const kept = await addManagedBotChatFile(target, entry.file);
      if (!kept.ok) return fail(`${entry.file.name}: ${kept.failure.error}`);
      files.push(kept.value.id);
      // A second try does not send this file again.
      setDrafts((current) => {
        const now = current[draftKey];
        return now ? { ...current, [draftKey]: { ...now, files: now.files.map((other) => (other === entry ? { ...entry, id: kept.value.id } : other)) } } : current;
      });
    }
    const sent = await sendManagedBotChatMessage(target, draft.text, files);
    if (!sent.ok) return fail(sent.failure.error);
    // When it cannot go into the turn that runs, it waits for its own, as without this habit.
    if (steering === 'now' && isAtWork(queryClient, target)) await actOnManagedBotChat(target, { action: 'steer', message: sent.value.id });
    setDrafts((current) => without(current, draftKey));
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY });
    // Not when the person has gone somewhere else meanwhile.
    if (!isHome && chatId === null && window.location.search === from) goTo({ bot: to.id, chat: target }, 'composer');
  }

  function send() {
    if (!bot || sending !== null) return;
    if (draft.text.trim() === '') return fail(draft.files.length > 0 ? 'Write what the bot should do with the files.' : 'Write a message first.');
    setSending(draftKey);
    setFailed(null);
    void deliver(bot).finally(() => setSending(null));
  }

  const goTo = (target: { bot?: string; chat?: string }, next: typeof focus) => {
    setFocus(next);
    goToBots(target);
  };
  const matches = (title: string): boolean => title.toLowerCase().includes(search.trim().toLowerCase());
  const row = (key: string, title: string, unread: number) => (
    <li key={key}>
      <button
        type="button"
        data-chat-row
        aria-current={key === (isHome ? 'home' : wanted) ? 'true' : undefined}
        className={`flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-foreground hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary max-md:min-h-11 ${key === (isHome ? 'home' : wanted) ? 'selected-fill' : ''}`}
        onClick={() => goTo({ bot: bot?.id, chat: key }, isWide ? null : 'heading')}
      >
        {unread > 0 && <UnreadMark />}
        <span className={`min-w-0 flex-1 truncate ${unread > 0 ? 'font-medium' : ''}`}>{title}</span>
      </button>
    </li>
  );
  const group = (name: string, shown: readonly ManagedBotChatView[]) => shown.length > 0 && (
    <>
      <h2 className="mt-3 px-2 text-xs font-medium text-muted-foreground">{name}</h2>
      <ul aria-label={name}>{shown.map((chat) => row(chat.id, chat.title, chat.unread))}</ul>
    </>
  );
  const openSides = sides.filter((chat) => chat.closedAt === null && matches(chat.title));
  const closedSides = sides.filter((chat) => chat.closedAt !== null && matches(chat.title));
  const problem = list.error ?? directory.error;

  return (
    <div ref={rootRef} data-testid="bot-chats" className="flex h-full min-h-0">
      <nav ref={listRef} aria-label="Chats" onKeyDown={moveFocus} className={`min-h-0 shrink-0 overflow-y-auto border-border p-3 ${isWide ? 'w-60 border-r' : address.chat === null ? 'w-full' : 'hidden'}`}>
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-base font-medium text-foreground">Chats</h1>
          <button type="button" className={`${formStyles.button} ${touchable}`} onClick={() => goToBots({})}>Manage bots</button>
        </div>
        {problem && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {list.data && directory.data ? 'These chats may be old.' : 'Could not load the chats.'} {problem.message}
          </p>
        )}
        {bots.length === 0 && !problem && <p className="mt-3 text-sm text-muted-foreground">{directory.isPending ? 'Loading your bots…' : 'No bots yet. Create one under Manage bots.'}</p>}
        {bot && (
          <>
            <label className="mt-3 block text-xs text-muted-foreground">
              Bot
              <select className={`${formStyles.select} ${touchable}`} value={bot.id} onChange={(event) => { setSearch(''); goTo({ bot: event.target.value }, null); }}>
                {bots.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {computerOf(entry)}</option>)}
              </select>
            </label>
            <div className="mt-2 flex gap-2">
              <input type="search" aria-label="Search chats" placeholder="Search chats" className={`${formStyles.input} ${touchable}`} value={search} onChange={(event) => setSearch(event.target.value)} />
              <button type="button" className={`${formStyles.button} ${touchable} shrink-0`} onClick={() => goTo({ bot: bot.id, chat: 'new' }, 'composer')}>New chat</button>
            </div>
            <ul aria-label="Home" className="mt-2">{matches('Home') && row('home', 'Home', home?.unread ?? 0)}</ul>
            {group('Side chats', openSides)}
            {group('Closed', closedSides)}
            {search.trim() !== '' && !matches('Home') && openSides.length + closedSides.length === 0 && <p className="mt-2 px-2 text-sm text-muted-foreground">No chat has this name.</p>}
          </>
        )}
      </nav>
      {bot && list.data && isWide !== null && (
        <div className={`min-h-0 min-w-0 flex-1 ${isWide || address.chat !== null ? 'flex' : 'hidden'}`}>
          <ManagedBotChatThread
            key={draftKey}
            bot={bot}
            chatId={chatId}
            isHome={isHome}
            visible={address.chat !== null || isWide}
            focus={focus}
            draft={draft}
            sending={sending === draftKey}
            error={failed?.key === draftKey ? failed.error : null}
            onDraft={patch}
            onSend={send}
            onBack={isWide ? null : () => { wentBack.current = true; goTo({ bot: bot.id }, null); }}
          />
        </div>
      )}
    </div>
  );
}
