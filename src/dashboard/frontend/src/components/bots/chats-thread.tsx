/**
 * PAN-8188 WI-3: one chat with a managed bot: its messages, what became of each one, and the composer.
 *
 * Every message a person sent says where it is, in words: queued, added to the current turn, waiting for a limit or
 * for a computer, not delivered. The server decides that; `stateOf` only words its fixed codes. What a bot writes is
 * text of a machine, so it is shown as a chat message and never as a control.
 */
import { useEffect, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_CHAT_MAX_FILES, MANAGED_BOT_CHAT_TITLE_MAX, MANAGED_BOT_REQUEST_MAX, type ManagedBotChatAction, type ManagedBotChatMessage, type ManagedBotEntry } from '@overdeck/contracts';

import { isPhonePage } from '../../lib/phonePage';
import { ChatMarkdown } from '../chat/ChatMarkdown';
import { HARNESS_OPTIONS } from '../shared/ModelPicker';
import formStyles from '../shared/ModalForm.module.css';
import { AppsInChat, isAsk } from './apps-ask';
import { stepName } from './apps-step';
import { plain, touchable } from './bot-text';
import { useManagedBotAuthority } from './managedBotAuthorityApi';
import { actOnManagedBotChat, computerOf, goToBots, loadManagedBotChat, MANAGED_BOT_CHATS_QUERY_KEY, ManagedBotChatError, managedBotChatFileUrl } from './managedBotChatsApi';
import { STATE_WORDS, useManagedBotChatDeliveries, WHAT_WORDS } from './managedBotRoutesApi';
import { keep, recall, restoreScroll } from './surfaces-back';
import type { ChatDraft } from './surfaces-drafts';
import { ManagedBotWorkOfChat, WithTrackerTexts } from './work-progress';

const OPEN_POLL_MS = 2000;
const QUIET_POLL_MS = 5000;

export { touchable };
const BUTTON = `${formStyles.button} ${touchable}`;

const isOpen = ({ status }: ManagedBotChatMessage): boolean => status === 'waiting' || status === 'sending' || status === 'running';

const WHY: Record<string, string> = {
  'access-revoked': 'The access to this bot was taken away.',
  'budget-stopped': 'The budget of this bot, or the most that one request may cost, was used up. Send it again once there is budget.',
  'agent-not-supported': 'Overdeck cannot run a bot with this harness yet. Choose Claude Code for the bot.',
  'answer-refused': 'The bot answered, but you may not have the answer.',
  'author-left': 'The person who wrote it may not ask this bot any more, or is not in this chat any more.',
  'bot-unavailable': 'The bot is paused or archived.',
  'host-refused': 'The other computer did not take it.',
  'host-too-old': 'The other computer runs an older version of Overdeck. Update it, then send again.',
  'job-stopped': 'The work of this chat was stopped.',
  'no-answer': 'The bot ended its turn without an answer.',
  'not-accepted': 'The bot did not take it.',
  'not-delivered': 'It did not reach the bot.',
  'project-missing': 'The project has no folder on that computer.',
  'project-not-allowed': 'The bot may not work on this project any more.',
  'session-ended': 'The bot ended several times while it worked on it.',
  'session-lost': 'The session of the bot is gone. Sending it again starts a new one, which knows the chat.',
  'start-failed': 'The bot could not start.',
};

