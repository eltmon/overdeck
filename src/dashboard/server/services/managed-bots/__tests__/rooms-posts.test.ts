/** PAN-8198 WI-3: rooms over two computers with a database each. The link between them and what the agents say are fakes. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedBotRoomMemberInput, ManagedBotRoomPost, ManagedBotRoomView, ManagedBotRuntime, SharedManagedBot } from '@overdeck/contracts';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ManagedBotHostRequest } from '../chats-away.js';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8198-rooms-'));
const HOMES = { desk: join(ROOT, 'desk'), laptop: join(ROOT, 'laptop') };
const IDS = { desk: '11111111-1111-4111-8111-111111111111', laptop: '22222222-2222-4222-8222-222222222222' };
type Computer = keyof typeof HOMES;
vi.stubEnv('OVERDECK_HOME', HOMES.desk);
vi.stubEnv('HOME', ROOT);

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { acceptManagedBotInvite, insertManagedBotInvite } = await import('../../../../../lib/overdeck/managed-bot-member-records.js');
const { insertManagedBotGrant } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { addManagedBotNote } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { answerManagedBotChatMessages, getManagedBotChat, getManagedBotChatMessage, listManagedBotChatMessages, moveManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { listManagedBotHandoffs } = await import('../../../../../lib/overdeck/managed-bot-handoff-records.js');
const { endManagedBotRoomMembersOf } = await import('../../../../../lib/overdeck/managed-bot-room-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { createConversation } = await import('../../../../../lib/overdeck/conversations.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { bindManagedBotChatJob, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { handoffManagedBotRooms } = await import('../rooms-handoff.js');
const { postsManagedBotRooms } = await import('../rooms-posts.js');

const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const bot = (letter: string): string => `mb_${letter.repeat(32)}`;
const [OPS, OPS_THERE, DOCS] = [bot('a'), bot('b'), bot('c')];
const ref = (computer: Computer, id: string): string => `${IDS[computer]}/${id}`;
const RUNTIME: ManagedBotRuntime = { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' };
const OWNER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const machine = (from: Computer): DashboardCredential =>
  ({ kind: 'machine', tokenId: `t-${from}`, environmentId: IDS[from], scopes: ['tell', 'operate', 'read:state'], actor: 'operator', access: 'operator' }) as DashboardCredential;

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
let isOnline: boolean;

/** Runs something on this computer: everything below reads the database of `OVERDECK_HOME`. */
async function on<T>(computer: Computer, run: () => T | Promise<T>): Promise<T> {
  const before = process.env['OVERDECK_HOME'];
  closeOverdeckDatabase();
  vi.stubEnv('OVERDECK_HOME', HOMES[computer]);
  try {
    return await run();
  } finally {
    closeOverdeckDatabase();
    vi.stubEnv('OVERDECK_HOME', before);
  }
}

// Two steps at once would change `OVERDECK_HOME` under each other.
let turn: Promise<unknown> = Promise.resolve();
const linkFrom = (from: Computer): ManagedBotHostRequest => (hostId, method, path, body) => {
  if (!isOnline) return Promise.resolve('away');
  const to: Computer = hostId === IDS.desk ? 'desk' : 'laptop';
  const sent = body === undefined ? undefined : JSON.parse(JSON.stringify(body)) as unknown;
  const { pathname, searchParams } = new URL(path, 'http://there.invalid');
  const parts = pathname.split('/');
  const { handoffs, rooms } = computers[to];
  const who = machine(from);
  const answer = turn.then(() => on(to, () => {
    if (parts[3] === 'rooms') {
      if (method === 'GET') return parts[4] === undefined ? rooms.list(who) : rooms.read(who, parts[4], searchParams);
      return parts[5] === 'posts' ? rooms.post(who, parts[4]!, sent) : rooms.stopWork(who, parts[4]!, sent);
    }
    if (pathname.endsWith('/check')) return handoffs.check(who, sent);
    if (method === 'GET') return handoffs.state(who, parts[5]!);
    return pathname.endsWith('/cancel') ? handoffs.cancelled(who, parts[5]!, sent) : handoffs.receive(who, sent);
  }));
  turn = answer.catch(() => undefined);
  return answer.then(({ status, body: json }) => ({ status, json: JSON.parse(JSON.stringify(json)) as unknown }));
};

