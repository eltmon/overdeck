/**
 * PAN-8196 WI-2: the named bots in Messages, on the Mac of the user. See docs/managed-bots/localchat.md.
 *
 * Messages has no interface for programs. Overdeck reads its database and lets it send through AppleScript, as the user who is signed in
 * on that Mac. So it works only there, and only after the operator said yes in Overdeck and macOS gave both permissions.
 *
 * - `self`: the operator writes to their own address. Everything there is a message of their own account, also what Overdeck sends. What
 *   it sends is stored before (`managed-bot-localchat-records.ts`), and never comes back as a request.
 * - `separate`: the Mac has an Apple account for the bot alone. Messages of that account are never a request.
 *
 * A chat counts after somebody sent a code in it. In all others Overdeck reads no word, except for a moment while a code is open, to
 * find it. Only iMessage counts: Apple says who wrote, while the number of an SMS can be made up.
 *
 * Before anything goes out, and every half minute, Overdeck looks whether the same account is signed in and both permissions are there.
 * The people of the chat must be those of the day of the code, or nothing is sent there any more.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { chatFileFacts, chatQuote, type ManagedBotMac, type ManagedBotMessagesMode, type ManagedBotMessengerBinding, type ManagedBotMessengerIdentity } from '@overdeck/contracts';

import { runProcess, type RunProcess } from '../../../../lib/browser/passwords/run-process.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import {
  beginManagedBotLocalchatSend, claimManagedBotLocalchatSend, dropManagedBotLocalchatSend, isManagedBotLocalchatSent, listManagedBotLocalchats, managedBotLocalchatSendGuid,
  openManagedBotLocalchatSendAt, pairManagedBotLocalchat, unpairManagedBotLocalchat,
} from '../../../../lib/overdeck/managed-bot-localchat-records.js';
import {
  finishManagedBotMessengerEvent, getManagedBotMessenger, hasManagedBotMessengerCode, isManagedBotMessengerEventSeen, type ManagedBotMessengerRecord, type ManagedBotMessengerRef, noteManagedBotMessengerPlace,
  useManagedBotMessengerCode,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { messengerToken } from '../../../../lib/overdeck/managed-bot-messenger-secrets.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { type ApprovalGate, approvalGate } from '../approval-gate.js';
import { type ChatFiles, chatFiles, ChatFileTryLater } from '../chat-files.js';
import { registerChatRooms } from '../chat-rooms.js';
import { tellManagedBotRules } from '../chat-rule-events.js';
import { chatStatusLines } from '../chat-status-line.js';
import { splitMessage } from '../google-chat-text.js';
import type { ManagedBotIncomingEvent } from './automation-event-port.js';
import { type MessagesChat, type MessagesContent, type MessagesDb, type MessagesHead, readMessagesFile, withMessagesDb } from './localchat-messages-db.js';
import { type ManagedBotMessengers, MESSENGER_LINK_CODE, MESSENGER_TEXT, messengerReceivers, type MessengerReceiving, pauseFor } from './messengers-adapter.js';
import { isOnMessengerList, MESSENGER_STALE_MS, messengerDoor, type MessengerDoorDeps, MessengerError, MessengerHostError, type MessengerMessage, MessengerThreadStore } from './messengers-door.js';
import { currentManagedBotRoutes } from './routes-port.js';

const PROVIDER = 'imessage';
const SERVICE = 'iMessage';
const OSASCRIPT = '/usr/bin/osascript';
const POLL_MS = 2_000;
const VERIFY_MS = 30_000;
/** The first time, macOS asks the user whether Overdeck may use Messages, and the script waits for the answer. */
const ASK_MS = 60_000;
const SEND_MS = 30_000;
/** How long Messages has to store what it was told to send. Until then a message of the same account can be that one. */
const SETTLE_MS = 30_000;
const LOOK_MS = 250;
/** Messages can store a message and its chat one after the other. */
const JOIN_MS = 10_000;
const TRIES_MAX = 5;
const STAGED_KEPT_MS = 86_400_000;
const SWEEP_STAGED_MS = 3_600_000;
const NOT_PERMITTED = -1743;

