/**
 * PAN-8198 WI-3: one room of people and bots, at `/bots?view=rooms&room=<id>`, with `host` for a room on a linked computer.
 * See docs/managed-bots/rooms.md.
 *
 * - Only a bot that a post names with `@` works. While somebody writes, the composer says who that is. When two members have the
 *   name, it asks which one is meant, and nothing is sent before that is clear. The server decides the same way.
 * - Under each post stands what became of every bot it asked. Work that was told to stop stays in view as open until the computer
 *   of the bot has confirmed it.
 * - What waits and what runs is stopped separately, because what runs may have done something already.
 * - Whoever runs a closed room can delete it with everything in it, on the computer that keeps it.
 * - A deleted post is one line without its words (`rooms-delete.ts`), and the answers of people stay under it.
 *
 * What bots write is text of a machine, so it is shown as a chat message (`toChatMessage` takes only the fields of one). A step that
 * waits for a yes is never shown here, only that the bot works.
 */
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import {
  MANAGED_BOT_HANDOFF_MAX_FILES,
  MANAGED_BOT_ROOM_TEXT_MAX,
  type ManagedBotHandoffKind,
  type ManagedBotRoomMember,
  managedBotRoomMentions,
  withManagedBotRoomAddress,
  type ManagedBotRoomOpenRun,
  type ManagedBotRoomPost,
  type ManagedBotRoomRun,
  type ManagedBotRoomView,
} from '@overdeck/contracts';

import { ChatMarkdown } from '../chat/ChatMarkdown';
import { toChatMessage } from '../chat/sharing/SharedConversationView';
import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { goToBots, ManagedBotChatError } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';
import { addRoomFile, deleteRoom, deleteRoomPost, loadRoom, MANAGED_BOT_ROOMS_QUERY_KEY, type NewRoomPost, postToRoom, type RoomAddress, roomFileUrl, type RoomList, roomKey, stopRoomWork } from './managedBotRoomsApi';
import { deletedPostLines, deletedRoomNotice, deletePostQuestion, deleteRoomQuestion, useRoomsNotice } from './rooms-delete';
import { RoomMembers } from './rooms-members';
import { type RoomDraft, useRoomDrafts } from './surfaces-drafts';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const NOTE = 'rounded-md border badge-bg-warning badge-border-warning px-3 py-2 text-sm text-foreground';
const OPEN_POLL_MS = 2_000;
const QUIET_POLL_MS = 5_000;

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const placed = ({ name, computer }: { name: string; computer: string }): string => `${plain(name)} on ${plain(computer)}`;
const listed = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

const WHY: Record<string, (computer: string) => string> = {
  'access-ended': () => 'The access behind it has ended.',
  'bot-unavailable': () => 'The bot is paused or archived.',
  'budget-not-enforceable': () => 'The request has a ceiling that cannot be kept for this bot.',
  'budget-reached': () => 'The budget of the bot is used up.',
  'budget-stopped': () => 'It was stopped, because it reached its budget or the most that one request may cost.',
  'files-not-approved': (computer) => `Files from rooms are not allowed for this bot on ${computer}.`,
  'holds-a-secret': () => 'The text looks like it holds a password, token or key, so it was not passed on.',
  'host-not-linked': (computer) => `${computer} is not linked.`,
  'host-offline': (computer) => `${computer} cannot be reached.`,
  'host-too-old': (computer) => `${computer} runs another version of Overdeck. Update both.`,
  'lost-there': (computer) => `${computer} does not know this work any more. It is not started a second time.`,
  missed: () => 'Overdeck did not run when it was due.',
  'needs-you': () => 'It waits for a step that you have to decide, under Requests and approvals.',
  'no-answer': () => 'The bot ended without an answer.',
  'no-answer-yet': (computer) => `${computer} did not answer yet.`,
  'not-allowed': (computer) => `${computer} does not let this person ask the bot.`,
  'not-connected': () => 'The two bots are not connected.',
  'not-delivered': (computer) => `It did not reach ${computer}.`,
  'not-in-room': () => 'The bot is not in this room any more.',
  'project-not-allowed': () => 'The bot may not work on the project of this room for this person.',
  'room-closed': () => 'The room was closed.',
  'start-failed': () => 'The bot could not start.',
  'too-long': () => 'The text is too long for a bot.',
  'too-many-waiting': (computer) => `Too much waits for this bot on ${computer} already.`,
  'unknown-file': () => 'A file is not there any more.',
};