const SHARED: SharedManagedBot = { id: OPS_THERE, hostId: IDS.laptop, hostLabel: 'laptop', name: 'Ops', handle: 'ops', status: 'active', projects: [], role: 'member', rights: ['view', 'ask'] };
const computer = (which: Computer) => {
  const other: Computer = which === 'desk' ? 'laptop' : 'desk';
  const links = async () => [{ environmentId: IDS[other], label: other, revokedAt: null }];
  const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => IDS[which], jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
  const chatsDeps = { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => IDS[which], stopConversation: async () => undefined };
  const stopMessage = async (id: string) => (moveManagedBotChatMessage(id, ['waiting', 'sending', 'running', 'unknown'], 'cancelled', null) ? 'stopped' as const : 'too-late' as const);
  const handoffs = handoffManagedBotRooms(admission, { wake: () => undefined, stopMessage }, chatsDeps, { now: () => now, selfId: async () => IDS[which], links, toHost: linkFrom(which), isPriced: () => true, limits: { refusal: () => null } });
  const rooms = postsManagedBotRooms(admission, handoffs, { now: () => now, self: async () => ({ id: IDS[which], label: which }), links, toHost: linkFrom(which), sharedBots: async () => (which === 'desk' ? [SHARED] : []) });
  return { handoffs, rooms };
};
const computers = { desk: computer('desk'), laptop: computer('laptop') };
const { desk, laptop } = computers;

const addBot = (where: Computer, id: string, name: string, handle: string) => on(where, () => insertManagedBot({
  id, ownerId: `operator:${IDS[where]}`, hostId: IDS[where], hostLabel: where, hostIsLocal: true, handle, name, purpose: '', avatar: 'bot', runtime: RUNTIME, projects: ['overdeck'], skills: [],
}, { id: op(), fingerprint: id }, T0));

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
/** Both computers look at what is due. */
async function later(ms = 120_000): Promise<void> {
  now += ms;
  await on('laptop', () => laptop.handoffs.pass());
  await on('desk', async () => { await desk.handoffs.pass(); await desk.rooms.pass(); await settle(); });
}
const bots: ManagedBotRoomMemberInput[] = [{ bot: ref('desk', OPS) }, { bot: ref('laptop', OPS_THERE) }, { bot: ref('desk', DOCS) }];
const people: ManagedBotRoomMemberInput[] = [{ person: { kind: 'member', id: 'org/ada' }, role: 'member' }, { person: { kind: 'machine', id: IDS.laptop }, role: 'member' }];
async function makeRoom(members = [...bots, ...people]): Promise<ManagedBotRoomView> {
  const { status, body } = await desk.rooms.create(OWNER, { name: 'Launch', project: null, members, operationId: op() });
  expect([status, body]).toMatchObject([201, {}]);
  return (body as { room: ManagedBotRoomView }).room;
}
const look = async (room: string, who: DashboardCredential = OWNER): Promise<ManagedBotRoomView> => ((await desk.rooms.read(who, room, new URLSearchParams())).body as { room: ManagedBotRoomView }).room;
interface Posted { status: number; code?: string; names?: unknown; unknown?: string[]; post: ManagedBotRoomPost }
async function post(room: string, text: string, fields: Record<string, unknown> = {}, who: DashboardCredential = OWNER): Promise<Posted> {
  const { status, body } = await desk.rooms.post(who, room, { text, operationId: op(), ...fields });
  return { status, ...body as object } as Posted;
}
/** The bot works on what this post asked and answers it. */
async function answer(where: Computer, postId: string, memberName: string, text: string): Promise<string> {
  const request = (await on('desk', () => listManagedBotHandoffs({ postIds: [postId] }))).find(({ to }) => to.startsWith(IDS[where]))!;
  return on(where, () => {
    const chat = listManagedBotHandoffs({ botId: request.to.split('/')[1]! }).find((handoff) => handoff.id === request.id && handoff.direction === 'in')!;
    const message = getManagedBotChatMessage(chat.messageId!)!;
    const name = `${memberName}-${++operations}`;
    expect(bindManagedBotChatJob(chat.chatId!, { messageId: message.id, request: message.text }, () => name, now).ok).toBe(true);
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: ROOT });
    addManagedBotNote(getManagedBotChat(chat.chatId!)!.jobId!, 'reply', text, now);
    answerManagedBotChatMessages(chat.chatId!, listManagedBotChatMessages(chat.chatId!, 0, 10).filter(({ status }) => status === 'waiting'), text);
    return message.text;
  });
}

