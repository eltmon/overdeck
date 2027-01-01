/**
 * Rooms over two computers with a database each, for the tests of PAN-8198 and PAN-8422. The link between them and what the agents
 * say are fakes. It makes its own homes before each test.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, vi } from 'vitest';

import type { ManagedBotRoomMemberInput, ManagedBotRoomPost, ManagedBotRoomView, ManagedBotRuntime, SharedManagedBot } from '@overdeck/contracts';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ManagedBotHostRequest } from '../chats-away.js';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8198-rooms-'));
export const HOMES = { desk: join(ROOT, 'desk'), laptop: join(ROOT, 'laptop') };
export const IDS = { desk: '11111111-1111-4111-8111-111111111111', laptop: '22222222-2222-4222-8222-222222222222' };
export type Computer = keyof typeof HOMES;
vi.stubEnv('OVERDECK_HOME', HOMES.desk);
vi.stubEnv('HOME', ROOT);

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { acceptManagedBotInvite, insertManagedBotInvite } = await import('../../../../../lib/overdeck/managed-bot-member-records.js');
const { insertManagedBotGrant, stopManagedBotJobs } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { addManagedBotNote } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { answerManagedBotChatMessages, getManagedBotChat, getManagedBotChatMessage, listManagedBotChatMessages, listOpenManagedBotChatMessages, moveManagedBotChatMessage, releaseManagedBotChat } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { listManagedBotHandoffs } = await import('../../../../../lib/overdeck/managed-bot-handoff-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { createConversation } = await import('../../../../../lib/overdeck/conversations.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { bindManagedBotChatJob, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { handoffManagedBotRooms } = await import('../rooms-handoff.js');
const { postsManagedBotRooms } = await import('../rooms-posts.js');

export const T0 = Date.parse('2027-01-01T12:00:00.000Z');
export const bot = (letter: string): string => `mb_${letter.repeat(32)}`;
export const [OPS, OPS_THERE, DOCS] = [bot('a'), bot('b'), bot('c')];
export const ref = (computer: Computer, id: string): string => `${IDS[computer]}/${id}`;
const RUNTIME: ManagedBotRuntime = { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' };
export const OWNER: DashboardCredential = { kind: 'root-session' };
export const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
export const machine = (from: Computer): DashboardCredential =>
  ({ kind: 'machine', tokenId: `t-${from}`, environmentId: IDS[from], scopes: ['tell', 'operate', 'read:state'], actor: 'operator', access: 'operator' }) as DashboardCredential;

export const world = {
  now: T0,
  isOnline: true,
  /** Whether an agent can be stopped. */
  canStop: true,
  isLinked: true,
  /** Neither computer knows the doors for a deletion yet. */
  isOld: false,
  /** Requests get lost on their way, and land here. */
  lost: null as unknown[] | null,
  /** What a hook of a stopped agent still does while the deletion waits for it. */
  lateHook: (): void => undefined,
};
let operations = 0;
export const op = (): string => `operation-${++operations}`;