/** Where one bot is with a post. It never says more than the server tells this reader. */
export function runText(run: ManagedBotRoomRun): string {
  const computer = plain(run.computer);
  const who = placed(run);
  const reason = run.code === null || run.code === 'stop-not-confirmed' ? '' : ` ${WHY[run.code]?.(computer) ?? `(${plain(run.code)})`}`;
  if (run.cancel === 'asked') return `${who} was told to stop, and ${computer} has not confirmed it. It may still work.${reason}`;
  switch (run.status) {
    case 'sending': return `Asking ${who}.${reason}`;
    case 'acknowledged': return `${who} has it and has not started.${reason}`;
    case 'running': return `${who} works on it.${reason}`;
    case 'unknown': return `Nobody can tell whether ${who} has it. It is not asked a second time before ${computer} answers.${reason}`;
    case 'answered': return `${who} answered.`;
    case 'refused': return `${who} was not asked.${reason}`;
    case 'failed': return `${who} did not finish it.${reason}`;
    case 'cancelled': return run.cancel === 'confirmed' ? `${who} stopped. ${computer} confirmed it.${reason}` : `${who} stopped.${reason}`;
  }
}

/** Posts by thread, oldest first. An answer whose first post is not loaded stands for itself. */
export function threadsOf(posts: readonly ManagedBotRoomPost[]): { first: ManagedBotRoomPost; answers: ManagedBotRoomPost[] }[] {
  const ids = new Set(posts.map(({ id }) => id));
  const isFirst = ({ thread }: ManagedBotRoomPost): boolean => thread === null || !ids.has(thread);
  return posts.filter(isFirst).map((first) => ({ first, answers: posts.filter((post) => !isFirst(post) && post.thread === first.id) }));
}

function RunRow({ run }: { run: ManagedBotRoomRun }) {
  const reply = run.reply === null ? null : toChatMessage({ id: run.id, role: 'assistant', text: run.reply, createdAt: run.updatedAt });
  const isBad = run.status === 'failed' || run.status === 'refused';
  return (
    <li data-testid="room-run" data-status={run.status} className="mt-2">
      <p className={`break-words text-xs ${isBad ? 'text-destructive' : 'text-muted-foreground'}`}>{runText(run)}</p>
      {reply && <div className="mt-1 min-w-0 break-words text-sm text-foreground"><ChatMarkdown text={reply.text} /></div>}
    </li>
  );
}

function Post({ room, post, canWrite, open, onReply, onStop, onDelete }: {
  room: RoomAddress; post: ManagedBotRoomPost; canWrite: boolean; open: readonly ManagedBotRoomOpenRun[]; onReply: () => void; onStop: (what: 'waiting' | 'running' | 'scheduled') => void; onDelete: () => void;
}) {
  const author = post.mine ? 'You' : plain(post.author);
  const message = toChatMessage({ id: post.id, role: 'user', text: post.text, createdAt: post.at });
  const own = open.filter((run) => run.mayStop && !run.isStopping && post.runs.some(({ id }) => id === run.id));
  const to = listed(post.to.map(plain));
  const button = (label: string, name: string, run: () => void) => <button type="button" className={BUTTON} aria-label={name} onClick={run}>{label}</button>;
  if (post.state === 'deleted') {
    return <div data-testid="room-post" data-state={post.state}>{deletedPostLines(post).map((line) => <p key={line} className="break-words text-xs text-muted-foreground">{line}</p>)}</div>;
  }
  return (
    <div data-testid="room-post" data-state={post.state}>
      <p className="break-words text-xs text-muted-foreground">
        <span className="text-sm font-medium text-foreground">{author}</span>{' '}
        {post.state === 'scheduled' ? 'for ' : ''}<time dateTime={post.at}>{when(post.at)}</time>
        {post.direct && ` · Only for ${to === '' ? 'the people in this thread' : to}`}
        {post.kind === 'handoff' && ' · Hands over the task'}
      </p>
      <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">{plain(message.text)}</p>
      {post.files.length > 0 && (
        <ul aria-label="Files" className="mt-1 flex flex-wrap gap-x-3 text-xs">
          {post.files.map((file) => <li key={file.id} className="min-w-0 break-all"><a href={roomFileUrl(room, file.id)} download={file.name} className="text-primary underline-offset-2 hover:underline">{plain(file.name)}</a></li>)}
        </ul>
      )}
      {post.state === 'scheduled' && <p className="mt-1 text-xs text-muted-foreground">Nobody was asked yet. Whoever is not in the room then is not asked.</p>}
      {post.state === 'cancelled' && <p className="mt-1 text-xs text-muted-foreground">It was not posted. {post.code === 'stopped' ? 'Somebody took it back.' : WHY[post.code ?? '']?.('') ?? ''}</p>}
      {post.state === 'posted' && post.runs.length > 0 && <ul aria-label={`Bots asked by ${author}`}>{post.runs.map((run) => <RunRow key={run.id} run={run} />)}</ul>}
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {canWrite && post.state === 'posted' && button('Reply', `Reply to ${author}, ${when(post.at)}`, onReply)}
        {post.state === 'scheduled' && button('Take back', `Take back the post for ${when(post.at)}`, () => onStop('scheduled'))}
        {own.some(({ state }) => state === 'waiting') && button('Stop before it starts', `Stop before it starts: the post of ${when(post.at)}`, () => onStop('waiting'))}
        {own.some(({ state }) => state === 'running') && button('Stop the work', `Stop the work: the post of ${when(post.at)}`, () => onStop('running'))}
        {post.mayDelete && button('Delete', `Delete the post of ${author}, ${when(post.at)}`, onDelete)}
      </div>
    </div>
  );
}