beforeEach(async () => {
  now = T0;
  isOnline = true;
  turn = Promise.resolve();
  closeOverdeckDatabase();
  for (const home of Object.values(HOMES)) {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
  }
  await addBot('desk', OPS, 'Ops', 'ops');
  await addBot('desk', DOCS, 'Docs', 'docs');
  await addBot('laptop', OPS_THERE, 'Ops', 'ops');
  await on('laptop', () => insertManagedBotGrant({ id: 'mbg_desk', botId: OPS_THERE, principal: { kind: 'machine', id: IDS.desk, label: 'desk' }, rights: ['view', 'request', 'reply'], projects: null }, null, now));
  const ada = { kind: 'member', id: 'org/ada', label: 'ada' } as const;
  insertManagedBotInvite({ id: 'mbi_ada', botId: DOCS, hostId: IDS.desk, principal: ada, role: 'member', projects: null, code: 'code', expiresAtMs: now + 1_000 }, { id: op(), fingerprint: 'ada' }, now);
  expect(acceptManagedBotInvite({ code: 'code', principal: ada, hostId: IDS.desk, memberId: 'mbp_ada', grantId: 'mbg_ada' }, now).kind).toBe('accepted');
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('room.ac1: whom a post is for', () => {
  it('keeps nothing when a name fits two bots, and asks only the one with the whole address', async () => {
    const room = await makeRoom();
    expect(room.members.map(({ address }) => address)).toEqual(['operator/desk', 'ops/desk', 'ops/laptop', 'docs/desk', 'ada/team', 'operator/laptop']);
    const unclear = await post(room.id, '@ops look at the build');
    expect(unclear).toMatchObject({ status: 409, code: 'ambiguous-name', names: [{ name: 'ops', members: [{ address: 'ops/desk' }, { address: 'ops/laptop' }] }] });
    expect((await look(room.id)).posts).toEqual([]);

    const { post: sent } = await post(room.id, '@ops/laptop look at the build');
    await later(0);
    const [shown] = (await look(room.id)).posts;
    expect(shown!.runs.map(({ name, computer: where, status }) => [name, where, status])).toEqual([['Ops', 'laptop', 'acknowledged']]);
    expect(await on('desk', () => listManagedBotHandoffs({ botId: OPS }))).toEqual([]);
    await answer('laptop', sent.id, 'ops', 'It is green. @docs @ops/desk write that down.');
    await later();
    expect((await look(room.id)).posts[0]!.runs).toMatchObject([{ status: 'answered', reply: 'It is green. @docs @ops/desk write that down.' }]);
    // What a bot answers names nobody, and a word that is nobody's name asks nobody.
    expect(await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).toEqual([]);
    expect(await post(room.id, 'Hello @everyone, mail me at a@docs.example')).toMatchObject({ status: 201, unknown: ['everyone'], post: { runs: [] } });
  });

  it('does not ask a bot or for a person that was taken out before the time of a post', async () => {
    let room = await makeRoom();
    const at = new Date(now + 3_600_000).toISOString();
    await post(room.id, '@docs @ops/laptop write the summary', { at });
    const { post: ofAda } = await post(room.id, '@docs for me', { at }, ADA);
    expect((await look(room.id)).posts.map(({ state }) => state)).toEqual(['scheduled']);
    await later(60_000);
    expect(await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).toEqual([]);

    for (const address of ['docs/desk', 'ada/team']) {
      const { id } = room.members.find((member) => member.address === address)!;
      const changed = await desk.rooms.change(OWNER, room.id, { action: 'remove', member: id, revision: room.revision, operationId: op() });
      expect(changed.status).toBe(200);
      room = (changed.body as { room: ManagedBotRoomView }).room;
    }
    // Somebody who comes back is not who the post was for.
    await desk.rooms.change(OWNER, room.id, { action: 'add', member: { bot: ref('desk', DOCS) }, revision: room.revision, operationId: op() });
    await later(3_600_000);
    const posts = (await look(room.id)).posts;
    expect(posts[0]!.runs.map(({ name, status, code }) => [name, status, code])).toEqual([['Docs', 'refused', 'not-in-room'], ['Ops', 'acknowledged', null]]);
    expect(posts.find(({ id }) => id === ofAda.id)).toBeUndefined();
    expect(await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).toEqual([]);
    expect((await desk.rooms.read(ADA, room.id, new URLSearchParams())).status).toBe(404);
  });

  it('asks for the grant of the person at each bot, and a viewer asks nobody', async () => {
    let room = await makeRoom();
    await post(room.id, '@docs @ops/desk hello', {}, ADA);
    await later(0);
    expect((await look(room.id, ADA)).posts[0]!.runs.map(({ name, status }) => [name, status])).toEqual([['Docs', 'acknowledged'], ['Ops', 'refused']]);
    const { id } = room.members.find(({ name }) => name === 'ada')!;
    room = ((await desk.rooms.change(OWNER, room.id, { action: 'role', member: id, role: 'viewer', revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;
    expect((await post(room.id, '@docs again', {}, ADA)).status).toBe(403);
    await later();
    await later();
    expect((await look(room.id)).posts[0]!.runs[0]).toMatchObject({ status: 'cancelled' });
    // Only the operator in person says who is in, and nobody takes the operator out.
    for (const who of [ADA, machine('laptop')]) expect((await desk.rooms.change(who, room.id, { action: 'close', revision: room.revision, operationId: op() })).status).toBe(403);
    expect((await desk.rooms.change(OWNER, room.id, { action: 'remove', member: room.members[0]!.id, revision: room.revision, operationId: op() })).status).toBe(404);
  });
});

describe('room.ac2: a later post is posted when it goes out', () => {
  const withAda = async (room: ManagedBotRoomView) =>
    ((await desk.rooms.change(OWNER, room.id, { action: 'add', member: people[0], revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;

  it('is read, with its answer, by who came in after it was written', async () => {
    const room = await makeRoom(bots);
    const { post: first } = await post(room.id, 'Before Ada');
    const { post: planned } = await post(room.id, '@docs the nightly summary', { at: new Date(now + 3_600_000).toISOString() });
    await withAda(room);
    expect((await look(room.id, ADA)).posts).toEqual([]);
    await later(3_601_000);
    await later(0);
    await answer('desk', planned.id, 'docs', 'All is well.');
    await later();
    const seen = await look(room.id, ADA);
    expect(seen.posts).toMatchObject([{ id: planned.id, state: 'posted', runs: [{ status: 'answered', reply: 'All is well.' }] }]);
    expect([seen.lastPostAt, seen.posts[0]!.at]).toEqual([new Date(T0 + 3_601_000).toISOString(), new Date(T0 + 3_601_000).toISOString()]);
    // What comes next stands after it.
    const { post: next } = await post(room.id, 'Thanks');
    expect((await look(room.id)).posts.map(({ id }) => id)).toEqual([first.id, planned.id, next.id]);
  });

  it('is the newest of more than one page, and its bot reads what the thread said until then', async () => {
    const room = await makeRoom(bots);
    const { post: first } = await post(room.id, 'Heron');
    const { post: planned } = await post(room.id, '@docs sum it up', { parent: first.id, at: new Date(now + 3_600_000).toISOString() });
    for (let i = 1; i <= 101; i++) await post(room.id, `Number ${i}.`, { parent: first.id });
    await later(3_601_000);
    await later(0);
    const newest = await look(room.id);
    expect([newest.hasMore, newest.posts.length, newest.posts.at(-1)!.id]).toEqual([true, 100, planned.id]);
    const read = await answer('desk', planned.id, 'docs', 'Done.');
    expect(read).toContain('Number 1.');
    expect(read).toContain('Number 101.');
  });
});

it('finds a request again that was kept before the server went down, and can stop it', async () => {
  const room = await makeRoom();
  const { post: sent } = await post(room.id, '@docs look');
  const actor = { kind: 'operator', id: IDS.desk, label: 'The operator' } as const;
  const [run] = (await look(room.id)).posts[0]!.runs;
  // The thread said something else then, so the text is not the same.
  const kept = await desk.handoffs.askFromRoom({ to: ref('desk', DOCS), kind: 'question', text: 'Earlier text', files: [], projectKey: null, actor, roomId: room.id, postId: sent.id, operationId: run!.id });
  expect(kept.ok).toBe(true);
  await later(0);
  expect((await look(room.id)).open).toMatchObject([{ id: run!.id, state: 'waiting' }]);
  await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() });
  await later();
  await later();
  expect((await look(room.id)).posts[0]!.runs).toMatchObject([{ status: 'cancelled', cancel: 'confirmed' }]);
  expect((await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).map(({ status }) => status)).toEqual(['cancelled', 'cancelled']);
});

describe('room.ac2: stops and threads', () => {
  it('shows remote work as open until its computer has confirmed the stop', async () => {
    const room = await makeRoom();
    await post(room.id, '@ops/laptop @docs look');
    await later(0);
    isOnline = false;
    const stop = await desk.rooms.stopWork(OWNER, room.id, { what: 'waiting' });
    expect(stop.body).toMatchObject({ stopped: 2 });
    await settle();
    await later(1_000);
    expect((await look(room.id)).open).toMatchObject([{ name: 'Ops', computer: 'laptop', isRemote: true, isStopping: true }]);
    expect((await look(room.id)).posts[0]!.runs.map(({ name, status, cancel }) => [name, status, cancel])).toEqual([['Ops', 'unknown', 'asked'], ['Docs', 'cancelled', 'confirmed']]);
    // Ada sees the same, without a way to stop what is not hers.
    expect((await look(room.id, ADA)).open).toMatchObject([{ isStopping: true, mayStop: false }]);
    isOnline = true;
    await later();
    const after = await look(room.id);
    expect([after.open, after.posts[0]!.runs[0]!.status, after.posts[0]!.runs[0]!.cancel]).toEqual([[], 'cancelled', 'confirmed']);
  });

  it('stops what runs only when it is asked for that', async () => {
    const room = await makeRoom();
    const { post: first } = await post(room.id, '@docs look');
    await later(0);
    const { messageId } = (await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).find((handoff) => handoff.messageId !== null)!;
    await on('desk', () => { moveManagedBotChatMessage(messageId!, ['waiting'], 'running', null); });
    await later();
    await later();
    expect((await desk.rooms.stopWork(OWNER, room.id, { what: 'waiting' })).body).toMatchObject({ stopped: 0, room: { open: [{ state: 'running' }] } });
    expect((await desk.rooms.stopWork(ADA, room.id, { what: 'running', post: first.id })).status).toBe(403);
    expect((await desk.rooms.stopWork(OWNER, room.id, { what: 'running' })).body).toMatchObject({ stopped: 1 });
    await settle();
    await later();
    expect((await look(room.id)).posts[0]!.runs[0]).toMatchObject({ status: 'cancelled', cancel: 'confirmed' });
  });

  it('gives everybody the same thread, a bot what came before in it, and keeps a direct post between two', async () => {
    const room = await makeRoom();
    const { post: first } = await post(room.id, '@docs Where is Heron?');
    await later(0);
    await answer('desk', first.id, 'docs', 'In the docs.');
    await later();
    const { post: second } = await post(room.id, 'Good', { parent: first.id }, ADA);
    const { post: third } = await post(room.id, '@ops/laptop check that', { parent: second.id });
    const { post: direct } = await post(room.id, '@docs only between us', { parent: first.id, direct: true }, ADA);
    await later(0);
    const threads = ({ posts }: ManagedBotRoomView) => posts.map(({ id, thread }) => [id, thread]);
    expect(threads(await look(room.id))).toEqual([[first.id, null], [second.id, first.id], [third.id, first.id]]);
    expect(threads(await look(room.id, ADA))).toEqual([[first.id, null], [second.id, first.id], [third.id, first.id], [direct.id, first.id]]);

    const read = await answer('laptop', third.id, 'ops', 'It is.');
    expect(read).toContain('ada: Good');
    expect(read).toContain('Docs answered: In the docs.');
    expect(read).not.toContain('only between us');
    // An answer to a direct post stays direct, and nobody else can answer it.
    expect(await post(room.id, 'loud', { parent: direct.id }, ADA)).toMatchObject({ status: 409, code: 'direct-thread' });
    expect(await post(room.id, 'me too', { parent: direct.id, direct: true })).toMatchObject({ status: 404, code: 'unknown-post' });
    // The operator can stop it all the same, without reading it.
    expect((await look(room.id)).open.filter(({ name }) => name === 'Docs')).toHaveLength(1);
  });

  it('does not tell others which step waits for a yes', async () => {
    const room = await makeRoom();
    const { post: sent } = await post(room.id, '@docs deploy');
    await later(0);
    const { messageId } = (await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).find((handoff) => handoff.messageId !== null)!;
    await on('desk', () => { moveManagedBotChatMessage(messageId!, ['waiting'], 'waiting', 'needs-you'); });
    await later();
    await later();
    const codeFor = async (who: DashboardCredential) => (await look(room.id, who)).posts.find(({ id }) => id === sent.id)!.runs[0]!.code;
    expect([await codeFor(OWNER), await codeFor(ADA)]).toEqual(['needs-you', null]);
  });
});

it('a person of a linked computer reads and writes through it, from when they came', async () => {
  let room = await makeRoom(bots);
  const { post: before } = await post(room.id, 'Before you came');
  room = ((await desk.rooms.change(OWNER, room.id, { action: 'add', member: people[1], revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;
  await on('laptop', async () => {
    expect((await laptop.rooms.list(OWNER)).body).toMatchObject({ rooms: [{ id: room.id, hostId: IDS.desk, hostLabel: 'desk', role: 'member' }], unreachable: [] });
    const host = IDS.desk;
    expect((await laptop.rooms.post(OWNER, room.id, { text: '@ops/laptop hello', operationId: op(), host })).status).toBe(201);
    const { room: seen } = (await laptop.rooms.read(OWNER, room.id, new URLSearchParams({ host }))).body as { room: ManagedBotRoomView };
    expect(seen.posts.map(({ text, mine, author }) => [text, mine, author])).toEqual([['@ops/laptop hello', true, 'The operator of laptop']]);
    expect((await laptop.rooms.post(OWNER, room.id, { text: 'x', parent: before.id, operationId: op(), host })).status).toBe(404);
    expect((await laptop.rooms.read(ADA, room.id, new URLSearchParams({ host }))).status).toBe(404);
    isOnline = false;
    expect((await laptop.rooms.read(OWNER, room.id, new URLSearchParams({ host }))).status).toBe(503);
    expect((await laptop.rooms.list(OWNER)).body).toMatchObject({ rooms: [], unreachable: ['desk'] });
  });
  // The link ends: its operator and its bots are out.
  endManagedBotRoomMembersOf(IDS.laptop, now);
  expect((await look(room.id)).members.map(({ address }) => address)).toEqual(['operator/desk', 'ops/desk', 'docs/desk']);
  expect((await desk.rooms.read(machine('laptop'), room.id, new URLSearchParams())).status).toBe(404);
});

it('one operation is one post, a file goes with a post only to who reads it, and a credential goes nowhere', async () => {
  const room = await makeRoom();
  const body = { operationId: op() };
  const first = await post(room.id, '@docs hi', body);
  expect(await post(room.id, '@docs hi', body)).toMatchObject({ status: 200, post: { id: first.post.id } });
  expect((await post(room.id, '@docs other', body)).code).toBe('operation-reused');
  expect((await post(room.id, `Use ${['ghp', 'a'.repeat(36)].join('_')}`)).code).toBe('holds-a-secret');
  const { file } = (await desk.rooms.addFile(ADA, room.id, { name: 'heron.txt', type: 'text/plain', contentBase64: Buffer.from('Heron').toString('base64') })).body as { file: { id: string } };
  expect((await post(room.id, 'mine', { files: [file.id] })).code).toBe('unknown-file');
  expect((await post(room.id, '@docs look', { files: [file.id], direct: true }, ADA)).post.files).toMatchObject([{ name: 'heron.txt' }]);
  expect((await desk.rooms.file(ADA, file.id, new URLSearchParams()))?.bytes.toString()).toBe('Heron');
  expect(await desk.rooms.file(OWNER, file.id, new URLSearchParams())).toBeNull();
  await later(0);
  // Files from a room need their own yes at the bot.
  expect((await look(room.id, ADA)).posts.at(-1)!.runs[0]).toMatchObject({ status: 'refused', code: 'files-not-approved' });

  const closed = await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() });
  expect(closed.body).toMatchObject({ room: { isClosed: true } });
  expect((await post(room.id, 'late')).code).toBe('room-closed');
  expect((await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() })).status).toBe(409);
});