/** Where a message is, for the person who reads the chat. Null: the answer says it. */
export function stateOf(message: ManagedBotChatMessage, open: readonly ManagedBotChatMessage[], bot: Pick<ManagedBotEntry, 'name' | 'hostLabel'>): { label: string; why: string; failed?: boolean } | null {
  const { status, code } = message;
  const running = open.filter((other) => other.status === 'running' || other.status === 'sending');
  switch (status) {
    case null: return null;
    case 'answered': return code === 'answer-waits' ? { label: 'Answered', why: 'The answer waits for the approval of the operator.' } : null;
    case 'waiting':
      switch (code) {
        case 'host-offline': return { label: `Waiting for ${bot.hostLabel}`, why: 'It is offline. The message goes out once it is back.' };
        case 'quota': return { label: 'Waiting', why: 'The account is at its usage limit. It goes on by itself.' };
        case 'bot-unavailable': return { label: 'Waiting', why: `${bot.name} is paused. It goes on when the bot does.` };
        case 'budget-reached': return { label: 'Waiting', why: `The budget of ${bot.name} is used up. It goes on after the reset, or when the operator raises it.` };
        case 'budget-busy': return { label: 'Waiting', why: `${bot.name} works on as much as its budget allows at once.` };
        case 'budget-not-enforceable': return { label: 'Waiting', why: `${bot.name} has a spending limit that Overdeck cannot keep to for this work, so nothing starts by itself.` };
        case 'too-many-jobs': return { label: 'Waiting', why: 'Too many chats with this bot are open. Close one.' };
        default: return { label: 'Queued', why: running.length > 0 ? 'It goes to the bot after this answer.' : '' };
      }
    case 'sending': return code === 'host-offline' ? { label: 'Sending', why: `${bot.hostLabel} does not answer now. Overdeck asks again.` } : { label: 'Sending', why: '' };
    case 'running':
      if (code === 'host-offline') return { label: 'Working', why: `${bot.hostLabel} does not answer now. The answer comes when it is back.` };
      return running[0]?.id === message.id ? { label: 'Working', why: '' } : { label: 'Added to the current turn', why: '' };
    case 'cancelled': return code === 'interrupted' ? { label: 'Stopped', why: '' } : { label: 'Cancelled', why: message.attempt === 0 ? 'The bot never got it.' : 'The bot may have got it.' };
    case 'unknown': return { label: 'Not sure', why: 'Overdeck cannot tell whether the bot got it. If you send it again, the bot may do it twice.' };
    case 'failed': return { label: 'Failed', why: WHY[code ?? ''] ?? `The bot did not finish it (${code ?? 'no reason given'}).`, failed: true };
  }
}

const short = (text: string): string => (text.length > 60 ? `${text.slice(0, 59)}…` : text);
const timeOf = (at: string): string => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Message({ message, open, bot, canSend, onAct }: {
  message: ManagedBotChatMessage;
  open: readonly ManagedBotChatMessage[];
  bot: ManagedBotEntry;
  canSend: boolean;
  onAct: (action: ManagedBotChatAction) => void;
}) {
  const state = stateOf(message, open, bot);
  const { id, status } = message;
  const button = (label: string, action: ManagedBotChatAction) => (
    <button type="button" className={BUTTON} aria-label={`${label}: ${short(message.text)}`} onClick={() => onAct(action)}>{label}</button>
  );
  if (message.from === 'notice') return <li className="mx-auto mb-4 max-w-2xl text-center text-xs text-muted-foreground">{message.text}</li>;
  return (
    <li data-testid="bot-chat-message" data-status={status ?? undefined} className="mx-auto mb-4 max-w-2xl">
      <p className="text-xs text-muted-foreground">
        <span className="text-sm font-medium text-foreground">{message.from === 'bot' ? bot.name : message.mine ? 'You' : message.author ?? 'Overdeck'}</span> <time dateTime={message.at}>{timeOf(message.at)}</time>
      </p>
      {message.from === 'bot'
        ? <div className="mt-1 min-w-0 break-words text-sm text-foreground"><ChatMarkdown text={message.text} /></div>
        : <div className="mt-1 whitespace-pre-wrap break-words rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground"><WithTrackerTexts text={message.text} /></div>}
      {message.files.length > 0 && (
        <ul aria-label="Files" className="mt-1 flex flex-wrap gap-x-3 text-xs">
          {message.files.map((file) => <li key={file.id} className="min-w-0 break-all"><a href={managedBotChatFileUrl(file.id)} download={file.name} className="text-primary underline-offset-2 hover:underline">{file.name}</a></li>)}
        </ul>
      )}
      {state && (
        <div className={`mt-1 flex flex-wrap items-center gap-2 text-xs ${state.failed ? 'text-destructive' : 'text-muted-foreground'}`}>
          <span>{state.label}{state.why === '' ? '' : `. ${state.why}`}</span>
          {canSend && status === 'waiting' && open.some((other) => other.status === 'running') && button('Send now', { action: 'steer', message: id })}
          {(status === 'waiting' || status === 'unknown') && button('Cancel', { action: 'cancel', message: id })}
          {(status === 'sending' || status === 'running') && button('Stop', { action: 'interrupt', message: id })}
          {canSend && (status === 'failed' || status === 'unknown') && button('Send again', { action: 'retry', message: id, attempt: message.attempt })}
        </div>
      )}
    </li>
  );
}

