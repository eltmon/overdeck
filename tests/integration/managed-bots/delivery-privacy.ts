/**
 * PAN-8185 WI-3: personal work on two computers, and who may have what of it.
 *
 * `privacyManagedBotDelivery` makes the desk of the owner and a linked laptop, each with a database of its own. The services of managed
 * bots are the real ones, and so is the encrypted channel between the two: each request goes through `channelRequest` to a listener that
 * knows the other side only by its key. Google and the words of the bots are stand-ins, with made-up people and no live account.
 *
 * `wire` keeps each request as the other computer got it, after it was decrypted, so a test can say what left the desk.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { HttpServerResponse } from 'effect/http';

import type { ManagedBotEffect, ManagedBotHandoffView, ManagedBotRoomMemberInput, ManagedBotRoomView, ManagedBotRuntime } from '@overdeck/contracts';

import { PHONE_TOKEN_SCOPES } from '../../../src/lib/access-tokens.js';
import type { ChannelSocket } from '../../../src/lib/anywhere/channel/channel-socket.js';
import { openChannel } from '../../../src/lib/anywhere/channel/open.js';
import { listLinks, upsertLink } from '../../../src/lib/anywhere/link-store.js';
import type { MachineKeyPair } from '../../../src/lib/anywhere/machine-key.js';
import { createConversation } from '../../../src/lib/overdeck/conversations.js';
import { insertCostEventsTx } from '../../../src/lib/overdeck/cost-batch.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import { confirmManagedBotBoundary, insertManagedBotGrant, listManagedBotReceipts } from '../../../src/lib/overdeck/managed-bot-authority-records.js';
import { getManagedBotApp } from '../../../src/lib/overdeck/managed-bot-app-records.js';
import { answerManagedBotChatMessages, getManagedBotChat, listManagedBotChatMessages, moveManagedBotChatMessage } from '../../../src/lib/overdeck/managed-bot-chat-records.js';
import { getManagedBotEffect } from '../../../src/lib/overdeck/managed-bot-effect-records.js';
import { findManagedBotHandoffs } from '../../../src/lib/overdeck/managed-bot-handoff-records.js';
import { acceptManagedBotInvite, insertManagedBotInvite } from '../../../src/lib/overdeck/managed-bot-member-records.js';
import { insertManagedBot } from '../../../src/lib/overdeck/managed-bot-records.js';
import { managedBotJobOfSession } from '../../../src/lib/overdeck/managed-bot-runner.js';
import { bindManagedBotSpend, closeManagedBotSpend, openManagedBotSpend, saveManagedBotBudget } from '../../../src/lib/overdeck/managed-bot-spend-records.js';
import { invalidateProjectsConfigCache } from '../../../src/lib/projects.js';
import { _resetChannelListenerForTests, installChannelListener } from '../../../src/dashboard/server/channel-listener.js';
import { channelOfIncoming } from '../../../src/dashboard/server/channel-peer.js';
import { isManagedBotSession } from '../../../src/dashboard/server/managed-bot-chat-fence.js';
import type { DashboardCredential } from '../../../src/dashboard/server/routes/dashboard-auth.js';
import { handleMachinesSelfRevoke, handleMachinesUnlink, setPeerUnlinkNotifier } from '../../../src/dashboard/server/routes/machines.js';
import { channelRequest } from '../../../src/dashboard/server/services/machine-link-service.js';
import { defaultManagedBotAppsDeps, grantsManagedBotApps } from '../../../src/dashboard/server/services/managed-bots/apps-grants.js';
import { googleManagedBotApps } from '../../../src/dashboard/server/services/managed-bots/apps-google.js';
import { AppRefusal } from '../../../src/dashboard/server/services/managed-bots/apps-refusals.js';
import { admissionManagedBotAuthority } from '../../../src/dashboard/server/services/managed-bots/authority-admission.js';
import { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } from '../../../src/dashboard/server/services/managed-bots/authority-effects.js';
import type { ManagedBotHostRequest } from '../../../src/dashboard/server/services/managed-bots/chats-away.js';
import { bindingManagedBotChats, bindManagedBotChatJob, defaultManagedBotChatsDeps } from '../../../src/dashboard/server/services/managed-bots/chats-binding.js';
import { abilitiesManagedBotMemory, defaultManagedBotAbilitiesDeps, managedBotToolExecutor } from '../../../src/dashboard/server/services/managed-bots/memory-abilities.js';
import { handoffManagedBotRooms } from '../../../src/dashboard/server/services/managed-bots/rooms-handoff.js';
import { postsManagedBotRooms } from '../../../src/dashboard/server/services/managed-bots/rooms-posts.js';
import { gateManagedBotSpend } from '../../../src/dashboard/server/services/managed-bots/upkeep-limits.js';
import { ShareManager, type ShareManagerDeps } from '../../../src/dashboard/server/services/share-host.js';

const dh = createRequire(import.meta.url)('noise-handshake/dh') as { generateKeyPair(): MachineKeyPair };

export type Computer = 'desk' | 'laptop';
export const COMPUTERS = { desk: '11111111-1111-4111-8111-111111111111', laptop: '22222222-2222-4222-8222-222222222222' } as const;
/** `assistant` holds the accounts and works for the owner alone. `front` is the one that Ada may ask. `library` is on the laptop. */
export const BOTS = { assistant: `mb_${'a'.repeat(32)}`, front: `mb_${'f'.repeat(32)}`, library: `mb_${'b'.repeat(32)}` } as const;
const MODEL = 'claude-sonnet-5-6';
const RUNTIME: ManagedBotRuntime = { harness: 'claude-code', model: MODEL, effort: 'high' };