const EMPTY: RoomDraft = { text: '', direct: false, kind: 'question', files: [], at: '' };

/** Whom the text names now, and the question which one is meant. */
function Named({ text, members, onChoose }: { text: string; members: readonly ManagedBotRoomMember[]; onChoose: (name: string, member: ManagedBotRoomMember) => void }) {
  const { named, ambiguous, unknown } = managedBotRoomMentions(text, members);
  const bots = named.filter(({ kind }) => kind === 'bot');
  return (
    <>
      {ambiguous.map(({ name, members: meant }) => (
        <div key={name} role="group" aria-label={`Who is @${name}?`} className={`${NOTE} mt-2`}>
          <p>{meant.length} members are called @{name}. Which one do you mean?</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {meant.map((member) => <button key={member.id} type="button" className={BUTTON} onClick={() => onChoose(name, member)}>{placed(member)}</button>)}
          </div>
        </div>
      ))}
      <p data-testid="room-named" className="mt-1 break-words text-xs text-muted-foreground">
        {bots.length === 0 ? 'No bot is asked. Only a bot you name with @ works.' : `Asks ${listed(bots.map(placed))}, and no other bot.`}
        {unknown.length > 0 && ` Nobody here is called ${listed(unknown.map((name) => `@${name}`))}.`}
      </p>
    </>
  );
}