/** Runs something on this computer: everything below reads the database of `OVERDECK_HOME`. */
export async function on<T>(computer: Computer, run: () => T | Promise<T>): Promise<T> {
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
  if (!world.isOnline) return Promise.resolve('away');
  if (world.isOld && path.endsWith('/delete')) return Promise.resolve({ status: 404, json: { error: 'Not found' } });
  const to: Computer = hostId === IDS.desk ? 'desk' : 'laptop';
  const sent = body === undefined ? undefined : JSON.parse(JSON.stringify(body)) as unknown;
  if (world.lost && path === '/api/machines/work/bot-handoffs') {
    world.lost.push(sent);
    return Promise.reject(new Error('socket hang up'));
  }
  const { pathname, searchParams } = new URL(path, 'http://there.invalid');
  const parts = pathname.split('/');
  const { handoffs, rooms } = computers[to];
  const who = machine(from);
  const answer = turn.then(() => on(to, () => {
    if (parts[3] === 'rooms') {
      if (method === 'GET') return parts[4] === undefined ? rooms.list(who) : rooms.read(who, parts[4], searchParams);
      return parts[5] === 'posts' ? rooms.post(who, parts[4]!, sent) : parts[5] === 'delete' ? rooms.remove(who, parts[4]!, sent) : rooms.stopWork(who, parts[4]!, sent);
    }
    if (pathname.endsWith('/delete')) return rooms.deleteRequest(who, parts[5]!, sent);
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
  const links = async () => [{ environmentId: IDS[other], label: other, revokedAt: world.isLinked ? null : new Date(world.now).toISOString() }];
  const admission = admissionManagedBotAuthority({ now: () => world.now, selfId: async () => IDS[which], jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
  const chatsDeps = { ...defaultManagedBotChatsDeps(() => undefined), now: () => world.now, selfId: async () => IDS[which], stopConversation: async () => undefined };
  const stopMessage = async (id: string) => (moveManagedBotChatMessage(id, ['waiting', 'sending', 'running', 'unknown'], 'cancelled', null) ? 'stopped' as const : 'too-late' as const);
  const halt = async (chatId: string) => {
    if (!world.canStop) throw new Error('the agent still runs');
    for (const { id } of listOpenManagedBotChatMessages(chatId)) moveManagedBotChatMessage(id, ['waiting', 'sending', 'running', 'unknown'], 'cancelled', 'interrupted');
    const jobId = getManagedBotChat(chatId)?.jobId ?? null;
    if (jobId !== null) stopManagedBotJobs([jobId], 'stopped', world.now);
    releaseManagedBotChat(chatId);
  };
  const handoffs = handoffManagedBotRooms(admission, { wake: () => undefined, stopMessage, halt }, chatsDeps, { now: () => world.now, selfId: async () => IDS[which], links, toHost: linkFrom(which), isPriced: () => true, limits: { refusal: () => null } });
  const rooms = postsManagedBotRooms(admission, handoffs, { now: () => world.now, self: async () => ({ id: IDS[which], label: which }), links, toHost: linkFrom(which), pause: async () => world.lateHook(), sharedBots: async () => (which === 'desk' ? [SHARED] : []) });
  return { handoffs, rooms };
};
const computers = { desk: computer('desk'), laptop: computer('laptop') };
export const { desk, laptop } = computers;

const addBot = (where: Computer, id: string, name: string, handle: string) => on(where, () => insertManagedBot({
  id, ownerId: `operator:${IDS[where]}`, hostId: IDS[where], hostLabel: where, hostIsLocal: true, handle, name, purpose: '', avatar: 'bot', runtime: RUNTIME, projects: ['overdeck'], skills: [],
}, { id: op(), fingerprint: id }, T0));

export const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
/** Both computers look at what is due. */
export async function later(ms = 120_000): Promise<void> {
  world.now += ms;
  await on('laptop', async () => { await laptop.handoffs.pass(); await laptop.rooms.pass(); });
  await on('desk', async () => { await desk.handoffs.pass(); await desk.rooms.pass(); await settle(); });
}
export const bots: ManagedBotRoomMemberInput[] = [{ bot: ref('desk', OPS) }, { bot: ref('laptop', OPS_THERE) }, { bot: ref('desk', DOCS) }];
export const people: ManagedBotRoomMemberInput[] = [{ person: { kind: 'member', id: 'org/ada' }, role: 'member' }, { person: { kind: 'machine', id: IDS.laptop }, role: 'member' }];
export async function makeRoom(members = [...bots, ...people]): Promise<ManagedBotRoomView> {
  const { status, body } = await desk.rooms.create(OWNER, { name: 'Launch', project: null, members, operationId: op() });
  expect([status, body]).toMatchObject([201, {}]);
  return (body as { room: ManagedBotRoomView }).room;
}
export const look = async (room: string, who: DashboardCredential = OWNER): Promise<ManagedBotRoomView> => ((await desk.rooms.read(who, room, new URLSearchParams())).body as { room: ManagedBotRoomView }).room;
export interface Posted { status: number; code?: string; names?: unknown; unknown?: string[]; post: ManagedBotRoomPost }
export async function post(room: string, text: string, fields: Record<string, unknown> = {}, who: DashboardCredential = OWNER): Promise<Posted> {
  const { status, body } = await desk.rooms.post(who, room, { text, operationId: op(), ...fields });
  return { status, ...body as object } as Posted;
}
/** The bot works on what this post asked and answers it. */
export async function answer(where: Computer, postId: string, memberName: string, text: string): Promise<string> {
  const request = (await on('desk', () => listManagedBotHandoffs({ postIds: [postId] }))).find(({ to }) => to.startsWith(IDS[where]))!;
  return on(where, () => {
    const chat = listManagedBotHandoffs({ botId: request.to.split('/')[1]! }).find((handoff) => handoff.id === request.id && handoff.direction === 'in')!;
    const message = getManagedBotChatMessage(chat.messageId!)!;
    const name = `${memberName}-${++operations}`;
    expect(bindManagedBotChatJob(chat.chatId!, { messageId: message.id, request: message.text }, () => name, world.now).ok).toBe(true);
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: ROOT });
    addManagedBotNote(getManagedBotChat(chat.chatId!)!.jobId!, 'reply', text, world.now);
    answerManagedBotChatMessages(chat.chatId!, listManagedBotChatMessages(chat.chatId!, 0, 10).filter(({ status }) => status === 'waiting'), text);
    return message.text;
  });
}

beforeEach(async () => {
  Object.assign(world, { now: T0, isOnline: true, canStop: true, isLinked: true, isOld: false, lost: null, lateHook: () => undefined });
  turn = Promise.resolve();
  closeOverdeckDatabase();
  for (const home of Object.values(HOMES)) {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
  }
  await addBot('desk', OPS, 'Ops', 'ops');
  await addBot('desk', DOCS, 'Docs', 'docs');
  await addBot('laptop', OPS_THERE, 'Ops', 'ops');
  await on('laptop', () => insertManagedBotGrant({ id: 'mbg_desk', botId: OPS_THERE, principal: { kind: 'machine', id: IDS.desk, label: 'desk' }, rights: ['view', 'request', 'reply'], projects: null }, null, world.now));
  const ada = { kind: 'member', id: 'org/ada', label: 'ada' } as const;
  insertManagedBotInvite({ id: 'mbi_ada', botId: DOCS, hostId: IDS.desk, principal: ada, role: 'member', projects: null, code: 'code', expiresAtMs: world.now + 1_000 }, { id: op(), fingerprint: 'ada' }, world.now);
  expect(acceptManagedBotInvite({ code: 'code', principal: ada, hostId: IDS.desk, memberId: 'mbp_ada', grantId: 'mbg_ada' }, world.now).kind).toBe('accepted');
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});