export const OWNER: DashboardCredential = { kind: 'root-session' };
export const OWNERS_PHONE: DashboardCredential = { kind: 'phone', tokenId: 't-phone', clientId: 'phone', phoneKey: 'd'.repeat(64), scopes: [...PHONE_TOKEN_SCOPES] };
/** Somebody who may ask the front desk. */
export const REQUESTER: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
export const REQUESTERS_GRANT = 'mbg_ada';
const machine = (from: Computer): DashboardCredential =>
  ({ kind: 'machine', tokenId: `t-${from}`, environmentId: COMPUTERS[from], scopes: ['tell', 'operate', 'read:state'], actor: 'operator', access: 'operator' }) as DashboardCredential;
/** The person at the laptop, as the desk sees them. They only read the room. */
export const VIEWER = machine('laptop');
const session = (name: string): DashboardCredential => ({ kind: 'token', tokenId: name, scopes: ['read:state', 'tell'], agentKind: 'conversation', agentId: name }) as DashboardCredential;
export const addressOf = (computer: Computer, bot: string): string => `${COMPUTERS[computer]}/${bot}`;

const CLIENT = ['123456789-standin', 'apps', 'googleusercontent', 'com'].join('.');
const CLIENT_SECRET = ['GOC', 'SPX', 'stand-in-secret'].join('-');
const MAILBOX = 'owner@example.com';