function Composer({ fieldRef, takeFocus, bot, draft, projects, sending, blocked, error, onDraft, onSend }: {
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  takeFocus: boolean;
  bot: ManagedBotEntry;
  draft: ChatDraft;
  /** The projects to choose from, for a chat that is not there yet. */
  projects: readonly string[] | null;
  sending: boolean;
  /** Why nothing can be sent. */
  blocked: string | null;
  error: string | null;
  onDraft: (patch: Partial<ChatDraft>) => void;
  onSend: () => void;
}) {
  const [over, setOver] = useState(false);
  const [tooMany, setTooMany] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const add = (files: Iterable<File>) => {
    const added = [...files];
    const room = MANAGED_BOT_CHAT_MAX_FILES - draft.files.length;
    const left = added.slice(room).map(({ name }) => name).join(', ');
    setTooMany(left === '' ? null : `One message takes up to ${MANAGED_BOT_CHAT_MAX_FILES} files. Not added: ${left}`);
    onDraft({ files: [...draft.files, ...added.slice(0, room).map((file) => ({ file }))] });
  };
  const accepts = !sending && blocked === null;
  const drag = (event: DragEvent, isOver: boolean) => {
    if (![...event.dataTransfer.types].includes('Files')) return;
    event.preventDefault();
    setOver(isOver && accepts);
  };
  return (
    <form
      aria-label={`Write to ${bot.name}`}
      className="border-t border-border px-4 py-3"
      onSubmit={(event) => { event.preventDefault(); if (accepts) { setTooMany(null); onSend(); } }}
      onDragOver={(event) => drag(event, true)}
      onDragLeave={(event) => drag(event, false)}
      onDrop={(event) => { drag(event, false); if (accepts) add(event.dataTransfer.files); }}
    >
      <div className="mx-auto max-w-2xl">
        {projects !== null && projects.length > 0 && (
          <div className="mb-2 text-muted-foreground">
            <label className="flex flex-wrap items-center gap-2 text-sm">
              Project of this chat
              <select aria-describedby="bot-chat-project-hint" className={`${formStyles.select} ${touchable} !w-auto max-w-full`} disabled={sending} value={draft.project} onChange={(event) => onDraft({ project: event.target.value })}>
                <option value="">None</option>
                {projects.map((key) => <option key={key} value={key}>{key}</option>)}
              </select>
            </label>
            <p id="bot-chat-project-hint" className="mt-1 text-xs">
              {draft.project === '' ? 'Without a project the bot works in an empty folder and sees no project files.' : `The bot can read the files of ${draft.project}.`} You cannot change this after the first message.
            </p>
          </div>
        )}
        <textarea
          ref={fieldRef}
          aria-label="Message"
          autoFocus={takeFocus}
          className={`${formStyles.textarea} ${over ? 'border-dashed !border-primary' : ''}`}
          rows={isPhonePage() ? 2 : 3}
          maxLength={MANAGED_BOT_REQUEST_MAX}
          placeholder={`Message ${bot.name}`}
          readOnly={sending}
          value={draft.text}
          onChange={(event) => onDraft({ text: event.target.value })}
          onPaste={(event) => { if (accepts && event.clipboardData.files.length > 0) { event.preventDefault(); add(event.clipboardData.files); } }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
        />
        {draft.files.length > 0 && (
          <ul aria-label="Files to send" className="mt-2 flex flex-wrap gap-2 text-xs text-foreground">
            {draft.files.map(({ file }, index) => (
              <li key={`${file.name}-${index}`} className="flex max-w-full items-center gap-2 rounded-md border border-border bg-card py-1 pl-2 pr-1">
                <span className="min-w-0 truncate">{file.name}</span>
                <button type="button" className={BUTTON} aria-label={`Remove ${file.name}`} disabled={sending} onClick={() => { setTooMany(null); onDraft({ files: draft.files.filter((_, other) => other !== index) }); fieldRef.current?.focus(); }}>Remove</button>
              </li>
            ))}
          </ul>
        )}
        {tooMany && <p role="alert" className="mt-2 break-words text-sm text-destructive">{tooMany}</p>}
        {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
        {blocked && <p className="mt-2 text-sm text-muted-foreground">{blocked}</p>}
        <div className="mt-2 flex items-center gap-2">
          <input ref={picker} type="file" multiple hidden aria-label="Files" onChange={(event) => { add(event.target.files ?? []); event.target.value = ''; }} />
          <button type="button" className={BUTTON} disabled={!accepts || draft.files.length >= MANAGED_BOT_CHAT_MAX_FILES} onClick={() => picker.current?.click()}>Add files</button>
          <span className="min-w-0 flex-1 text-xs text-muted-foreground"><span className="max-md:hidden">or drop them here</span></span>
          <button type="submit" className={`${formStyles.primaryButton} ${touchable}`} disabled={!accepts}>{sending ? 'Sending…' : 'Send'}</button>
        </div>
      </div>
    </form>
  );
}

/**
 * The steps of this chat that wait for the operator (PAN-8190). The chat shows them whether the bot keeps items or not, and also
 * while it is closed. They are decided where everything the decision covers is on the screen.
 */
function WaitingApprovals({ chatId }: { chatId: string }) {
  const waiting = (useManagedBotAuthority().data?.waiting ?? []).filter((entry) => entry.chatId === chatId && !isAsk(entry));
  if (waiting.length === 0) return null;
  return (
    <ul aria-label="Waiting for your approval" className="border-t border-border max-md:max-h-28 max-md:shrink-0 max-md:overflow-y-auto">
      {waiting.map((entry) => (
        <li key={entry.effect.id} className="mx-auto flex max-w-2xl flex-wrap items-center gap-2 px-4 py-2 text-sm text-foreground">
          <span className="min-w-0 flex-1 basis-48 break-words">{entry.chain.at(-1)?.botName ?? 'The bot'} needs your approval: {stepName(entry)}{entry.tool ? '' : ` on ${plain(entry.effect.resource)}`}</span>
          <button type="button" className={BUTTON} aria-label={`Look at ${stepName(entry)} and decide`} onClick={() => goToBots({ view: 'approvals', step: entry.effect.id })}>Look and decide</button>
        </li>
      ))}
    </ul>
  );
}

/** What did not get to the thread outside that this chat belongs to (PAN-8195). Only the operator sees it, and the words and files themselves are in the chat. */
function NotDelivered({ chatId }: { chatId: string }) {
  const missing = (useManagedBotChatDeliveries(chatId).data?.deliveries ?? []).filter(({ state }) => state !== 'delivered');
  if (missing.length === 0) return null;
  return (
    <ul aria-label="Not delivered" className="max-h-32 overflow-y-auto border-t border-border">
      {missing.slice(0, 5).map(({ id, what, state, reason, place, at }) => (
        <li key={id} data-testid="bot-chat-delivery" className="mx-auto max-w-2xl break-words px-4 py-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{WHAT_WORDS[what]} to {plain(place)}: {STATE_WORDS[state].toLowerCase()}.</span>{reason && ` ${reason}`} <time dateTime={at}>{timeOf(at)}</time>
        </li>
      ))}
    </ul>
  );
}

export interface ManagedBotChatThreadProps {
  bot: ManagedBotEntry;
  /** Null: there is no chat yet. It is made with the first message. */
  chatId: string | null;
  isHome: boolean;
  /** False while the list is shown instead: nobody has seen the messages then. */
  visible: boolean;
  /** Where the keyboard goes when this chat opens. */
  focus: 'composer' | 'heading' | null;
  draft: ChatDraft;
  sending: boolean;
  error: string | null;
  onDraft: (patch: Partial<ChatDraft>) => void;
  onSend: () => void;
  /** Null: the list is beside the chat. */
  onBack: (() => void) | null;
}

export function ManagedBotChatThread({ bot, chatId, isHome, visible, focus, draft, sending, error, onDraft, onSend, onBack }: ManagedBotChatThreadProps) {
  const queryClient = useQueryClient();
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const query = useInfiniteQuery({
    queryKey: [...MANAGED_BOT_CHATS_QUERY_KEY, chatId],
    queryFn: ({ pageParam }) => loadManagedBotChat(chatId ?? '', pageParam),
    initialPageParam: null as number | null,
    getNextPageParam: (page) => (page.hasMore ? page.messages[0]?.seq ?? null : null),
    enabled: chatId !== null,
    refetchInterval: ({ state }) => (state.data?.pages.some((page) => page.messages.some(isOpen)) ? OPEN_POLL_MS : QUIET_POLL_MS),
    retry: false,
    networkMode: 'always',
  });
  const page = query.data?.pages[0];
  const chat = page?.chat ?? null;
  const messages = [...(query.data?.pages ?? [])].reverse().flatMap((part) => part.messages);
  const open = messages.filter(isOpen);
  const lastSeq = messages.at(-1)?.seq ?? 0;
  const unread = chat?.unread ?? 0;

  // The button that had the keyboard is gone. On a narrow page the field would open the keyboard of a phone.
  const takeKeyboard = () => ((onBack === null ? field.current : null) ?? heading.current)?.focus();
  const isKeyboardLost = () => document.activeElement === null || document.activeElement === document.body;

  useEffect(() => {
    if (focus === 'heading') heading.current?.focus();
    else if (isKeyboardLost()) takeKeyboard();
    // Only when the chat opens: later the person has put the keyboard somewhere.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Back leads to the place somebody left, also when messages came in meanwhile (PAN-8200).
  const place = `chat/${chatId}`;
  const isRestoring = useRef(false);
  useEffect(() => {
    const top = recall(place);
    if (typeof top !== 'number' || !scroller.current) return;
    atEnd.current = false;
    isRestoring.current = true;
    return restoreScroll(scroller.current, top, () => { isRestoring.current = false; });
  }, [place]);
  useEffect(() => {
    if (atEnd.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lastSeq]);
  // The card of the work and a longer draft take room from the messages, and a text gets its height when it is rendered. The newest one stays in sight.
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const observer = new ResizeObserver(() => { if (atEnd.current) box.scrollTop = box.scrollHeight; });
    observer.observe(box);
    if (list.current) observer.observe(list.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || chatId === null || unread === 0 || document.visibilityState !== 'visible') return;
    void actOnManagedBotChat(chatId, { action: 'seen', seq: lastSeq }).then(() => queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, exact: true }));
  }, [visible, chatId, unread, lastSeq, query.dataUpdatedAt, queryClient]);

  async function act(action: ManagedBotChatAction): Promise<boolean> {
    if (chatId === null) return false;
    setFailure(null);
    const answer = await actOnManagedBotChat(chatId, action);
    if (!answer.ok) setFailure(answer.failure.error);
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY });
    return answer.ok;
  }

  /** The button that was pressed goes away with the state of its message. */
  async function actOnMessage(action: ManagedBotChatAction) {
    const pressed = document.activeElement;
    const isDone = await act(action);
    if (isDone && (isKeyboardLost() || document.activeElement === pressed)) takeKeyboard();
  }

  function endRename() {
    flushSync(() => setTitle(null));
    heading.current?.focus();
  }

  // The messages keep their room on a phone: what stands around them is one line each, and its details are a page away.
  const isPhone = isPhonePage();
  const closed = chat?.closedAt != null;
  const isGone = query.error instanceof ManagedBotChatError && query.error.code === 'unknown-chat';
  const { harness, model } = chat?.runtime ?? bot.runtime;
  const people = (page?.members ?? []).map(({ principal }) => principal.label);
  const about = [
    computerOf(bot),
    HARNESS_OPTIONS.find((option) => option.id === harness)?.label ?? harness, model,
    ...(chat?.projectKey ? [chat.projectKey] : []),
    ...(isHome ? ['only you see this chat'] : people.length > 1 ? [`with ${people.join(', ')}`] : []),
  ];
  const name = isHome ? `${bot.name}: Home` : chat?.title ?? 'New chat';
  const blocked = isGone ? 'You cannot write here.' : bot.status === 'paused' ? `${bot.name} is paused. Resume it to write to it.` : bot.status === 'archived' ? `${bot.name} is archived. Restore it to write to it.` : null;
  const canChange = chat !== null && chat.mine && !isHome;
  const headerButton = (label: string, run: () => void): ReactNode => <button type="button" className={BUTTON} onClick={run}>{label}</button>;

  return (
    <section aria-label="Chat" data-testid="bot-chat" className={`flex min-h-0 min-w-0 flex-1 flex-col ${isPhone ? 'overflow-y-auto' : ''}`}>
      <header className={`flex flex-wrap items-center gap-2 border-b border-border px-4 ${isPhone ? 'py-1' : 'py-3'}`}>
        {onBack && !isPhone && <button type="button" className={BUTTON} aria-label="Back to the chats" onClick={onBack}>Chats</button>}
        {title === null ? (
          <div className="min-w-0 flex-1 basis-40">
            <h2 ref={heading} tabIndex={-1} className="truncate text-sm font-medium text-foreground">{name}</h2>
            <p className={`text-xs text-muted-foreground ${isPhone ? 'truncate' : 'break-words'}`}>{about.join(' · ')}</p>
          </div>
        ) : (
          <form
            aria-label="Rename the chat"
            className="flex min-w-0 flex-1 basis-40 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (chat && title.trim() !== '') void act({ action: 'rename', title: title.trim(), revision: chat.revision }).then((ok) => { if (ok) endRename(); });
            }}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); endRename(); } }}
          >
            {/* The person asked for this field with the button before it. */}
            <input autoFocus aria-label="Name of the chat" className={`${formStyles.input} ${touchable}`} maxLength={MANAGED_BOT_CHAT_TITLE_MAX} value={title} onChange={(event) => setTitle(event.target.value)} />
            <button type="submit" className={BUTTON}>Save</button>
            <button type="button" className={BUTTON} onClick={endRename}>Cancel</button>
          </form>
        )}
        {canChange && title === null && (
          <>
            {headerButton('Rename', () => setTitle(chat.title))}
            {closed
              ? headerButton('Open again', () => void act({ action: 'reopen', revision: chat.revision }))
              : headerButton('Close chat', () => void act({ action: 'close', revision: chat.revision }))}
          </>
        )}
      </header>
      {failure && <p role="alert" className="border-b border-border px-4 py-2 text-sm text-destructive">{failure}</p>}
      {query.isError && !isGone && (
        <p role="alert" className="border-b border-border px-4 py-2 text-sm text-destructive">{messages.length > 0 ? 'This chat may be old.' : 'Could not load this chat.'} {query.error.message}</p>
      )}
      {chatId !== null && <ManagedBotWorkOfChat chatId={chatId} />}
      <div
        ref={scroller}
        role="log"
        aria-label="Messages"
        tabIndex={0}
        className={`flex-1 overflow-y-auto px-4 ${isPhone ? 'min-h-32 py-2' : 'min-h-0 py-4'}`}
        onScroll={({ currentTarget: box }) => {
          const isUp = box.scrollTop < lastTop.current;
          lastTop.current = box.scrollTop;
          if (isRestoring.current) return;
          // The messages can grow before the browser tells of a scroll to the end. Only somebody who goes up leaves it.
          if (box.scrollHeight - box.scrollTop - box.clientHeight < 80) atEnd.current = true;
          else if (isUp) atEnd.current = false;
          keep(place, atEnd.current ? null : box.scrollTop);
        }}
      >
        {isGone && <p className="text-center text-sm text-muted-foreground">This chat is not here, or you are not in it any more.</p>}
        {chatId !== null && query.isPending && <p className="text-center text-sm text-muted-foreground">Loading the chat…</p>}
        {(chatId === null || (page && messages.length === 0)) && <p className="text-center text-sm text-muted-foreground">Nothing here yet. The bot starts when you send the first message.</p>}
        {query.hasNextPage && <p className="mb-4 text-center"><button type="button" className={BUTTON} disabled={query.isFetchingNextPage} onClick={() => { atEnd.current = false; void query.fetchNextPage(); }}>Show earlier messages</button></p>}
        <ol ref={list} className="m-0 list-none p-0">
          {messages.map((message) => <Message key={message.id} message={message} open={open} bot={bot} canSend={!closed && blocked === null} onAct={(action) => void actOnMessage(action)} />)}
        </ol>
      </div>
      {chatId !== null && !isHome && <NotDelivered chatId={chatId} />}
      {chatId !== null && <AppsInChat botId={bot.id} chatId={chatId} />}
      {chatId !== null && <WaitingApprovals chatId={chatId} />}
      {closed
        ? <p className="border-t border-border px-4 py-3 text-center text-sm text-muted-foreground">This chat is closed. Its messages stay here. Open it again to go on.</p>
        : <Composer fieldRef={field} takeFocus={focus === 'composer'} bot={bot} draft={draft} projects={chatId === null ? bot.projects : null} sending={sending} blocked={blocked} error={error} onDraft={onDraft} onSend={() => { atEnd.current = true; onSend(); }} />}
    </section>
  );
}