export interface MessagesLocalchatDeps {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly run: RunProcess;
  readonly gate: Pick<ApprovalGate, 'admit' | 'register'>;
  readonly status: MessengerDoorDeps['status'];
  readonly store: MessengerDoorDeps['store'];
  readonly files: Pick<ChatFiles, 'load' | 'read' | 'forget'>;
  readonly routes: MessengerDoorDeps['routes'];
  /** This computer. */
  selfId(): Promise<string>;
  /** The linked machines that are a Mac. */
  pairedMacs(): Promise<readonly ManagedBotMac[]>;
  noteEvent(event: ManagedBotIncomingEvent): Promise<void>;
  readonly pollMs: number;
  now(): number;
  log(line: string): void;
}

const defaultDeps = (): MessagesLocalchatDeps => ({
  platform: process.platform, home: homedir(), run: runProcess, gate: approvalGate, status: chatStatusLines, store: new MessengerThreadStore(PROVIDER), files: chatFiles, routes: currentManagedBotRoutes,
  selfId: async () => (await ensureEnvironmentIdentity()).environmentId, pairedMacs: async () => [], noteEvent: tellManagedBotRules, pollMs: POLL_MS, now: Date.now, log: (line) => console.info(line),
});

/** A text in AppleScript. Only these two signs mean something in it. */
// eslint-disable-next-line no-control-regex -- AppleScript must not get control characters
const quoted = (text: string): string => `"${text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/[\\"]/g, '\\$&')}"`;
const guarded = (lines: string): string => `try\n${lines}\non error number n\nreturn "error " & n\nend try\n`;
const ACCOUNTS = guarded('set found to ""\ntell application "Messages"\nrepeat with one in (every account whose service type is iMessage and enabled is true)\nset found to found & (id of one) & linefeed\nend repeat\nend tell\nreturn "ok" & linefeed & found');
const sendScript = (chat: string, what: string): string => guarded(`set what to ${what}\ntell application "Messages" to send what to chat id ${quoted(chat)}\nreturn "ok"`);

/** Messages shows the signs of Markdown as they are. */
export const plainMessagesText = (markdown: string): string => markdown
  .replace(/!?\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_all, text: string, link: string) => (text === '' || text === link ? link : `${text} (${link})`))
  .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2').replace(/^#{1,6}\s+/gm, '');

const MODES: Readonly<Record<string, ManagedBotMessagesMode>> = { 'consent:self': 'self', 'consent:separate': 'separate' };
const isSame = (some: readonly string[], others: readonly string[]): boolean => some.length === others.length && some.every((one, index) => one === others[index]);