function Composer({ room, members, replyTo, onPosted, onCancelReply }: { room: RoomAddress; members: readonly ManagedBotRoomMember[]; replyTo: ManagedBotRoomPost | null; onPosted: (post: ManagedBotRoomPost) => void; onCancelReply: () => void }) {
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const choiceRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const key = `${room.host ?? ''}/${room.id}`;
  const draft = useRoomDrafts((state) => state.drafts[key]) ?? EMPTY;
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Files that Overdeck has already, so that a second try does not send them again.
  const [kept] = useState(() => new Map<File, string>());
  const isDirect = draft.direct || replyTo?.direct === true;
  const change = (patch: Partial<RoomDraft>) => useRoomDrafts.setState(({ drafts }) => ({ drafts: { ...drafts, [key]: { ...(drafts[key] ?? EMPTY), ...patch } } }));

  useEffect(() => { if (replyTo) fieldRef.current?.focus(); }, [replyTo]);

  const choose = (name: string, member: ManagedBotRoomMember) => {
    change({ text: withManagedBotRoomAddress(draft.text, name, member.address) });
    fieldRef.current?.focus();
  };

  async function send(event: FormEvent) {
    event.preventDefault();
    if (isSending) return;
    if (managedBotRoomMentions(draft.text, members).ambiguous.length > 0) {
      choiceRef.current?.querySelector('button')?.focus();
      return setError('Say first which one you mean. Nothing was sent.');
    }
    if (draft.text.trim() === '') return setError('Write something first.');
    setIsSending(true);
    setError(null);
    const fail = (answer: ManagedBotAnswer<unknown>): void => {
      setIsSending(false);
      if (!answer.ok) setError(answer.failure.error);
    };
    const files: string[] = [];
    for (const file of draft.files) {
      let id = kept.get(file);
      if (id === undefined) {
        const added = await addRoomFile(room, file);
        if (!added.ok) return fail(added);
        id = added.value.id;
        kept.set(file, id);
      }
      files.push(id);
    }
    const content: NewRoomPost = { text: draft.text, parent: replyTo?.id ?? null, direct: isDirect, kind: draft.kind, files, at: draft.at === '' ? null : new Date(draft.at).toISOString() };
    const answer = await postToRoom(room, content);
    fail(answer);
    if (!answer.ok) return;
    change(EMPTY);
    onPosted(answer.value);
    fieldRef.current?.focus();
  }

  const add = (files: FileList | null) => {
    const all = [...draft.files, ...files ?? []];
    setError(all.length > MANAGED_BOT_HANDOFF_MAX_FILES ? `One post takes up to ${MANAGED_BOT_HANDOFF_MAX_FILES} files.` : null);
    change({ files: all.slice(0, MANAGED_BOT_HANDOFF_MAX_FILES) });
  };
  return (
    <form aria-label="Write to the room" className="mt-4 border-t border-border pt-4" onSubmit={(event) => void send(event)}>
      {replyTo && (
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm text-foreground">
          <span className="min-w-0 break-words">Your answer to {replyTo.mine ? 'yourself' : plain(replyTo.author)}{replyTo.direct ? ', only for the people in this thread' : ''}</span>
          <button type="button" className={BUTTON} onClick={onCancelReply}>Not an answer</button>
        </p>
      )}
      <textarea
        ref={fieldRef} aria-label="Post" rows={3} maxLength={MANAGED_BOT_ROOM_TEXT_MAX} className={formStyles.textarea} readOnly={isSending} value={draft.text}
        placeholder={`Write @ and a name, such as @${members.find(({ kind }) => kind === 'bot')?.address ?? 'ops'}`} onChange={(event) => { setError(null); change({ text: event.target.value }); }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }}
      />
      <div ref={choiceRef}><Named text={draft.text} members={members} onChoose={choose} /></div>
      <label className="mt-2 block w-fit max-w-full text-sm text-foreground">Name somebody
        <select className={`${formStyles.select} ${touchable} mt-1 block !w-auto max-w-full`} value="" onChange={(event) => { change({ text: `${draft.text}${/(^|\s)$/.test(draft.text) ? '' : ' '}@${event.target.value} ` }); fieldRef.current?.focus(); }}>
          <option value="">Choose…</option>
          {members.filter(({ mine }) => !mine).map((member) => <option key={member.id} value={member.address}>{placed(member)}</option>)}
        </select>
      </label>
      <details className="mt-2 text-sm text-foreground">
        <summary className={`w-fit cursor-pointer content-center rounded-sm text-muted-foreground ${touchable}`}>Files, a later time, or hand over a task</summary>
        <div className="mt-1 flex flex-wrap items-end gap-3">
          <label>What you want
            <select className={`${formStyles.select} ${touchable} mt-1 block !w-auto max-w-full`} value={draft.kind} onChange={(event) => change({ kind: event.target.value as ManagedBotHandoffKind })}>
              <option value="question">An answer</option>
              <option value="handoff">Hand over a task</option>
            </select>
          </label>
          <label>Send later
            <input type="datetime-local" className={`${formStyles.input} ${touchable} mt-1 block !w-auto max-w-full`} value={draft.at} onChange={(event) => change({ at: event.target.value })} />
          </label>
          <input ref={pickerRef} type="file" multiple hidden aria-label="Files" onChange={(event) => { add(event.target.files); event.target.value = ''; }} />
          <button type="button" className={BUTTON} onClick={() => pickerRef.current?.click()}>Add files</button>
        </div>
      </details>
      {draft.files.length > 0 && (
        <ul aria-label="Files of this post" className="mt-2 flex flex-wrap gap-2 text-xs text-foreground">
          {draft.files.map((file) => <li key={`${file.name}-${file.size}-${file.lastModified}`} className="flex items-center gap-2"><span className="break-all">{file.name}</span><button type="button" className={BUTTON} aria-label={`Leave out ${file.name}`} onClick={() => change({ files: draft.files.filter((other) => other !== file) })}>Leave out</button></li>)}
        </ul>
      )}
      <label className={`mt-2 flex items-center gap-2 text-sm text-foreground ${touchable}`}>
        <input type="checkbox" checked={isDirect} disabled={replyTo?.direct === true} onChange={(event) => change({ direct: event.target.checked })} />
        Only for the people and bots I name
      </label>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-3 flex justify-end"><button type="submit" className={PRIMARY} aria-disabled={isSending}>{draft.at === '' ? 'Post' : 'Post later'}</button></div>
    </form>
  );
}