/** The mailbox and the calendar of the owner. `sent` left Overdeck for good. */
function standInGoogle(now: () => number) {
  const google = {
    events: [] as { id: string; summary: string; description: string; minutes: number; guest: string }[],
    mails: [] as { id: string; from: string; subject: string; text: string }[],
    drafts: new Map<string, { raw: string; version: number }>(), sent: [] as string[], tokens: new Set<string>(), challenge: '',
  };
  const b64 = (text: string): string => Buffer.from(text).toString('base64url');
  const fetchGoogle = (async (input: string, init: RequestInit = {}) => {
    const { hostname, pathname, searchParams } = new URL(input);
    const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
    if (hostname === 'oauth2.googleapis.com') {
      const form = new URLSearchParams(String(init.body));
      const access = `short-lived-${google.tokens.size}`;
      google.tokens.add(access);
      if (form.get('grant_type') === 'refresh_token') return reply({ access_token: access, expires_in: 3600 });
      if (createHash('sha256').update(form.get('code_verifier')!, 'ascii').digest('base64url') !== google.challenge) return reply({ error: 'invalid_grant' }, 400);
      const refresh = `long-lived-${google.tokens.size}`;
      google.tokens.add(refresh);
      return reply({ access_token: access, refresh_token: refresh, expires_in: 3600, scope: form.get('code'), id_token: `x.${b64(JSON.stringify({ aud: CLIENT, iss: 'https://accounts.google.com', email: MAILBOX }))}.x` });
    }
    if (!google.tokens.has(new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '')) return reply({ error: { code: 401 } }, 401);
    const path = decodeURIComponent(pathname);
    if (path.startsWith('/calendar/v3/')) {
      const at = (minutes: number) => ({ dateTime: new Date(now() + minutes * 60_000).toISOString() });
      return reply({ items: google.events.map(({ id, summary, description, minutes, guest }) => ({ id, etag: `"${id}"`, iCalUID: `${id}@google.com`, summary, description, start: at(minutes), end: at(minutes + 30), attendees: [{ email: guest }] })) });
    }
    const [, kind, id] = /\/users\/me\/(\w+)\/?(.*)$/.exec(path) ?? [];
    const body = init.body === undefined ? null : JSON.parse(String(init.body)) as { id: string; message: { raw: string } };
    if (kind === 'profile') return reply({ emailAddress: MAILBOX, historyId: '100' });
    if (kind === 'labels') return reply({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
    if (kind === 'messages' && id) {
      const mail = google.mails.find((entry) => entry.id === id);
      const headers = mail && { 'Authentication-Results': 'mx.google.com; dkim=pass header.i=@example.com; dmarc=pass header.from=example.com', From: mail.from, To: MAILBOX, Subject: mail.subject, Date: new Date(now()).toUTCString(), 'Message-ID': `<${id}@mail.example.com>` };
      return mail ? reply({ id, threadId: `thread-${id}`, labelIds: ['INBOX'], snippet: '', payload: { mimeType: 'text/plain', body: { data: b64(mail.text) }, headers: Object.entries(headers!).map(([name, value]) => ({ name, value })) } }) : reply({ error: { code: 404 } }, 404);
    }
    if (kind === 'drafts' && id === 'send') {
      google.sent.push(Buffer.from(body!.message.raw, 'base64url').toString('utf8'));
      google.drafts.delete(body!.id);
      return reply({ id: 'sent' });
    }
    if (kind === 'drafts' && init.method === 'POST') {
      const made = `draft-${google.drafts.size + 1}`;
      google.drafts.set(made, { raw: body!.message.raw, version: 1 });
      return reply({ id: made });
    }
    const draft = google.drafts.get(id ?? '');
    if (!draft) return reply({ error: { code: 404 } }, 404);
    const message = { id: `${id}-v${draft.version}` };
    if (searchParams.get('format') === 'raw') return reply({ id, message: { ...message, raw: draft.raw } });
    const [head, text] = Buffer.from(draft.raw, 'base64url').toString('utf8').split('\r\n\r\n');
    const headers = head!.replace(/\r\n /g, ' ').split('\r\n').map((line) => ({ name: line.slice(0, line.indexOf(':')), value: line.slice(line.indexOf(':') + 2) }));
    return reply({ id, message: { ...message, payload: { mimeType: 'text/plain', headers, body: { data: Buffer.from(text!, 'base64').toString('base64url') } } } });
  }) as unknown as typeof fetch;
  return { google, fetchGoogle };
}

export async function privacyManagedBotDelivery({ root, enter }: {
  readonly root: string;
  /** Makes this folder the home of Overdeck. */
  readonly enter: (home: string) => void;
}) {
  let nowMs = Date.parse('2027-03-11T08:00:00.000Z');
  const now = (): number => nowMs;
  let operations = 0;
  const op = (): string => `privacy-${++operations}`;
  const homes: Record<Computer, string> = { desk: join(root, 'desk'), laptop: join(root, 'laptop') };
  const keys: Record<Computer, MachineKeyPair> = { desk: dh.generateKeyPair(), laptop: dh.generateKeyPair() };
  const keyOf = (computer: Computer): string => keys[computer].publicKey.toString('hex');
  const other = (computer: Computer): Computer => (computer === 'desk' ? 'laptop' : 'desk');
  const { google, fetchGoogle } = standInGoogle(now);

  closeOverdeckDatabase();
  for (const home of Object.values(homes)) {
    mkdirSync(join(home, 'repo'), { recursive: true });
    for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm', 'secrets', 'machine-links.json', 'access-tokens.json']) rmSync(`${home}/${file}`, { recursive: true, force: true });
    writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { overdeck: { name: 'Overdeck', path: join(home, 'repo') } } }));
  }
  let here: Computer = 'desk';
  enter(homes.desk);
  invalidateProjectsConfigCache();

  /** Runs something on this computer. The records and the files belong to the home that is entered, so only one computer acts at a time. */
  async function on<T>(computer: Computer, run: () => T | Promise<T>): Promise<T> {
    const before = here;
    const go = (to: Computer): void => {
      closeOverdeckDatabase();
      here = to;
      enter(homes[to]);
      invalidateProjectsConfigCache();
    };
    go(computer);
    try {
      return await run();
    } finally {
      go(before);
    }
  }

  // ---- the link ----

  /** `lost`: the other computer does it, and the answer never comes. */
  let link: 'online' | 'offline' | 'lost' = 'online';
  const wire: { to: Computer; line: string; headers: string; body: string }[] = [];
  const pinned = new Set<string>([keyOf('desk'), keyOf('laptop')]);
  const channels = new Map<Computer, ChannelSocket>();

  async function serve(from: Computer, method: string, url: URL, body: unknown): Promise<{ status: number; body: unknown }> {
    const { handoffs, rooms } = computers[other(from)];
    const who = machine(from);
    const [, , , area, second, third] = url.pathname.split('/');
    if (area === 'rooms') {
      if (method === 'GET') return second === undefined ? rooms.list(who) : rooms.read(who, second, url.searchParams);
      return third === 'posts' ? rooms.post(who, second!, body) : rooms.stopWork(who, second!, body);
    }
    if (url.pathname.endsWith('/check')) return handoffs.check(who, body);
    if (method === 'GET') return handoffs.state(who, third!);
    return url.pathname.endsWith('/cancel') ? handoffs.cancelled(who, third!, body) : handoffs.receive(who, body);
  }
  /** Both ends listen here. Whose request it is follows from the key of the channel, and from nothing in the request. */
  const server = http.createServer((request, response) => {
    const from = (['desk', 'laptop'] as const).find((computer) => keyOf(computer) === channelOfIncoming(request)?.remoteKeyHex);
    if (!from) return void response.writeHead(401).end('{}');
    let text = '';
    request.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => {
      const [to, method, url] = [other(from), request.method!, new URL(request.url!, 'http://there.invalid')];
      wire.push({ to, line: `${method} ${url.pathname}`, headers: JSON.stringify(request.headers), body: text });
      void on(to, () => serve(from, method, url, text === '' ? undefined : JSON.parse(text))).then(
        ({ status, body }) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)),
        () => response.writeHead(500).end('{}'),
      );
    });
  });
  _resetChannelListenerForTests();
  // One listener stands in for the two of the computers, with the key of the desk.
  installChannelListener(server, { primary: true, localKey: async () => keys.desk, isPinnedPeer: (key) => pinned.has(key), takePairing: () => 'unknown', onPairingFailure: () => undefined, serverVersion: async () => '0', log: () => undefined, debug: () => undefined });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const linkFrom = (from: Computer): ManagedBotHostRequest => async (hostId, method, path, body) => {
    if (link === 'offline' || hostId !== COMPUTERS[other(from)]) return 'away';
    let channel = channels.get(from);
    if (!channel || channel.destroyed) {
      const opened = await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: keys[from], remoteKeyHex: keyOf('desk') }).catch(() => null);
      if (!opened) return 'away';
      channels.set(from, channel = opened);
    }
    const answer = await channelRequest(channel, method as 'GET' | 'POST', path, body);
    if (link === 'lost' && method === 'POST' && path.endsWith('/bot-handoffs')) throw new Error('socket hang up');
    return answer;
  };

  // ---- the services ----

  function start(which: Computer) {
    const selfId = async (): Promise<string> => COMPUTERS[which];
    // The desk has the record of the link. The laptop got none here, so it is given its own.
    const links = which === 'desk' ? listLinks : async () => (pinned.has(keyOf('desk')) ? [{ environmentId: COMPUTERS.desk, label: 'desk', revokedAt: null }] : []);
    const admission = admissionManagedBotAuthority({ now, selfId, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
    const chatsDeps = { ...defaultManagedBotChatsDeps(() => undefined), now, selfId, stopConversation: async () => undefined };
    const stopMessage = async (id: string) => (moveManagedBotChatMessage(id, ['waiting', 'sending', 'running', 'unknown'], 'cancelled', null) ? 'stopped' as const : 'too-late' as const);
    const handoffs = handoffManagedBotRooms(admission, { wake: () => undefined, stopMessage }, chatsDeps, { now, selfId, links, toHost: linkFrom(which), isPriced: () => true, limits: gateManagedBotSpend() });
    const rooms = postsManagedBotRooms(admission, handoffs, { now, self: async () => ({ id: COMPUTERS[which], label: which }), links, toHost: linkFrom(which), sharedBots: async () => [] });
    const provider = googleManagedBotApps({ now, fetch: fetchGoogle, receive: async () => null, file: async () => { throw new AppRefusal('file-missing'); } });
    const apps = grantsManagedBotApps(admission, { ...defaultManagedBotAppsDeps(), now, selfId, fetch: fetchGoogle, providers: [provider.provider], beat: provider.beat, notify: () => undefined, publicBase: () => null });
    const abilitiesDeps = { ...defaultManagedBotAbilitiesDeps(), now, selfId, notify: () => undefined, apps: apps.sources };
    const effectsDeps = defaultManagedBotEffectsDeps(now);
    return {
      admission, handoffs, rooms, apps, chats: bindingManagedBotChats(admission, chatsDeps), abilities: abilitiesManagedBotMemory(admission, abilitiesDeps),
      effects: effectsManagedBotAuthority(admission, { ...effectsDeps, executors: { ...effectsDeps.executors, 'tool.call': managedBotToolExecutor(abilitiesDeps) } }),
    };
  }
  const computers: Record<Computer, ReturnType<typeof start>> = { desk: start('desk'), laptop: start('laptop') };
  const { desk } = computers;
  const ok = <T>({ status, body }: { status: number; body: unknown }): T => {
    if (status >= 300) throw new Error(`${status} ${JSON.stringify(body)}`);
    return body as T;
  };

  const addBot = (where: Computer, id: string, name: string) => on(where, () => insertManagedBot({
    id, ownerId: `operator:${COMPUTERS[where]}`, hostId: COMPUTERS[where], hostLabel: where, hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot', runtime: RUNTIME, projects: ['overdeck'], skills: [],
  }, { id: op(), fingerprint: id }, nowMs));
  const connect = (where: Computer, bot: string, peer: string) => on(where, async () => ok(await computers[where].handoffs.setPeer(OWNER, bot, { peer, label: 'Peer', send: true, receive: true, files: false, revision: 0, operationId: op() })));

  await addBot('desk', BOTS.assistant, 'Assistant');
  await addBot('desk', BOTS.front, 'Front');
  await addBot('laptop', BOTS.library, 'Library');
  await connect('desk', BOTS.assistant, addressOf('laptop', BOTS.library));
  await connect('laptop', BOTS.library, addressOf('desk', BOTS.assistant));
  await on('laptop', () => insertManagedBotGrant({ id: 'mbg_desk', botId: BOTS.library, principal: { kind: 'machine', id: COMPUTERS.desk, label: 'desk' }, rights: ['view', 'request', 'reply'], projects: null }, null, nowMs));
  const ada = { kind: 'member', id: 'org/ada', label: 'ada' } as const;
  insertManagedBotInvite({ id: 'mbi_ada', botId: BOTS.front, hostId: COMPUTERS.desk, principal: ada, role: 'member', projects: null, code: 'code', expiresAtMs: nowMs + 1_000 }, { id: op(), fingerprint: 'ada' }, nowMs);
  acceptManagedBotInvite({ code: 'code', principal: ada, hostId: COMPUTERS.desk, memberId: 'mbp_ada', grantId: REQUESTERS_GRANT }, nowMs);
  await upsertLink({ environmentId: COMPUTERS.laptop, label: 'laptop', machineKey: keyOf('laptop'), token: `odk_${'x'.repeat(40)}`, access: 'operator', reverseTokenId: null, routes: [] });

  ok(await desk.apps.provider(OWNER, { provider: 'google', clientId: CLIENT, clientSecret: CLIENT_SECRET }));
  /** Connects an account of the owner to the assistant, and allows these tools. */
  async function account(access: string, tools: readonly string[], limits?: object): Promise<Record<string, string>> {
    const change = async (id: string, body: object) => ok(await desk.apps.change(OWNER, id, { version: getManagedBotApp(id)!.version, operationId: op(), ...body }));
    const { app, url } = ok<{ app: { id: string }; url: string }>(await desk.apps.connect(OWNER, BOTS.assistant, { kind: 'google', access, project: 'overdeck', operationId: op() }));
    const asked = new URL(url).searchParams;
    google.challenge = asked.get('code_challenge')!;
    // The code says which access the person gave, for the stand-in alone.
    await fetch(`${asked.get('redirect_uri')}/?${new URLSearchParams({ state: asked.get('state')!, code: asked.get('scope')! })}`);
    await change(app.id, { action: 'finish' });
    if (limits) await change(app.id, { action: 'limits', limits });
    const { accounts } = ok<{ accounts: { id: string; app: string }[] }>(await desk.abilities.view(OWNER, BOTS.assistant));
    const of = accounts.find((entry) => entry.app === app.id)!.id;
    const { operations: offers } = ok<{ operations: { name: string; definition: string }[] }>(await desk.abilities.offers(OWNER, BOTS.assistant, { account: of }));
    const allowed: Record<string, string> = {};
    for (const operation of tools) {
      const { definition } = offers.find(({ name }) => name === operation)!;
      allowed[operation] = ok<{ tool: { id: string } }>(await desk.abilities.allow(OWNER, BOTS.assistant, { account: of, operation, definition, operationId: op(), ...(operation === 'gmail_draft' ? { asks: false } : {}) })).tool.id;
    }
    return allowed;
  }
  const tools = { ...await account('calendar.read', ['calendar_events']), ...await account('mail.read', ['gmail_read'], { labels: ['INBOX'] }), ...await account('mail.draft', ['gmail_draft', 'gmail_send_draft']) };

  /** The bot takes the message that waits in this chat. `contained`: whether its harness could be put behind the boundary. */
  function begin(chatId: string, { contained = true } = {}): string {
    const name = `bot-session-${op()}`;
    const message = listManagedBotChatMessages(chatId, 0, 100).find(({ status }) => status === 'waiting')!;
    const bound = bindManagedBotChatJob(chatId, { messageId: message.id, request: message.text }, () => name, nowMs);
    if (!bound.ok) throw new Error(JSON.stringify(bound));
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: homes[here] });
    if (contained) confirmManagedBotBoundary({ kind: 'conversation', id: name });
    return name;
  }
  /** The last words of a turn, through the broker as the chat driver takes them. */
  async function say(computer: Computer, chatId: string, text: string): Promise<number> {
    const { status } = await computers[computer].effects.proposeFor(getManagedBotChat(chatId)!.jobId!, { action: 'reply', resource: 'thread', args: { text }, operationId: op() });
    if (status === 200) answerManagedBotChatMessages(chatId, listManagedBotChatMessages(chatId, 0, 100).filter(({ status: state }) => state === 'waiting' || state === 'sending' || state === 'running'), text);
    return status;
  }

  const world = {
    computers, desk, google, tools, wire, on, begin, say, op,
    setLink(next: typeof link): void { link = next; },
    wait(ms: number): void { nowMs += ms; },
    /** Both computers look at what is due. */
    async later(ms = 120_000): Promise<void> {
      nowMs += ms;
      await on('laptop', () => computers.laptop.handoffs.pass());
      await on('desk', () => desk.handoffs.pass());
    },

    /** This person writes to a bot of the desk in a chat of their own, and its session begins. */
    async work(who: DashboardCredential, bot: string, text: string, options?: { contained?: boolean }): Promise<{ chat: string; name: string; bot: DashboardCredential }> {
      const { chat } = ok<{ chat: { id: string } }>(await desk.chats.open(who, bot, { kind: 'side', project: 'overdeck', operationId: op() }));
      ok(await desk.chats.send(who, chat.id, { text, operationId: op() }));
      const name = begin(chat.id, options);
      return { chat: chat.id, name, bot: session(name) };
    },
    messages: (chatId: string) => listManagedBotChatMessages(chatId, 0, 100),

    /** A step that a session asks for. `text`: what it reads, without the quote marks. */
    async step(bot: DashboardCredential, action: string, resource: string, args: object = {}) {
      const { status, body } = await computers[here].effects.propose(bot, { action, resource, args, operationId: op() });
      const { effect, code, result } = body as { effect?: Pick<ManagedBotEffect, 'id' | 'status' | 'code'>; code?: string; result?: string };
      return { status, id: effect?.id ?? '', state: effect?.status ?? null, code: effect?.code ?? code ?? null, text: (result ?? '').replace(/^> ?/gm, '') };
    },
    /** What the person who decides reads. */
    shown: (id: string): { args: Record<string, unknown> | null; digest: string; status: string } => {
      const { args, digest, status } = getManagedBotEffect(id)!;
      return { args: args === null ? null : JSON.parse(args) as Record<string, unknown>, digest, status };
    },
    async decide(id: string, decision: 'approve' | 'deny', who: DashboardCredential = OWNER, digest = getManagedBotEffect(id)!.digest) {
      const { status, body } = await desk.effects.decide(who, id, { decision, digest });
      return { status, state: getManagedBotEffect(id)!.status, code: (body as { code?: string }).code ?? null };
    },
    /** Somebody changes the draft in the mailbox itself. */
    redraft(from: string, to: string): void {
      const [id, draft] = [...google.drafts].at(-1)!;
      const mail = Buffer.from(draft.raw, 'base64url').toString('utf8');
      if (!mail.includes(from)) throw new Error('the draft does not hold that');
      google.drafts.set(id, { raw: Buffer.from(mail.replace(from, to)).toString('base64url'), version: draft.version + 1 });
    },

    async ask(bot: DashboardCredential, text: string) {
      const { status, body } = await desk.handoffs.ask(bot, { to: addressOf('laptop', BOTS.library), text, operationId: op() });
      const { handoff, code } = body as { handoff?: ManagedBotHandoffView; code?: string };
      return { status, handoff, code: code ?? handoff?.code ?? null };
    },
    async handoff(id: string): Promise<ManagedBotHandoffView> { return ok<{ handoff: ManagedBotHandoffView }>(await desk.handoffs.read(OWNER, id)).handoff; },
    /** The request as the laptop has it. */
    received: (id: string) => on('laptop', () => findManagedBotHandoffs(id).filter(({ direction }) => direction === 'in')),
    sessionOn: session,

    async room(): Promise<ManagedBotRoomView> {
      const members: ManagedBotRoomMemberInput[] = [{ bot: addressOf('desk', BOTS.front) }, { person: { kind: 'member', id: 'org/ada' }, role: 'member' }, { person: { kind: 'machine', id: COMPUTERS.laptop }, role: 'viewer' }];
      return ok<{ room: ManagedBotRoomView }>(await desk.rooms.create(OWNER, { name: 'Launch', project: null, members, operationId: op() })).room;
    },

    /** The live sharing of a conversation, as the dashboard has it, without a room service. */
    shares: (): ShareManager => new ShareManager({
      isBotConversation: isManagedBotSession, now: () => new Date(nowMs), readAccount: async () => null, readShareUrl: async () => ({ url: 'https://share.invalid' }),
      createRoom: async () => { throw new Error('a room was made'); }, deleteRoom: async () => { throw new Error('a room was ended'); }, openSocket: () => { throw new Error('a socket was opened'); },
      records: { read: async () => ({}), put: async () => undefined, remove: async () => undefined }, prompts: { end: () => undefined, endExcept: () => undefined },
    } as unknown as ShareManagerDeps),

    /** The bot on this computer has spent this much today, of a budget of `dailyUsd`. */
    spend: (where: Computer, bot: string, dailyUsd: number, usd: number) => on(where, () => {
      const [hostId, id] = [COMPUTERS[where], `mbs_${op()}`];
      const owner = { kind: 'operator', id: hostId, label: 'You' } as const;
      saveManagedBotBudget({ id: bot, hostId }, 0, { dailyUsd, monthlyUsd: null, turnUsd: dailyUsd / 2, maxRunning: null, timeZone: 'UTC' }, owner, { id: op(), fingerprint: 'budget' }, nowMs);
      openManagedBotSpend({ id, key: id, botId: bot, hostId, kind: 'chat', jobId: null, requester: owner, installation: '', source: 'dashboard', model: MODEL, unattended: false, chatId: null, subject: id, attempt: 1, estimateUsd: null, reservedUsd: 0 }, nowMs);
      bindManagedBotSpend(id, { agentId: `agent-${id}`, jobId: null });
      insertCostEventsTx(getOverdeckDatabase(), [{
        ts: new Date(nowMs), issueId: null, agentId: `agent-${id}`, sessionId: null, sessionType: null, provider: 'anthropic', model: MODEL, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: usd, requestId: id, sourceFile: null, costBasis: null,
      }], { maxRows: 1, budgetMs: 1_000, now: () => 0 });
      closeManagedBotSpend(id, { unused: false }, nowMs);
    }),

    /** The owner unlinks the laptop on the page of the desk. */
    async unlink(): Promise<{ status: number; peerNotified: boolean }> {
      setPeerUnlinkNotifier(async () => on('laptop', async () => (await handleMachinesSelfRevoke(machine('desk'))).status === 200));
      try {
        const answer = HttpServerResponse.toWeb(await handleMachinesUnlink(COMPUTERS.laptop));
        pinned.delete(keyOf('laptop'));
        return { status: answer.status, peerNotified: (await answer.json() as { peerNotified: boolean }).peerNotified };
      } finally {
        setPeerUnlinkNotifier(null);
      }
    },
    links: async () => (await listLinks()).map(({ label }) => label),

    receipts: () => listManagedBotReceipts(200),
    /** Every word that the records of the bots hold on the computer that acts now. */
    records: (): string => {
      const db = getOverdeckDatabase();
      return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'managed_bot%'").all<{ name: string }>().map(({ name }) => db.prepare(`SELECT * FROM \`${name}\``).all()));
    },

    async close(): Promise<void> {
      for (const channel of channels.values()) channel.destroy();
      _resetChannelListenerForTests();
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
      closeOverdeckDatabase();
    },
  };
  return world;
}
export type PrivacyWorld = Awaited<ReturnType<typeof privacyManagedBotDelivery>>;