export function messagesManagedBotLocalchat(given: Partial<MessagesLocalchatDeps> = {}): ManagedBotMessengers {
  const deps = { ...defaultDeps(), ...given };
  const { now } = deps;
  const folder = join(deps.home, 'Library', 'Messages');
  const staged = join(folder, 'Attachments', 'overdeck');
  const log = (id: string, outcome: string): void => deps.log(`[${PROVIDER}-bot] ${id} ${outcome}`);
  const failures = new Map<string, number>();
  const look = <T>(read: (db: MessagesDb) => T): T => withMessagesDb(folder, read);

  // ---- who is signed in, and what Overdeck may do ----

  /** The lines that the script says after its `ok`. */
  async function script(source: string, limitMs: number): Promise<readonly string[]> {
    const { code, stdout } = await deps.run(OSASCRIPT, ['-'], Buffer.from(source, 'utf8'), limitMs);
    const [first = '', ...lines] = stdout.trim().split('\n');
    if (first === 'ok') return lines.map((line) => line.trim()).filter(Boolean);
    if (first === `error ${NOT_PERMITTED}`) throw new MessengerError('missing-permission', 'Overdeck may not send with Messages. On this Mac, open System Settings, then Privacy & Security, then Automation, and switch on Messages for the app that runs Overdeck.');
    if (code === null) throw new MessengerError('unsure', 'Messages did not answer');
    throw new MessengerError('refused', 'Messages refused it');
  }

  async function accountId(): Promise<string> {
    if (deps.platform !== 'darwin') {
      const macs = await deps.pairedMacs().catch(() => []);
      const names = macs.map(({ label }) => label).join(', ');
      throw new MessengerHostError(`Messages works only on a Mac, and this computer is none. ${macs.length > 0 ? `Open Overdeck on ${names} and connect it there.` : 'Link a Mac that runs Overdeck, and connect it there.'}`, macs);
    }
    const accounts = await script(ACCOUNTS, ASK_MS).catch((error: unknown) => {
      if (error instanceof MessengerError && error.code === 'unsure') throw new MessengerError('missing-permission', 'Nobody answered the question of macOS whether Overdeck may use Messages. Look at the screen of this Mac, allow it, and try again.');
      throw error;
    });
    const ids = accounts.map((id) => id.replace(/[^A-Za-z0-9]/g, '')).filter(Boolean);
    if (ids.length !== 1) throw new MessengerError('account-changed', ids.length === 0 ? 'Nobody is signed in to iMessage on this Mac. Sign in in Messages, and try again.' : 'More than one account is signed in to iMessage on this Mac. Leave only the one that the bot uses.');
    return ids[0]!;
  }

  async function identify(token: string): Promise<ManagedBotMessengerIdentity & { readonly binding: ManagedBotMessengerBinding }> {
    const mode = MODES[token]!;
    const id = await accountId();
    const self = look((db) => db.ownAddresses())[0] ?? null;
    return {
      provider: PROVIDER, installationId: id, username: self ?? 'this account', name: 'Messages', link: '', binding: { account: { id, label: self ?? id }, self: self ?? id, mode },
      checks: [
        { label: 'Read Messages on this Mac (Full Disk Access)', isOk: true, hint: null },
        { label: 'Send with Messages (Automation)', isOk: true, hint: null },
        { label: mode === 'self' ? 'Answers only in your chat with yourself' : 'Answers only in chats in which somebody sent your code', isOk: true, hint: null },
      ],
    };
  }

  /** Rejects when the account or a permission is not as the operator confirmed it. */
  async function verify({ installationId }: ManagedBotMessengerRef): Promise<void> {
    if (await accountId() !== installationId) throw new MessengerError('account-changed', 'Another account is signed in to iMessage on this Mac');
    look((db) => db.newestRow());
  }

  // ---- going out ----

  /** The chat, when it was linked and the same people are in it. */
  function recipients(ref: ManagedBotMessengerRef, chat: string): MessagesChat {
    const paired = listManagedBotLocalchats(ref).find((one) => one.chat === chat);
    const current = look((db) => db.chat(chat));
    if (paired && current && paired.isDirect === current.isDirect && isSame(paired.members, current.members) && (!paired.isDirect || isOnMessengerList(ref, paired.members[0]!))) return current;
    if (paired) {
      unpairManagedBotLocalchat(ref, chat);
      noteManagedBotMessengerPlace(ref, chat, null, now());
      log(ref.installationId, 'recipients_changed');
    }
    throw new MessengerError('refused', 'This chat is not linked any more, or other people are in it now');
  }

  /** `words` is how the message can be known again. Resolves with its id when Messages has stored it. */
  async function send(ref: ManagedBotMessengerRef, chat: string, what: string, words: string, signal?: AbortSignal): Promise<string> {
    if (await messengerToken(ref) === null) throw new MessengerError('unauthorized', 'Messages is not connected any more');
    await verify(ref);
    recipients(ref, chat);
    const afterRow = look((db) => db.newestRow());
    const id = beginManagedBotLocalchatSend(ref, chat, afterRow, words, now());
    try {
      await script(sendScript(chat, what), SEND_MS);
    } catch (error) {
      if (!(error instanceof MessengerError) || error.code !== 'unsure') dropManagedBotLocalchatSend(id);
      throw error;
    }
    for (let waited = 0; waited < SETTLE_MS; waited += LOOK_MS) {
      look((db) => {
        for (const { row, guid, sentAtMs } of db.ownAfter(chat, afterRow)) claimManagedBotLocalchatSend(ref, { chat, row, guid, sentAtMs, words: wordsToKnow(db.content(row)) });
      });
      const guid = managedBotLocalchatSendGuid(id);
      if (guid !== null) return guid;
      if (signal?.aborted) break;
      await pauseFor(LOOK_MS, signal ?? new AbortController().signal);
    }
    throw new MessengerError('unsure', 'Messages did not show what it sent');
  }

  /** Deletes the files that went out more than a day ago. One that cannot be deleted does not keep the others. */
  async function sweepStaged(): Promise<void> {
    const note = (error: unknown): void => {
      // What is gone already counts as deleted. The name of a file is in no log line.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') deps.log(`[${PROVIDER}-bot] staged_not_deleted`);
    };
    const entries = await readdir(staged).catch((error: unknown): string[] => {
      note(error);
      return [];
    });
    for (const entry of entries) {
      const path = join(staged, entry);
      try {
        if (now() - (await stat(path)).mtimeMs > STAGED_KEPT_MS) await rm(path, { recursive: true, force: true });
      } catch (error) {
        note(error);
      }
    }
  }

  /** Messages may read only from its own folders, so the file goes there first. */
  async function stage(name: string, bytes: Buffer): Promise<string> {
    const at = join(staged, randomUUID());
    await mkdir(at, { recursive: true, mode: 0o700 });
    const path = join(at, basename(name));
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    return path;
  }

  const door = messengerDoor({
    provider: PROVIDER, name: { source: PROVIDER, label: 'Messages', place: 'group' }, store: deps.store, files: deps.files, gate: deps.gate, status: deps.status, routes: deps.routes, noteEvent: deps.noteEvent, now, log: deps.log,
    async mayWrite({ installationId, person }) {
      const ref = { provider: PROVIDER, installationId } as const;
      await verify(ref);
      return isOnMessengerList(ref, person.id);
    },
    api: {
      split: (markdown) => splitMessage(plainMessagesText(markdown)), safe: redactSensitiveText, isResting: () => false,
      send: (ref, { chat }, part) => send(ref, chat, quoted(part), part),
      async sendFile(ref, { chat }, { name, bytes }, signal) {
        recipients(ref, chat);
        const path = await stage(name, bytes);
        return send(ref, chat, `POSIX file ${quoted(path)}`, fileWords([basename(path)]), signal);
      },
      async loadFile(ref, { ref: id }) {
        try {
          const file = look((db) => db.file(listManagedBotLocalchats(ref).map(({ chat }) => chat), id!));
          return file === null ? { why: 'not_loaded' } : await readMessagesFile(folder, deps.home, file);
        } catch (error) {
          if (error instanceof ChatFileTryLater) throw error;
          return { why: 'not_loaded' };
        }
      },
    },
  });

  // ---- coming in ----

  const tell = (message: MessengerMessage, text: string): Promise<void> => door.tell(message, text).catch(() => log(message.eventId, 'not_told'));

  /** Links the person who sent a code, and the chat in which they sent it. */
  async function link(messenger: ManagedBotMessengerRecord, head: MessagesHead & { readonly chat: string }, content: MessagesContent, code: string): Promise<boolean> {
    const mode = messenger.binding?.mode;
    const { chat, own } = look((db) => ({ chat: db.chat(head.chat), own: db.ownAddresses() }));
    if (chat === null || content.service !== SERVICE) return false;
    const person = mode === 'self' ? chat.members[0] : content.sender;
    // The chat with oneself has one address, and that is an own one.
    if (!person || (chat.isDirect && chat.members.length !== 1) || (mode === 'self' && (!chat.isDirect || !own.includes(person)))) return false;
    const linked = useManagedBotMessengerCode(messenger, code, { id: person, label: person }, now());
    log(messenger.installationId, `code_${linked ?? 'refused'}`);
    if (linked === null || linked === 'full') return linked !== null;
    pairManagedBotLocalchat(messenger, { chat: head.chat, members: chat.members, isDirect: chat.isDirect }, now());
    if (!chat.isDirect) noteManagedBotMessengerPlace(messenger, head.chat, chat.label, now());
    void tell(messageOf(messenger, head, chat, person, ''), linked === 'owner' ? MESSENGER_TEXT.linkedOwner : MESSENGER_TEXT.linkedPerson);
    return true;
  }

  const messageOf = ({ installationId }: ManagedBotMessengerRef, { guid, sentAtMs, chat }: MessagesHead & { readonly chat: string }, { isDirect, label }: MessagesChat, person: string, words: string): MessengerMessage => ({
    provider: PROVIDER, installationId, eventId: `msg:${guid}`, sentAtMs, person: { id: person, label: person }, place: chat, placeLabel: label, server: null, isDirect, thread: '',
    to: { chat, topic: null, replyTo: null }, words, isReply: !isDirect,
  });

  /** Rejects when the message has to be read again. `wait`: it cannot be told yet whether Overdeck sent it. */
  async function take(messenger: ManagedBotMessengerRecord, head: MessagesHead & { readonly chat: string }): Promise<'done' | 'skipped' | 'wait'> {
    const isSelf = messenger.binding?.mode === 'self';
    const isPaired = listManagedBotLocalchats(messenger).some(({ chat }) => chat === head.chat);
    const mayHaveCode = hasManagedBotMessengerCode(messenger, now());
    // In the chat with oneself the same words come a second time, as if somebody else sent them.
    if (head.isOwn !== isSelf || (!isPaired && !mayHaveCode)) return 'done';
    const content = look((db) => db.content(head.row));
    if (content === null || content.isNotice) return 'done';
    const code = mayHaveCode ? MESSENGER_LINK_CODE.exec(content.text)?.[1] : undefined;
    if (code !== undefined && await link(messenger, head, content, code)) return 'done';
    if (!isPaired || content.service !== SERVICE) return 'done';

    if (isSelf) {
      if (claimManagedBotLocalchatSend(messenger, { ...head, words: wordsToKnow(content) })) return 'done';
      const sentAt = openManagedBotLocalchatSendAt(messenger, head.chat, head.row);
      if (sentAt !== null && now() - sentAt < SETTLE_MS) return 'wait';
      // Messages changed the words of what Overdeck sent, or this is somebody else's. Nobody can say, so it starts nothing.
      if (sentAt !== null && head.sentAtMs <= sentAt + SETTLE_MS) return 'skipped';
    }
    if (now() - head.sentAtMs > MESSENGER_STALE_MS) return 'skipped';
    let chat: MessagesChat;
    try {
      chat = recipients(messenger, head.chat);
    } catch (error) {
      if (error instanceof MessengerError && error.code === 'refused') return 'done';
      throw error;
    }
    const person = isSelf ? chat.members[0]! : content.sender;
    if (person === null || !isOnMessengerList(messenger, person)) {
      log(`msg:${head.guid}`, 'not_on_the_list');
      return 'done';
    }
    const isToBot = content.repliesTo !== null && isManagedBotLocalchatSent(messenger, content.repliesTo);
    // Nobody can be mentioned here who is not in the group, so the name of a bot stands first.
    if (!chat.isDirect && !isToBot && !content.text.startsWith('@')) return 'done';
    const quote = content.repliesTo === null || isToBot ? null : look((db) => db.quoted(head.chat, content.repliesTo!));
    const message: MessengerMessage = {
      ...messageOf(messenger, head, chat, person, content.text), ...chatFileFacts(content.files.length, content.files),
      ...(content.repliesTo === null || isToBot ? {} : { quote: chatQuote(quote?.text ?? null, quote?.sender ?? null) }),
    };
    if (message.words === '' && !message.files && !message.quote?.text) void tell(message, MESSENGER_TEXT.help);
    else await door.receive(message);
    return 'done';
  }

  async function receive({ messenger, receiver, signal, renew, arrived }: MessengerReceiving): Promise<void> {
    await verify(messenger);
    const before = (JSON.parse(messenger.cursor ?? '{}') as { row?: number }).row;
    const newest = look((db) => db.newestRow());
    // What was there before the connection is not read. A database that is shorter than before is another one.
    let row = before === undefined || before > newest ? newest : before;
    let verifiedAtMs = now();
    const move = (to: number, event: string | null, isStale: boolean): void => {
      if (!finishManagedBotMessengerEvent(messenger, receiver, { event, cursor: JSON.stringify({ row: to }), isStale }, now())) throw new MessengerError('offline', 'another process receives now');
      row = to;
    };
    move(row, null, false);
    arrived();
    while (!signal.aborted) {
      if (!renew()) return;
      if (now() - verifiedAtMs >= VERIFY_MS) {
        await verify(messenger);
        verifiedAtMs = now();
      }
      const after = row;
      let last = row;
      for (const head of look((db) => db.heads(after))) {
        if (signal.aborted) break;
        const event = `msg:${head.guid}`;
        const { chat } = head;
        if (chat === null && now() - head.sentAtMs < JOIN_MS) break;
        last = head.row;
        if (chat === null || isManagedBotMessengerEventSeen(messenger, event)) continue;
        let outcome: Awaited<ReturnType<typeof take>>;
        try {
          outcome = await take(messenger, { ...head, chat });
        } catch (error) {
          const tries = (failures.get(event) ?? 0) + 1;
          failures.set(event, tries);
          if (tries < TRIES_MAX || (error instanceof MessengerError && error.code !== 'offline')) throw error;
          outcome = 'skipped';
        }
        if (outcome === 'wait') {
          last = row;
          break;
        }
        failures.delete(event);
        if (outcome === 'skipped') log(event, 'skipped');
        move(head.row, listManagedBotLocalchats(messenger).some((one) => one.chat === chat) ? event : null, outcome === 'skipped');
      }
      if (last > row) move(last, null, false);
      await pauseFor(deps.pollMs, signal);
    }
  }

  const receivers = messengerReceivers(PROVIDER, receive, deps);
  let close: (() => void) | null = null;
  let sweeps: ReturnType<typeof setInterval> | undefined;

  return {
    provider: PROVIDER,
    door,
    start() {
      if (close !== null) return;
      const closings = [door.register(), registerChatRooms(PROVIDER, door.rooms)];
      close = () => { for (const end of closings) end(); };
      void sweepStaged();
      sweeps = setInterval(() => void sweepStaged(), SWEEP_STAGED_MS);
      sweeps.unref?.();
      receivers.start();
    },
    async stop() {
      clearInterval(sweeps);
      close?.();
      close = null;
      await receivers.stop();
    },
    wake: receivers.wake,
    end: receivers.end,
    inspect: async (token) => ({ identity: await identify(token), webhook: null }),
    removeWebhook: async () => undefined,
    linkOf: () => null,
    async tellPerson(ref, person, id, text) {
      const chat = listManagedBotLocalchats(ref).find(({ isDirect, members }) => isDirect && members[0] === person)?.chat;
      if (chat === undefined || getManagedBotMessenger(ref) === null) throw new MessengerError('refused', 'there is no direct chat with this person');
      await door.tell({ installationId: ref.installationId, eventId: id, place: chat, thread: '', isDirect: true, to: { chat, topic: null, replyTo: null } }, text);
    },
  };
}

const fileWords = (names: readonly (string | null)[]): string => names.map((name) => `file:${name ?? ''}`).join('\n');
/** What a message is known by: its words, or the names of its files. */
const wordsToKnow = (content: MessagesContent | null): string => (content === null ? '' : content.text !== '' ? content.text : fileWords(content.files.map(({ name }) => name)));