/** One line for what waits and one for what runs, each with its own button. */
function StopWork({ open, onStop }: { open: readonly ManagedBotRoomOpenRun[]; onStop: (what: 'waiting' | 'running') => void }) {
  const line = (what: 'waiting' | 'running', text: string, label: string) => {
    const runs = open.filter((run) => run.mayStop && !run.isStopping && run.state === what);
    return runs.length > 0 && (
      <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <p className="min-w-0 flex-1 basis-64 break-words text-sm text-foreground">{runs.length} {text}: {listed(runs.map(placed))}.</p>
        <button type="button" className={BUTTON} onClick={() => onStop(what)}>{label}</button>
      </li>
    );
  };
  return (
    <ul aria-label="Stop work" className="mt-3 divide-y divide-border rounded-lg border border-border">
      {line('waiting', 'not started', 'Stop what waits')}
      {line('running', 'at work. What is done already stays done', 'Stop what runs')}
    </ul>
  );
}

const postsOf = (pages: readonly ManagedBotRoomView[]): ManagedBotRoomPost[] => {
  const posts = new Map(pages.flatMap((page) => page.posts).map((post) => [post.id, post]));
  return [...posts.values()].sort((a, b) => a.seq - b.seq);
};

export function RoomManagedBotRooms({ room }: { room: RoomAddress }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [panel, setPanel] = useState<'members' | 'stop' | null>(null);
  const [replyTo, setReplyTo] = useState<ManagedBotRoomPost | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const view = useInfiniteQuery({
    queryKey: roomKey(room.id), queryFn: ({ pageParam }) => loadRoom(room, pageParam), initialPageParam: null as number | null,
    getNextPageParam: (page) => (page.hasMore ? page.posts[0]?.seq ?? null : null),
    refetchInterval: (query) => ((query.state.data?.pages[0]?.open.length ?? 0) > 0 ? OPEN_POLL_MS : QUIET_POLL_MS), retry: false, networkMode: 'always',
  });
  const pages = view.data?.pages ?? [];
  const now = pages[0];
  const isGone = view.error instanceof ManagedBotChatError && view.error.code === 'unknown-room';
  useEffect(() => { headingRef.current?.focus(); }, []);

  const refresh = () => queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ROOMS_QUERY_KEY });
  async function stop(what: 'waiting' | 'running' | 'scheduled', postId: string | null) {
    setError(null);
    setNotice('');
    const answer = await stopRoomWork(room, what, postId);
    await refresh();
    if (!answer.ok) return setError(answer.failure.error);
    setPanel(null);
    const left = answer.value.open.filter(({ isStopping }) => isStopping).length;
    setNotice(what === 'scheduled' ? 'It will not be posted.' : left === 0 ? 'The stop is confirmed.' : 'The stop is on its way. Each computer confirms it on its own.');
    // The button that was pressed is often gone.
    headingRef.current?.focus();
  }

  async function remove(post: ManagedBotRoomPost, computer: string) {
    if (!await confirm(deletePostQuestion(post, computer))) return;
    setError(null);
    setNotice('');
    const answer = await deleteRoomPost(room, post.id);
    await refresh();
    if (!answer.ok) return setError(answer.failure.error);
    if (replyTo?.id === post.id) setReplyTo(null);
    setNotice('The post is deleted.');
    headingRef.current?.focus();
  }

  async function removeRoom(view: ManagedBotRoomView) {
    if (!await confirm(deleteRoomQuestion(view))) return;
    setError(null);
    setNotice('');
    const answer = await deleteRoom(view.id);
    if (!answer.ok) return setError(answer.failure.error);
    useRoomsNotice.setState({ text: deletedRoomNotice(answer.value) });
    queryClient.setQueryData<RoomList>(MANAGED_BOT_ROOMS_QUERY_KEY, (list) => list && { ...list, rooms: list.rooms.filter(({ id }) => id !== view.id) });
    // Back does not lead to a room that is not there.
    goToBots({ view: 'rooms' }, { replace: true });
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ROOMS_QUERY_KEY, exact: true });
  }

  const back = <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'rooms' })}>Back to rooms</button>;
  const frame = (title: string, children: ReactNode) => (
    <main data-testid="bot-room" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      {back}
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground">{title}</h1>
      {children}
    </main>
  );
  const retry = <button type="button" className={BUTTON} onClick={() => void view.refetch()}>Try again</button>;
  if (!now || isGone) {
    return frame('Room', view.isPending
      ? <p className="mt-2 text-sm text-muted-foreground">Loading the room…</p>
      : <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">{view.error?.message} {!isGone && retry}</p>);
  }

  const { members, open, role, isClosed, projectKey } = now;
  const canWrite = role !== 'viewer' && !isClosed;
  const outstanding = open.filter(({ isStopping }) => isStopping);
  const mayStop = open.some((run) => run.mayStop && !run.isStopping);
  const posts = postsOf(pages);
  const bots = members.filter(({ kind }) => kind === 'bot').length;
  const shown = (post: ManagedBotRoomPost) => (
    <Post room={room} post={post} canWrite={canWrite} open={open} onReply={() => setReplyTo(post)} onStop={(what) => void stop(what, post.id)} onDelete={() => void remove(post, now.hostLabel)} />
  );
  const toggle = (which: 'members' | 'stop', label: string) => <button type="button" className={BUTTON} aria-expanded={panel === which} onClick={() => setPanel(panel === which ? null : which)}>{label}</button>;
  return frame(plain(now.name), (
    <>
      <p className="mt-1 break-words text-sm text-muted-foreground">
        {[projectKey === null ? 'No project' : `Project ${plain(projectKey)}`, `${bots} ${bots === 1 ? 'bot' : 'bots'}`, `${members.length - bots} ${members.length - bots === 1 ? 'person' : 'people'}`, `kept on ${plain(now.hostLabel)}`].join(' · ')}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {toggle('members', 'Members')}
        {mayStop && toggle('stop', 'Stop work')}
      </div>
      <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      {view.isError && <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">This room may be old. {view.error.message} {retry}</p>}
      {isClosed && <p className="mt-2 text-sm text-foreground">This room is closed. You can read it, and nobody can post.</p>}
      {isClosed && role === 'owner' && room.host === null && <button type="button" className={`${BUTTON} mt-2`} onClick={() => void removeRoom(now)}>Delete the room</button>}
      {role === 'viewer' && !isClosed && <p className="mt-2 text-sm text-foreground">You can read this room. The operator of {plain(now.hostLabel)} decides who may write.</p>}
      {outstanding.length > 0 && (
        <p data-testid="room-outstanding" className={`${NOTE} mt-3 break-words`}>{outstanding.length} still open: {listed(outstanding.map(placed))}. Until the stop is confirmed, the work may go on.</p>
      )}
      {panel === 'stop' && mayStop && <StopWork open={open} onStop={(what) => void stop(what, null)} />}
      {panel === 'members' && <RoomMembers view={now} mayChange={role === 'owner' && room.host === null} onChanged={async (text) => { await refresh(); setNotice(text); headingRef.current?.focus(); }} />}

      {view.hasNextPage && <button type="button" className={`${BUTTON} mt-4`} aria-disabled={view.isFetchingNextPage} onClick={() => void view.fetchNextPage()}>Show older posts</button>}
      {posts.length === 0
        ? <p className="mt-4 text-sm text-muted-foreground">Nothing here yet.{canWrite ? ' Write @ and the name of a bot to ask it.' : ''}</p>
        : (
          <ol aria-label="Posts" className="mt-4 divide-y divide-border rounded-lg border border-border">
            {threadsOf(posts).map(({ first, answers }) => (
              <li key={first.id} className="px-4 py-3">
                {shown(first)}
                {answers.length > 0 && (
                  <ol aria-label={`Answers to ${first.mine ? 'you' : plain(first.author)}`} className="mt-3 space-y-3 border-l-2 border-border pl-3">
                    {answers.map((answer) => <li key={answer.id}>{shown(answer)}</li>)}
                  </ol>
                )}
              </li>
            ))}
          </ol>
        )}
      {canWrite && (
        <Composer room={room} members={members} replyTo={replyTo} onCancelReply={() => setReplyTo(null)}
          onPosted={(post) => {
            setReplyTo(null);
            setNotice(post.state === 'scheduled' ? `It goes out at ${when(post.at)}.` : '');
            void refresh();
          }}
        />
      )}
    </>
  ));
}
